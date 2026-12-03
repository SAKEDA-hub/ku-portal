#!/usr/bin/env node
'use strict';

// Loads only the committed synthetic fixture, and only into *_staging / *_test DBs.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.on('uncaughtException', error => {
  process.stderr.write(`[postgres-seed] ${error.message}\n`);
  process.exitCode = 1;
});

const dsn = process.env.KU_PG_MIGRATION_URL || '';
const apply = process.argv.slice(2).includes('--apply');
const unknown = process.argv.slice(2).filter(arg => arg !== '--apply' && arg !== '--dry-run');
if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}`);
if (!dsn) throw new Error('Set KU_PG_MIGRATION_URL to a non-production PostgreSQL database');

function psql(sql) {
  const result = spawnSync(process.env.PSQL_BIN || 'psql', ['--no-psqlrc', '--no-password', '--set=ON_ERROR_STOP=1', '--tuples-only', '--no-align', '--field-separator=\t', '--dbname', dsn], {
    input: sql, encoding: 'utf8', env: { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT || '5' }, maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw new Error(`Could not run psql: ${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || `psql exited ${result.status}`).trim());
  return result.stdout.trim();
}

const database = psql('SELECT current_database();');
if (!/(?:_staging|_test)$/i.test(database)) {
  throw new Error(`Refusing database "${database}": its name must end in _staging or _test`);
}
const hasMigrationTable = psql("SELECT to_regclass('ku_meta.schema_migrations') IS NOT NULL;") === 't';
const migrationApplied = hasMigrationTable && psql("SELECT EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version = '003');") === 't';
if (!migrationApplied) throw new Error('Apply db/migrations through 003 first');

const seedFile = path.resolve(__dirname, '..', 'db', 'seeds', 'synthetic.sql');
if (!apply) {
  process.stdout.write(JSON.stringify({ mode: 'dry-run', database, seed: path.basename(seedFile), writes: 0 }, null, 2) + '\n');
  process.exit(0);
}
if (process.env.KU_PG_ALLOW_SYNTHETIC_SEED !== '1') {
  throw new Error('Set KU_PG_ALLOW_SYNTHETIC_SEED=1 to explicitly load the synthetic seed');
}

psql('BEGIN;\n' + fs.readFileSync(seedFile, 'utf8') + '\nCOMMIT;');
const summary = psql(`SELECT
  (SELECT count(*) FROM portal.users WHERE id LIKE 'STG_%') || E'\t' ||
  (SELECT count(*) FROM portal.grades WHERE id LIKE 'STG_%') || E'\t' ||
  (SELECT count(*) FROM exam_sync.attempts WHERE id LIKE 'STG_%') || E'\t' ||
  (SELECT count(*) FROM results.results WHERE id LIKE 'STG_%');`);
const [users, portalGrades, attempts, results] = summary.split('\t').map(Number);
process.stdout.write(JSON.stringify({ mode: 'seeded-synthetic', database, counts: { portalUsers: users, portalGrades, examAttempts: attempts, academicResults: results } }, null, 2) + '\n');
