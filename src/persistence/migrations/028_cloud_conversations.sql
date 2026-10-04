-- Companion state only: local conversation_sessions and snapshot invariants are unchanged.
CREATE TABLE cloud_conversations (
  id TEXT PRIMARY KEY NOT NULL CHECK (
    length(id) = 36 AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-'
    AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'
    AND length(replace(id, '-', '')) = 32
    AND replace(id, '-', '') NOT GLOB '*[^0-9a-fA-F]*'
  ),
  source_ref TEXT NOT NULL UNIQUE CHECK (
    length(trim(source_ref, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) > 0
  ),
  agent_name TEXT NOT NULL CHECK (
    length(trim(agent_name, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) > 0
  ),
  config_snapshot TEXT NOT NULL CHECK (
    CASE WHEN json_valid(config_snapshot) THEN json_type(config_snapshot) = 'object' ELSE 0 END
  ),
  environment_id TEXT NOT NULL CHECK (
    length(environment_id) BETWEEN 1 AND 512
    AND environment_id NOT GLOB '*[^A-Za-z0-9_.~-]*'
    AND substr(environment_id, 1, 1) <> '-' AND environment_id NOT IN ('.', '..')
  ),
  auth_actor TEXT NOT NULL CHECK (
    length(auth_actor) = 64 AND auth_actor NOT GLOB '*[^0-9a-f]*'
  ),
  cloud_thread_id TEXT CHECK (
    cloud_thread_id IS NULL OR (
      length(cloud_thread_id) BETWEEN 1 AND 512
      AND cloud_thread_id NOT GLOB '*[^A-Za-z0-9_.~-]*'
      AND substr(cloud_thread_id, 1, 1) <> '-' AND cloud_thread_id NOT IN ('.', '..')
    )
  ),
  status TEXT NOT NULL CHECK (status IN ('creating', 'idle', 'running', 'blocked')),
  version INTEGER NOT NULL CHECK (version >= 0 AND version <= 9007199254740991),
  CHECK (status NOT IN ('idle', 'running') OR cloud_thread_id IS NOT NULL),
  CHECK (status <> 'creating' OR version = 0),
  UNIQUE (auth_actor, cloud_thread_id)
) STRICT;

CREATE TABLE cloud_conversation_turns (
  id TEXT PRIMARY KEY NOT NULL CHECK (
    length(id) = 36 AND substr(id, 9, 1) = '-' AND substr(id, 14, 1) = '-'
    AND substr(id, 19, 1) = '-' AND substr(id, 24, 1) = '-'
    AND length(replace(id, '-', '')) = 32
    AND replace(id, '-', '') NOT GLOB '*[^0-9a-fA-F]*'
  ),
  conversation_id TEXT NOT NULL REFERENCES cloud_conversations(id),
  version INTEGER NOT NULL CHECK (version >= 1 AND version <= 9007199254740991),
  status TEXT NOT NULL CHECK (status IN ('submitting', 'accepted', 'completed', 'blocked')),
  cloud_turn_id TEXT CHECK (
    cloud_turn_id IS NULL OR (
      length(cloud_turn_id) BETWEEN 1 AND 512
      AND cloud_turn_id NOT GLOB '*[^A-Za-z0-9_.~-]*'
      AND substr(cloud_turn_id, 1, 1) <> '-' AND cloud_turn_id NOT IN ('.', '..')
    )
  ),
  reply TEXT CHECK (
    reply IS NULL OR (
      length(trim(reply, char(9) || char(10) || char(11) || char(12) || char(13) || ' ')) > 0
      AND length(CAST(reply AS BLOB)) BETWEEN 1 AND 1048576
    )
  ),
  CHECK (status NOT IN ('accepted', 'completed') OR cloud_turn_id IS NOT NULL),
  CHECK (status <> 'submitting' OR cloud_turn_id IS NULL),
  CHECK ((status = 'completed' AND reply IS NOT NULL) OR (status <> 'completed' AND reply IS NULL)),
  UNIQUE (conversation_id, version),
  UNIQUE (conversation_id, cloud_turn_id)
) STRICT;

CREATE UNIQUE INDEX one_active_cloud_conversation_turn
  ON cloud_conversation_turns(conversation_id)
  WHERE status IN ('submitting', 'accepted');
