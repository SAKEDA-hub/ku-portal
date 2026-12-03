-- A group administrator can manage access only for students in assigned groups.
ALTER TABLE portal.scoped_permissions
  DROP CONSTRAINT IF EXISTS scoped_permissions_permission_check,
  DROP CONSTRAINT IF EXISTS scoped_permissions_scope_type_check;

ALTER TABLE portal.scoped_permissions
  ADD CONSTRAINT scoped_permissions_permission_check
    CHECK (permission IN ('admin', 'dorm', 'results', 'clubs')),
  ADD CONSTRAINT scoped_permissions_scope_type_check
    CHECK (scope_type IN ('global', 'club', 'group')),
  ADD CONSTRAINT scoped_permissions_scope_check CHECK (
    (permission = 'admin' AND (
      (scope_type = 'global' AND scope_id = '*') OR
      (scope_type = 'group' AND scope_id <> '*')
    )) OR
    (permission = 'clubs' AND (
      (scope_type = 'global' AND scope_id = '*') OR
      (scope_type = 'club' AND scope_id <> '*')
    )) OR
    (permission IN ('dorm', 'results') AND scope_type = 'global' AND scope_id = '*')
  );

ALTER TABLE portal.scoped_permissions
  ADD COLUMN group_code text GENERATED ALWAYS AS (
    CASE WHEN permission = 'admin' AND scope_type = 'group' THEN scope_id END
  ) STORED;
ALTER TABLE portal.scoped_permissions
  ADD CONSTRAINT scoped_permissions_group_fk
    FOREIGN KEY (group_code) REFERENCES portal.groups(code) ON DELETE CASCADE;
CREATE INDEX scoped_permissions_group_idx
  ON portal.scoped_permissions(scope_id, user_id)
  WHERE permission = 'admin' AND scope_type = 'group';

-- Marker for the one-time fresh staging bootstrap; application runtime does not modify it.
CREATE TABLE ku_meta.bootstrap_state (
  seed_id text PRIMARY KEY,
  completed_at timestamptz NOT NULL DEFAULT now(),
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
