import { randomUUID } from "crypto";

import { Request, Response } from "express";

import { processAndUploadImage } from "../lib/imageUpload";
import { sendPushToUsers } from "../lib/push";
import { albumPublished, albumUpdated } from "../lib/pushCopy";
import { deleteObjects, getSignedGetUrl, getSignedPutUrl, objectSize } from "../lib/r2";
import { DEFAULT_PAGE_SIZE, EventModel } from "../models/event";
import { NotificationModel } from "../models/notification";
import { MediaFilter, Photo, PhotoModel } from "../models/photo";
import { PhotoTagModel } from "../models/photoTag";
import { SETTING_KEYS, SettingModel } from "../models/setting";
import { StudentModel } from "../models/student";
import { UserModel } from "../models/user";
import { normalizeIsoDate } from "../utils/date";

function param(req: Request, key: string): string {
  const value = req.params[key];
  return Array.isArray(value) ? value[0] : value;
}

function pagination(req: Request): { limit: number; offset: number } {
  const limit = Math.min(Number(req.query.limit) || DEFAULT_PAGE_SIZE, 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  return { limit, offset };
}

/**
 * One album's photos. The app never sends a limit here and has no "load more",
 * so the 50-photo default hid everything after the 50th photo of a big album -
 * it looked like new uploads were being removed. Without a limit, return the
 * whole album (bounded); an explicit limit still pages as before.
 */
const ALBUM_PHOTO_CAP = 1000;
function albumPagination(req: Request): { limit: number; offset: number } {
  if (req.query.limit === undefined) {
    return { limit: ALBUM_PHOTO_CAP, offset: Math.max(Number(req.query.offset) || 0, 0) };
  }
  return pagination(req);
}

type TagShape = { id: string; studentId: string; student: { id: string; name: string } };

/**
 * Every read goes through a signed URL — nothing in R2 is public. For a video
 * `url` is the video file itself; its poster is `thumbnailUrl`.
 */
async function resolvePhotoUrl(photo: Photo): Promise<string> {
  if (photo.externalUrl) return photo.externalUrl;
  if (photo.mediaType === "video") return getSignedGetUrl(photo.key!);
  return getSignedGetUrl(photo.mediumKey ?? photo.key!);
}

/** Album lists include videos only for app versions that ask for them. */
function mediaFilter(req: Request): MediaFilter {
  return req.query.media === "all" ? "all" : "photo";
}

async function serializePhotoWithTags(photo: Photo, tags: TagShape[]) {
  const isVideo = photo.mediaType === "video";
  return {
    id: photo.id,
    eventId: photo.eventId,
    type: photo.mediaType,
    url: await resolvePhotoUrl(photo),
    ...(isVideo
      ? {
          thumbnailUrl: photo.thumbKey ? await getSignedGetUrl(photo.thumbKey) : null,
          durationSec: photo.durationSec ?? 0,
        }
      : {}),
    uploadedAt: photo.uploadedAt,
    tags: tags.map((tag) => ({
      id: tag.id,
      studentId: tag.studentId,
      studentName: tag.student.name,
    })),
  };
}

async function serializePhoto(photoId: string) {
  const photo = (await PhotoModel.findById(photoId))!;
  const tags = await PhotoTagModel.listByPhoto(photo.id);
  return serializePhotoWithTags(photo, tags);
}

/** Albums from before programs existed are "both" in the database already. */
const PROGRAMS = ["nursery", "courses", "both"] as const;
type ProgramValue = (typeof PROGRAMS)[number];
const isProgram = (value: unknown): value is ProgramValue =>
  typeof value === "string" && (PROGRAMS as readonly string[]).includes(value);

function serializeEvent(event: {
  id: string;
  name: string;
  date: string;
  caption: string | null;
  program: ProgramValue;
  attendees?: { id: string; name: string }[];
}) {
  return {
    id: event.id,
    name: event.name,
    date: event.date,
    caption: event.caption,
    program: event.program,
    // Always an array, never absent: the app reads .length off this without
    // guarding, so omitting it crashed the gallery the moment an album was
    // created. An event with no attendees is [], not undefined.
    attendees: event.attendees ?? [],
  };
}

export async function createEvent(req: Request, res: Response) {
  const { name, date, attendeeIds, program } = req.body as {
    name?: string;
    date?: string;
    attendeeIds?: unknown;
    program?: unknown;
  };

  if (!name || !date) {
    return res.status(400).json({ message: "name and date are required" });
  }
  const isoDate = typeof date === "string" ? normalizeIsoDate(date) : null;
  if (!isoDate) {
    return res.status(400).json({ message: "date must be an ISO date (YYYY-MM-DD)" });
  }
  // Optional: apps installed before programs existed never send it, and their
  // albums fall back to "both" so they still show everywhere.
  if (program !== undefined && !isProgram(program)) {
    return res.status(400).json({ message: "program must be nursery, courses or both" });
  }
  if (attendeeIds !== undefined && !Array.isArray(attendeeIds)) {
    return res.status(400).json({ message: "attendeeIds must be an array of student ids" });
  }

  const requestedIds = (attendeeIds ?? []).filter((id): id is string => typeof id === "string");
  // Only ids that resolve to real students — a bad id must not silently create
  // an event whose attendee list doesn't match what the admin picked.
  const students = await StudentModel.listByIds(requestedIds);
  if (students.length !== requestedIds.length) {
    return res.status(400).json({ message: "One or more attendeeIds are not valid students" });
  }

  const event = await EventModel.create({
    name,
    date: isoDate,
    attendeeIds: students.map((student) => student.id),
    createdBy: req.userId!,
    ...(program !== undefined ? { program } : {}),
  });

  // Deliberately silent. An event is created empty and the admin then uploads
  // into it, so announcing here told families about an album with no photos in
  // it. Families are told once, from publishEvent, when the admin is finished.

  res.status(201).json({
    event: { ...serializeEvent(event), photoCount: 0, previewUrls: [], attendees: event.attendees ?? [] },
  });
}

export async function listEvents(req: Request, res: Response) {
  const { limit, offset } = pagination(req);
  const events = await EventModel.listWithPhotoCounts(limit, offset);
  res.json({
    events: await Promise.all(
      events.map(async (event) => ({
        ...serializeEvent(event),
        photoCount: event.photoCount,
        // Signed thumbnails so the admin list can show real previews rather
        // than a wall of text.
        previewUrls: await Promise.all(
          event.previewPhotos.map((photo) =>
            photo.externalUrl
              ? Promise.resolve(photo.externalUrl)
              : getSignedGetUrl(photo.thumbKey ?? photo.mediumKey ?? photo.key!)
          )
        ),
      }))
    ),
  });
}

export async function updateEventCaption(req: Request, res: Response) {
  const { caption } = req.body as { caption?: unknown };

  if (caption !== null && typeof caption !== "string") {
    return res.status(400).json({ message: "caption must be a string or null" });
  }
  // Empty/whitespace-only clears the caption rather than storing a blank one.
  const trimmed = typeof caption === "string" ? caption.trim() : null;
  if (trimmed && trimmed.length > 300) {
    return res.status(400).json({ message: "caption must be 300 characters or fewer" });
  }

  const event = await EventModel.updateCaption(param(req, "eventId"), trimmed || null);
  if (!event) {
    return res.status(404).json({ message: "Event not found" });
  }
  res.json({ event: serializeEvent(event) });
}

/** Admin: rename an album, change its date or move it to another program. */
export async function updateEvent(req: Request, res: Response) {
  const { name, date, program } = req.body as { name?: unknown; date?: unknown; program?: unknown };

  if (name !== undefined && (typeof name !== "string" || !name.trim())) {
    return res.status(400).json({ message: "name must be a non-empty string" });
  }
  if (name !== undefined && typeof name === "string" && name.trim().length > 100) {
    return res.status(400).json({ message: "name must be 100 characters or fewer" });
  }
  // Same shape the app sends on create, and what the date index sorts on.
  const isoDate = typeof date === "string" ? normalizeIsoDate(date) : null;
  if (date !== undefined && !isoDate) {
    return res.status(400).json({ message: "date must be an ISO date (YYYY-MM-DD)" });
  }
  if (program !== undefined && !isProgram(program)) {
    return res.status(400).json({ message: "program must be nursery, courses or both" });
  }
  if (name === undefined && date === undefined && program === undefined) {
    return res.status(400).json({ message: "nothing to update" });
  }

  const event = await EventModel.updateDetails(param(req, "eventId"), {
    ...(typeof name === "string" ? { name: name.trim() } : {}),
    ...(isoDate ? { date: isoDate } : {}),
    ...(program !== undefined ? { program } : {}),
  });
  if (!event) {
    return res.status(404).json({ message: "Event not found" });
  }
  res.json({ event: serializeEvent(event) });
}

export async function updateEventAttendees(req: Request, res: Response) {
  const { attendeeIds } = req.body as { attendeeIds?: unknown };
  if (!Array.isArray(attendeeIds)) {
    return res.status(400).json({ message: "attendeeIds must be an array of student ids" });
  }

  const requestedIds = attendeeIds.filter((id): id is string => typeof id === "string");
  const students = await StudentModel.listByIds(requestedIds);
  if (students.length !== requestedIds.length) {
    return res.status(400).json({ message: "One or more attendeeIds are not valid students" });
  }

  const before = await EventModel.findById(param(req, "eventId"));
  if (!before) {
    return res.status(404).json({ message: "Event not found" });
  }
  const event = await EventModel.setAttendees(before.id, requestedIds);
  if (!event) {
    return res.status(404).json({ message: "Event not found" });
  }

  const previous = new Set(before.attendees.map((student) => student.id));
  const next = new Set(requestedIds);
  await PhotoTagModel.syncAlbumChildren(
    event.id,
    requestedIds.filter((id) => !previous.has(id)),
    [...previous].filter((id) => !next.has(id)),
  );
  res.json({ event: serializeEvent(event) });
}

export async function deleteEvent(req: Request, res: Response) {
  const removed = await EventModel.remove(param(req, "eventId"));
  if (!removed) {
    return res.status(404).json({ message: "Event not found" });
  }
  res.json({ message: "Event deleted" });
}

export async function getNextEvent(_req: Request, res: Response) {
  const event = await EventModel.findNext();
  if (!event) {
    return res.json({ event: null });
  }
  res.json({ event: { id: event.id, name: event.name, date: event.date } });
}

export async function uploadPhotos(req: Request, res: Response) {
  const event = await EventModel.findById(param(req, "eventId"));
  if (!event) {
    return res.status(404).json({ message: "Event not found" });
  }

  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) {
    return res.status(400).json({ message: "At least one photo file is required" });
  }

  // Sequential, not Promise.all — each file is resized (sharp) and pushed to
  // R2 in memory; running 20 uploads concurrently could spike memory badly.
  const photos = [];
  for (const file of files) {
    const { key, thumbKey, mediumKey } = await processAndUploadImage(
      event.id,
      file.buffer,
      file.mimetype
    );
    const photo = await PhotoModel.create({
      eventId: event.id,
      filename: file.originalname,
      key,
      thumbKey,
      mediumKey,
      uploadedBy: req.userId!,
    });
    await Promise.all(
      event.attendees.map((student) => PhotoTagModel.create(photo.id, student.id))
    );
    photos.push(await serializePhoto(photo.id));
  }

  // Deliberately silent. The client uploads one photo per request, so
  // notifying here sent a parent one notification per photo — twenty for a
  // twenty-photo album. publishEvent tells them once, when the admin is done.

  res.status(201).json({ photos });
}

