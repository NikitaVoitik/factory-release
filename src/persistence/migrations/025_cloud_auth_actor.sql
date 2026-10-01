-- A non-secret account/user fingerprint pins native CLI observations to the
-- accepted actor. Existing receipts stay unpinned and require operator recovery.
ALTER TABLE codex_cloud_attempts ADD COLUMN auth_actor TEXT;
