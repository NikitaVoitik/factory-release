-- Historical completions have no immutable original result to compare against.
-- Leave them NULL so an old callback cannot be incorrectly acknowledged as identical.
ALTER TABLE attempts ADD COLUMN result_digest TEXT CHECK (
  result_digest IS NULL OR (
    length(result_digest) = 64
    AND result_digest NOT GLOB '*[^0-9a-f]*'
  )
);
