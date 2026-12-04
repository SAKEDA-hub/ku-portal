#!/usr/bin/env node
'use strict';

// Expand the small fresh-database bootstrap into five synthetic students and
// five teachers. Existing production staff accounts and their credentials are
// kept. This is a one-time, transactional operation; it never imports old data.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { setPasswordSync } = require('../server/security');
const { isAllowedPostgresDatabase } = require('../server/postgres-target');

const dsn = process.env.KU_PG_MIGRATION_URL || '';
const production = process.env.KU_PG_ALLOW_PRODUCTION === '1';
const dataDir = path.resolve(process.env.KU_DATA_DIR || '/var/lib/ku-portal/data');
const credentialFile = path.join(dataDir, 'initial-accounts.txt');
const pendingFile = credentialFile + '.samples-pending';
const seedId = production ? 'ku-portal-production-samples-v2' : 'ku-portal-staging-samples-v2';
const groups = { isu: 'ИСУ2026-1', bt: 'БТ2026-1' };

const accounts = [
  { id:'std_1', role:'student', login:'ISU001', group:groups.isu, first:'Әлихан', last:'Жүнісов', middle:'Нұрланұлы' },
  { id:'std_3', role:'student', login:'ISU002', group:groups.isu, first:'Дана', last:'Омарова', middle:'Серікқызы' },
  { id:'std_4', role:'student', login:'ISU003', group:groups.isu, first:'Нұрдәулет', last:'Қасымов', middle:'Ермекұлы' },
  { id:'std_2', role:'student', login:'BT001', group:groups.bt, first:'Айдана', last:'Сәрсенова', middle:'Болатқызы' },
  { id:'std_5', role:'student', login:'BT002', group:groups.bt, first:'Руслан', last:'Әбілов', middle:'Маратұлы' },
  { id:'tch_1', role:'teacher', login:'ISU004', group:groups.isu, first:'Айгүл', last:'Мусина', middle:'Қайратқызы', subject:'Английский язык' },
  { id:'tch_3', role:'teacher', login:'ISU005', group:groups.isu, first:'Тимур', last:'Валиев', middle:'Сергеевич', subject:'Алгоритмы и структуры данных' },
  { id:'tch_5', role:'teacher', login:'ISU006', group:groups.isu, first:'Арман', last:'Әлімжанов', middle:'Серікұлы', subject:'Проектирование информационных систем' },
  { id:'tch_2', role:'teacher', login:'BT003', group:groups.bt, first:'Гүлнар', last:'Исабаева', middle:'Талғатқызы', subject:'Базы данных' },
  { id:'tch_4', role:'teacher', login:'BT004', group:groups.bt, first:'Мадина', last:'Қуанышбаева', middle:'Ерланқызы', subject:'Генетика' },
];

const subjects = [
  { id:'seed-english', teacher:'tch_1', group:groups.isu, name:'Английский язык', discipline:'english', offering:'seed-course-english', schedule:'seed-schedule-english', assessment:'seed-assessment-english', day:0, start:'09:00', end:'10:30', room:'Аудитория 101' },
  { id:'seed-databases', teacher:'tch_2', group:groups.bt, name:'Базы данных', discipline:'databases', offering:'seed-course-databases', schedule:'seed-schedule-databases', assessment:'seed-assessment-databases', day:0, start:'09:00', end:'10:30', room:'Аудитория 202' },
  { id:'sample-algorithms', teacher:'tch_3', group:groups.isu, name:'Алгоритмы и структуры данных', discipline:'programming', offering:'sample-course-algorithms', schedule:'sample-schedule-algorithms', assessment:'sample-assessment-algorithms', day:2, start:'11:00', end:'12:30', room:'Аудитория 103' },
  { id:'sample-genetics', teacher:'tch_4', group:groups.bt, name:'Генетика', discipline:'biology', offering:'sample-course-genetics', schedule:'sample-schedule-genetics', assessment:'sample-assessment-genetics', day:3, start:'14:00', end:'15:30', room:'Лаборатория 204' },
  { id:'sample-is-design', teacher:'tch_5', group:groups.isu, name:'Проектирование информационных систем', discipline:'information-systems', offering:'sample-course-is-design', schedule:'sample-schedule-is-design', assessment:'sample-assessment-is-design', day:4, start:'10:00', end:'11:30', room:'Аудитория 105' },
];

