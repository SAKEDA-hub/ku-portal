'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const { HttpError } = require('./http');
const { isAllowedPostgresDatabase, postgresTargetDescription } = require('./postgres-target');

const json = value => JSON.stringify(value == null ? {} : value);
const extras = (row, names) => Object.fromEntries(Object.entries(row || {}).filter(([key]) => !names.has(key)));
const num = value => value == null ? null : Number(value);
const millis = value => value == null || value === '' ? null : new Date(value).getTime();
const date = value => value == null || value === '' ? null : new Date(value);
const byId = rows => new Map(rows.map(row => [row.id, row]));
const gradeKey = row => [row.roomId, row.userId, row.part].join('|');
const refPattern = /^ku-media:v1:([a-f0-9]{64}):([A-Za-z0-9_-]+)$/;

function createExamPostgres({ mediaDir }) {
  if (process.env.DEMO === '1') throw new Error('PostgreSQL exam storage is disabled in demo mode');
  if (process.env.KU_PG_ALLOW_RUNTIME !== '1') throw new Error('Set KU_PG_ALLOW_RUNTIME=1 to enable PostgreSQL runtime storage');
  const connectionString = String(process.env.KU_PG_RUNTIME_URL || '').trim();
  if (!connectionString) throw new Error('KU_PG_RUNTIME_URL is required for PostgreSQL exam storage');
  const poolMax = Number.parseInt(process.env.KU_PG_POOL_MAX || '5', 10);
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 50) throw new Error('KU_PG_POOL_MAX must be between 1 and 50');
  const pool = new Pool({ connectionString, max: poolMax, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  pool.on('error', () => console.error('[exam-sync] PostgreSQL connection error'));

  async function checkDatabase() {
    try {
      const { rows } = await pool.query(`SELECT current_database() AS name,
        EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version = '005') AS migrated`);
      if (!isAllowedPostgresDatabase(rows[0]?.name)) throw new Error(`PostgreSQL exam runtime requires ${postgresTargetDescription()}`);
      if (!rows[0]?.migrated) throw new Error('Apply PostgreSQL migrations through 005 before enabling exam runtime');
    } catch (error) {
      if (error.message.includes('requires a database') || error.message.includes('Apply PostgreSQL')) throw error;
      throw new Error('Could not initialize PostgreSQL exam storage; check the database connection and migrations');
    }
  }

  async function load() {
    await checkDatabase();
    try {
      const [state, users, tests, rooms, attempts, writings, queue, grades, timers] = await Promise.all([
        pool.query(`SELECT revision FROM exam_sync.sync_state WHERE state_key = 'main'`),
        pool.query(`SELECT id, portal_user_id, login, name, role, password_hash, password_salt, password_algorithm, profile FROM exam_sync.users ORDER BY id`),
        pool.query(`SELECT id, owner_id, title, kind, definition, updated_at FROM exam_sync.tests ORDER BY id`),
        pool.query(`SELECT id, owner_id, title, starts_at, ends_at, room_data FROM exam_sync.rooms ORDER BY id`),
        pool.query(`SELECT id, user_id, room_id, test_id, started_at, finished_at, score, max_score, percentage, details, attributes FROM exam_sync.attempts ORDER BY id`),
        pool.query(`SELECT id, user_id, room_id, body, word_count, submitted_at, attributes FROM exam_sync.writings ORDER BY id`),
        pool.query(`SELECT id, user_id, room_id, status, added_at, attributes FROM exam_sync.speaking_queue ORDER BY id`),
        pool.query(`SELECT room_id, user_id, part, score, max_score, comment, graded_at, graded_by, attributes FROM exam_sync.grades ORDER BY room_id, user_id, part`),
        pool.query(`SELECT id, user_id, room_id, part, test_id, started_at, time_limit_minutes, paused_milliseconds, away_at, frozen, attributes FROM exam_sync.timers ORDER BY id`),
      ]);
      const examUsers = users.rows.map(row => {
        const profile = row.profile && typeof row.profile === 'object' ? row.profile : {};
        return { ...profile, id: row.id, login: row.login, name: row.name, role: row.role,
          passHash: row.password_hash, salt: row.password_salt, passAlgo: row.password_algorithm,
          portalUserId: row.portal_user_id || profile.portalUserId || '' };
      });
      const examTests = tests.rows.map(row => ({ ...(row.definition || {}), id: row.id,
        ownerId: row.owner_id || row.definition?.ownerId || '', title: row.title, kind: row.kind || row.definition?.kind,
        updatedAt: millis(row.updated_at) }));
      const examRooms = rooms.rows.map(row => ({ ...(row.room_data || {}), id: row.id,
        ownerId: row.owner_id || row.room_data?.ownerId || '', title: row.title,
        ...(row.starts_at == null ? {} : { startAt: millis(row.starts_at) }),
        ...(row.ends_at == null ? {} : { endAt: millis(row.ends_at) }) }));
      const examAttempts = attempts.rows.map(row => ({ ...(row.attributes || {}), id: row.id, userId: row.user_id,
        roomId: row.room_id, testId: row.test_id, startedAt: millis(row.started_at), finishedAt: millis(row.finished_at),
        score: num(row.score), max: num(row.max_score), percent: num(row.percentage), details: row.details || [] }));
      const examWritings = writings.rows.map(row => ({ ...(row.attributes || {}), id: row.id, userId: row.user_id,
        roomId: row.room_id, text: row.body, wordCount: row.word_count, submittedAt: millis(row.submitted_at) }));
      const examQueue = queue.rows.map(row => ({ ...(row.attributes || {}), id: row.id, userId: row.user_id,
        roomId: row.room_id, status: row.status, addedAt: millis(row.added_at) }));
      const examGrades = grades.rows.map(row => ({ ...(row.attributes || {}), roomId: row.room_id, userId: row.user_id,
        part: row.part, score: num(row.score), max: num(row.max_score), comment: row.comment,
        gradedAt: millis(row.graded_at), by: row.graded_by }));
      const examTimers = timers.rows.map(row => ({ ...(row.attributes || {}), id: row.id, userId: row.user_id,
        roomId: row.room_id, part: row.part, testId: row.test_id || '', startedAt: millis(row.started_at),
        limit: row.time_limit_minutes, pauseMs: num(row.paused_milliseconds), awayAt: millis(row.away_at), frozen: row.frozen }));
      const collections = { users: examUsers, tests: examTests, rooms: examRooms, attempts: examAttempts,
        writings: examWritings, queue: examQueue, grades: examGrades, timers: examTimers };
      const db = Object.fromEntries(Object.entries(collections).map(([name, rows]) => [name,
        rows.map(row => [name === 'grades' ? gradeKey(row) : row.id, row])]));
      return { format: 2, rev: num(state.rows[0]?.revision) || 0, db };
    } catch {
      throw new Error('Could not read PostgreSQL exam data; check the staging schema');
    }
  }

  function mediaRows(snapshot) {
    const refs = new Map();
    const visit = value => {
      if (typeof value === 'string') {
        const match = refPattern.exec(value);
        if (match) refs.set(match[1], match[2]);
      } else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') Object.values(value).forEach(visit);
    };
    visit(snapshot);
    return [...refs].map(([sha256, mime64]) => {
      const mime = Buffer.from(mime64, 'base64url').toString('utf8');
      const stat = fs.statSync(path.join(mediaDir, sha256));
      if (!stat.isFile() || stat.size <= 0 || !/^(?:image|audio|video)\//.test(mime)) throw new Error('Exam media reference is invalid');
      return { sha256, mime, size: stat.size };
    });
  }

  const orders = {
    delete: ['timers', 'grades', 'queue', 'writings', 'attempts', 'rooms', 'tests', 'users'],
    upsert: ['users', 'tests', 'rooms', 'attempts', 'writings', 'queue', 'grades', 'timers'],
  };
  const tableOf = { users: 'exam_sync.users', tests: 'exam_sync.tests', rooms: 'exam_sync.rooms', attempts: 'exam_sync.attempts',
    writings: 'exam_sync.writings', queue: 'exam_sync.speaking_queue', grades: 'exam_sync.grades', timers: 'exam_sync.timers' };

  async function save({ snapshot, previous, expectedRevision }) {
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query(`INSERT INTO exam_sync.sync_state(state_key, revision) VALUES ('main', 0) ON CONFLICT DO NOTHING`);
      const current = await client.query(`SELECT revision FROM exam_sync.sync_state WHERE state_key = 'main' FOR UPDATE`);
      const storedRevision = num(current.rows[0]?.revision) || 0;
      if (storedRevision !== expectedRevision) throw new HttpError(409, 'Данные экзамена изменились. Обновите и повторите действие');
      const data = snapshot.db;
      const next = Object.fromEntries(Object.entries(data).map(([name, entries]) => [name, new Map(entries)]));

      for (const collection of orders.delete) {
        const oldRows = previous?.[collection] || new Map();
        const nextRows = next[collection] || new Map();
        for (const [key, old] of oldRows) if (!nextRows.has(key)) {
          if (collection === 'grades') await client.query('DELETE FROM exam_sync.grades WHERE room_id=$1 AND user_id=$2 AND part=$3', [old.roomId, old.userId, old.part]);
          else await client.query(`DELETE FROM ${tableOf[collection]} WHERE id=$1`, [key]);
        }
      }

      for (const collection of orders.upsert) {
        const oldRows = previous?.[collection] || new Map();
        for (const [key, row] of next[collection] || []) {
          if (oldRows.has(key) && json(oldRows.get(key)) === json(row)) continue;
          if (collection === 'users') {
            const profile = extras(row, new Set(['id','login','name','role','password','passHash','passwordHash','salt','passwordSalt','passAlgo','passwordAlgorithm','portalUserId']));
            await client.query(`INSERT INTO exam_sync.users(id, portal_user_id, login, name, role, password_hash, password_salt, password_algorithm, profile)
              VALUES ($1, CASE WHEN $2::text IS NOT NULL AND EXISTS (SELECT 1 FROM portal.users WHERE id=$2) THEN $2 ELSE NULL END, $3, $4, $5, $6, $7, $8, $9::jsonb)
              ON CONFLICT (id) DO UPDATE SET portal_user_id=EXCLUDED.portal_user_id, login=EXCLUDED.login, name=EXCLUDED.name,
                role=EXCLUDED.role, password_hash=EXCLUDED.password_hash, password_salt=EXCLUDED.password_salt,
                password_algorithm=EXCLUDED.password_algorithm, profile=EXCLUDED.profile`,
            [row.id, row.portalUserId || null, row.login, row.name || '', row.role, row.passHash || null, row.salt || null,
              row.passAlgo || null, json({ ...profile, ...(row.portalUserId ? { portalUserId: row.portalUserId } : {}) })]);
          } else if (collection === 'tests') {
            await client.query(`INSERT INTO exam_sync.tests(id, owner_id, title, kind, definition, updated_at)
              VALUES ($1, CASE WHEN $2::text IS NOT NULL AND EXISTS (SELECT 1 FROM exam_sync.users WHERE id=$2) THEN $2 ELSE NULL END, $3, $4, $5::jsonb, $6)
              ON CONFLICT (id) DO UPDATE SET owner_id=EXCLUDED.owner_id, title=EXCLUDED.title, kind=EXCLUDED.kind,
                definition=EXCLUDED.definition, updated_at=EXCLUDED.updated_at`,
            [row.id || key, row.ownerId || null, row.title || '', row.kind || null, json(row), date(row.updatedAt) || new Date()]);
          } else if (collection === 'rooms') {
            await client.query(`INSERT INTO exam_sync.rooms(id, owner_id, title, starts_at, ends_at, room_data)
              VALUES ($1, CASE WHEN $2::text IS NOT NULL AND EXISTS (SELECT 1 FROM exam_sync.users WHERE id=$2) THEN $2 ELSE NULL END, $3, $4, $5, $6::jsonb)
              ON CONFLICT (id) DO UPDATE SET owner_id=EXCLUDED.owner_id, title=EXCLUDED.title, starts_at=EXCLUDED.starts_at,
                ends_at=EXCLUDED.ends_at, room_data=EXCLUDED.room_data`,
            [row.id || key, row.ownerId || null, row.title || '', date(row.startAt), date(row.endAt), json(row)]);
          } else if (collection === 'attempts') {
            const attributes = extras(row, new Set(['id','userId','roomId','testId','startedAt','finishedAt','score','max','maxScore','percent','percentage','details']));
            await client.query(`INSERT INTO exam_sync.attempts(id, user_id, room_id, test_id, started_at, finished_at, score, max_score, percentage, details, attributes)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)
              ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id, room_id=EXCLUDED.room_id, test_id=EXCLUDED.test_id,
                started_at=EXCLUDED.started_at, finished_at=EXCLUDED.finished_at, score=EXCLUDED.score, max_score=EXCLUDED.max_score,
                percentage=EXCLUDED.percentage, details=EXCLUDED.details, attributes=EXCLUDED.attributes`,
            [row.id || key, row.userId, row.roomId, row.testId, date(row.startedAt), date(row.finishedAt), row.score ?? null,
              row.maxScore ?? row.max ?? null, row.percentage ?? row.percent ?? null, json(row.details || []), json(attributes)]);
          } else if (collection === 'writings') {
            const attributes = extras(row, new Set(['id','userId','roomId','text','body','wordCount','words','submittedAt']));
            await client.query(`INSERT INTO exam_sync.writings(id,user_id,room_id,body,word_count,submitted_at,attributes)
              VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id,
                room_id=EXCLUDED.room_id, body=EXCLUDED.body, word_count=EXCLUDED.word_count, submitted_at=EXCLUDED.submitted_at, attributes=EXCLUDED.attributes`,
            [row.id || key, row.userId, row.roomId, row.text ?? row.body ?? '', row.wordCount ?? row.words ?? 0, date(row.submittedAt), json(attributes)]);
          } else if (collection === 'queue') {
            const attributes = extras(row, new Set(['id','userId','roomId','status','addedAt']));
            await client.query(`INSERT INTO exam_sync.speaking_queue(id,user_id,room_id,status,added_at,attributes)
              VALUES ($1,$2,$3,$4,$5,$6::jsonb) ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id,
                room_id=EXCLUDED.room_id, status=EXCLUDED.status, added_at=EXCLUDED.added_at, attributes=EXCLUDED.attributes`,
            [row.id || key, row.userId, row.roomId, row.status, date(row.addedAt), json(attributes)]);
          } else if (collection === 'grades') {
            const attributes = extras(row, new Set(['id','roomId','userId','part','score','max','maxScore','comment','gradedAt','by','gradedBy']));
            await client.query(`INSERT INTO exam_sync.grades(room_id,user_id,part,score,max_score,comment,graded_at,graded_by,attributes)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) ON CONFLICT (room_id,user_id,part) DO UPDATE SET
                score=EXCLUDED.score, max_score=EXCLUDED.max_score, comment=EXCLUDED.comment, graded_at=EXCLUDED.graded_at,
                graded_by=EXCLUDED.graded_by, attributes=EXCLUDED.attributes`,
            [row.roomId, row.userId, row.part, row.score, row.maxScore ?? row.max, row.comment || '', date(row.gradedAt), row.gradedBy || row.by || null, json(attributes)]);
          } else if (collection === 'timers') {
            const attributes = extras(row, new Set(['id','userId','roomId','part','testId','startedAt','limit','timeLimitMinutes','pauseMs','pausedMilliseconds','awayAt','frozen']));
            await client.query(`INSERT INTO exam_sync.timers(id,user_id,room_id,part,test_id,started_at,time_limit_minutes,paused_milliseconds,away_at,frozen,attributes)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb) ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id,
                room_id=EXCLUDED.room_id, part=EXCLUDED.part, test_id=EXCLUDED.test_id, started_at=EXCLUDED.started_at,
                time_limit_minutes=EXCLUDED.time_limit_minutes, paused_milliseconds=EXCLUDED.paused_milliseconds,
                away_at=EXCLUDED.away_at, frozen=EXCLUDED.frozen, attributes=EXCLUDED.attributes`,
            [row.id || key, row.userId, row.roomId, row.part, row.testId || null, date(row.startedAt), row.limit ?? row.timeLimitMinutes ?? 0,
              row.pauseMs ?? row.pausedMilliseconds ?? 0, date(row.awayAt), !!row.frozen, json(attributes)]);
          }
        }
      }

      const blobs = mediaRows(data);
      for (const blob of blobs) await client.query(`INSERT INTO exam_sync.media_blobs(sha256,storage_key,mime_type,size_bytes,attributes)
        VALUES ($1,$1,$2,$3,$4::jsonb) ON CONFLICT (sha256) DO UPDATE SET storage_key=EXCLUDED.storage_key,
          mime_type=EXCLUDED.mime_type, size_bytes=EXCLUDED.size_bytes`, [blob.sha256, blob.mime, blob.size, '{"source":"exam-media"}']);
      const hashes = blobs.map(blob => blob.sha256);
      await client.query('DELETE FROM exam_sync.media_blobs WHERE NOT (sha256 = ANY($1::text[]))', [hashes]);
      await client.query(`UPDATE exam_sync.sync_state SET revision=$1, updated_at=now() WHERE state_key='main'`, [snapshot.rev]);
      await client.query('COMMIT');
    } catch (error) {
      if (client) { try { await client.query('ROLLBACK'); } catch {} }
      if (error instanceof HttpError) throw error;
      throw new Error('PostgreSQL exam transaction failed; changes were not committed');
    } finally { client?.release(); }
  }

  async function loadSessions() {
    try {
      const { rows } = await pool.query(`SELECT token_hash, user_id, password_fingerprint, portal_session_hash, expires_at
        FROM exam_sync.sessions WHERE expires_at > now()`);
      return rows.map(row => [row.token_hash, { uid: row.user_id, hash: row.password_fingerprint,
        portalSession: row.portal_session_hash || '', gradingUntil: 0, expires: new Date(row.expires_at).getTime() }]);
    } catch {
      throw new Error('Could not read PostgreSQL exam sessions');
    }
  }

  async function saveSessions(entries) {
    let client;
    try {
      client = await pool.connect(); await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('exam_sync.sessions'))");
      const active = entries.filter(([key, session]) => /^[a-f0-9]{64}$/.test(key) && session &&
        typeof session.uid === 'string' && (/^[a-f0-9]{32}$/.test(session.hash) || (session.hash === '' && session.portalSession)) &&
        Number.isFinite(session.expires) && session.expires > Date.now());
      const keys = active.map(([key]) => key);
      await client.query('DELETE FROM exam_sync.sessions WHERE NOT (token_hash = ANY($1::text[]))', [keys]);
      for (const [tokenHash, session] of active) {
        await client.query(`INSERT INTO exam_sync.sessions(token_hash,user_id,password_fingerprint,portal_session_hash,expires_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT(token_hash) DO UPDATE SET user_id=EXCLUDED.user_id,
          password_fingerprint=EXCLUDED.password_fingerprint,portal_session_hash=EXCLUDED.portal_session_hash,expires_at=EXCLUDED.expires_at`,
        [tokenHash, session.uid, session.hash, session.portalSession || null, new Date(session.expires)]);
      }
      await client.query('COMMIT');
    } catch {
      if (client) { try { await client.query('ROLLBACK'); } catch {} }
      throw new Error('PostgreSQL exam session transaction failed');
    } finally { client?.release(); }
  }

  async function claimProvisionJobs(limit = 25) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`WITH picked AS (
        SELECT id FROM ku_meta.provision_jobs
        WHERE target='exam' AND (status='pending' OR (status='processing' AND claimed_at < now()-interval '5 minutes'))
        ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT $1
      ) UPDATE ku_meta.provision_jobs j SET status='processing',attempts=j.attempts+1,claimed_at=now()
        FROM picked WHERE j.id=picked.id RETURNING j.id,j.job_type,j.payload,j.attempts`, [limit]);
      await client.query('COMMIT');
      return rows.map(row => ({ id:row.id, action:row.job_type, payload:row.payload, attempts:row.attempts }));
    } catch (error) { try { await client.query('ROLLBACK'); } catch {} throw error; }
    finally { client.release(); }
  }
  async function completeProvisionJob(id, result = null) {
    await pool.query(`UPDATE ku_meta.provision_jobs SET status='completed',completed_at=now(),claimed_at=NULL,result=$2::jsonb,error=NULL WHERE id=$1`, [id, result == null ? null : json(result)]);
  }
  async function failProvisionJob(id, error) {
    await pool.query(`UPDATE ku_meta.provision_jobs SET status='failed',completed_at=now(),claimed_at=NULL,error=$2 WHERE id=$1`, [id, String(error?.message || error).slice(0,2000)]);
  }

  return { load, save, loadSessions, saveSessions, claimProvisionJobs, completeProvisionJob, failProvisionJob, close: () => pool.end() };
}

module.exports = { createExamPostgres };