/**
 * Fans an album out to the families of a set of children.
 *
 * One notification per child rather than per photo, and only to guardians of
 * children who are actually in the album — telling every parent about photos
 * their child is not in is noise, and it hints at which children were there.
 */
async function notifyGuardiansOfStudents(
  students: { id: string; name: string }[],
  event: { id: string; name: string },
  copy: typeof albumPublished
) {
  for (const student of students) {
    const guardians = await StudentModel.listGuardians(student.id);
    if (guardians.length === 0) continue;

    await NotificationModel.createForUsers(
      guardians.map((guardian) => guardian.id),
      { type: "photo", childName: student.name, eventId: event.id }
    );
    await sendPushToUsers(guardians, (locale) => ({
      ...copy(event.name, locale),
      data: { type: "event", eventId: event.id },
    }));
  }
}

/**
 * Tells families about a finished album — the first time, and again whenever
 * more photos are added to one they already know about.
 *
 * Publishing is its own step because neither of the moments before it means
 * "this is ready to look at": the event is created empty, and photos arrive
 * one request at a time. The admin decides when it is finished, and the app
 * calls this every time the review sheet closes.
 *
 * notifiedAt is therefore a watermark, not a one-time latch. A second round
 * goes only to the families of children tagged in photos added *since* that
 * mark: closing an unchanged album notifies nobody, while adding five photos
 * of one child next month reaches that child's parents and no one else.
 */
