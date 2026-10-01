import { createHash } from "node:crypto";

/** Hash untrusted bytes incrementally; never retain a whole video or session. */
export async function digestStream(
  stream: AsyncIterable<Uint8Array>,
  limit: number,
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;

  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) {
      throw new Error("Invalid binary stream chunk");
    }

    bytes += chunk.byteLength;

    if (bytes > limit) {
      throw new Error("Binary stream exceeds size bound");
    }

    hash.update(chunk);
  }

  return { bytes, sha256: hash.digest("hex") };
}
