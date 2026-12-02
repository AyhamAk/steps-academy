import { randomUUID } from "crypto";
import decodeHeic from "heic-decode";
import sharp from "sharp";

import { uploadObject } from "./r2";

export type UploadedImageKeys = {
  key: string;
  thumbKey: string;
  mediumKey: string;
};

/** HEIC/HEIF files carry their brand at bytes 8-12 of the ftyp box. */
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"]);

function isHeic(buffer: Buffer): boolean {
  if (buffer.length < 12 || buffer.toString("latin1", 4, 8) !== "ftyp") return false;
  return HEIC_BRANDS.has(buffer.toString("latin1", 8, 12));
}

/**
 * iPhone photos arrive as HEIC, which the prebuilt sharp cannot read: it has
 * no HEVC decoder, and its libheif rejects iPhone's tiled layout (48 tiles,
 * past a limit of 16) before even trying. heic-decode carries its own
 * libheif + HEVC decoder, so decode there and continue as a plain JPEG —
 * which is also what Android parents can actually open.
 */
async function heicToJpeg(buffer: Buffer): Promise<Buffer> {
  const { width, height, data } = await decodeHeic({ buffer });
  return sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
    raw: { width, height, channels: 4 },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/**
 * Generates a thumbnail (~200px) and medium (~800px) version alongside the
 * original, uploads all three to R2, and returns their object keys. Phones
 * routinely produce 5-8MB photos — nothing should ever serve those directly
 * to a gallery grid or notification thumbnail.
 */
export async function processAndUploadImage(
  eventId: string,
  input: Buffer,
  inputMimeType: string
): Promise<UploadedImageKeys> {
  const heic = isHeic(input);
  const buffer = heic ? await heicToJpeg(input) : input;
  const originalMimeType = heic ? "image/jpeg" : inputMimeType;

  const id = randomUUID();
  const base = `events/${eventId}/${id}`;
  const originalExt = originalMimeType === "image/png" ? ".png" : ".jpg";

  const [thumbBuffer, mediumBuffer] = await Promise.all([
    sharp(buffer).rotate().resize(200, 200, { fit: "cover" }).jpeg({ quality: 70 }).toBuffer(),
    sharp(buffer)
      .rotate()
      .resize(800, 800, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toBuffer(),
  ]);

  const key = `${base}-original${originalExt}`;
  const thumbKey = `${base}-thumb.jpg`;
  const mediumKey = `${base}-medium.jpg`;

  await Promise.all([
    uploadObject(key, buffer, originalMimeType),
    uploadObject(thumbKey, thumbBuffer, "image/jpeg"),
    uploadObject(mediumKey, mediumBuffer, "image/jpeg"),
  ]);

  return { key, thumbKey, mediumKey };
}
