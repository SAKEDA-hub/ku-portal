#!/usr/bin/env node
'use strict';

// Initialize only an empty *_staging / *_test database, or an explicitly
// enabled *_production database, with eight accounts and a small starter graph.
// This never imports JSON, MySQL, or old server data.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { setPasswordSync } = require('../server/security');
const { isAllowedPostgresDatabase } = require('../server/postgres-target');

const production = process.env.KU_PG_ALLOW_PRODUCTION === '1';
const SEED_ID = production ? 'ku-portal-production-v1' : 'ku-portal-staging-v1';
const dsn = process.env.KU_PG_MIGRATION_URL || '';
const dataDir = path.resolve(process.env.KU_DATA_DIR || '/var/lib/ku-portal/data');
const credentialFile = path.join(dataDir, 'initial-accounts.txt');
const pendingFile = credentialFile + '.pending';
const allowSeed = process.env.KU_PG_ALLOW_FRESH_SEED === '1';
const groups = ['ИСУ2026-1', 'БТ2026-1'];

if (!dsn) throw new Error('Set KU_PG_MIGRATION_URL to an allowed PostgreSQL database');
if (!allowSeed) throw new Error('Set KU_PG_ALLOW_FRESH_SEED=1 to initialize an empty database');

const accounts = [
  { id: 'std_1', role: 'student', login: 'STD0001', email: 'student1@example.invalid', group: groups[0], first: 'Тестовый', last: 'Студент 1' },
  { id: 'std_2', role: 'student', login: 'STD0002', email: 'student2@example.invalid', group: groups[1], first: 'Тестовый', last: 'Студент 2' },
  { id: 'tch_1', role: 'teacher', login: 'TCH0001', email: 'teacher1@example.invalid', group: groups[0], first: 'Тестовый', last: 'Преподаватель 1' },
  { id: 'tch_2', role: 'teacher', login: 'TCH0002', email: 'teacher2@example.invalid', group: groups[1], first: 'Тестовый', last: 'Преподаватель 2' },
  { id: 'stf_1', role: 'staff', login: 'STF0001', email: 'admin1@example.invalid', first: 'Тестовый', last: 'Администратор 1', kind: 'Глобальный администратор' },
  { id: 'stf_2', role: 'staff', login: 'STF0002', email: 'admin2@example.invalid', first: 'Тестовый', last: 'Администратор 2', kind: 'Глобальный администратор' },
  { id: 'stf_3', role: 'staff', login: 'STF0003', email: 'groupadmin1@example.invalid', first: 'Тестовый', last: 'Администратор группы 1', group: groups[0], kind: 'Администратор группы' },
  { id: 'stf_4', role: 'staff', login: 'STF0004', email: 'groupadmin2@example.invalid', first: 'Тестовый', last: 'Администратор группы 2', group: groups[1], kind: 'Администратор группы' },
];
for (const account of accounts) account.password = crypto.randomBytes(18).toString('base64url');
for (const account of accounts) setPasswordSync(account, account.password);

function quoteIdentifier(value) { return '"' + String(value).replaceAll('"', '""') + '"'; }
function expectedIds(rows) { return rows.length === accounts.length && accounts.every(account => rows.some(row => row.id === account.id)); }

