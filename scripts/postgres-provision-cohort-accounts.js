#!/usr/bin/env node
'use strict';

// Idempotently replaces the old 10 synthetic sample accounts (std_1..std_5, tch_1..tch_5)
// with 4 new teachers (TCH2601..TCH2604) and 20 new students (10 in ISU-26-1, 10 in BT-26-1),
// with password equal to login, plus their subjects, schedules, weekly grades, channels,
// exam_sync and results rows. Preserves the 4 administrator accounts (STF0001..STF0004).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { setPasswordSync } = require('../server/security');
const { isAllowedPostgresDatabase } = require('../server/postgres-target');
const {
  COHORT_GROUPS,
  OLD_SAMPLE_USER_IDS,
  OLD_SAMPLE_SUBJECT_IDS,
  COHORT_TEACHERS,
  COHORT_SUBJECTS,
  COHORT_LESSONS,
  COHORT_GRADED_SUBJECTS,
  COHORT_STUDENTS,
  COHORT_GRADE_WEEKS,
  clampScore,
  fullFio,
} = require('../server/cohort-accounts');

const dsn = process.env.KU_PG_MIGRATION_URL || '';
const production = process.env.KU_PG_ALLOW_PRODUCTION === '1';
const dataDir = path.resolve(process.env.KU_DATA_DIR || '/var/lib/ku-portal/data');
const credentialFile = path.join(dataDir, 'initial-accounts.txt');
const seedId = production ? 'ku-portal-production-cohorts-26-1-v2' : 'ku-portal-staging-cohorts-26-1-v2';

const adminMeta = [
  { login: 'STF0001', role: 'Глобальный администратор', fio: 'Тестовый Администратор 1', group: '—' },
  { login: 'STF0002', role: 'Глобальный администратор', fio: 'Тестовый Администратор 2', group: '—' },
  { login: 'STF0003', role: 'Администратор группы', fio: 'Тестовый Администратор группы 1', group: 'ISU-26-1' },
  { login: 'STF0004', role: 'Администратор группы', fio: 'Тестовый Администратор группы 2', group: 'BT-26-1' },
];

if (!dsn) throw new Error('Set KU_PG_MIGRATION_URL');
if (!production) throw new Error('This provisioner is reserved for an explicitly enabled production database');

function rewriteCredentialsIfPresent(database) {
  if (!fs.existsSync(credentialFile)) return;
  const oldText = fs.readFileSync(credentialFile, 'utf8');
  const adminPasswords = new Map();
  for (const line of oldText.split(/\r?\n/)) {
    const parts = line.split(' | ');
    if (parts.length >= 4 && /^STF000[1-4]$/.test(parts[0])) {
      adminPasswords.set(parts[0], parts[parts.length - 1]);
    }
  }
  const output = [
    'KU Portal — актуальные учётные записи преподавателей, студентов и администраторов',
    `База: ${database}`,
    'Логин и пароль преподавателей (TCH2601–TCH2604) и студентов (ISU6651–ISU6660, BT3321–BT3330) совпадают.',
    '',
    'Логин | Тип | ФИО | Группа / направление | Пароль',
    ...COHORT_TEACHERS.map(t => [t.login, 'Преподаватель', fullFio(t), t.groups.join(', '), t.login].join(' | ')),
    ...COHORT_STUDENTS.map(s => [s.login, 'Студент', fullFio(s), s.group, s.login].join(' | ')),
    ...adminMeta.filter(a => adminPasswords.has(a.login)).map(a => [a.login, a.role, a.fio, a.group, adminPasswords.get(a.login)].join(' | ')),
    '',
  ];
  const tmp = credentialFile + '.cohort-v2-tmp';
  fs.writeFileSync(tmp, output.join('\n'), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, credentialFile);
  fs.chmodSync(credentialFile, 0o600);
}

