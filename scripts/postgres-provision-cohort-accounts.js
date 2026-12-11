#!/usr/bin/env node
'use strict';

// Idempotently provisions 20 synthetic students: 10 in ISU-26-1 (ISU6651..ISU6660)
// and 10 in BT-26-1 (BT3321..BT3330), with password equal to login, linked to
// existing teachers, schedules, subject channels, weekly grades, exam_sync, and results.
// Never modifies or rotates existing accounts or passwords.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { setPasswordSync } = require('../server/security');
const { isAllowedPostgresDatabase } = require('../server/postgres-target');
const { COHORT_GROUPS, COHORT_STUDENTS, COHORT_GRADE_WEEKS, clampScore, fullFio } = require('../server/cohort-accounts');

const dsn = process.env.KU_PG_MIGRATION_URL || '';
const production = process.env.KU_PG_ALLOW_PRODUCTION === '1';
const dataDir = path.resolve(process.env.KU_DATA_DIR || '/var/lib/ku-portal/data');
const credentialFile = path.join(dataDir, 'initial-accounts.txt');
const seedId = production ? 'ku-portal-production-cohorts-26-1-v1' : 'ku-portal-staging-cohorts-26-1-v1';

const COHORT_SUBJECT_MAP = {
  'ISU-26-1': [
    { id: 'seed-english', teacher: 'tch_1', offering: 'seed-course-english', assessment: 'seed-assessment-english', schedule: 'cohort-schedule-isu26-english', day: 0, start: '09:00', end: '10:30', room: 'Аудитория 101', type: 'Лекция' },
    { id: 'sample-algorithms', teacher: 'tch_3', offering: 'sample-course-algorithms', assessment: 'sample-assessment-algorithms', schedule: 'cohort-schedule-isu26-algorithms', day: 2, start: '11:00', end: '12:30', room: 'Аудитория 103', type: 'Практика' },
    { id: 'sample-is-design', teacher: 'tch_5', offering: 'sample-course-is-design', assessment: 'sample-assessment-is-design', schedule: 'cohort-schedule-isu26-is-design', day: 4, start: '10:00', end: '11:30', room: 'Аудитория 105', type: 'Лекция' },
  ],
  'BT-26-1': [
    { id: 'seed-databases', teacher: 'tch_2', offering: 'seed-course-databases', assessment: 'seed-assessment-databases', schedule: 'cohort-schedule-bt26-databases', day: 1, start: '09:00', end: '10:30', room: 'Аудитория 202', type: 'Практика' },
    { id: 'sample-genetics', teacher: 'tch_4', offering: 'sample-course-genetics', assessment: 'sample-assessment-genetics', schedule: 'cohort-schedule-bt26-genetics', day: 3, start: '14:00', end: '15:30', room: 'Лаборатория 204', type: 'Лекция' },
  ],
};

if (!dsn) throw new Error('Set KU_PG_MIGRATION_URL');
if (!production) throw new Error('This provisioner is reserved for an explicitly enabled production database');

