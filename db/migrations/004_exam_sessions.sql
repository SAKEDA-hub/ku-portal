-- Persist only a token digest and session metadata; raw bearer tokens are never stored.
CREATE TABLE IF NOT EXISTS exam_sync.sessions (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  user_id text NOT NULL REFERENCES exam_sync.users(id) ON DELETE CASCADE,
  password_fingerprint text NOT NULL CHECK (password_fingerprint ~ '^[a-f0-9]{32}$'),
  portal_session_hash text,
  expires_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS exam_sessions_expiry_idx ON exam_sync.sessions(expires_at);
CREATE INDEX IF NOT EXISTS exam_sessions_user_idx ON exam_sync.sessions(user_id, expires_at DESC);