async function main() {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const pool = new Pool({ connectionString: dsn, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [seedId]);
      const { rows: target } = await client.query(`SELECT current_database() AS name,
        EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version='006') AS migrated`);
      const database = target[0].name;
      if (!isAllowedPostgresDatabase(database)) throw new Error(`Refusing database ${database}`);
      if (!target[0].migrated) throw new Error('Apply PostgreSQL migrations through 006 first');

      const allNewIds = [...COHORT_TEACHERS.map(t => t.id), ...COHORT_STUDENTS.map(s => s.id)];
      const { rows: marker } = await client.query('SELECT 1 FROM ku_meta.bootstrap_state WHERE seed_id=$1', [seedId]);
      if (marker.length) {
        const { rows: existing } = await client.query('SELECT id FROM portal.users WHERE id=ANY($1::text[])', [allNewIds]);
        const { rows: oldLeft } = await client.query('SELECT id FROM portal.users WHERE id=ANY($1::text[])', [OLD_SAMPLE_USER_IDS]);
        if (existing.length === allNewIds.length && oldLeft.length === 0) {
          rewriteCredentialsIfPresent(database);
          process.stdout.write(JSON.stringify({ mode: 'already-provisioned', database, teachers: COHORT_TEACHERS.length, students: COHORT_STUDENTS.length }) + '\n');
          return;
        }
      }

      const { rows: termRows } = await client.query(`SELECT id FROM portal.academic_terms WHERE id='seed-2026-fall'`);
      const { rows: resultsTestRows } = await client.query(`SELECT id FROM results.tests WHERE id='seed-results-test'`);
      const hasResultsTest = resultsTestRows.length > 0;

      await client.query('BEGIN');

      if (!termRows.length) {
        await client.query(`INSERT INTO portal.academic_terms(id,name,starts_on,ends_on,attributes)
          VALUES ('seed-2026-fall','2026-2027 Осень',DATE '2026-09-01',DATE '2026-12-31','{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO NOTHING`);
      }

      for (const grp of Object.values(COHORT_GROUPS)) {
        await client.query(`INSERT INTO portal.groups(code,direction,cohort_year,group_number,is_legacy,attributes)
          VALUES ($1,$2,$3,$4,false,'{"synthetic":true}'::jsonb) ON CONFLICT(code) DO NOTHING`,
        [grp.code, grp.direction, grp.cohortYear, grp.groupNumber]);
      }

      // 1. Создаём 4 новых преподавателей
      for (const teacher of COHORT_TEACHERS) {
        const credObj = {};
        setPasswordSync(credObj, teacher.login);
        const email = `${teacher.id}@example.invalid`;
        const fio = fullFio(teacher);
        await client.query(`INSERT INTO portal.users(id,role,login,email,password_hash,password_salt,password_algorithm,group_code,program,first_name,last_name,middle_name,department,created_at,attributes)
          VALUES ($1,'teacher',$2,$3,$4,$5,$6,null,$7,$8,$9,$10,$11,now(),$12::jsonb)
          ON CONFLICT(id) DO UPDATE SET role='teacher',login=EXCLUDED.login,email=EXCLUDED.email,
            password_hash=EXCLUDED.password_hash,password_salt=EXCLUDED.password_salt,password_algorithm=EXCLUDED.password_algorithm,
            program=EXCLUDED.program,first_name=EXCLUDED.first_name,last_name=EXCLUDED.last_name,middle_name=EXCLUDED.middle_name,
            department=EXCLUDED.department,attributes=portal.users.attributes || EXCLUDED.attributes,updated_at=now()`,
        [teacher.id, teacher.login, email, credObj.passHash, credObj.salt, credObj.passAlgo,
          teacher.program || 'ku', teacher.first, teacher.last, teacher.middle, teacher.dept || 'KU Portal',
          JSON.stringify({ synthetic: true, accountKind: 'teacher', fio })]);
        await client.query('INSERT INTO portal.access_grants(user_id,grant_hash) VALUES ($1,$2) ON CONFLICT(user_id) DO NOTHING',
          [teacher.id, crypto.randomBytes(16).toString('hex')]);
        for (const groupCode of teacher.groups) {
          await client.query('INSERT INTO portal.teacher_group_assignments(teacher_id,group_code) VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [teacher.id, groupCode]);
        }
        await client.query(`INSERT INTO exam_sync.users(id,portal_user_id,login,name,role,password_hash,password_salt,password_algorithm,profile)
          VALUES ($1,$1,$2,$3,'teacher',$4,$5,$6,$7::jsonb)
          ON CONFLICT(id) DO UPDATE SET portal_user_id=EXCLUDED.portal_user_id,login=EXCLUDED.login,name=EXCLUDED.name,
            password_hash=EXCLUDED.password_hash,password_salt=EXCLUDED.password_salt,password_algorithm=EXCLUDED.password_algorithm,profile=EXCLUDED.profile`,
        [teacher.id, teacher.login, fio, credObj.passHash, credObj.salt, credObj.passAlgo, JSON.stringify({ synthetic: true, groups: teacher.groups })]);
      }

      // 2. Создаём/обновляем 20 новых студентов (10 в ISU-26-1, 10 в BT-26-1)
      for (const student of COHORT_STUDENTS) {
        const credObj = {};
        setPasswordSync(credObj, student.login);
        const email = `${student.id}@example.invalid`;
        const fio = fullFio(student);
        await client.query(`INSERT INTO portal.users(id,role,login,email,password_hash,password_salt,password_algorithm,group_code,program,first_name,last_name,middle_name,department,created_at,attributes)
          VALUES ($1,'student',$2,$3,$4,$5,$6,$7,'ku',$8,$9,$10,'KU Portal',now(),$11::jsonb)
          ON CONFLICT(id) DO UPDATE SET login=EXCLUDED.login,email=EXCLUDED.email,
            password_hash=EXCLUDED.password_hash,password_salt=EXCLUDED.password_salt,password_algorithm=EXCLUDED.password_algorithm,
            group_code=EXCLUDED.group_code,first_name=EXCLUDED.first_name,last_name=EXCLUDED.last_name,middle_name=EXCLUDED.middle_name,
            attributes=portal.users.attributes || EXCLUDED.attributes,updated_at=now()`,
        [student.id, student.login, email, credObj.passHash, credObj.salt, credObj.passAlgo, student.group,
          student.first, student.last, student.middle, JSON.stringify({ synthetic: true, accountKind: 'student', course: student.group, fio })]);
        await client.query('INSERT INTO portal.access_grants(user_id,grant_hash) VALUES ($1,$2) ON CONFLICT(user_id) DO NOTHING',
          [student.id, crypto.randomBytes(16).toString('hex')]);
        await client.query(`INSERT INTO exam_sync.users(id,portal_user_id,login,name,role,password_hash,password_salt,password_algorithm,profile)
          VALUES ($1,$1,$2,$3,'student',$4,$5,$6,$7::jsonb)
          ON CONFLICT(id) DO UPDATE SET portal_user_id=EXCLUDED.portal_user_id,login=EXCLUDED.login,name=EXCLUDED.name,
            password_hash=EXCLUDED.password_hash,password_salt=EXCLUDED.password_salt,password_algorithm=EXCLUDED.password_algorithm,profile=EXCLUDED.profile`,
        [student.id, student.login, fio, credObj.passHash, credObj.salt, credObj.passAlgo, JSON.stringify({ synthetic: true, group: student.group })]);

        const grpMeta = student.group === 'ISU-26-1' ? COHORT_GROUPS.isu : COHORT_GROUPS.bt;
        const studentNumber = student.login.match(/(\d+)$/)[1];
        await client.query(`INSERT INTO results.users(id,portal_user_id,username,role,direction,cohort_year,group_code,student_number,attributes)
          VALUES ($1,$1,$2,'student',$3,$4,$5,$6,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET portal_user_id=EXCLUDED.portal_user_id,username=EXCLUDED.username,role='student',
            direction=EXCLUDED.direction,cohort_year=EXCLUDED.cohort_year,group_code=EXCLUDED.group_code,
            student_number=EXCLUDED.student_number,attributes=results.users.attributes || EXCLUDED.attributes`,
        [student.id, student.login, grpMeta.direction, grpMeta.cohortYear, student.group, studentNumber]);

        if (hasResultsTest) {
          const avg = Math.round(student.scores.reduce((s, v) => s + v, 0) / student.scores.length);
          const listening = Math.max(0, avg - 3);
          const resultId = `cohort-result-${student.id}`;
          await client.query(`INSERT INTO results.results(id,user_id,test_id,total_score,attributes)
            VALUES ($1,$2,'seed-results-test',$3,'{"synthetic":true}'::jsonb)
            ON CONFLICT(id) DO UPDATE SET total_score=EXCLUDED.total_score,attributes=EXCLUDED.attributes`,
          [resultId, student.id, avg + listening]);
          await client.query(`INSERT INTO results.scores(result_id,component_id,points) VALUES ($1,'seed-reading',$2),($1,'seed-listening',$3)
            ON CONFLICT(result_id,component_id) DO UPDATE SET points=EXCLUDED.points`, [resultId, avg, listening]);
        }
      }

      // 3. Предметы, курсы, каналы и контрольные новых 4 преподавателей
      for (const sub of COHORT_SUBJECTS) {
        const offeringId = `offering-${sub.id}`;
        const assessmentId = `assessment-${sub.id}`;
        const channelId = `s:${sub.id}`;
        await client.query(`INSERT INTO portal.subjects(id,teacher_id,name,discipline,attributes)
          VALUES ($1,$2,$3,$4,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET teacher_id=EXCLUDED.teacher_id,name=EXCLUDED.name,discipline=EXCLUDED.discipline`,
        [sub.id, sub.teacherId, sub.name, sub.discipline]);
        await client.query(`INSERT INTO portal.course_offerings(id,subject_id,term_id,teacher_id,name,attributes)
          VALUES ($1,$2,'seed-2026-fall',$3,$4,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,teacher_id=EXCLUDED.teacher_id,name=EXCLUDED.name`,
        [offeringId, sub.id, sub.teacherId, sub.name]);
        await client.query(`INSERT INTO portal.assessments(id,subject_id,title,assessment_type,due_on,attributes)
          VALUES ($1,$2,$3,'quiz',DATE '2026-12-15','{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,title=EXCLUDED.title`,
        [assessmentId, sub.id, `Контрольная работа: ${sub.name}`]);
        await client.query(`INSERT INTO portal.channels(id,kind,subject_id,attributes)
          VALUES ($1,'subject',$2,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET kind=EXCLUDED.kind,subject_id=EXCLUDED.subject_id`, [channelId, sub.id]);
        await client.query('INSERT INTO portal.channel_members(channel_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
          [channelId, sub.teacherId]);
        for (const groupCode of sub.groups) {
          await client.query('INSERT INTO portal.course_groups(offering_id,group_code) VALUES ($1,$2) ON CONFLICT DO NOTHING',
            [offeringId, groupCode]);
          for (const stu of COHORT_STUDENTS.filter(s => s.group === groupCode)) {
            await client.query('INSERT INTO portal.channel_members(channel_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
              [channelId, stu.id]);
          }
        }
      }

      // 4. Расписание новых 4 преподавателей для ISU-26-1 и BT-26-1
      for (const ls of COHORT_LESSONS) {
        await client.query(`INSERT INTO portal.schedule_entries(id,subject_id,teacher_id,group_code,weekday,starts_at,ends_at,lesson_type,room,attributes)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'{"synthetic":true}'::jsonb)
          ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,teacher_id=EXCLUDED.teacher_id,group_code=EXCLUDED.group_code,
            weekday=EXCLUDED.weekday,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,lesson_type=EXCLUDED.lesson_type,room=EXCLUDED.room`,
        [ls.id, ls.subjectId, ls.teacherId, ls.group, ls.day, ls.start, ls.end, ls.type, ls.room]);
      }

      // 5. Недельные оценки (недели 5, 10, 14) для всех 20 студентов
      const subjById = new Map(COHORT_SUBJECTS.map(s => [s.id, s]));
      for (const stu of COHORT_STUDENTS) {
        const subIds = COHORT_GRADED_SUBJECTS[stu.group] || [];
        for (let idx = 0; idx < subIds.length; idx++) {
          const sub = subjById.get(subIds[idx]);
          const baseScore = stu.scores[idx];
          if (!sub || baseScore == null) continue;
          const assessmentId = `assessment-${sub.id}`;
          for (const wk of COHORT_GRADE_WEEKS) {
            const gradeId = `cohort-grade-${stu.id}-${sub.id}-w${wk.week}`;
            const sc = clampScore(baseScore + wk.delta);
            await client.query(`INSERT INTO portal.grades(id,student_id,subject_id,teacher_id,assessment_id,score,recorded_on,attributes)
              VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::jsonb)
              ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,teacher_id=EXCLUDED.teacher_id,
                assessment_id=EXCLUDED.assessment_id,score=EXCLUDED.score,recorded_on=EXCLUDED.recorded_on,attributes=EXCLUDED.attributes`,
            [gradeId, stu.id, sub.id, sub.teacherId, assessmentId, sc, wk.date, JSON.stringify({ synthetic: true, week: wk.week })]);
          }
        }
      }

      // 6. Удаляем старые 10 синтетических аккаунтов (std_1..std_5, tch_1..tch_5) и их старые предметы/расписание/оценки
      // Администраторы STF0001..STF0004 (stf_1..stf_4) остаются нетронутыми.
      await client.query('DELETE FROM portal.grades WHERE subject_id=ANY($1::text[]) OR student_id=ANY($2::text[]) OR teacher_id=ANY($2::text[])',
        [OLD_SAMPLE_SUBJECT_IDS, OLD_SAMPLE_USER_IDS]);
      await client.query('DELETE FROM portal.schedule_entries WHERE subject_id=ANY($1::text[]) OR teacher_id=ANY($2::text[])',
        [OLD_SAMPLE_SUBJECT_IDS, OLD_SAMPLE_USER_IDS]);
      await client.query('DELETE FROM portal.channels WHERE subject_id=ANY($1::text[])', [OLD_SAMPLE_SUBJECT_IDS]);
      await client.query('DELETE FROM portal.subjects WHERE id=ANY($1::text[])', [OLD_SAMPLE_SUBJECT_IDS]);
      await client.query('DELETE FROM results.results WHERE user_id=ANY($1::text[])', [OLD_SAMPLE_USER_IDS]);
      await client.query('DELETE FROM results.users WHERE id=ANY($1::text[])', [OLD_SAMPLE_USER_IDS]);
      await client.query('DELETE FROM exam_sync.sessions WHERE user_id=ANY($1::text[])', [OLD_SAMPLE_USER_IDS]);
      await client.query('DELETE FROM exam_sync.users WHERE id=ANY($1::text[])', [OLD_SAMPLE_USER_IDS]);
      await client.query('DELETE FROM portal.users WHERE id=ANY($1::text[])', [OLD_SAMPLE_USER_IDS]);

      await client.query(`INSERT INTO ku_meta.bootstrap_state(seed_id,attributes) VALUES ($1,$2::jsonb)
        ON CONFLICT(seed_id) DO UPDATE SET attributes=ku_meta.bootstrap_state.attributes || EXCLUDED.attributes`,
      [seedId, JSON.stringify({
        database,
        groups: ['ISU-26-1', 'BT-26-1'],
        teachers: COHORT_TEACHERS.length,
        students: COHORT_STUDENTS.length,
        removedOldAccounts: OLD_SAMPLE_USER_IDS.length,
        synthetic: true,
      })]);
      await client.query('COMMIT');
      rewriteCredentialsIfPresent(database);
      process.stdout.write(JSON.stringify({
        mode: 'production-cohorts-v2-provisioned',
        database,
        teachers: COHORT_TEACHERS.map(t => t.login),
        students: COHORT_STUDENTS.length,
        removedOldAccounts: OLD_SAMPLE_USER_IDS.length,
      }) + '\n');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`[postgres-cohort-accounts] ${error.message}\n`);
  process.exitCode = 1;
});