async function main() {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const pool = new Pool({ connectionString: dsn, max: 1, connectionTimeoutMillis: 5000 });
  let pendingWritten = false;
  let committed = false;
  try {
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [SEED_ID]);
      const { rows: dbRows } = await client.query('SELECT current_database() AS name');
      const database = dbRows[0].name;
      if (!isAllowedPostgresDatabase(database)) throw new Error(`Refusing database ${database}: production requires KU_PG_ALLOW_PRODUCTION=1 and a *_production name`);
      const { rows: migrationRows } = await client.query("SELECT EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version='006') AS migrated");
      if (!migrationRows[0].migrated) throw new Error('Apply PostgreSQL migrations through 006 first');

      const { rows: markerRows } = await client.query('SELECT seed_id FROM ku_meta.bootstrap_state WHERE seed_id=$1', [SEED_ID]);
      if (markerRows.length) {
        if (!production) {
          const { rows: existing } = await client.query('SELECT id FROM portal.users ORDER BY id');
          if (!expectedIds(existing)) throw new Error('Bootstrap marker exists, but the expected eight staging accounts are missing or changed');
          if (!fs.existsSync(credentialFile) && fs.existsSync(pendingFile)) fs.renameSync(pendingFile, credentialFile);
          if (!fs.existsSync(credentialFile)) throw new Error('Initial credentials file is missing; reset account passwords through the portal admin instead of reseeding');
        }
        process.stdout.write(JSON.stringify({ mode: 'already-seeded', database, accounts: 8 }) + '\n');
        return;
      }
      if (fs.existsSync(credentialFile)) throw new Error('Credential file already exists but the database has no bootstrap marker; refusing to overwrite either state');

      const { rows: tableRows } = await client.query(`
        SELECT schemaname, tablename FROM pg_catalog.pg_tables
        WHERE schemaname IN ('portal', 'exam_sync', 'results') ORDER BY schemaname, tablename`);
      const nonempty = [];
      for (const row of tableRows) {
        if ((row.schemaname === 'portal' && row.tablename === 'roles') || row.tablename === 'sync_state') continue;
        const count = await client.query(`SELECT count(*)::int AS n FROM ${quoteIdentifier(row.schemaname)}.${quoteIdentifier(row.tablename)}`);
        if (count.rows[0].n > 0) nonempty.push(`${row.schemaname}.${row.tablename}`);
      }
      if (nonempty.length) throw new Error(`Fresh seed requires empty application tables; existing rows found in ${nonempty.join(', ')}`);

      const lines = [
        `KU Portal — первичные учётные записи ${production ? 'новой production-базы' : 'staging-базы'}`,
        `База: ${database}`,
        'Пароли сгенерированы случайно. Передайте их пользователям лично; не публикуйте этот файл.',
        '',
        'Логин | Тип | Группа | Пароль',
        ...accounts.map(account => [account.login, account.kind || (account.role === 'student' ? 'Студент' : 'Преподаватель'), account.group || '—', account.password].join(' | ')),
        '',
      ];
      fs.writeFileSync(pendingFile, lines.join('\n'), { mode: 0o600, flag: 'wx' });
      fs.chmodSync(pendingFile, 0o600);
      pendingWritten = true;

      await client.query('BEGIN');
      for (const code of groups) {
        const match = /^(\D+)(\d{4})-(\d+)$/.exec(code);
        await client.query(`INSERT INTO portal.groups(code,direction,cohort_year,group_number,is_legacy,attributes)
          VALUES ($1,$2,$3,$4,false,$5::jsonb)`, [code, match[1], Number(match[2]), Number(match[3]), JSON.stringify({ source: production ? 'fresh-production-bootstrap' : 'fresh-staging-bootstrap' })]);
      }
      for (const account of accounts) {
        await client.query(`INSERT INTO portal.users(id,role,login,email,password_hash,password_salt,password_algorithm,group_code,program,first_name,last_name,department,created_at,attributes)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ku',$9,$10,$11,$12,$13::jsonb)`, [
          account.id, account.role, account.login, account.email, account.passHash, account.salt, account.passAlgo,
          account.role === 'student' ? account.group : null, account.first, account.last, production ? 'KU Portal' : 'Staging', new Date(), JSON.stringify({ synthetic: true, fio: `${account.last} ${account.first}`, accountKind: account.kind || account.role }),
        ]);
        await client.query('INSERT INTO portal.access_grants(user_id,grant_hash) VALUES ($1,$2)', [account.id, crypto.randomBytes(16).toString('hex')]);
      }
      for (const [teacherId, groupCode] of [['tch_1', groups[0]], ['tch_2', groups[1]]]) {
        await client.query('INSERT INTO portal.teacher_group_assignments(teacher_id,group_code) VALUES ($1,$2)', [teacherId, groupCode]);
      }
      for (const userId of ['stf_1', 'stf_2']) {
        await client.query("INSERT INTO portal.scoped_permissions(user_id,permission,scope_type,scope_id) VALUES ($1,'admin','global','*')", [userId]);
      }
      for (const [userId, groupCode] of [['stf_3', groups[0]], ['stf_4', groups[1]]]) {
        await client.query("INSERT INTO portal.scoped_permissions(user_id,permission,scope_type,scope_id) VALUES ($1,'admin','group',$2)", [userId, groupCode]);
      }

      await client.query(`INSERT INTO portal.academic_terms(id,name,starts_on,ends_on,attributes)
        VALUES ('seed-2026-fall','Демонстрационный семестр 2026',DATE '2026-09-01',DATE '2026-12-31','{"synthetic":true}'::jsonb)`);
      const subjects = [
        { id: 'seed-english', teacher: 'tch_1', group: groups[0], name: 'Английский язык', discipline: 'english', offering: 'seed-course-english', schedule: 'seed-schedule-english', assessment: 'seed-assessment-english' },
        { id: 'seed-databases', teacher: 'tch_2', group: groups[1], name: 'Базы данных', discipline: 'databases', offering: 'seed-course-databases', schedule: 'seed-schedule-databases', assessment: 'seed-assessment-databases' },
      ];
      for (const subject of subjects) {
        await client.query('INSERT INTO portal.subjects(id,teacher_id,name,discipline,attributes) VALUES ($1,$2,$3,$4,$5::jsonb)', [subject.id, subject.teacher, subject.name, subject.discipline, '{"synthetic":true}']);
        await client.query('INSERT INTO portal.course_offerings(id,subject_id,term_id,teacher_id,name,attributes) VALUES ($1,$2,$3,$4,$5,$6::jsonb)', [subject.offering, subject.id, 'seed-2026-fall', subject.teacher, subject.name, '{"synthetic":true}']);
        await client.query('INSERT INTO portal.course_groups(offering_id,group_code) VALUES ($1,$2)', [subject.offering, subject.group]);
        await client.query(`INSERT INTO portal.schedule_entries(id,subject_id,teacher_id,group_code,weekday,starts_at,ends_at,lesson_type,room,attributes)
          VALUES ($1,$2,$3,$4,1,'09:00','10:30','Практика',$5,'{"synthetic":true}'::jsonb)`, [subject.schedule, subject.id, subject.teacher, subject.group, subject.group === groups[0] ? 'Аудитория 101' : 'Аудитория 202']);
        await client.query('INSERT INTO portal.assessments(id,subject_id,title,assessment_type,due_on,attributes) VALUES ($1,$2,$3,\'quiz\',DATE \'2026-12-15\',$4::jsonb)', [subject.assessment, subject.id, `Вводный тест: ${subject.name}`, '{"synthetic":true}']);
        const student = subject.group === groups[0] ? 'std_1' : 'std_2';
        await client.query(`INSERT INTO portal.grades(id,student_id,subject_id,teacher_id,assessment_id,score,recorded_on,attributes)
          VALUES ($1,$2,$3,$4,$5,85,DATE '2026-12-01','{"synthetic":true}'::jsonb)`, [`seed-grade-${student}`, student, subject.id, subject.teacher, subject.assessment]);
        const channelId = `s:${subject.id}`;
        await client.query('INSERT INTO portal.channels(id,kind,subject_id,attributes) VALUES ($1,\'subject\',$2,$3::jsonb)', [channelId, subject.id, '{"synthetic":true}']);
        await client.query('INSERT INTO portal.channel_members(channel_id,user_id) VALUES ($1,$2),($1,$3)', [channelId, subject.teacher, student]);
        await client.query(`INSERT INTO portal.messages(id,channel_id,sender_id,body,sent_at,attributes)
          VALUES ($1,$2,$3,$4,now(),'{"synthetic":true}'::jsonb)`, [`seed-message-${subject.id}`, channelId, subject.teacher, `Учебный канал для группы ${subject.group}. Это демонстрационные данные.`]);
      }

      // Reuse the same portal credentials for the exam service and link both
      // services back to the portal account IDs.
      for (const account of accounts.filter(row => ['student', 'teacher'].includes(row.role))) {
        await client.query(`INSERT INTO exam_sync.users(id,portal_user_id,login,name,role,password_hash,password_salt,password_algorithm,profile)
          VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8::jsonb)`, [account.id, account.login, `${account.first} ${account.last}`, account.role, account.passHash, account.salt, account.passAlgo, JSON.stringify({ synthetic: true })]);
      }
      await client.query(`INSERT INTO exam_sync.tests(id,owner_id,title,kind,definition,updated_at)
        VALUES ('test-session-check-1','tch_1','Тестовый экзамен для проверки сессии','test',$1::jsonb,now())`, [JSON.stringify({
        id: 'test-session-check-1',
        ownerId: 'tch_1',
        title: 'Тестовый экзамен для проверки сессии',
        description: 'Пробный экзамен без расписания и ограничения по времени — график задаётся преподавателем вручную.',
        examType: 'session',
        timeLimit: 0,
        passPercent: 60,
        shuffle: false,
        showAnswers: true,
        synthetic: true,
        questions: [
          { id: 'q1', type: 'single', text: 'Какой протокол используется для защищённой передачи данных в браузере (и обязателен для камеры)?', options: ['HTTP', 'HTTPS', 'FTP', 'Telnet'], correct: 1, points: 2 },
          { id: 'q2', type: 'tf', text: 'Во время онлайн-сессии преподаватель допускает студентов через зал ожидания.', correct: true, points: 2 },
          { id: 'q3', type: 'multi', text: 'Выберите элементы, которые проверяются при входе в экзаменационную сессию на ПК:', options: ['Веб-камера', 'Весь экран устройства', 'Доступ к принтеру', 'Согласие на прокторинг'], correct: [0, 1, 3], points: 2 },
          { id: 'q4', type: 'input', text: 'Сколько будет 7 × 8? Введите число.', answers: ['56'], points: 2 },
          { id: 'q5', type: 'gaps', text: 'Заполните пропуск в предложении.', body: 'Столица Казахстана — [Астана].', points: 2, caseSensitive: false },
        ],
      })]);
      await client.query(`INSERT INTO exam_sync.rooms(id,owner_id,title,starts_at,ends_at,room_data)
        VALUES ('room-session-check-1','tch_1','Тестовая сессия (проверка)',NULL,NULL,$1::jsonb)`, [JSON.stringify({
        id: 'room-session-check-1',
        ownerId: 'tch_1',
        title: 'Тестовая сессия (проверка)',
        description: 'Новая тестовая сессия без графика и ограничения по времени — время и расписание задаются вручную.',
        forSession: true,
        open: true,
        durMode: 'none',
        examStart: '',
        startAt: null,
        endAt: null,
        groups: [],
        subgroups: [],
        courses: [],
        createdAt: Date.now(),
        test: { on: true, testIds: ['test-session-check-1'], max: 10 },
        writing: { on: false, prompt: '', minWords: 0, max: 0, minutes: 0 },
        speaking: { on: false, prompt: '', minutes: 5, max: 0, order: 'after' },
        synthetic: true,
      })]);

      for (const student of accounts.filter(row => row.role === 'student')) {
        const match = /^(\D+)(\d{4})-(\d+)$/.exec(student.group);
        await client.query(`INSERT INTO results.users(id,portal_user_id,username,role,direction,cohort_year,group_code,student_number,attributes)
          VALUES ($1,$1,$2,'student',$3,$4,$5,$6,$7::jsonb)`, [student.id, student.login, match[1], Number(match[2]), student.group, student.id.slice(-1), '{"synthetic":true}']);
      }
      await client.query(`INSERT INTO results.tests(id,title,owner_id,attributes)
        VALUES ('seed-results-test','Демонстрационный входной тест','tch_1','{"synthetic":true}'::jsonb)`);
      await client.query(`INSERT INTO results.components(id,test_id,skill,max_points,attributes)
        VALUES ('seed-reading','seed-results-test','reading',100,'{"synthetic":true}'::jsonb),
               ('seed-listening','seed-results-test','listening',100,'{"synthetic":true}'::jsonb)`);
      for (const [studentId, total, reading, listening] of [['std_1', 165, 85, 80], ['std_2', 172, 88, 84]]) {
        const resultId = `seed-result-${studentId}`;
        await client.query('INSERT INTO results.results(id,user_id,test_id,total_score,attributes) VALUES ($1,$2,\'seed-results-test\',$3,$4::jsonb)', [resultId, studentId, total, '{"synthetic":true}']);
        await client.query('INSERT INTO results.scores(result_id,component_id,points) VALUES ($1,\'seed-reading\',$2),($1,\'seed-listening\',$3)', [resultId, reading, listening]);
      }

      await client.query('INSERT INTO ku_meta.bootstrap_state(seed_id,attributes) VALUES ($1,$2::jsonb)', [SEED_ID, JSON.stringify({ database, accountCount: accounts.length, importedOldData: false, production })]);
      await client.query('COMMIT');
      committed = true;
      fs.renameSync(pendingFile, credentialFile);
      pendingWritten = false;
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [SEED_ID]);
      process.stdout.write(JSON.stringify({ mode: production ? 'fresh-production-seeded' : 'fresh-staging-seeded', database, accounts: { students: 2, teachers: 2, globalAdmins: 2, groupAdmins: 2, total: 8 }, connectedSystems: ['portal', 'exam_sync', 'results'], importedOldData: false }) + '\n');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally { client.release(); }
  } finally {
    if (pendingWritten && !committed) { try { fs.rmSync(pendingFile, { force: true }); } catch {} }
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`[postgres-bootstrap] ${error.message}\n`);
  process.exitCode = 1;
});
