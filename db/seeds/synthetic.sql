-- Synthetic staging records only. Every identity and address is reserved for tests.
INSERT INTO portal.sync_state(state_key, revision) VALUES ('main', 0)
ON CONFLICT (state_key) DO NOTHING;

INSERT INTO portal.groups(code, direction, cohort_year, group_number, is_legacy)
VALUES ('TEST-ISU-2026-01', 'ISU', 2026, 1, false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO portal.users(id, role, login, email, password_hash, password_salt, password_algorithm,
  group_code, program, first_name, last_name, created_at)
VALUES
  ('STG_TCH_0001', 'teacher', 'TCH0001', 'teacher1@example.invalid', 'SYNTHETIC_ONLY', 'SYNTHETIC_ONLY', 'synthetic', NULL, 'ku', 'Aida', 'Example', '2026-01-10T08:00:00Z'),
  ('STG_STD_0001', 'student', 'STD0001', 'student1@example.invalid', 'SYNTHETIC_ONLY', 'SYNTHETIC_ONLY', 'synthetic', 'TEST-ISU-2026-01', 'ku', 'Daniyar', 'Example', '2026-01-10T08:00:00Z'),
  ('STG_STF_0001', 'staff', 'STF0001', 'staff1@example.invalid', 'SYNTHETIC_ONLY', 'SYNTHETIC_ONLY', 'synthetic', NULL, 'ku', 'Mira', 'Example', '2026-01-10T08:00:00Z')
ON CONFLICT (id) DO NOTHING;

INSERT INTO portal.access_grants(user_id, grant_hash)
VALUES ('STG_TCH_0001', repeat('a', 32)), ('STG_STD_0001', repeat('b', 32)), ('STG_STF_0001', repeat('c', 32))
ON CONFLICT (user_id) DO NOTHING;
INSERT INTO portal.scoped_permissions(user_id, permission, scope_type, scope_id)
VALUES ('STG_STF_0001', 'admin', 'global', '*')
ON CONFLICT (user_id, permission, scope_type, scope_id) DO NOTHING;
INSERT INTO portal.teacher_group_assignments(teacher_id, group_code)
VALUES ('STG_TCH_0001', 'TEST-ISU-2026-01')
ON CONFLICT DO NOTHING;

INSERT INTO portal.academic_terms(id, name, starts_on, ends_on)
VALUES ('STG_TERM_2026_SPRING', 'Synthetic Spring 2026', '2026-01-01', '2026-06-30')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.subjects(id, teacher_id, name, discipline)
VALUES ('STG_SUB_ENG_001', 'STG_TCH_0001', 'Synthetic English', 'english')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.course_offerings(id, subject_id, term_id, teacher_id, name)
VALUES ('STG_COURSE_001', 'STG_SUB_ENG_001', 'STG_TERM_2026_SPRING', 'STG_TCH_0001', 'Synthetic English section')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.course_groups(offering_id, group_code)
VALUES ('STG_COURSE_001', 'TEST-ISU-2026-01')
ON CONFLICT DO NOTHING;
INSERT INTO portal.schedule_entries(id, subject_id, teacher_id, group_code, weekday, starts_at, ends_at, lesson_type, room)
VALUES ('STG_SCHED_001', 'STG_SUB_ENG_001', 'STG_TCH_0001', 'TEST-ISU-2026-01', 1, '10:00', '11:20', 'Practice', 'TEST-101')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.assessments(id, subject_id, title, assessment_type, due_on)
VALUES ('STG_ASSESS_001', 'STG_SUB_ENG_001', 'Synthetic assessment', 'quiz', '2026-03-01')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.grades(id, student_id, subject_id, teacher_id, assessment_id, score, recorded_on)
VALUES ('STG_GRADE_001', 'STG_STD_0001', 'STG_SUB_ENG_001', 'STG_TCH_0001', 'STG_ASSESS_001', 87.50, '2026-02-10')
ON CONFLICT (id) DO NOTHING;

INSERT INTO portal.channels(id, kind, subject_id) VALUES ('s:STG_SUB_ENG_001', 'subject', 'STG_SUB_ENG_001')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.channels(id, kind) VALUES ('d:STG_STD_0001:STG_TCH_0001', 'direct')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.channel_members(channel_id, user_id) VALUES
  ('d:STG_STD_0001:STG_TCH_0001', 'STG_STD_0001'), ('d:STG_STD_0001:STG_TCH_0001', 'STG_TCH_0001')
ON CONFLICT DO NOTHING;
INSERT INTO portal.messages(id, channel_id, sender_id, body, sent_at)
VALUES ('STG_MSG_001', 'd:STG_STD_0001:STG_TCH_0001', 'STG_STD_0001', 'Synthetic message', '2026-02-11T10:00:00Z')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.message_reads(channel_id, user_id, read_at)
VALUES ('d:STG_STD_0001:STG_TCH_0001', 'STG_TCH_0001', '2026-02-11T10:05:00Z')
ON CONFLICT (channel_id, user_id) DO NOTHING;
INSERT INTO portal.materials(id, subject_id, teacher_id, kind, title, body, published_at)
VALUES ('STG_MAT_001', 'STG_SUB_ENG_001', 'STG_TCH_0001', 'lecture', 'Synthetic material', 'Synthetic body', '2026-02-11T09:00:00Z')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.course_tasks(id, subject_id, teacher_id, title, body, due_on, published_at)
VALUES ('STG_TASK_001', 'STG_SUB_ENG_001', 'STG_TCH_0001', 'Synthetic task', 'Notice only; not a student submission', '2026-03-10', '2026-02-11T09:05:00Z')
ON CONFLICT (id) DO NOTHING;

INSERT INTO portal.clubs(id, name, description) VALUES ('STG_CLUB_001', 'Synthetic Club', 'Synthetic staging club')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.club_memberships(club_id, user_id, status, joined_at)
VALUES ('STG_CLUB_001', 'STG_STD_0001', 'member', '2026-01-15T10:00:00Z')
ON CONFLICT (club_id, user_id) DO NOTHING;
INSERT INTO portal.club_events(id, club_id, title, event_date, starts_at, ends_at, place, hours, created_by)
VALUES ('STG_EVENT_001', 'STG_CLUB_001', 'Synthetic event', '2026-02-20', '14:00', '15:00', 'TEST-ROOM', 1, 'STG_TCH_0001')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.club_attendance(event_id, user_id, status, recorded_at)
VALUES ('STG_EVENT_001', 'STG_STD_0001', 'attended', '2026-02-20T15:00:00Z')
ON CONFLICT (event_id, user_id) DO NOTHING;
INSERT INTO portal.channels(id, kind, club_id) VALUES
  ('club:STG_CLUB_001:feed', 'club_feed', 'STG_CLUB_001'),
  ('club:STG_CLUB_001:chat', 'club_chat', 'STG_CLUB_001')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.club_posts(id, club_id, author_id, body, posted_at)
VALUES ('STG_POST_001', 'STG_CLUB_001', 'STG_TCH_0001', 'Synthetic club post', '2026-02-12T10:00:00Z')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.messages(id, channel_id, sender_id, body, sent_at)
VALUES ('STG_CLUB_MSG_001', 'club:STG_CLUB_001:chat', 'STG_STD_0001', 'Synthetic club chat', '2026-02-12T10:01:00Z')
ON CONFLICT (id) DO NOTHING;

INSERT INTO portal.notifications(id, user_id, kind, created_at, payload)
VALUES ('STG_NOTIF_001', 'STG_STD_0001', 'grade', '2026-02-10T12:00:00Z', '{"subject":"Synthetic English","score":87.5}'::jsonb)
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.help_requests(id, author_id, category, body, status, created_at)
VALUES ('STG_HELP_001', 'STG_TCH_0001', 'question', 'Synthetic support request', 'new', '2026-02-13T09:00:00Z')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.polls(id, question, audience, salt, ends_at, created_by, created_at)
VALUES ('STG_POLL_001', 'Synthetic poll?', 'students', repeat('d', 32), '2026-03-01T00:00:00Z', 'STG_STF_0001', '2026-02-13T10:00:00Z')
ON CONFLICT (id) DO NOTHING;
INSERT INTO portal.poll_options(poll_id, option_index, label, vote_count) VALUES
  ('STG_POLL_001', 0, 'Yes', 1), ('STG_POLL_001', 1, 'No', 0)
ON CONFLICT (poll_id, option_index) DO NOTHING;
INSERT INTO portal.poll_votes(poll_id, voter_hash)
VALUES ('STG_POLL_001', repeat('e', 64))
ON CONFLICT (poll_id, voter_hash) DO NOTHING;
INSERT INTO exam_sync.users(id, portal_user_id, login, name, role, password_algorithm)
VALUES
  ('STG_STD_0001', 'STG_STD_0001', 'STD0001', 'Daniyar Example', 'student', 'synthetic'),
  ('STG_TCH_0001', 'STG_TCH_0001', 'TCH0001', 'Aida Example', 'teacher', 'synthetic')
ON CONFLICT (id) DO NOTHING;
INSERT INTO exam_sync.sync_state(state_key, revision) VALUES ('main', 0)
ON CONFLICT (state_key) DO NOTHING;
INSERT INTO exam_sync.tests(id, owner_id, title, kind, definition)
VALUES ('STG_EXAM_001', 'STG_TCH_0001', 'Synthetic exam', 'test', '{"questions":[{"id":"q1","type":"single"}]}'::jsonb)
ON CONFLICT (id) DO NOTHING;
INSERT INTO exam_sync.rooms(id, owner_id, title, starts_at, ends_at, room_data)
VALUES ('STG_ROOM_001', 'STG_TCH_0001', 'Synthetic room', '2026-03-01T08:00:00Z', '2026-03-01T10:00:00Z', '{"groups":["TEST-ISU-2026-01"],"test":{"testIds":["STG_EXAM_001"]}}'::jsonb)
ON CONFLICT (id) DO NOTHING;
INSERT INTO exam_sync.attempts(id, user_id, room_id, test_id, started_at, finished_at, score, max_score, percentage, details)
VALUES ('STG_ATTEMPT_001', 'STG_STD_0001', 'STG_ROOM_001', 'STG_EXAM_001', '2026-03-01T08:00:00Z', '2026-03-01T08:20:00Z', 8, 10, 80, '[{"question":"synthetic","earned":8,"max":10}]'::jsonb)
ON CONFLICT (id) DO NOTHING;
INSERT INTO exam_sync.writings(id, user_id, room_id, body, word_count, submitted_at)
VALUES ('STG_WRITING_001', 'STG_STD_0001', 'STG_ROOM_001', 'Synthetic writing', 2, '2026-03-01T08:30:00Z')
ON CONFLICT (id) DO NOTHING;
INSERT INTO exam_sync.speaking_queue(id, user_id, room_id, status, added_at)
VALUES ('STG_QUEUE_001', 'STG_STD_0001', 'STG_ROOM_001', 'done', '2026-03-01T09:00:00Z')
ON CONFLICT (id) DO NOTHING;
INSERT INTO exam_sync.grades(room_id, user_id, part, score, max_score, comment, graded_at, graded_by)
VALUES ('STG_ROOM_001', 'STG_STD_0001', 'speaking', 7, 10, 'Synthetic speaking grade', '2026-03-02T10:00:00Z', 'STG_TCH_0001')
ON CONFLICT (room_id, user_id, part) DO NOTHING;

INSERT INTO results.users(id, portal_user_id, username, role, group_code)
VALUES ('STG_RESULT_STD_001', 'STG_STD_0001', 'STD0001', 'student', 'TEST-ISU-2026-01'),
       ('STG_RESULT_TCH_001', 'STG_TCH_0001', 'TCH0001', 'teacher', NULL)
ON CONFLICT (id) DO NOTHING;
INSERT INTO results.tests(id, title, owner_id)
VALUES ('STG_RESULT_TEST_001', 'Synthetic results test', 'STG_RESULT_TCH_001')
ON CONFLICT (id) DO NOTHING;
INSERT INTO results.components(id, test_id, skill, max_points)
VALUES ('STG_RESULT_COMP_001', 'STG_RESULT_TEST_001', 'writing', 100)
ON CONFLICT (id) DO NOTHING;
INSERT INTO results.results(id, user_id, test_id, total_score)
VALUES ('STG_RESULT_001', 'STG_RESULT_STD_001', 'STG_RESULT_TEST_001', 91)
ON CONFLICT (id) DO NOTHING;
INSERT INTO results.scores(result_id, component_id, points)
VALUES ('STG_RESULT_001', 'STG_RESULT_COMP_001', 91)
ON CONFLICT (result_id, component_id) DO NOTHING;
