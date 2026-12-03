-- Revision token used by online-exam clients and optimistic transaction checks.
CREATE TABLE IF NOT EXISTS exam_sync.sync_state (
  state_key text PRIMARY KEY,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO exam_sync.sync_state(state_key, revision)
VALUES ('main', 0)
ON CONFLICT (state_key) DO NOTHING;
