#!/usr/bin/env node
'use strict';

// Creates a one-time account import for the production host. Passwords are
// converted to scrypt hashes here; plaintext passwords never enter the task.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { setPasswordSync } = require('../server/security');

const source = path.join(__dirname, 'generate-demo-users.js');
const rows = JSON.parse(execFileSync(process.execPath, [source], { encoding:'utf8', maxBuffer:4 * 1024 * 1024 }));
if (process.env.KU_TEST_LOGIN_FILE) {
  const firstStudent = rows.find(row => row.login === 'STD0001');
  if (!firstStudent) throw new Error('STD0001 is missing from the generated test accounts');
  fs.writeFileSync(process.env.KU_TEST_LOGIN_FILE, JSON.stringify({ identifier:firstStudent.login, password:firstStudent.initialPassword }), { mode:0o600 });
}
const prefixGroup = value => `ТЕСТ-${String(value || '').replace(/^ТЕСТ-/, '')}`;
const batchId = crypto.randomUUID();
const accounts = rows.map(row => {
  const hash = {};
  setPasswordSync(hash, row.initialPassword);
  return {
    role:row.role, login:row.login, email:row.email, name:row.displayName,
    group:row.role === 'student' ? prefixGroup(row.group) : '',
    groups:row.role === 'teacher' ? row.groups.map(prefixGroup) : [],
    salt:hash.salt, passHash:hash.passHash, passAlgo:hash.passAlgo,
  };
});
process.stdout.write(JSON.stringify({ action:'import-test-accounts', batchId, accounts }));
