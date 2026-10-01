// Operating bounds, not provider limits. Keep every producer and consumer on
// the same contract; JSON transport needs room for escaping and metadata.
export const CONVERSATION_TEXT_BYTES = 1024 * 1024;

export const CONVERSATION_BODY_BYTES = 8 * 1024 * 1024;

export const SESSION_SNAPSHOT_BYTES = 256 * 1024 * 1024;

export const CLOUD_COMMAND_BYTES = 16 * 1024 * 1024;
