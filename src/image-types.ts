// Image types that Codex accepts as turn input, identified by their bytes and
// never by a file name or a sender's claimed MIME type.
const SIGNATURES = [
  {
    mime: "image/png",
    matches: (bytes: Buffer) =>
      bytes.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1")),
  },
  {
    mime: "image/jpeg",
    matches: (bytes: Buffer) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  },
  {
    mime: "image/gif",
    matches: (bytes: Buffer) => ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6)),
  },
  {
    mime: "image/webp",
    matches: (bytes: Buffer) =>
      bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP",
  },
] as const;

export type ImageMimeType = (typeof SIGNATURES)[number]["mime"];

export const IMAGE_MIME_TYPES: readonly string[] = SIGNATURES.map((signature) => signature.mime);

export function imageMimeType(bytes: Buffer): ImageMimeType | undefined {
  return SIGNATURES.find((signature) => signature.matches(bytes))?.mime;
}
