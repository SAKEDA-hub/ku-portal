-- Initial normalized PostgreSQL schema for a staged KU Portal migration.
-- Existing JSON IDs and fields are intentionally represented as text/JSONB
-- where the current application has no stable relational concept yet.

CREATE SCHEMA IF NOT EXISTS portal;
CREATE SCHEMA IF NOT EXISTS exam_sync;
CREATE SCHEMA IF NOT EXISTS results;

CREATE TABLE IF NOT EXISTS portal.roles (
  code text PRIMARY KEY,
  description text NOT NULL
);
INSERT INTO portal.roles(code, description) VALUES
  ('student', 'Student'), ('teacher', 'Teacher'), ('staff', 'Staff')
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS portal.groups (
  code text PRIMARY KEY,
  direction text,
  cohort_year integer,
  group_number integer,
  is_legacy boolean NOT NULL DEFAULT false,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS portal.users (
  id text PRIMARY KEY,
  role text NOT NULL REFERENCES portal.roles(code),
  login text,
  email text,
  password_hash text,
  password_salt text,
  password_algorithm text,
  group_code text REFERENCES portal.groups(code) ON UPDATE CASCADE,
  program text,
  first_name text,
  last_name text,
  middle_name text,
  department text,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_login_ci_uq ON portal.users (lower(login)) WHERE login IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_ci_uq ON portal.users (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_group_role_idx ON portal.users(group_code, role);

CREATE TABLE IF NOT EXISTS portal.access_grants (
  user_id text PRIMARY KEY REFERENCES portal.users(id) ON DELETE CASCADE,
  grant_hash text NOT NULL UNIQUE,
  granted_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portal.sessions (
  token_hash text PRIMARY KEY,
  session_id text NOT NULL,
  user_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  grant_hash text NOT NULL,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  user_agent text NOT NULL DEFAULT '',
  ip_address inet,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON portal.sessions(user_id, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS portal.scoped_permissions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission IN ('admin', 'dorm', 'results', 'clubs')),
  scope_type text NOT NULL DEFAULT 'global' CHECK (scope_type IN ('global', 'club')),
  scope_id text NOT NULL DEFAULT '*',
  granted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, permission, scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS portal.teacher_group_assignments (
  teacher_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  group_code text NOT NULL REFERENCES portal.groups(code) ON UPDATE CASCADE,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (teacher_id, group_code)
);

CREATE TABLE IF NOT EXISTS portal.academic_terms (
  id text PRIMARY KEY,
  name text NOT NULL,
  starts_on date,
  ends_on date,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  CHECK (starts_on IS NULL OR ends_on IS NULL OR starts_on <= ends_on)
);

CREATE TABLE IF NOT EXISTS portal.subjects (
  id text PRIMARY KEY,
  teacher_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  name text NOT NULL,
  discipline text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS subjects_teacher_idx ON portal.subjects(teacher_id);

CREATE TABLE IF NOT EXISTS portal.course_offerings (
  id text PRIMARY KEY,
  subject_id text NOT NULL REFERENCES portal.subjects(id) ON DELETE CASCADE,
  term_id text REFERENCES portal.academic_terms(id) ON DELETE SET NULL,
  teacher_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  name text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS course_offerings_term_idx ON portal.course_offerings(term_id, subject_id);

CREATE TABLE IF NOT EXISTS portal.course_groups (
  offering_id text NOT NULL REFERENCES portal.course_offerings(id) ON DELETE CASCADE,
  group_code text NOT NULL REFERENCES portal.groups(code) ON UPDATE CASCADE,
  PRIMARY KEY (offering_id, group_code)
);

CREATE TABLE IF NOT EXISTS portal.schedule_entries (
  id text PRIMARY KEY,
  subject_id text NOT NULL REFERENCES portal.subjects(id) ON DELETE CASCADE,
  teacher_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  group_code text NOT NULL REFERENCES portal.groups(code) ON UPDATE CASCADE,
  weekday smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  starts_at time NOT NULL,
  ends_at time NOT NULL,
  lesson_type text NOT NULL DEFAULT '',
  room text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  CHECK (starts_at < ends_at)
);
CREATE INDEX IF NOT EXISTS schedule_group_time_idx ON portal.schedule_entries(group_code, weekday, starts_at);
CREATE INDEX IF NOT EXISTS schedule_teacher_time_idx ON portal.schedule_entries(teacher_id, weekday, starts_at);

CREATE TABLE IF NOT EXISTS portal.assessments (
  id text PRIMARY KEY,
  subject_id text NOT NULL REFERENCES portal.subjects(id) ON DELETE CASCADE,
  title text NOT NULL,
  assessment_type text,
  due_on date,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS portal.grades (
  id text PRIMARY KEY,
  student_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  subject_id text NOT NULL REFERENCES portal.subjects(id) ON DELETE CASCADE,
  teacher_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  assessment_id text REFERENCES portal.assessments(id) ON DELETE SET NULL,
  score numeric(6,2) NOT NULL CHECK (score BETWEEN 0 AND 100),
  recorded_on date,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS grades_student_date_idx ON portal.grades(student_id, recorded_on DESC);
CREATE INDEX IF NOT EXISTS grades_subject_student_idx ON portal.grades(subject_id, student_id);

CREATE TABLE IF NOT EXISTS portal.clubs (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  weekly_schedule jsonb NOT NULL DEFAULT '{}'::jsonb,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS portal.club_memberships (
  club_id text NOT NULL REFERENCES portal.clubs(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('requested', 'member')),
  joined_at timestamptz,
  requested_at timestamptz,
  PRIMARY KEY (club_id, user_id)
);
CREATE INDEX IF NOT EXISTS club_memberships_user_idx ON portal.club_memberships(user_id, status);

CREATE TABLE IF NOT EXISTS portal.club_events (
  id text PRIMARY KEY,
  club_id text NOT NULL REFERENCES portal.clubs(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  event_date date NOT NULL,
  starts_at time,
  ends_at time,
  place text NOT NULL DEFAULT '',
  capacity integer CHECK (capacity IS NULL OR capacity >= 0),
  hours numeric(6,2),
  created_by text REFERENCES portal.users(id) ON DELETE SET NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS club_events_date_idx ON portal.club_events(club_id, event_date);

CREATE TABLE IF NOT EXISTS portal.club_attendance (
  event_id text NOT NULL REFERENCES portal.club_events(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('registered', 'attended', 'absent')),
  recorded_at timestamptz,
  PRIMARY KEY (event_id, user_id)
);

CREATE TABLE IF NOT EXISTS portal.channels (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('direct', 'subject', 'club_feed', 'club_chat')),
  subject_id text REFERENCES portal.subjects(id) ON DELETE CASCADE,
  club_id text REFERENCES portal.clubs(id) ON DELETE CASCADE,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  CHECK ((kind = 'subject' AND subject_id IS NOT NULL AND club_id IS NULL) OR
         (kind IN ('club_feed', 'club_chat') AND club_id IS NOT NULL AND subject_id IS NULL) OR
         (kind = 'direct' AND subject_id IS NULL AND club_id IS NULL))
);

CREATE TABLE IF NOT EXISTS portal.channel_members (
  channel_id text NOT NULL REFERENCES portal.channels(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS channel_members_user_idx ON portal.channel_members(user_id, channel_id);

CREATE TABLE IF NOT EXISTS portal.attachments (
  id text PRIMARY KEY,
  owner_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  storage_scope text NOT NULL CHECK (storage_scope IN ('portal', 'exam', 'results')),
  storage_key text NOT NULL,
  filename text NOT NULL,
  mime_type text,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 text,
  created_at timestamptz,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (storage_scope, storage_key)
);

CREATE TABLE IF NOT EXISTS portal.messages (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES portal.channels(id) ON DELETE CASCADE,
  sender_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  body text NOT NULL DEFAULT '',
  sent_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS messages_channel_time_idx ON portal.messages(channel_id, sent_at DESC, id);

CREATE TABLE IF NOT EXISTS portal.message_attachments (
  message_id text NOT NULL REFERENCES portal.messages(id) ON DELETE CASCADE,
  attachment_id text NOT NULL REFERENCES portal.attachments(id) ON DELETE RESTRICT,
  PRIMARY KEY (message_id, attachment_id)
);

CREATE TABLE IF NOT EXISTS portal.message_reads (
  channel_id text NOT NULL REFERENCES portal.channels(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);

CREATE TABLE IF NOT EXISTS portal.materials (
  id text PRIMARY KEY,
  subject_id text NOT NULL REFERENCES portal.subjects(id) ON DELETE CASCADE,
  teacher_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  published_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS materials_subject_time_idx ON portal.materials(subject_id, published_at DESC);

CREATE TABLE IF NOT EXISTS portal.material_attachments (
  material_id text NOT NULL REFERENCES portal.materials(id) ON DELETE CASCADE,
  attachment_id text NOT NULL REFERENCES portal.attachments(id) ON DELETE RESTRICT,
  PRIMARY KEY (material_id, attachment_id)
);

-- Current KU Message tasks are published notices with due dates; there is no
-- student submission API in the checked-out application, so no submissions table is created.
CREATE TABLE IF NOT EXISTS portal.course_tasks (
  id text PRIMARY KEY,
  subject_id text NOT NULL REFERENCES portal.subjects(id) ON DELETE CASCADE,
  teacher_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  due_on date NOT NULL,
  published_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS course_tasks_subject_due_idx ON portal.course_tasks(subject_id, due_on);

CREATE TABLE IF NOT EXISTS portal.task_attachments (
  task_id text NOT NULL REFERENCES portal.course_tasks(id) ON DELETE CASCADE,
  attachment_id text NOT NULL REFERENCES portal.attachments(id) ON DELETE RESTRICT,
  PRIMARY KEY (task_id, attachment_id)
);

CREATE TABLE IF NOT EXISTS portal.club_posts (
  id text PRIMARY KEY,
  club_id text NOT NULL REFERENCES portal.clubs(id) ON DELETE CASCADE,
  author_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  body text NOT NULL,
  posted_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS club_posts_time_idx ON portal.club_posts(club_id, posted_at DESC);

CREATE TABLE IF NOT EXISTS portal.club_post_attachments (
  post_id text NOT NULL REFERENCES portal.club_posts(id) ON DELETE CASCADE,
  attachment_id text NOT NULL REFERENCES portal.attachments(id) ON DELETE RESTRICT,
  PRIMARY KEY (post_id, attachment_id)
);

CREATE TABLE IF NOT EXISTS portal.notifications (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES portal.users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  created_at timestamptz NOT NULL,
  read_at timestamptz,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS notifications_user_time_idx ON portal.notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS portal.help_requests (
  id text PRIMARY KEY,
  author_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  category text NOT NULL,
  body text NOT NULL,
  status text NOT NULL CHECK (status IN ('new', 'work', 'done', 'rejected')),
  created_at timestamptz NOT NULL,
  reply text NOT NULL DEFAULT '',
  replied_at timestamptz,
  replied_by text REFERENCES portal.users(id) ON DELETE SET NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS help_requests_status_time_idx ON portal.help_requests(status, created_at DESC);

CREATE TABLE IF NOT EXISTS portal.dorm_requests (
  id text PRIMARY KEY,
  author_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  kind text NOT NULL,
  category text NOT NULL DEFAULT '',
  room text NOT NULL DEFAULT '',
  body text NOT NULL,
  status text NOT NULL CHECK (status IN ('new', 'work', 'done', 'rejected')),
  is_anonymous boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  updated_at timestamptz,
  reply text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS dorm_requests_status_time_idx ON portal.dorm_requests(status, created_at DESC);

CREATE TABLE IF NOT EXISTS portal.dorm_news (
  id text PRIMARY KEY,
  tag text NOT NULL DEFAULT 'info',
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  author text NOT NULL DEFAULT '',
  author_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS dorm_news_time_idx ON portal.dorm_news(published_at DESC);

CREATE TABLE IF NOT EXISTS portal.polls (
  id text PRIMARY KEY,
  question text NOT NULL,
  audience text NOT NULL CHECK (audience IN ('all', 'students')),
  group_codes text[] NOT NULL DEFAULT '{}',
  salt text NOT NULL,
  ends_at timestamptz NOT NULL,
  closed_at timestamptz,
  created_by text REFERENCES portal.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS portal.poll_options (
  poll_id text NOT NULL REFERENCES portal.polls(id) ON DELETE CASCADE,
  option_index smallint NOT NULL CHECK (option_index >= 0),
  label text NOT NULL,
  vote_count integer NOT NULL DEFAULT 0 CHECK (vote_count >= 0),
  PRIMARY KEY (poll_id, option_index)
);

CREATE TABLE IF NOT EXISTS portal.poll_votes (
  poll_id text NOT NULL REFERENCES portal.polls(id) ON DELETE CASCADE,
  voter_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (poll_id, voter_hash)
);

CREATE TABLE IF NOT EXISTS portal.audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_key text UNIQUE,
  occurred_at timestamptz NOT NULL,
  event_type text NOT NULL,
  actor_id text,
  subject_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_time_idx ON portal.audit_log(occurred_at DESC);

-- Preserve small unmodeled root-level JSON settings and counters during staged migration.
CREATE TABLE IF NOT EXISTS portal.legacy_state (
  source_key text PRIMARY KEY,
  value jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS exam_sync.users (
  id text PRIMARY KEY,
  portal_user_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  login text NOT NULL,
  name text NOT NULL DEFAULT '',
  role text NOT NULL CHECK (role IN ('student', 'teacher')),
  password_hash text,
  password_salt text,
  password_algorithm text,
  profile jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS exam_sync_users_login_ci_uq ON exam_sync.users(lower(login));
CREATE INDEX IF NOT EXISTS exam_sync_users_portal_idx ON exam_sync.users(portal_user_id);

CREATE TABLE IF NOT EXISTS exam_sync.sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES exam_sync.users(id) ON DELETE CASCADE,
  password_fingerprint text NOT NULL DEFAULT '',
  portal_session_hash text,
  expires_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS exam_sync.media_blobs (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  storage_key text NOT NULL UNIQUE,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS exam_sync.tests (
  id text PRIMARY KEY,
  owner_id text REFERENCES exam_sync.users(id) ON DELETE SET NULL,
  title text NOT NULL,
  kind text,
  definition jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS exam_sync.rooms (
  id text PRIMARY KEY,
  owner_id text REFERENCES exam_sync.users(id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT '',
  starts_at timestamptz,
  ends_at timestamptz,
  room_data jsonb NOT NULL,
  CHECK (starts_at IS NULL OR ends_at IS NULL OR starts_at < ends_at)
);

CREATE TABLE IF NOT EXISTS exam_sync.attempts (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES exam_sync.users(id) ON DELETE CASCADE,
  room_id text NOT NULL REFERENCES exam_sync.rooms(id) ON DELETE CASCADE,
  test_id text NOT NULL REFERENCES exam_sync.tests(id) ON DELETE RESTRICT,
  started_at timestamptz,
  finished_at timestamptz,
  score numeric(8,2),
  max_score numeric(8,2),
  percentage numeric(6,2),
  details jsonb NOT NULL DEFAULT '[]'::jsonb,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS exam_attempts_user_time_idx ON exam_sync.attempts(user_id, finished_at DESC);
CREATE INDEX IF NOT EXISTS exam_attempts_room_idx ON exam_sync.attempts(room_id, test_id);

CREATE TABLE IF NOT EXISTS exam_sync.writings (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES exam_sync.users(id) ON DELETE CASCADE,
  room_id text NOT NULL REFERENCES exam_sync.rooms(id) ON DELETE CASCADE,
  body text NOT NULL DEFAULT '',
  word_count integer NOT NULL DEFAULT 0 CHECK (word_count >= 0),
  submitted_at timestamptz,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS exam_writings_room_user_idx ON exam_sync.writings(room_id, user_id);

CREATE TABLE IF NOT EXISTS exam_sync.speaking_queue (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES exam_sync.users(id) ON DELETE CASCADE,
  room_id text NOT NULL REFERENCES exam_sync.rooms(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('waiting', 'called', 'live', 'done')),
  added_at timestamptz NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS exam_queue_order_idx ON exam_sync.speaking_queue(room_id, status, added_at);

CREATE TABLE IF NOT EXISTS exam_sync.grades (
  room_id text NOT NULL REFERENCES exam_sync.rooms(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES exam_sync.users(id) ON DELETE CASCADE,
  part text NOT NULL CHECK (part IN ('test', 'writing', 'speaking', 'reading', 'listening')),
  score numeric(8,2) NOT NULL CHECK (score >= 0),
  max_score numeric(8,2) NOT NULL CHECK (max_score >= 0),
  comment text NOT NULL DEFAULT '',
  graded_at timestamptz,
  graded_by text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (room_id, user_id, part)
);

CREATE TABLE IF NOT EXISTS exam_sync.timers (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES exam_sync.users(id) ON DELETE CASCADE,
  room_id text NOT NULL REFERENCES exam_sync.rooms(id) ON DELETE CASCADE,
  part text NOT NULL CHECK (part IN ('test', 'writing')),
  test_id text,
  started_at timestamptz NOT NULL,
  time_limit_minutes integer NOT NULL DEFAULT 0 CHECK (time_limit_minutes >= 0),
  paused_milliseconds bigint NOT NULL DEFAULT 0 CHECK (paused_milliseconds >= 0),
  away_at timestamptz,
  frozen boolean NOT NULL DEFAULT false,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS results.users (
  id text PRIMARY KEY,
  portal_user_id text REFERENCES portal.users(id) ON DELETE SET NULL,
  username text NOT NULL,
  role text NOT NULL,
  direction text,
  cohort_year integer,
  group_code text,
  student_number text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS results_users_portal_idx ON results.users(portal_user_id);

CREATE TABLE IF NOT EXISTS results.tests (
  id text PRIMARY KEY,
  title text NOT NULL,
  owner_id text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS results.components (
  id text PRIMARY KEY,
  test_id text NOT NULL REFERENCES results.tests(id) ON DELETE CASCADE,
  skill text NOT NULL,
  max_points integer NOT NULL CHECK (max_points > 0),
  document_key text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (test_id, skill)
);

CREATE TABLE IF NOT EXISTS results.results (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES results.users(id) ON DELETE CASCADE,
  test_id text NOT NULL REFERENCES results.tests(id) ON DELETE CASCADE,
  total_score numeric(8,2) NOT NULL DEFAULT 0 CHECK (total_score >= 0),
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS results_user_idx ON results.results(user_id, test_id);

CREATE TABLE IF NOT EXISTS results.scores (
  result_id text NOT NULL REFERENCES results.results(id) ON DELETE CASCADE,
  component_id text NOT NULL REFERENCES results.components(id) ON DELETE CASCADE,
  points numeric(8,2) NOT NULL CHECK (points >= 0),
  PRIMARY KEY (result_id, component_id)
);