const studentScores = {
  std_1: { 'seed-english':85, 'sample-algorithms':91, 'sample-is-design':88 },
  std_3: { 'seed-english':90, 'sample-algorithms':84, 'sample-is-design':93 },
  std_4: { 'seed-english':78, 'sample-algorithms':87, 'sample-is-design':89 },
  std_2: { 'seed-databases':85, 'sample-genetics':92 },
  std_5: { 'seed-databases':88, 'sample-genetics':81 },
};
const adminAccounts = [
  { login:'STF0001', role:'Глобальный администратор', fio:'Тестовый Администратор 1', group:'—' },
  { login:'STF0002', role:'Глобальный администратор', fio:'Тестовый Администратор 2', group:'—' },
  { login:'STF0003', role:'Администратор группы', fio:'Тестовый Администратор группы 1', group:groups.isu },
  { login:'STF0004', role:'Администратор группы', fio:'Тестовый Администратор группы 2', group:groups.bt },
];

if (!dsn) throw new Error('Set KU_PG_MIGRATION_URL');
if (!production) throw new Error('This provisioner is reserved for an explicitly enabled production database');

const fio = account => [account.last, account.first, account.middle].filter(Boolean).join(' ');
const shortRole = account => account.role === 'student' ? 'Студент' : 'Преподаватель';
function writeCredentialFile(passwords, oldText, database) {
  const lines = oldText.split(/\r?\n/);
  const oldAdminRows = new Map();
  for (const line of lines) {
    const parts = line.split(' | ');
    if (parts.length >= 4 && /^STF000[1-4]$/.test(parts[0])) oldAdminRows.set(parts[0], parts[3]);
  }
  for (const admin of adminAccounts) if (!oldAdminRows.has(admin.login)) {
    throw new Error(`Existing credential file has no ${admin.login} row; refusing to replace it`);
  }
  const output = [
    'KU Portal — синтетические аккаунты и первичные учётные записи администраторов',
    `База: ${database}`,
    'Студенческие и преподавательские пароли обновлены. Передайте каждому пользователю лично; не публикуйте файл.',
    '',
    'Логин | Тип | ФИО | Группа / направление | Пароль',
    ...accounts.map(account => [account.login, shortRole(account), fio(account), account.group, passwords.get(account.id)].join(' | ')),
    ...adminAccounts.map(admin => [admin.login, admin.role, admin.fio, admin.group, oldAdminRows.get(admin.login)].join(' | ')),
    '',
  ];
  fs.writeFileSync(pendingFile, output.join('\n'), { mode:0o600, flag:'wx' });
  fs.chmodSync(pendingFile, 0o600);
}
function installCredentialFile() {
  fs.copyFileSync(pendingFile, credentialFile);
  fs.chmodSync(credentialFile, 0o600);
  fs.rmSync(pendingFile, { force:true });
}

