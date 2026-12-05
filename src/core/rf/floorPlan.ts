import { createHash } from "node:crypto";

export const maxFloorPlanBytes = 8 * 1024 * 1024;
const maxSide = 4_096;
const maxPixels = 12_000_000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const pngHeaderType = Buffer.from("IHDR", "ascii");

export type FloorPlanImage = {
  digest: string;
  width: number;
  height: number;
  mediaType: "image/png";
};

/**
 * Checks PNG size before the host decodes the image. The host must reject an
 * image if decoding fails or the decoded dimensions disagree with the header.
 */
export function inspectFloorPlan(bytes: Uint8Array): FloorPlanImage {
  if (bytes.length > maxFloorPlanBytes) throw new Error("Floor plan exceeds 8 MiB");
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 33));
  if (header.length < 33 || !header.subarray(0, 8).equals(pngSignature)
      || header.readUInt32BE(8) !== 13 || !header.subarray(12, 16).equals(pngHeaderType)) {
    throw new Error("Select a PNG floor plan");
  }
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  if (width === 0 || height === 0 || width > maxSide || height > maxSide || width * height > maxPixels) {
    throw new Error("Floor plan dimensions exceed the supported size");
  }
  return { digest: createHash("sha256").update(bytes).digest("hex"), width, height, mediaType: "image/png" };
}