function appendCredentialsIfPresent() {
  if (!fs.existsSync(credentialFile)) return;
  const oldText = fs.readFileSync(credentialFile, 'utf8');
  const existingLogins = new Set(oldText.split(/\r?\n/).map(line => line.split(' | ')[0]));
  const missing = COHORT_STUDENTS.filter(a => !existingLogins.has(a.login));
  if (!missing.length) return;
  const rows = missing.map(a => [a.login, 'Студент', fullFio(a), a.group, a.login].join(' | '));
  const next = oldText.replace(/\s*$/, '\n') + rows.join('\n') + '\n';
  const tmp = credentialFile + '.cohort-tmp';
  fs.writeFileSync(tmp, next, { mode: 0o600 });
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

      const { rows: marker } = await client.query('SELECT 1 FROM ku_meta.bootstrap_state WHERE seed_id=$1', [seedId]);
      if (marker.length) {
        const { rows: existing } = await client.query('SELECT id,login FROM portal.users WHERE id=ANY($1::text[])', [COHORT_STUDENTS.map(a => a.id)]);
        const byId = new Map(existing.map(r => [r.id, r.login]));
        if (COHORT_STUDENTS.every(a => byId.get(a.id) === a.login)) {
          appendCredentialsIfPresent();
          process.stdout.write(JSON.stringify({ mode: 'already-provisioned', database, students: COHORT_STUDENTS.length }) + '\n');
          return;
        }
      }

      const { rows: existingTeachers } = await client.query(`SELECT id FROM portal.users WHERE role='teacher'`);
      const teacherSet = new Set(existingTeachers.map(r => r.id));
      const { rows: existingSubjects } = await client.query(`SELECT id FROM portal.subjects`);
      const subjectSet = new Set(existingSubjects.map(r => r.id));
      const { rows: existingOfferings } = await client.query(`SELECT id FROM portal.course_offerings`);
      const offeringSet = new Set(existingOfferings.map(r => r.id));
      const { rows: existingAssessments } = await client.query(`SELECT id FROM portal.assessments`);
      const assessmentSet = new Set(existingAssessments.map(r => r.id));
      const { rows: existingChannels } = await client.query(`SELECT id FROM portal.channels`);
      const channelSet = new Set(existingChannels.map(r => r.id));
      const { rows: resultsTestRows } = await client.query(`SELECT id FROM results.tests WHERE id='seed-results-test'`);
      const hasResultsTest = resultsTestRows.length > 0;

      await client.query('BEGIN');
      for (const grp of Object.values(COHORT_GROUPS)) {
        await client.query(`INSERT INTO portal.groups(code,direction,cohort_year,group_number,is_legacy,attributes)
          VALUES ($1,$2,$3,$4,false,'{"synthetic":true}'::jsonb) ON CONFLICT(code) DO NOTHING`,
        [grp.code, grp.direction, grp.cohortYear, grp.groupNumber]);
      }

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

      for (const [groupCode, subList] of Object.entries(COHORT_SUBJECT_MAP)) {
        const groupStudents = COHORT_STUDENTS.filter(s => s.group === groupCode);
        for (let sIdx = 0; sIdx < subList.length; sIdx++) {
          const sub = subList[sIdx];
          if (teacherSet.has(sub.teacher)) {
            await client.query('INSERT INTO portal.teacher_group_assignments(teacher_id,group_code) VALUES ($1,$2) ON CONFLICT DO NOTHING',
              [sub.teacher, groupCode]);
          }
          if (!subjectSet.has(sub.id)) continue;
          if (offeringSet.has(sub.offering)) {
            await client.query('INSERT INTO portal.course_groups(offering_id,group_code) VALUES ($1,$2) ON CONFLICT DO NOTHING',
              [sub.offering, groupCode]);
          }
          if (teacherSet.has(sub.teacher)) {
            await client.query(`INSERT INTO portal.schedule_entries(id,subject_id,teacher_id,group_code,weekday,starts_at,ends_at,lesson_type,room,attributes)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'{"synthetic":true}'::jsonb)
              ON CONFLICT(id) DO UPDATE SET subject_id=EXCLUDED.subject_id,teacher_id=EXCLUDED.teacher_id,group_code=EXCLUDED.group_code,
                weekday=EXCLUDED.weekday,starts_at=EXCLUDED.starts_at,ends_at=EXCLUDED.ends_at,lesson_type=EXCLUDED.lesson_type,room=EXCLUDED.room`,
            [sub.schedule, sub.id, sub.teacher, groupCode, sub.day, sub.start, sub.end, sub.type, sub.room]);
          }
          const channelId = `s:${sub.id}`;
          for (const student of groupStudents) {
            if (channelSet.has(channelId)) {
              await client.query('INSERT INTO portal.channel_members(channel_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
                [channelId, student.id]);
            }
            const baseScore = student.scores[sIdx];
            if (baseScore == null) continue;
            const assessmentId = assessmentSet.has(sub.assessment) ? sub.assessment : null;
            for (const wk of COHORT_GRADE_WEEKS) {
              const gradeId = `cohort-grade-${student.id}-${sub.id}-w${wk.week}`;
              const sc = clampScore(baseScore + wk.delta);
              await client.query(`INSERT INTO portal.grades(id,student_id,subject_id,teacher_id,assessment_id,score,recorded_on,attributes)
                VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::jsonb)
                ON CONFLICT(id) DO UPDATE SET score=EXCLUDED.score,recorded_on=EXCLUDED.recorded_on,attributes=EXCLUDED.attributes`,
              [gradeId, student.id, sub.id, teacherSet.has(sub.teacher) ? sub.teacher : null, assessmentId, sc, wk.date, JSON.stringify({ synthetic: true, week: wk.week })]);
            }
          }
        }
      }

      await client.query(`INSERT INTO ku_meta.bootstrap_state(seed_id,attributes) VALUES ($1,$2::jsonb)
        ON CONFLICT(seed_id) DO UPDATE SET attributes=ku_meta.bootstrap_state.attributes || EXCLUDED.attributes`,
      [seedId, JSON.stringify({ database, groups: ['ISU-26-1', 'BT-26-1'], students: COHORT_STUDENTS.length, synthetic: true })]);
      await client.query('COMMIT');
      appendCredentialsIfPresent();
      process.stdout.write(JSON.stringify({
        mode: 'production-cohorts-provisioned',
        database,
        groups: ['ISU-26-1', 'BT-26-1'],
        students: COHORT_STUDENTS.length,
        logins: COHORT_STUDENTS.map(s => s.login),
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
