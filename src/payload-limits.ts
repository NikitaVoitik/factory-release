// Operating bounds, not provider limits. Keep every producer and consumer on
// the same contract; JSON transport needs room for escaping and metadata.
export const CONVERSATION_TEXT_BYTES = 1024 * 1024;

export const CONVERSATION_BODY_BYTES = 8 * 1024 * 1024;

export const SESSION_SNAPSHOT_BYTES = 256 * 1024 * 1024;

export const CLOUD_COMMAND_BYTES = 16 * 1024 * 1024;

// Images attached to one Cloud turn travel inline as data URLs; Codex resizes
// and stores them server-side.
export const CLOUD_TURN_IMAGE_COUNT = 8;

export const CLOUD_TURN_IMAGE_BYTES = 10 * 1024 * 1024;

export const CLOUD_TURN_IMAGES_BYTES = 20 * 1024 * 1024;

// QA conversation images travel base64 inside the worker's work payload, which
// is read under CONVERSATION_BODY_BYTES together with the message.
export const QA_TURN_IMAGES_BYTES = 4 * 1024 * 1024;