export async function publishEvent(req: Request, res: Response) {
  const event = await EventModel.findById(param(req, "eventId"));
  if (!event) {
    return res.status(404).json({ message: "Event not found" });
  }

  if (event.notifiedAt) {
    const since = event.notifiedAt;
    // Children tagged since the last round — in new photos, or added to the
    // album afterwards — not merely on the attendee list: an album can gain
    // photos of three children out of twenty, and the other seventeen
    // families have no reason to hear about it.
    const studentIds = await PhotoModel.studentIdsTaggedSince(event.id, since);
    if (studentIds.length === 0) {
      return res.json({ published: false, reason: "nothing-new" });
    }
    const students = await StudentModel.listByIds(studentIds);

    // Stamped before the fan-out so a Done tap that arrives while this one is
    // still sending cannot pick the same photos up a second time.
    await EventModel.markNotified(event.id);
    await notifyGuardiansOfStudents(students, event, albumUpdated);

    return res.json({ published: true, updated: true });
  }

  const photoCount = await PhotoModel.countByEvent(event.id);
  if (photoCount === 0) {
    return res.status(400).json({ message: "Add photos before publishing the album" });
  }

  // The children actually in the photos: the list alone tags nothing that
  // was uploaded before it was set.
  const tagged = await StudentModel.listByIds(await PhotoModel.studentIdsTaggedSince(event.id));
  await EventModel.markNotified(event.id);
  await notifyGuardiansOfStudents(tagged, event, albumPublished);
  res.json({ published: true });
}

