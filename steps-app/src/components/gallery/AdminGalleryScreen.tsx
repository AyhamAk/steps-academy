import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as ImagePicker from "expo-image-picker";
import * as VideoThumbnails from "expo-video-thumbnails";
import { useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Image,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import { KeyboardAwareScrollView } from "../KeyboardAwareScrollView";
import { Colors } from "../../constants/Colors";
import { Fonts } from "../../constants/Fonts";
import { Type } from "../../constants/Typography";
import { useTranslation } from "../../i18n/useTranslation";
import {
  deletePhoto,
  GalleryEvent,
  getGalleryQuote,
  listEventPhotosAdmin,
  listEvents,
  Photo,
  publishEvent,
  setGalleryQuote,
  MAX_VIDEO_MB,
  MAX_VIDEO_SECONDS,
  uploadEventPhoto,
  uploadEventVideo,
  VideoUploadError,
} from "../../services/galleryApi";
import { listStudents } from "../../services/studentsApi";
import { formatIsoDate } from "../../utils/date";
import { ScreenFadeIn } from "../ui/ScreenFadeIn";
import { SkeletonEventList } from "../ui/Skeleton";
import { StepsButton } from "../ui/StepsButton";
import { StepsCard } from "../ui/StepsCard";
import { StepsHeader } from "../ui/StepsHeader";
import { Touchable } from "../ui/Touchable";
import { Ionicons } from "@expo/vector-icons";

import { EmptyState } from "./EmptyState";
import { EventEditModal } from "./EventEditModal";
import { EventPickerModal } from "./EventPickerModal";
import { ProgramBadges } from "./ProgramPicker";
import { ReviewGridModal } from "./ReviewGridModal";
import { TagEditorModal } from "./TagEditorModal";
import { UploadItem } from "./UploadProgressList";

const EVENT_BORDER_COLORS = [Colors.sage, Colors.coral, Colors.blue, Colors.gold];

export function AdminGalleryScreen() {
  const { t, isRTL, rtlText } = useTranslation();
  const queryClient = useQueryClient();
  const [isPickerVisible, setIsPickerVisible] = useState(false);
  const [quoteDraft, setQuoteDraft] = useState<string | null>(null);

  const [reviewEvent, setReviewEvent] = useState<GalleryEvent | null>(null);
  const [reviewPhotos, setReviewPhotos] = useState<Photo[]>([]);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [tagEditorPhoto, setTagEditorPhoto] = useState<Photo | null>(null);
  const [editingEvent, setEditingEvent] = useState<GalleryEvent | null>(null);

  const {
    data,
    isError,
    refetch: reload,
  } = useQuery({
    queryKey: ["gallery", "admin"],
    queryFn: async () => {
      // limit 100 is the API cap — the tag/attendee pickers filter client-side
      // from this set, and both have their own search fields.
      const [eventList, studentPage] = await Promise.all([
        listEvents(),
        listStudents({ limit: 100 }),
      ]);
      return { events: eventList, students: studentPage.students };
    },
  });
  const { data: savedQuote } = useQuery({
    queryKey: ["gallery", "quote"],
    queryFn: getGalleryQuote,
  });
  const saveQuote = useMutation({
    mutationFn: (quote: string | null) => setGalleryQuote(quote),
    onSuccess: (quote) => {
      queryClient.setQueryData(["gallery", "quote"], quote);
      setQuoteDraft(null);
    },
  });
  // Null draft means "not editing" — fall back to whatever is saved.
  const quoteValue = quoteDraft ?? savedQuote ?? "";
  const isQuoteDirty = quoteDraft !== null && quoteDraft.trim() !== (savedQuote ?? "").trim();

  const events = data?.events ?? [];
  const students = data?.students ?? [];

  // Opens the review screen for an event. `skipFetch` is used for a just-created
  // event, which can't have any photos yet — avoids a pointless network round trip.
  const openEventForReview = async (event: GalleryEvent, skipFetch = false) => {
    setReviewEvent(event);
    if (skipFetch) {
      setReviewPhotos([]);
      return;
    }
    try {
      const { photos } = await listEventPhotosAdmin(event.id);
      setReviewPhotos(photos);
    } catch {
      Alert.alert(t.gallery.couldntOpenEvent, t.common.tryAgain, [{ text: t.common.ok }]);
      setReviewEvent(null);
    }
  };

  const handleEventSelected = (event: GalleryEvent) => {
    setIsPickerVisible(false);
    openEventForReview(event);
  };

  const handleEventCreated = (event: GalleryEvent) => {
    queryClient.setQueryData(["gallery", "admin"], (old: typeof data) =>
      old ? { ...old, events: [event, ...old.events] } : old
    );
    setIsPickerVisible(false);
    openEventForReview(event, true);
  };

  const closeReview = () => {
    // Done is what tells families the album exists. Creating the event and
    // uploading into it are both mid-edit states — announcing at either point
    // meant a notification about an empty album, then one per photo.
    //
    // Fire-and-forget: the admin should not wait on a fan-out, and the server
    // ignores a second publish, so a reopened album cannot notify twice.
    const eventId = reviewEvent?.id;
    if (eventId && reviewPhotos.length > 0) {
      publishEvent(eventId).catch(() => {});
    }

    setReviewEvent(null);
    setReviewPhotos([]);
    setUploads([]);
    // Refresh every gallery view (admin list, parent feed, event detail) so
    // newly uploaded/tagged photos show up without a manual pull-to-refresh.
    queryClient.invalidateQueries({ queryKey: ["gallery"] });
  };

  // Keeps the open review modal and the event list in sync without a refetch —
  // the parent-facing feed picks it up from the invalidate on close.
  const handleCaptionSaved = (caption: string | null) => {
    setReviewEvent((prev) => (prev ? { ...prev, caption } : prev));
    queryClient.setQueryData(["gallery", "admin"], (old: typeof data) =>
      old
        ? {
            ...old,
            events: old.events.map((e) =>
              e.id === reviewEvent?.id ? { ...e, caption } : e
            ),
          }
        : old
    );
  };

  // Drop it from the open grid immediately; the list query refetches behind it.
  const handleDeletePhoto = async (photo: Photo) => {
    setReviewPhotos((previous) => previous.filter((item) => item.id !== photo.id));
    try {
      await deletePhoto(photo.id);
      queryClient.invalidateQueries({ queryKey: ["gallery"] });
    } catch {
      Alert.alert(t.gallery.couldntDeletePhoto, t.common.tryAgain, [{ text: t.common.ok }]);
      const refreshed = await listEventPhotosAdmin(photo.eventId);
      setReviewPhotos(refreshed.photos);
    }
  };

  const handleTagsChanged = (updated: Photo) => {
    setReviewPhotos((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    setTagEditorPhoto(updated);
  };

  // Runs entirely while the (already fully open) review modal stays on screen —
  // launching the system picker right after *closing* a custom modal is an iOS/RN
  // race that can silently no-op, so this button only ever fires from a settled screen.
  const handleAddPhotos = async () => {
    if (!reviewEvent) return;

    // No permission request here on purpose: launchImageLibraryAsync goes through the
    // system picker (Android photo picker / iOS PHPicker), which hands back only the
    // chosen files and needs no media-read permission. Asking would force us to declare
    // READ_MEDIA_IMAGES, which Google Play rejects for apps that a picker can serve.
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
      // Explicit: the implicit "unlimited" resolves to a small device-specific cap on some Androids.
      selectionLimit: 100,
      quality: 0.8,
      videoMaxDuration: MAX_VIDEO_SECONDS,
      // No re-encode here: iOS would transcode every selected video before the
      // picker returns, which hangs the screen when several are chosen.
      videoExportPreset: ImagePicker.VideoExportPreset.Passthrough,
    });
    if (result.canceled || result.assets.length === 0) return;

    const assets = result.assets;
    const isVideoAsset = (asset: ImagePicker.ImagePickerAsset) => asset.type === "video";
    setUploads(
      assets.map((asset) => ({ uri: asset.uri, progress: 0, status: "pending", isVideo: isVideoAsset(asset) }))
    );

    let uploadedCount = 0;
    const refused = new Set<VideoUploadError["code"]>();
    for (let i = 0; i < assets.length; i++) {
      setUploads((prev) => prev.map((u, idx) => (idx === i ? { ...u, status: "uploading" } : u)));
      const onProgress = (percent: number) =>
        setUploads((prev) => prev.map((u, idx) => (idx === i ? { ...u, progress: percent } : u)));
      try {
        let photo: Photo;
        if (isVideoAsset(assets[i])) {
          // The poster doubles as the upload tile, so the admin sees which video is going.
          const poster = await VideoThumbnails.getThumbnailAsync(assets[i].uri, { time: 1000, quality: 0.7 });
          setUploads((prev) => prev.map((u, idx) => (idx === i ? { ...u, previewUri: poster.uri } : u)));
          photo = await uploadEventVideo(reviewEvent.id, assets[i], onProgress, poster.uri);
        } else {
          photo = await uploadEventPhoto(reviewEvent.id, assets[i], onProgress);
        }
        uploadedCount += 1;
        setReviewPhotos((prev) => [photo, ...prev]);
        setUploads((prev) =>
          prev.map((u, idx) => (idx === i ? { ...u, status: "done", progress: 100 } : u))
        );
      } catch (error) {
        if (error instanceof VideoUploadError && error.code !== "upload_failed") refused.add(error.code);
        setUploads((prev) => prev.map((u, idx) => (idx === i ? { ...u, status: "error" } : u)));
      }
    }

    if (refused.size > 0) {
      Alert.alert(
        [...refused]
          .map((code) =>
            code === "video_too_big"
              ? t.gallery.videoTooBig(MAX_VIDEO_MB)
              : code === "video_too_long"
                ? t.gallery.videoTooLong(MAX_VIDEO_SECONDS)
                : t.gallery.videoType
          )
          .join("\n")
      );
    }

    setUploads([]);
    if (uploadedCount > 0) {
      queryClient.setQueryData(["gallery", "admin"], (old: typeof data) =>
        old
          ? {
              ...old,
              events: old.events.map((e) =>
                e.id === reviewEvent.id ? { ...e, photoCount: e.photoCount + uploadedCount } : e
              ),
            }
          : old
      );
    }
  };

  return (
    <KeyboardAwareScrollView contentContainerStyle={styles.content}>
      <ScreenFadeIn>
      <StepsHeader title={t.gallery.pageTitle} subtitle={t.gallery.adminSubtitle} />

      {/* One message pinned above every album parents see. */}
      <View style={styles.quoteBox}>
        <Text style={[styles.quoteLabel, rtlText]}>{t.gallery.quoteLabel}</Text>
        <TextInput
          value={quoteValue}
          onChangeText={setQuoteDraft}
          placeholder={t.gallery.quotePlaceholder}
          placeholderTextColor={Colors.textLight}
          style={[styles.quoteInput, rtlText]}
          multiline
          maxLength={280}
        />
        <View style={[styles.quoteFooter, isRTL && styles.rowReverse]}>
          <Text style={styles.quoteCount}>{quoteValue.length}/280</Text>
          {isQuoteDirty ? (
            <Touchable
              style={styles.quoteSave}
              onPress={() => saveQuote.mutate(quoteDraft?.trim() || null)}
              disabled={saveQuote.isPending}
            >
              {saveQuote.isPending ? (
                <ActivityIndicator color={Colors.white} />
              ) : (
                <Text style={styles.quoteSaveText}>{t.gallery.quoteSave}</Text>
              )}
            </Touchable>
          ) : null}
        </View>
      </View>

      <Text style={[styles.sectionTitle, rtlText]}>{t.gallery.eventsSectionTitle}</Text>

      {isError ? (
        <>
          <EmptyState
            emoji="⚠️"
            title={t.gallery.couldntLoadGalleryData}
            subtitle={t.gallery.pullToRefresh}
          />
          <StepsButton
            label={t.gallery.refresh}
            variant="outline"
            onPress={() => reload()}
            style={styles.refreshButton}
          />
        </>
      ) : !data ? (
        <SkeletonEventList />
      ) : events.length === 0 ? (
        <>
          <EmptyState title={t.gallery.noEventsYet} subtitle={t.gallery.noEventsSubtitle} />
          <StepsButton
            label={t.gallery.refresh}
            variant="outline"
            onPress={() => reload()}
            style={styles.refreshButton}
          />
        </>
      ) : (
        events.map((event, index) => (
          <StepsCard
            key={event.id}
            onPress={() => openEventForReview(event)}
            style={styles.eventCard}
            decorated={false}
          >
            <View
              style={[
                styles.eventAccentBar,
                isRTL ? styles.accentBarRTL : styles.accentBarLTR,
                { backgroundColor: EVENT_BORDER_COLORS[index % EVENT_BORDER_COLORS.length] },
              ]}
            />
            <View style={[styles.eventRow, isRTL && styles.rowReverse]}>
              <View style={styles.eventTextBlock}>
                <Text style={[styles.eventName, rtlText]}>{event.name}</Text>
                {event.photoCount === 0 ? (
                  <Text style={[styles.eventEmptyMeta, rtlText]}>{t.gallery.noPhotosYetCard}</Text>
                ) : (
                  <Text style={[styles.eventMeta, rtlText]}>
                    {t.gallery.eventMeta(
                      formatIsoDate(event.date, t),
                      event.photoCount,
                      (event.attendees ?? []).length
                    )}
                  </Text>
                )}
                <ProgramBadges program={event.program ?? "both"} />
              </View>
              <Touchable
                onPress={() => setEditingEvent(event)}
                style={styles.eventEditButton}
                accessibilityLabel={t.gallery.editAlbum}
              >
                <Ionicons name="create-outline" size={20} color={Colors.textLight} />
              </Touchable>
              <Text style={styles.eventChevron}>{isRTL ? "‹" : "›"}</Text>
            </View>
            {/* Preview strip so the admin can recognise an event at a glance
                instead of reading a list of names. */}
            {(event.previewUrls ?? []).length > 0 ? (
              <View style={[styles.previewRow, isRTL && styles.rowReverse]}>
                {(event.previewUrls ?? []).map((url) => (
                  <Image key={url} source={{ uri: url }} style={styles.previewThumb} />
                ))}
                {event.photoCount > (event.previewUrls ?? []).length ? (
                  <View style={[styles.previewThumb, styles.previewMore]}>
                    <Text style={styles.previewMoreText}>
                      +{event.photoCount - (event.previewUrls ?? []).length}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </StepsCard>
        ))
      )}

      <StepsButton
        label={t.gallery.uploadPhotos}
        onPress={() => setIsPickerVisible(true)}
        style={styles.uploadButton}
      />
      </ScreenFadeIn>

      <EventPickerModal
        visible={isPickerVisible}
        onClose={() => setIsPickerVisible(false)}
        events={events}
        students={students}
        onSelectExisting={handleEventSelected}
        onCreated={handleEventCreated}
      />

      {reviewEvent ? (
        <ReviewGridModal
          event={reviewEvent}
          photos={reviewPhotos}
          uploads={uploads}
          onAddPhotos={handleAddPhotos}
          onClose={closeReview}
          onOpenTag={setTagEditorPhoto}
          onCaptionSaved={handleCaptionSaved}
          onDeletePhoto={handleDeletePhoto}
        />
      ) : null}

      <EventEditModal
        event={editingEvent}
        students={students}
        onClose={() => setEditingEvent(null)}
        onSaved={() => queryClient.invalidateQueries({ queryKey: ["gallery"] })}
        onDeleted={(eventId) => {
          // The album may be the one open behind this sheet.
          if (reviewEvent?.id === eventId) setReviewEvent(null);
          queryClient.invalidateQueries({ queryKey: ["gallery"] });
        }}
      />

      <TagEditorModal
        photo={tagEditorPhoto}
        suggestions={students}
        onClose={() => setTagEditorPhoto(null)}
        onTagsChanged={handleTagsChanged}
      />
    </KeyboardAwareScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: 40,
  },
  uploadButton: {
    marginTop: 24,
  },
  sectionTitle: {
    ...Type.heading,
    color: Colors.textLight,
    marginTop: 28,
    marginBottom: 12,
  },
  eventCard: {
    marginBottom: 10,
    borderRadius: 16,
  },
  eventAccentBar: {
    position: "absolute",
    top: 0,
    bottom: 0,
    width: 6,
  },
  accentBarLTR: {
    left: 0,
    borderTopLeftRadius: 16,
    borderBottomLeftRadius: 16,
  },
  accentBarRTL: {
    right: 0,
    borderTopRightRadius: 16,
    borderBottomRightRadius: 16,
  },
  eventRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  rowReverse: {
    flexDirection: "row-reverse",
  },
  eventTextBlock: {
    flex: 1,
  },
  eventName: {
    ...Type.body,
    fontFamily: Fonts.bold,
    color: Colors.text,
  },
  eventMeta: {
    ...Type.caption,
    color: Colors.textLight,
    marginTop: 2,
  },
  eventEmptyMeta: {
    ...Type.caption,
    fontStyle: "italic",
    color: Colors.textLight,
    marginTop: 2,
  },
  eventEditButton: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  eventChevron: {
    fontSize: 22,
    color: Colors.textLight,
  },
  quoteBox: {
    backgroundColor: Colors.linen,
    borderRadius: 16,
    padding: 14,
    marginTop: 16,
  },
  quoteLabel: {
    fontFamily: Fonts.bold,
    fontSize: 12,
    color: Colors.gold,
    letterSpacing: 0.4,
    textTransform: "uppercase",
    marginBottom: 8,
  },
  quoteInput: {
    backgroundColor: Colors.background,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: Colors.border,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontFamily: Fonts.regular,
    fontSize: 14,
    color: Colors.bark,
    minHeight: 64,
    textAlignVertical: "top",
  },
  quoteFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 8,
    minHeight: 34,
  },
  quoteCount: { ...Type.caption, fontSize: 11, color: Colors.textLight },
  quoteSave: {
    backgroundColor: Colors.sage,
    borderRadius: 10,
    paddingHorizontal: 18,
    paddingVertical: 8,
  },
  quoteSaveText: { fontFamily: Fonts.bold, fontSize: 13, color: Colors.white },
  previewRow: {
    flexDirection: "row",
    gap: 6,
    marginTop: 12,
  },
  previewThumb: {
    width: 58,
    height: 58,
    borderRadius: 10,
    backgroundColor: Colors.background,
  },
  previewMore: {
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Colors.border,
  },
  previewMoreText: {
    fontFamily: Fonts.bold,
    fontSize: 13,
    color: Colors.textLight,
  },
  refreshButton: {
    marginTop: 16,
    alignSelf: "center",
  },
});
