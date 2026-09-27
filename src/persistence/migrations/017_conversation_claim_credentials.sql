ALTER TABLE conversation_sessions ADD COLUMN credential_digest TEXT
  CHECK (
    credential_digest IS NULL
    OR (
      status = 'running'
      AND length(credential_digest) = 64
      AND credential_digest NOT GLOB '*[^0-9a-f]*'
    )
  );
