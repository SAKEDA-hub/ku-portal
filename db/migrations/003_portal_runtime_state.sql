-- Revision row used by the normalized portal repository to serialize writes
-- and reject updates based on a stale in-memory view.
CREATE TABLE IF NOT EXISTS portal.sync_state (
  state_key text PRIMARY KEY CHECK (state_key = 'main'),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO portal.sync_state(state_key, revision)
VALUES ('main', 0)
ON CONFLICT (state_key) DO NOTHING;