export async function listEventPhotos(req: Request, res: Response) {
  const event = await EventModel.findById(param(req, "eventId"));
  if (!event) {
    return res.status(404).json({ message: "Event not found" });
  }

  const { limit, offset } = albumPagination(req);
  const rawPhotos = await PhotoModel.listByEvent(event.id, limit, offset, mediaFilter(req));
  const tags = await PhotoTagModel.listByPhotoIds(rawPhotos.map((photo) => photo.id));
  const photos = await Promise.all(
    rawPhotos.map((photo) =>
      serializePhotoWithTags(
        photo,
        tags.filter((tag) => tag.photoId === photo.id)
      )
    )
  );
  res.json({ event: serializeEvent(event), photos });
}

export async function deletePhoto(req: Request, res: Response) {
  const photo = await PhotoModel.findById(param(req, "photoId"));
  const removed = photo ? await PhotoModel.remove(photo.id) : false;
  if (!photo || !removed) {
    return res.status(404).json({ message: "Photo not found" });
  }
  // The files too — a deleted video would otherwise sit in the bucket for good.
  try {
    await deleteObjects([photo.key, photo.thumbKey, photo.mediumKey]);
  } catch (error) {
    console.error("[gallery] deleting files failed:", error);
  }
  res.json({ message: "Photo deleted" });
}

export async function addTag(req: Request, res: Response) {
  const photo = await PhotoModel.findById(param(req, "photoId"));
  if (!photo) {
    return res.status(404).json({ message: "Photo not found" });
  }

  const { studentId } = req.body as { studentId?: string };
  if (!studentId || typeof studentId !== "string") {
    return res.status(400).json({ message: "studentId is required" });
  }

  const student = await StudentModel.findById(studentId);
  if (!student) {
    return res.status(404).json({ message: "Student not found" });
  }

  const tag = await PhotoTagModel.create(photo.id, student.id);

  // Deliberately silent. Tagging is a correction an admin makes photo by photo
  // while tidying an album, so notifying here sent a parent one push per
  // photo — twenty tags meant twenty notifications about the same album.
  // Families are told about photos when an album is created or added to
  // (see uploadPhotos), which is the moment that actually means something.

  res.status(201).json({ photo: await serializePhoto(photo.id), tag });
}

