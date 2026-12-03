'use strict';

const { Pool } = require('pg');
const { isAllowedPostgresDatabase, postgresTargetDescription } = require('./postgres-target');

const safeError = message => new Error(message);
const numeric = value => value == null ? null : Number(value);
const jsonObject = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

function createResultsPostgres() {
  if (process.env.DEMO === '1') throw safeError('PostgreSQL results storage is disabled in demo mode');
  if (process.env.KU_PG_ALLOW_RUNTIME !== '1') throw safeError('Set KU_PG_ALLOW_RUNTIME=1 to enable PostgreSQL runtime storage');
  const connectionString = String(process.env.KU_PG_RUNTIME_URL || '').trim();
  if (!connectionString) throw safeError('KU_PG_RUNTIME_URL is required for PostgreSQL results storage');

  const poolMax = Number.parseInt(process.env.KU_PG_POOL_MAX || '5', 10);
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 50) throw safeError('KU_PG_POOL_MAX must be between 1 and 50');
  const pool = new Pool({ connectionString, max: poolMax, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  pool.on('error', () => console.error('[results] PostgreSQL connection error'));

  async function ready() {
    try {
      const client = await pool.connect();
      try {
        const { rows } = await client.query('SELECT current_database() AS name, EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version = $1) AS migrated', ['001']);
        if (!isAllowedPostgresDatabase(rows[0]?.name)) throw safeError(`PostgreSQL results runtime requires ${postgresTargetDescription()}`);
        if (!rows[0]?.migrated) throw safeError('Apply PostgreSQL migration 001 before enabling results runtime');
      } finally { client.release(); }
    } catch (error) {
      if (error.message.includes('requires a database') || error.message.includes('Apply PostgreSQL')) throw error;
      throw safeError('Could not initialize PostgreSQL results storage; check the database connection and migration');
    }
  }

  async function transact(work) {
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch {
      if (client) { try { await client.query('ROLLBACK'); } catch {} }
      throw safeError('PostgreSQL results transaction failed');
    } finally { client?.release(); }
  }

  async function load() {
    await ready();
    try {
      const [users, tests, components, results, scores] = await Promise.all([
        pool.query(`SELECT id, username, role, direction, cohort_year, group_code, student_number, portal_user_id, attributes
          FROM results.users ORDER BY id`),
        pool.query(`SELECT id, title, owner_id, attributes FROM results.tests ORDER BY id`),
        pool.query(`SELECT c.id, c.test_id, c.skill, c.max_points, c.document_key, c.attributes,
            COALESCE(c.attributes->>'docxFilename', a.filename) AS docx_filename
          FROM results.components c LEFT JOIN portal.attachments a ON a.id = 'results_' || c.id ORDER BY c.id`),
        pool.query(`SELECT id, user_id, test_id, total_score, attributes FROM results.results ORDER BY id`),
        pool.query(`SELECT result_id, component_id, points FROM results.scores ORDER BY result_id, component_id`),
      ]);
      return {
        version: 1,
        users: users.rows.map(row => ({ id: row.id, username: row.username, role: row.role,
          direction: row.direction, year: row.cohort_year, group: row.group_code,
          number: row.student_number, portal: !!row.portal_user_id, ...jsonObject(row.attributes) })),
        tests: tests.rows.map(row => ({ id: row.id, title: row.title, ownerId: row.owner_id, ...jsonObject(row.attributes) })),
        components: components.rows.map(row => ({ id: row.id, testId: row.test_id, skill: row.skill,
          maxPoints: row.max_points, docxFilename: row.docx_filename || null, documentKey: row.document_key,
          ...jsonObject(row.attributes) })),
        results: results.rows.map(row => ({ id: row.id, userId: row.user_id, testId: row.test_id,
          totalScore: numeric(row.total_score), ...jsonObject(row.attributes) })),
        scores: scores.rows.map(row => ({ resultId: row.result_id, componentId: row.component_id, points: numeric(row.points) })),
      };
    } catch {
      throw safeError('Could not read PostgreSQL results data; check the staging schema');
    }
  }

  async function createTest(test, components, resultRows) {
    return transact(async client => {
      await client.query('INSERT INTO results.tests(id, title, owner_id, attributes) VALUES ($1, $2, $3, $4::jsonb)',
        [test.id, test.title, test.ownerId || null, '{}']);
      for (const component of components) {
        await client.query(`INSERT INTO results.components(id, test_id, skill, max_points, attributes)
          VALUES ($1, $2, $3, $4, $5::jsonb)`, [component.id, test.id, component.skill, component.maxPoints, '{}']);
      }
      for (const result of resultRows) {
        await client.query(`INSERT INTO results.results(id, user_id, test_id, total_score, attributes)
          VALUES ($1, $2, $3, $4, $5::jsonb)`, [result.id, result.userId, test.id, result.totalScore, '{}']);
      }
    });
  }

  async function saveScore(resultId, componentId, points, totalScore) {
    return transact(async client => {
      await client.query(`INSERT INTO results.scores(result_id, component_id, points) VALUES ($1, $2, $3)
        ON CONFLICT (result_id, component_id) DO UPDATE SET points = EXCLUDED.points`, [resultId, componentId, points]);
      const updated = await client.query('UPDATE results.results SET total_score = $2 WHERE id = $1', [resultId, totalScore]);
      if (updated.rowCount !== 1) throw safeError('Result row no longer exists');
    });
  }

  async function saveComponentFile(component, filename, sizeBytes, sha256) {
    return transact(async client => {
      const updated = await client.query(`UPDATE results.components SET document_key = $2,
          attributes = jsonb_set(COALESCE(attributes, '{}'::jsonb), '{docxFilename}', to_jsonb($3::text), true)
        WHERE id = $1`, [component.id, `results-files/${component.id}.docx`, filename]);
      if (updated.rowCount !== 1) throw safeError('Result component no longer exists');
      await client.query(`INSERT INTO portal.attachments(id, owner_id, storage_scope, storage_key, filename, mime_type, size_bytes, sha256, created_at, attributes)
        VALUES ($1, NULL, 'results', $2, $3, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', $4, $5, now(), $6::jsonb)
        ON CONFLICT (id) DO UPDATE SET storage_key = EXCLUDED.storage_key, filename = EXCLUDED.filename,
          mime_type = EXCLUDED.mime_type, size_bytes = EXCLUDED.size_bytes, sha256 = EXCLUDED.sha256`,
      [`results_${component.id}`, `results-files/${component.id}.docx`, filename, sizeBytes, sha256, JSON.stringify({ componentId: component.id })]);
    });
  }

  return { load, createTest, saveScore, saveComponentFile, close: () => pool.end() };
}

module.exports = { createResultsPostgres };
