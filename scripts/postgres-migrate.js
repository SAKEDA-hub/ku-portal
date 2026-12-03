#!/usr/bin/env node
'use strict';

// Applies versioned SQL to staging/test databases, or to *_production only
// when the deploy workflow explicitly sets KU_PG_ALLOW_PRODUCTION=1.
// The default is read-only: show pending migrations without changing PostgreSQL.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { isAllowedPostgresDatabase, postgresTargetDescription } = require('../server/postgres-target');

process.on('uncaughtException', error => {
  process.stderr.write(`[postgres-migrate] ${error.message}\n`);
  process.exitCode = 1;
});

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'db', 'migrations');
const dsn = process.env.KU_PG_MIGRATION_URL || '';
const apply = process.argv.slice(2).includes('--apply');
const unknown = process.argv.slice(2).filter(arg => arg !== '--apply' && arg !== '--dry-run');
if (unknown.length) throw new Error(`Unknown argument: ${unknown[0]}`);
if (!dsn) throw new Error('Set KU_PG_MIGRATION_URL to an allowed PostgreSQL database');

function psql(sql) {
  const result = spawnSync(process.env.PSQL_BIN || 'psql', ['--no-psqlrc', '--no-password', '--set=ON_ERROR_STOP=1', '--tuples-only', '--no-align', '--field-separator=\t', '--dbname', dsn], {
    input: sql, encoding: 'utf8', env: { ...process.env, PGCONNECT_TIMEOUT: process.env.PGCONNECT_TIMEOUT || '5' }, maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error) throw new Error(`Could not run psql: ${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || `psql exited ${result.status}`).trim());
  return result.stdout.trim();
}

const database = psql('SELECT current_database();');
if (!isAllowedPostgresDatabase(database)) {
  throw new Error(`Refusing database "${database}": target must be ${postgresTargetDescription()}`);
}

const hasMigrations = psql("SELECT to_regclass('ku_meta.schema_migrations') IS NOT NULL;") === 't';
const applied = new Map();
if (hasMigrations) {
  const rows = psql('SELECT version, checksum FROM ku_meta.schema_migrations ORDER BY version;');
  for (const row of rows ? rows.split('\n') : []) {
    const [version, checksum] = row.split('\t');
    if (version) applied.set(version, checksum);
  }
}

const files = fs.readdirSync(dir).filter(name => /^\d{3,}_[a-z0-9_-]+\.sql$/i.test(name)).sort();
if (!files.length) throw new Error('No versioned SQL migrations found');
const pending = [];
for (const file of files) {
  const version = file.slice(0, file.indexOf('_'));
  const sql = fs.readFileSync(path.join(dir, file), 'utf8');
  const checksum = crypto.createHash('sha256').update(sql).digest('hex');
  if (applied.has(version)) {
    if (applied.get(version) !== checksum) throw new Error(`Applied migration ${version} has changed; add a new migration instead`);
  } else pending.push({ file, version, checksum, sql });
}

if (!apply) {
  process.stdout.write(JSON.stringify({ mode: 'dry-run', database, pending: pending.map(({ file, checksum }) => ({ file, checksum })) }, null, 2) + '\n');
  process.exit(0);
}

psql(`CREATE SCHEMA IF NOT EXISTS ku_meta;
CREATE TABLE IF NOT EXISTS ku_meta.schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);`);
for (const migration of pending) {
  // The SQL body and migration record commit together; failed DDL stays unapplied.
  const checksumLiteral = migration.checksum;
  const sql = `BEGIN;\n${migration.sql}\nINSERT INTO ku_meta.schema_migrations(version, checksum) VALUES ('${migration.version}', '${checksumLiteral}');\nCOMMIT;`;
  psql(sql);
  process.stdout.write(`Applied ${migration.file}\n`);
}
if (!pending.length) process.stdout.write('Schema is already up to date.\n');