export async function removeTag(req: Request, res: Response) {
  const photo = await PhotoModel.findById(param(req, "photoId"));
  if (!photo) {
    return res.status(404).json({ message: "Photo not found" });
  }

  const tag = await PhotoTagModel.findById(param(req, "tagId"));
  if (!tag || tag.photoId !== photo.id) {
    return res.status(404).json({ message: "Tag not found on this photo" });
  }

  await PhotoTagModel.remove(tag.id);
  res.json({ photo: await serializePhoto(photo.id) });
}

/** A short message the academy pins above every album in the gallery. */
export async function getGalleryQuote(_req: Request, res: Response) {
  res.json({ quote: await SettingModel.get(SETTING_KEYS.galleryQuote) });
}

export async function setGalleryQuote(req: Request, res: Response) {
  const { quote } = req.body as { quote?: unknown };
  if (quote !== null && typeof quote !== "string") {
    return res.status(400).json({ message: "quote must be a string or null" });
  }
  if (typeof quote === "string" && quote.trim().length > 280) {
    return res.status(400).json({ message: "quote must be 280 characters or fewer" });
  }
  res.json({ quote: await SettingModel.set(SETTING_KEYS.galleryQuote, quote ?? null) });
}

export async function myGallery(req: Request, res: Response) {
  const studentIds = await StudentModel.visibleStudentIds(req.userId!);
  if (studentIds.length === 0) {
    return res.json({ groups: [] });
  }

  const { limit } = pagination(req);
  // One indexed query for every visible photo, then grouped in memory —
  // previously this walked every event and pulled up to 1000 photos each.
  const photos = await PhotoModel.listForStudents(studentIds, Math.min(limit * 4, 200));

  const groups = new Map<
    string,
    { event: ReturnType<typeof serializeEvent>; photos: unknown[]; videos?: unknown[] }
  >();
  for (const photo of photos) {
    const existing = groups.get(photo.eventId);
    const serialized = await serializePhotoWithTags(photo, photo.tags);
    if (existing) {
      existing.photos.push(serialized);
    } else {
      groups.set(photo.eventId, { event: serializeEvent(photo.event), photos: [serialized] });
    }
  }

  // Video-only albums have no still to build a group from: list them with an
  // empty photo strip so they still open.
  // Newer apps (media=all) also get the videos themselves, in a separate
  // `videos` list so apps that only know stills never see a video as a photo.
  const withVideos = mediaFilter(req) === "all";
  const videos = await PhotoModel.videosForStudents(studentIds, Math.min(limit * 4, 200));
  for (const video of videos) {
    let group = groups.get(video.eventId);
    if (!group) {
      group = { event: serializeEvent(video.event), photos: [] };
      groups.set(video.eventId, group);
    }
    if (withVideos) {
      (group.videos ??= []).push(await serializePhotoWithTags(video, video.tags));
    }
  }

  const sorted = [...groups.values()].sort((a, b) => (a.event.date < b.event.date ? 1 : -1));
  res.json({ groups: sorted });
}

export async function myEventGallery(req: Request, res: Response) {
  const studentIds = await StudentModel.visibleStudentIds(req.userId!);

  const event = await EventModel.findById(param(req, "eventId"));
  if (!event) {
    return res.status(404).json({ message: "Event not found" });
  }
  const media = mediaFilter(req);
  if (studentIds.length === 0) {
    return res.json({
      event: serializeEvent(event),
      photos: [],
      ...(media === "all" ? { counts: { all: 0, photo: 0, video: 0 } } : {}),
    });
  }

  const { limit, offset } = albumPagination(req);
  // Same visibility for both kinds: only items tagged with this parent's children.
  const [rawPhotos, counts] = await Promise.all([
    PhotoModel.listForStudentsInEvent(event.id, studentIds, limit, offset, media),
    media === "all" ? PhotoModel.countForStudentsInEvent(event.id, studentIds) : null,
  ]);
  const photos = await Promise.all(
    rawPhotos.map((photo) => serializePhotoWithTags(photo, photo.tags))
  );

  res.json({ event: serializeEvent(event), photos, ...(counts ? { counts } : {}) });
}

