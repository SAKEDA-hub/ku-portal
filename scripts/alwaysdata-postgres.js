#!/usr/bin/env node
'use strict';

// Provision the dedicated fresh production PostgreSQL database and configure
// the existing Alwaysdata Node site to use it. No existing database is deleted.
const crypto = require('node:crypto');
const fs = require('node:fs');

const account = String(process.env.ALWAYSDATA_ACCOUNT || '').trim();
const apiToken = String(process.env.ALWAYDATA_API_TOKEN || '').trim();
const siteId = String(process.env.ALWAYSDATA_SITE_ID || '').trim();
const apiBase = 'https://api.alwaysdata.com/v1';

if (!/^[A-Za-z0-9-]{1,48}$/.test(account)) throw new Error('ALWAYSDATA_ACCOUNT is missing or invalid');
if (!apiToken) throw new Error('ALWAYDATA_API_TOKEN is required');
if (!/^\d+$/.test(siteId)) throw new Error('ALWAYSDATA_SITE_ID is missing or invalid');

const database = `${account}_ku_portal_production`;
const dbUser = `${account}_ku_portal_app`;
const dbHost = `postgresql-${account}.alwaysdata.net`;
const dataDir = `/home/${account}/ku-portal-production/data`;
const filesDir = `/home/${account}/ku-portal-production/files`;
const auth = `Basic ${Buffer.from(`${apiToken} account=${account}:`).toString('base64')}`;

async function request(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: { Authorization: auth, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  if (!response.ok) {
    const detail = method === 'POST' && path === '/database/' ? `: ${text.slice(0, 800)}` : '';
    throw new Error(`Alwaysdata API ${method} ${path} returned HTTP ${response.status}${detail}`);
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch { throw new Error(`Alwaysdata API ${method} ${path} returned invalid JSON`); }
}

function records(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.results)) return value.results;
  throw new Error('Alwaysdata API returned an unexpected resource list');
}

async function waitForResource(path, matches, label) {
  for (let attempt = 0; attempt < 15; attempt++) {
    const found = records(await request(path)).find(matches);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`Alwaysdata did not list the ${label} after creation`);
}

function parseEnvironment(value) {
  const entries = new Map();
  const chunks = String(value || '').trim().split(/\s+(?=[A-Za-z_][A-Za-z0-9_]*=)/).filter(Boolean);
  for (const chunk of chunks) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(chunk);
    if (match) entries.set(match[1], match[2]);
  }
  return entries;
}

async function site() {
  const value = await request(`/site/${encodeURIComponent(siteId)}/`);
  if (!value || String(value.id) !== siteId) throw new Error('The configured Alwaysdata site was not found');
  return value;
}

function writeRuntimeEnv(password) {
  const credentials = `${encodeURIComponent(dbUser)}:${encodeURIComponent(password)}`;
  const url = `postgresql://${credentials}@${dbHost}:5432/${encodeURIComponent(database)}?sslmode=require`;
  const targetFile = process.env.GITHUB_ENV;
  if (!targetFile) throw new Error('GITHUB_ENV is required when provisioning on GitHub Actions');
  fs.appendFileSync(targetFile, `KU_PG_DB_NAME=${database}\nKU_PG_RUNTIME_URL=${url}\nKU_PG_MIGRATION_URL=${url}\nKU_ACCOUNT_HOME=/home/${account}\n`, { mode: 0o600 });
  process.stdout.write(`::add-mask::${password}\n::add-mask::${url}\n`);
  return url;
}

async function provision() {
  const currentSite = await site();
  const existingEnv = parseEnvironment(currentSite.environment);
  let password = crypto.randomBytes(32).toString('base64url');
  try {
    const prior = new URL(existingEnv.get('KU_PG_RUNTIME_URL') || '');
    if (prior.hostname === dbHost && decodeURIComponent(prior.pathname.slice(1)) === database && decodeURIComponent(prior.username) === dbUser) {
      password = decodeURIComponent(prior.password);
    }
  } catch {}

  let databases = records(await request('/database/'));
  let databaseResource = databases.find(item => item.name === database && String(item.type || '').toLowerCase() === 'postgresql');
  if (!databaseResource) {
    await request('/database/', { method: 'POST', body: {
      name: database, type: 'POSTGRESQL', locale: 'C.UTF-8', annotation: 'KU Portal production — fresh PostgreSQL database',
    } });
    databaseResource = await waitForResource('/database/', item => item.name === database && String(item.type || '').toLowerCase() === 'postgresql', 'PostgreSQL database');
    process.stdout.write(`Created fresh PostgreSQL database ${database}.\n`);
  } else process.stdout.write(`Using dedicated PostgreSQL database ${database}.\n`);

  const userPath = '/database/user/';
  const users = records(await request(userPath));
  const userResource = users.find(item => item.name === dbUser && String(item.type || '').toLowerCase() === 'postgresql');
  const userBody = { name: dbUser, password, type: 'POSTGRESQL', require_ssl: true, permissions: { [database]: 'FULL' }, annotation: 'KU Portal production runtime' };
  if (userResource?.id) {
    await request(`${userPath}${encodeURIComponent(userResource.id)}/`, { method: 'PATCH', body: userBody });
  } else {
    await request(userPath, { method: 'POST', body: userBody });
    await waitForResource(userPath, item => item.name === dbUser && String(item.type || '').toLowerCase() === 'postgresql', 'PostgreSQL user');
  }

  writeRuntimeEnv(password);
  process.stdout.write(`PostgreSQL user is ready with TLS and access only to ${database}.\n`);
}

