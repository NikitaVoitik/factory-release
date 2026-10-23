import * as v from "valibot";
import { QA_WORKER_PROCESS_INPUT_SCHEMA } from "../dispatcher/local-qa-process-launcher.ts";
import { imageMimeType } from "../image-types.ts";
import {
  CLOUD_TURN_IMAGE_COUNT,
  CONVERSATION_TEXT_BYTES,
  QA_TURN_IMAGES_BYTES,
  SESSION_SNAPSHOT_BYTES,
} from "../payload-limits.ts";

const UUID = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu),
);

const TEXT = v.pipe(v.string(), v.nonEmpty());

export const QA_SESSION_SNAPSHOT_SCHEMA = v.strictObject({
  key: TEXT,
  relativePath: TEXT,
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  bytes: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(SESSION_SNAPSHOT_BYTES)),
});

// Conversation images, already type-checked by the coordinator and checked
// again here after decoding. Names are display-only.
const QA_TURN_IMAGES = v.pipe(
  v.array(
    v.strictObject({
      name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      data: v.pipe(v.string(), v.regex(/^[A-Za-z0-9+/]+={0,2}$/u)),
    }),
  ),
  v.maxLength(CLOUD_TURN_IMAGE_COUNT),
  v.check((images) => {
    let total = 0;

    for (const image of images) {
      const bytes = Buffer.from(image.data, "base64");
      total += bytes.length;

      if (!imageMimeType(bytes) || total > QA_TURN_IMAGES_BYTES) {
        return false;
      }
    }

    return true;
  }, "QA conversation images must be supported images within the per-turn bound"),
);

const SESSION = {
  leaseId: UUID,
  conversationId: UUID,
  configSnapshot: TEXT,
  threadId: v.nullable(UUID),
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  snapshot: v.nullable(QA_SESSION_SNAPSHOT_SCHEMA),
  bucket: TEXT,
  region: TEXT,
};

/** Both interfaces carry the same saved session; their completion contracts differ. */
export const QA_SESSION_WORK_SCHEMA = v.pipe(
  v.variant("kind", [
    v.strictObject({
      ...SESSION,
      kind: v.literal("conversation"),
      message: v.pipe(
        TEXT,
        v.check((value) => Buffer.byteLength(value) <= CONVERSATION_TEXT_BYTES),
      ),
      images: v.optional(QA_TURN_IMAGES),
    }),
    v.strictObject({
      ...SESSION,
      kind: v.literal("structured-qa"),
      // Host paths are derived by the worker, never accepted from transport.
      input: v.strictObject(v.omit(QA_WORKER_PROCESS_INPUT_SCHEMA, ["artifactDirectory"]).entries),
    }),
  ]),
  v.check((work) =>
    work.version === 0
      ? work.threadId === null && work.snapshot === null
      : work.threadId !== null && work.snapshot !== null,
  ),
);

export type QaSessionWork = v.InferOutput<typeof QA_SESSION_WORK_SCHEMA>;

export const QA_SESSION_RESULT_SCHEMA = v.strictObject({
  threadId: UUID,
  snapshot: QA_SESSION_SNAPSHOT_SCHEMA,
  reply: v.pipe(
    TEXT,
    v.check((value) => Buffer.byteLength(value) <= CONVERSATION_TEXT_BYTES),
  ),
});

export type QaSessionResult = v.InferOutput<typeof QA_SESSION_RESULT_SCHEMA>;
