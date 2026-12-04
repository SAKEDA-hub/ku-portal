-- Clean up previous exam sessions/exams and create one fresh test exam session
-- with no schedule or time limit so the instructor can set the schedule manually.
DO $$
DECLARE
  v_owner_id text;
  v_test_id constant text := 'test-session-check-1';
  v_room_id constant text := 'room-session-check-1';
  v_now_ms bigint := floor(extract(epoch from now()) * 1000);
BEGIN
  -- Prefer the real teacher who owned existing non-seed sessions/tests, falling back to tch_1 or any teacher.
  SELECT COALESCE(
    (SELECT r.owner_id FROM exam_sync.rooms r
       JOIN exam_sync.users u ON u.id = r.owner_id AND u.role = 'teacher'
       WHERE r.id <> 'seed-exam-room'
         AND NOT COALESCE(r.room_data ? 'demoKey', false)
       ORDER BY CASE WHEN r.owner_id IN ('tch_1', 'tch_2') THEN 1 ELSE 0 END,
                CASE WHEN (r.room_data->>'createdAt') ~ '^[0-9]+$' THEN (r.room_data->>'createdAt')::bigint ELSE 0 END DESC,
                r.id DESC
       LIMIT 1),
    (SELECT t.owner_id FROM exam_sync.tests t
       JOIN exam_sync.users u ON u.id = t.owner_id AND u.role = 'teacher'
       WHERE t.id <> 'seed-exam-test'
       ORDER BY CASE WHEN t.owner_id IN ('tch_1', 'tch_2') THEN 1 ELSE 0 END,
                t.updated_at DESC,
                t.id DESC
       LIMIT 1),
    (SELECT id FROM exam_sync.users WHERE role = 'teacher'
       ORDER BY CASE WHEN id IN ('tch_1', 'tch_2') THEN 1 ELSE 0 END,
                CASE WHEN id = 'tch_1' THEN 0 ELSE 1 END,
                id
       LIMIT 1)
  ) INTO v_owner_id;

  -- On a brand-new empty database before bootstrap seeding, leave tables empty.
  IF v_owner_id IS NULL THEN
    RETURN;
  END IF;

  DELETE FROM exam_sync.timers;
  DELETE FROM exam_sync.grades;
  DELETE FROM exam_sync.speaking_queue;
  DELETE FROM exam_sync.writings;
  DELETE FROM exam_sync.attempts;
  DELETE FROM exam_sync.rooms;
  DELETE FROM exam_sync.tests;

  INSERT INTO exam_sync.tests(id, owner_id, title, kind, definition, updated_at)
  VALUES (
    v_test_id,
    v_owner_id,
    'Тестовый экзамен для проверки сессии',
    'test',
    jsonb_build_object(
      'id', v_test_id,
      'ownerId', v_owner_id,
      'title', 'Тестовый экзамен для проверки сессии',
      'description', 'Пробный экзамен для совместной проверки входа, прокторинга и ответов. График и время задаются преподавателем вручную.',
      'examType', 'session',
      'timeLimit', 0,
      'passPercent', 60,
      'shuffle', false,
      'showAnswers', true,
      'questions', jsonb_build_array(
        jsonb_build_object(
          'id', 'q1',
          'type', 'single',
          'text', 'Какой протокол используется для защищённой передачи данных в браузере (и обязателен для камеры)?',
          'options', jsonb_build_array('HTTP', 'HTTPS', 'FTP', 'Telnet'),
          'correct', 1,
          'points', 2
        ),
        jsonb_build_object(
          'id', 'q2',
          'type', 'tf',
          'text', 'Во время онлайн-сессии преподаватель допускает студентов через зал ожидания.',
          'correct', true,
          'points', 2
        ),
        jsonb_build_object(
          'id', 'q3',
          'type', 'multi',
          'text', 'Выберите элементы, которые проверяются при входе в экзаменационную сессию на ПК:',
          'options', jsonb_build_array('Веб-камера', 'Весь экран устройства', 'Доступ к принтеру', 'Согласие на прокторинг'),
          'correct', jsonb_build_array(0, 1, 3),
          'points', 2
        ),
        jsonb_build_object(
          'id', 'q4',
          'type', 'input',
          'text', 'Сколько будет 7 × 8? Введите число.',
          'answers', jsonb_build_array('56'),
          'points', 2
        ),
        jsonb_build_object(
          'id', 'q5',
          'type', 'gaps',
          'text', 'Заполните пропуск в предложении.',
          'body', 'Столица Казахстана — [Астана].',
          'points', 2,
          'caseSensitive', false
        )
      )
    ),
    now()
  );

  INSERT INTO exam_sync.rooms(id, owner_id, title, starts_at, ends_at, room_data)
  VALUES (
    v_room_id,
    v_owner_id,
    'Тестовая сессия (проверка)',
    NULL,
    NULL,
    jsonb_build_object(
      'id', v_room_id,
      'ownerId', v_owner_id,
      'title', 'Тестовая сессия (проверка)',
      'description', 'Новая тестовая сессия без графика и ограничения по времени — время и расписание задаются вручную.',
      'forSession', true,
      'open', true,
      'durMode', 'none',
      'examStart', '',
      'startAt', NULL,
      'endAt', NULL,
      'groups', jsonb_build_array(),
      'subgroups', jsonb_build_array(),
      'courses', jsonb_build_array(),
      'createdAt', v_now_ms,
      'test', jsonb_build_object('on', true, 'testIds', jsonb_build_array(v_test_id), 'max', 10),
      'writing', jsonb_build_object('on', false, 'prompt', '', 'minWords', 0, 'max', 0, 'minutes', 0),
      'speaking', jsonb_build_object('on', false, 'prompt', '', 'minutes', 5, 'max', 0, 'order', 'after')
    )
  );

  INSERT INTO exam_sync.sync_state(state_key, revision) VALUES ('main', 1)
  ON CONFLICT (state_key) DO UPDATE SET revision = exam_sync.sync_state.revision + 1, updated_at = now();
END $$;