async function configureAndRestart() {
  const runtimeUrl = String(process.env.KU_PG_RUNTIME_URL || '').trim();
  const dbName = String(process.env.KU_PG_DB_NAME || '').trim();
  if (!runtimeUrl || dbName !== database || process.env.KU_PG_ALLOW_PRODUCTION !== '1') {
    throw new Error('Production PostgreSQL connection is not configured in the deployment environment');
  }
  const currentSite = await site();
  const environment = parseEnvironment(currentSite.environment);
  const legacyMysqlUser = environment.get('KU_MYSQL_USER');
  if (legacyMysqlUser) {
    const users = records(await request('/database/user/'));
    const legacyUser = users.find(item => item.name === legacyMysqlUser && String(item.type || '').toLowerCase() === 'mysql');
    if (legacyUser?.id) {
      await request(`/database/user/${encodeURIComponent(legacyUser.id)}/`, {
        method: 'PATCH', body: { password: crypto.randomBytes(32).toString('base64url') },
      });
      process.stdout.write('Rotated the obsolete MySQL application credential.\n');
    }
  }
  for (const key of [...environment.keys()]) {
    if (key === 'KU_DB_DRIVER' || key === 'KU_DATA_ENCRYPTION_KEY' || key.startsWith('KU_MYSQL_')) environment.delete(key);
  }
  for (const [key, value] of Object.entries({
    NODE_ENV: 'production',
    DEMO: '0',
    KU_PORTAL_DRIVER: 'postgres',
    KU_EXAM_DRIVER: 'postgres',
    KU_RESULTS_DRIVER: 'postgres',
    KU_PG_ALLOW_RUNTIME: '1',
    KU_PG_ALLOW_PRODUCTION: '1',
    KU_PG_RUNTIME_URL: runtimeUrl,
    KU_PG_POOL_MAX: '5',
    KU_DATA_DIR: dataDir,
    KU_FILE_STORAGE_DIR: filesDir,
  })) environment.set(key, value);
  await request(`/site/${encodeURIComponent(siteId)}/`, {
    method: 'PATCH', body: { environment: [...environment].map(([key, value]) => `${key}=${value}`).join(' ') },
  });
  const savedEnvironment = parseEnvironment((await site()).environment);
  for (const [key, expected] of Object.entries({
    NODE_ENV: 'production',
    DEMO: '0',
    KU_PORTAL_DRIVER: 'postgres',
    KU_EXAM_DRIVER: 'postgres',
    KU_RESULTS_DRIVER: 'postgres',
    KU_PG_ALLOW_RUNTIME: '1',
    KU_PG_ALLOW_PRODUCTION: '1',
    KU_PG_RUNTIME_URL: runtimeUrl,
    KU_PG_POOL_MAX: '5',
    KU_DATA_DIR: dataDir,
    KU_FILE_STORAGE_DIR: filesDir,
  })) {
    if (savedEnvironment.get(key) !== expected) throw new Error(`Alwaysdata did not persist required site setting ${key}`);
  }
  await request(`/site/${encodeURIComponent(siteId)}/restart/`, { method: 'POST' });
  process.stdout.write('Alwaysdata site environment updated; production site restart requested.\n');
}

async function main() {
  const command = process.argv[2];
  if (command === 'provision') return provision();
  if (command === 'configure') return configureAndRestart();
  throw new Error('Usage: node scripts/alwaysdata-postgres.js <provision|configure>');
}

main().catch(error => {
  process.stderr.write(`[alwaysdata-postgres] ${error.message}\n`);
  process.exitCode = 1;
});