async function main() {
  fs.mkdirSync(dataDir, { recursive:true, mode:0o700 });
  fs.chmodSync(dataDir, 0o700);
  const pool = new Pool({ connectionString:dsn, max:1, connectionTimeoutMillis:5000 });
  let pendingWritten = false;
  let committed = false;
  try {
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [seedId]);
      const { rows: target } = await client.query(`SELECT current_database() AS name,
        EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version='006') AS migrated`);
      const database = target[0].name;
      if (!isAllowedPostgresDatabase(database)) throw new Error(`Refusing database ${database}`);
      if (!target[0].migrated) throw new Error('Apply PostgreSQL migrations through 006 first');
      const { rows: bootstrap } = await client.query('SELECT 1 FROM ku_meta.bootstrap_state WHERE seed_id=$1', ['ku-portal-production-v1']);
      if (!bootstrap.length) throw new Error('The fresh production bootstrap marker is missing; refusing to provision accounts');
      const { rows: marker } = await client.query('SELECT 1 FROM ku_meta.bootstrap_state WHERE seed_id=$1', [seedId]);
      if (marker.length && fs.existsSync(pendingFile)) installCredentialFile();
      if (marker.length) {
        const credentialText = fs.existsSync(credentialFile) ? fs.readFileSync(credentialFile, 'utf8') : '';
        const credentialLogins = new Set(credentialText.split(/\r?\n/).map(line => line.split(' | ')[0]));
        const { rows: provisioned } = await client.query('SELECT id,login FROM portal.users WHERE id=ANY($1::text[])', [accounts.map(account => account.id)]);
        const provisionedLogins = new Map(provisioned.map(row => [row.id,row.login]));
        const databaseReady = accounts.every(account => provisionedLogins.get(account.id) === account.login);
        const credentialsReady = accounts.every(account => credentialLogins.has(account.login));
        if (databaseReady && credentialsReady) {
          process.stdout.write(JSON.stringify({ mode:'already-provisioned', database, students:5, teachers:5, credentialLogins:accounts.map(account => account.login) }) + '\n');
          return;
        }
      }
      if (!fs.existsSync(credentialFile)) throw new Error('Initial credential file is missing; refusing to change production accounts');
      const oldText = fs.readFileSync(credentialFile, 'utf8');
      const passwords = new Map();
      for (const account of accounts) {
        account.password = crypto.randomBytes(18).toString('base64url');
        setPasswordSync(account, account.password);
        passwords.set(account.id, account.password);
      }
      if (fs.existsSync(pendingFile)) fs.rmSync(pendingFile, { force:true });
      writeCredentialFile(passwords, oldText, database);
      pendingWritten = true;

      await client.query('BEGIN');
      for (const code of Object.values(groups)) {
        const match = /^(\D+)(\d{4})-(\d+)$/.exec(code);
        await client.query(`INSERT INTO portal.groups(code,direction,cohort_year,group_number,is_legacy,attributes)
          VALUES ($1,$2,$3,$4,false,'{"synthetic":true}'::jsonb) ON CONFLICT(code) DO NOTHING`, [code,match[1],Number(match[2]),Number(match[3])]);
      }
      for (const account of accounts) {
        const group = account.role === 'student' ? account.group : null;
        const email = `${account.id}@example.invalid`;
        const department = account.role === 'teacher' ? (account.group === groups.isu ? 'it' : 'bio') : 'KU Portal';
        await client.query(`INSERT INTO portal.users(id,role,login,email,password_hash,password_salt,password_algorithm,group_code,program,first_name,last_name,middle_name,department,created_at,attributes)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ku',$9,$10,$11,$12,now(),$13::jsonb)
          ON CONFLICT(id) DO UPDATE SET role=EXCLUDED.role,login=EXCLUDED.login,email=EXCLUDED.email,
            password_hash=EXCLUDED.password_hash,password_salt=EXCLUDED.password_salt,password_algorithm=EXCLUDED.password_algorithm,
            group_code=EXCLUDED.group_code,program=EXCLUDED.program,first_name=EXCLUDED.first_name,last_name=EXCLUDED.last_name,
            middle_name=EXCLUDED.middle_name,department=EXCLUDED.department,attributes=portal.users.attributes || EXCLUDED.attributes,updated_at=now()`,
        [account.id,account.role,account.login,email,account.passHash,account.salt,account.passAlgo,group,account.first,account.last,account.middle,department,JSON.stringify({synthetic:true,accountKind:account.role,course:account.group,fio:fio(account)})]);
        await client.query('INSERT INTO portal.access_grants(user_id,grant_hash) VALUES ($1,$2) ON CONFLICT(user_id) DO NOTHING', [account.id,crypto.randomBytes(16).toString('hex')]);
        await client.query('DELETE FROM portal.sessions WHERE user_id=$1', [account.id]);
        if (account.role === 'teacher') {
          await client.query('INSERT INTO portal.teacher_group_assignments(teacher_id,group_code) VALUES ($1,$2) ON CONFLICT DO NOTHING', [account.id,account.group]);
        }
        await client.query(`INSERT INTO exam_sync.users(id,portal_user_id,login,name,role,password_hash,password_salt,password_algorithm,profile)
          VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8::jsonb)
          ON CONFLICT(id) DO UPDATE SET portal_user_id=EXCLUDED.portal_user_id,login=EXCLUDED.login,name=EXCLUDED.name,
            role=EXCLUDED.role,password_hash=EXCLUDED.password_hash,password_salt=EXCLUDED.password_salt,
            password_algorithm=EXCLUDED.password_algorithm,profile=EXCLUDED.profile`,
        [account.id,account.login,fio(account),account.role,account.passHash,account.salt,account.passAlgo,JSON.stringify({synthetic:true,group:account.group})]);
        await client.query('DELETE FROM exam_sync.sessions WHERE user_id=$1', [account.id]);
        if (account.role === 'student') {
          const match = /^(\D+)(\d{4})-(\d+)$/.exec(account.group);
          const studentNumber = account.login.match(/(\d+)$/)[1];
          await client.query(`INSERT INTO results.users(id,portal_user_id,username,role,direction,cohort_year,group_code,student_number,attributes)
            VALUES ($1,$1,$2,'student',$3,$4,$5,$6,'{"synthetic":true}'::jsonb)
            ON CONFLICT(id) DO UPDATE SET portal_user_id=EXCLUDED.portal_user_id,username=EXCLUDED.username,role='student',
              direction=EXCLUDED.direction,cohort_year=EXCLUDED.cohort_year,group_code=EXCLUDED.group_code,
              student_number=EXCLUDED.student_number,attributes=results.users.attributes || EXCLUDED.attributes`,
          [account.id,account.login,match[1],Number(match[2]),account.group,studentNumber]);
        }
      }

      for (const subject of subjects) {
        await client.query(`INSERT INTO portal.subjects(id,teacher_id,name,discipline,attributes) VALUES ($1,$2,$3,$4,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET teacher_id=EXCLUDED.teacher_id,name=EXCLUDED.name,discipline=EXCLUDED.discipline,attributes=portal.subjects.attributes || EXCLUDED.attributes`,
        [subject.id,subject.teacher,subject.name,subject.discipline]);
        await client.query(`INSERT INTO portal.course_offerings(id,subject_id,term_id,teacher_id,name,attributes)
          VALUES ($1,$2,'seed-2026-fall',$3,$4,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,term_id=EXCLUDED.term_id,teacher_id=EXCLUDED.teacher_id,name=EXCLUDED.name`,
        [subject.offering,subject.id,subject.teacher,subject.name]);
        await client.query('INSERT INTO portal.course_groups(offering_id,group_code) VALUES ($1,$2) ON CONFLICT DO NOTHING', [subject.offering,subject.group]);
        await client.query(`INSERT INTO portal.schedule_entries(id,subject_id,teacher_id,group_code,weekday,starts_at,ends_at,lesson_type,room,attributes)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'Практика',$8,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,teacher_id=EXCLUDED.teacher_id,group_code=EXCLUDED.group_code,
            weekday=EXCLUDED.weekday,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,lesson_type=EXCLUDED.lesson_type,room=EXCLUDED.room`,
        [subject.schedule,subject.id,subject.teacher,subject.group,subject.day,subject.start,subject.end,subject.room]);
        await client.query(`INSERT INTO portal.assessments(id,subject_id,title,assessment_type,due_on,attributes)
          VALUES ($1,$2,$3,'quiz',DATE '2026-12-15','{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,title=EXCLUDED.title,assessment_type=EXCLUDED.assessment_type,due_on=EXCLUDED.due_on`,
        [subject.assessment,subject.id,`Контрольная работа: ${subject.name}`]);
        const channelId = `s:${subject.id}`;
        await client.query(`INSERT INTO portal.channels(id,kind,subject_id,attributes) VALUES ($1,'subject',$2,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET kind=EXCLUDED.kind,subject_id=EXCLUDED.subject_id`, [channelId,subject.id]);
        await client.query('INSERT INTO portal.channel_members(channel_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [channelId,subject.teacher]);
        for (const student of accounts.filter(account => account.role === 'student' && account.group === subject.group)) {
          await client.query('INSERT INTO portal.channel_members(channel_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [channelId,student.id]);
          const score = studentScores[student.id][subject.id];
          if (score == null) continue;
          const legacyId = (student.id === 'std_1' && subject.id === 'seed-english') ? 'seed-grade-std_1'
            : (student.id === 'std_2' && subject.id === 'seed-databases') ? 'seed-grade-std_2' : `sample-grade-${student.id}-${subject.id}`;
          await client.query(`INSERT INTO portal.grades(id,student_id,subject_id,teacher_id,assessment_id,score,recorded_on,attributes)
            VALUES ($1,$2,$3,$4,$5,$6,DATE '2026-12-03','{"synthetic":true}'::jsonb)
            ON CONFLICT(id) DO UPDATE SET student_id=EXCLUDED.student_id,subject_id=EXCLUDED.subject_id,teacher_id=EXCLUDED.teacher_id,
              assessment_id=EXCLUDED.assessment_id,score=EXCLUDED.score,recorded_on=EXCLUDED.recorded_on,attributes=EXCLUDED.attributes`,
          [legacyId,student.id,subject.id,subject.teacher,subject.assessment,score]);
        }
      }

      for (const student of accounts.filter(account => account.role === 'student')) {
        const scoreSet = Object.entries(studentScores[student.id]);
        const total = scoreSet.reduce((sum,[,score]) => sum+score,0);
        const reading = Math.round(total / scoreSet.length);
        const listening = Math.max(0,reading-3);
        const resultId = `sample-result-${student.id}`;
        await client.query(`INSERT INTO results.results(id,user_id,test_id,total_score,attributes)
          VALUES ($1,$2,'seed-results-test',$3,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET user_id=EXCLUDED.user_id,test_id=EXCLUDED.test_id,total_score=EXCLUDED.total_score,attributes=EXCLUDED.attributes`,
        [resultId,student.id,reading+listening]);
        await client.query(`INSERT INTO results.scores(result_id,component_id,points) VALUES ($1,'seed-reading',$2),($1,'seed-listening',$3)
          ON CONFLICT(result_id,component_id) DO UPDATE SET points=EXCLUDED.points`, [resultId,reading,listening]);
      }
      await client.query(`INSERT INTO ku_meta.bootstrap_state(seed_id,attributes) VALUES ($1,$2::jsonb)
        ON CONFLICT(seed_id) DO UPDATE SET attributes=ku_meta.bootstrap_state.attributes || EXCLUDED.attributes`,
      [seedId,JSON.stringify({database,students:5,teachers:5,synthetic:true,importedOldData:false})]);
      await client.query('COMMIT');
      committed = true;
      installCredentialFile();
      pendingWritten = false;
      const savedLogins = fs.readFileSync(credentialFile,'utf8').split(/\r?\n/).map(line => line.split(' | ')[0]);
      const credentialLogins = accounts.map(account => account.login);
      if (!credentialLogins.every(login => savedLogins.includes(login))) throw new Error('The sample account credentials file is missing expected logins after commit');
      process.stdout.write(JSON.stringify({mode:'production-samples-provisioned',database,students:5,teachers:5,subjects:subjects.length,credentialLogins,importedOldData:false})+'\n');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally { client.release(); }
  } finally {
    if (pendingWritten && !committed) { try { fs.rmSync(pendingFile,{force:true}); } catch {} }
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`[postgres-sample-accounts] ${error.message}\n`);
  process.exitCode = 1;
});