// ── Videos ──────────────────────────────────────────────────────────────────
// A video goes from the admin's phone straight into R2 through signed links:
// the API holds uploads in memory with a 15 MB cap, far too small for video.
// 1. presign: checks type, size and length, returns a PUT link for the video
//    and one for its poster (made on the phone).
// 2. register: confirms both files arrived, then records the video like a
//    photo — tagged with the album's children, so the same parents see it.

const VIDEO_TYPES: Record<string, string> = { "video/mp4": "mp4", "video/quicktime": "mov" };
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 100;
const MAX_POSTER_BYTES = 5 * 1024 * 1024;

type VideoInput = { mimeType?: unknown; sizeBytes?: unknown; durationSec?: unknown; posterBytes?: unknown };

/** An error code the app translates, or null when the video is acceptable. */
function videoProblem(body: VideoInput): string | null {
  if (typeof body.mimeType !== "string" || !VIDEO_TYPES[body.mimeType]) return "video_type";
  const size = Number(body.sizeBytes);
  if (!Number.isFinite(size) || size <= 0 || size > MAX_VIDEO_BYTES) return "video_too_big";
  const seconds = Number(body.durationSec);
  // A second of slack: the picker reports 100.4s as 100.
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_VIDEO_SECONDS + 1) return "video_too_long";
  return null;
}

export async function presignVideo(req: Request, res: Response) {
  const event = await EventModel.findById(param(req, "eventId"));
  if (!event) return res.status(404).json({ message: "Event not found" });

  const body = (req.body ?? {}) as VideoInput;
  const problem = videoProblem(body);
  if (problem) return res.status(400).json({ code: problem, maxMb: MAX_VIDEO_BYTES / 1024 / 1024, maxSeconds: MAX_VIDEO_SECONDS });
  const posterBytes = Number(body.posterBytes);
  if (!Number.isFinite(posterBytes) || posterBytes <= 0 || posterBytes > MAX_POSTER_BYTES) {
    return res.status(400).json({ code: "poster_invalid" });
  }

  const base = `events/${event.id}/${randomUUID()}`;
  const videoKey = `${base}-video.${VIDEO_TYPES[body.mimeType as string]}`;
  const posterKey = `${base}-poster.jpg`;
  res.json({
    videoKey,
    posterKey,
    videoPutUrl: await getSignedPutUrl(videoKey, body.mimeType as string, Number(body.sizeBytes)),
    posterPutUrl: await getSignedPutUrl(posterKey, "image/jpeg", posterBytes),
  });
}

export async function registerVideo(req: Request, res: Response) {
  const event = await EventModel.findById(param(req, "eventId"));
  if (!event) return res.status(404).json({ message: "Event not found" });

  const body = (req.body ?? {}) as VideoInput & { videoKey?: unknown; posterKey?: unknown; filename?: unknown };
  const problem = videoProblem(body);
  if (problem) return res.status(400).json({ code: problem });

  // Only keys this album's presign could have produced.
  const prefix = `events/${event.id}/`;
  const videoKey = typeof body.videoKey === "string" ? body.videoKey : "";
  const posterKey = typeof body.posterKey === "string" ? body.posterKey : "";
  if (!videoKey.startsWith(prefix) || !posterKey.startsWith(prefix) || videoKey.includes("..")) {
    return res.status(400).json({ code: "video_keys" });
  }

  const [videoSize, posterSize] = await Promise.all([objectSize(videoKey), objectSize(posterKey)]);
  if (videoSize === null || posterSize === null) return res.status(400).json({ code: "video_not_uploaded" });

  const video = await PhotoModel.createVideo({
    eventId: event.id,
    filename: typeof body.filename === "string" ? body.filename.slice(0, 200) : "video",
    uploadedBy: req.userId!,
    videoKey,
    posterKey,
    durationSec: Math.round(Number(body.durationSec)),
    mimeType: body.mimeType as string,
    sizeBytes: videoSize,
  });
  // Tagged like an uploaded photo: everyone on the album's children list.
  await Promise.all(event.attendees.map((student) => PhotoTagModel.create(video.id, student.id)));

  res.status(201).json({ photo: await serializePhoto(video.id) });
}
