'use strict';
/* Общая обвязка интеграционных тестов: отдельный каталог данных, запуск server.js, запросы и CLI оператора */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { totp } = require('../server/totp');
const root = path.join(__dirname, '..');

function installation(t, demo = false, extraEnv = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ku-integration-'));
  const env = { ...process.env, NODE_ENV:'test', PORT: '0', IP: '127.0.0.1', KU_DATA_DIR: data, DEMO: demo ? '1' : '0', KU_TRUSTED_PROXIES: '', ...extraEnv };
  let proc, base, output = '';
  async function stop() {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit'); proc.kill(); await exited;
    }
  }
  t.after(async () => { await stop(); fs.rmSync(data, { recursive: true, force: true, maxRetries: 3 }); });
  return {
    data, stop, output: () => output,
    cli: (...args) => execFileSync(process.execPath, ['scripts/access.js', ...args], { cwd: root, env, encoding: 'utf8' }).trim().split(/\r?\n/).pop(),
    async start() {
      proc = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let errors = ''; proc.stderr.on('data', line => { errors += line; });
      output = ''; proc.stdout.on('data', chunk => { output += chunk; });
      await new Promise((resolve, reject) => {
        const lines = createInterface({ input: proc.stdout });
        const startupTimeout = Number(env.KU_TEST_STARTUP_TIMEOUT_MS) || 10_000;
        const timeout = setTimeout(() => reject(new Error('startup timed out after ' + startupTimeout + 'ms: ' + errors)), startupTimeout);
        proc.once('exit', () => { clearTimeout(timeout); reject(new Error('server exited: ' + errors)); });
        lines.on('line', line => {
          const match = /^KU Portal: (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
          if (match) { base = match[1]; clearTimeout(timeout); resolve(); }
        });
      });
    },
    async request(route, { body, token, headers = {}, method } = {}) {
      const response = await fetch(base + route, { method: method || (body === undefined ? 'GET' : 'POST'),
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const type = response.headers.get('content-type') || '';
      return { status: response.status, headers: response.headers, value: type.includes('json') ? await response.json() : await response.text() };
    },
  };
}

async function enableAdminMfa(app, user) {
  const login = (code) => app.request('/api/auth/login', { body: { email:user.email, password:user.password, ...(code ? { code } : {}) } });
  const first = await login();
  if (first.status !== 200 || !first.value.user.mustSetup2fa) throw new Error('admin MFA setup is required in the test installation');
  const token = first.value.token;
  for (const [route, method, body] of [
    ['/api/admin/users', 'GET'], ['/api/admin/backup', 'POST', {}], ['/api/polls/create', 'POST', { q:'blocked', opts:['a','b'] }],
    ['/api/settings', 'POST', { showInRating:false }], ['/api/2fa/disable', 'POST', { password:user.password }],
  ]) {
    const blocked = await app.request(route, { token, method, body });
    if (blocked.status !== 403 || blocked.value.mfaRequired !== true) throw new Error('admin API must stay blocked before MFA enrollment: ' + route);
  }
  const setup = await app.request('/api/2fa/setup', { token, body:{ password:user.password } });
  if (setup.status !== 200) throw new Error('admin MFA setup failed: ' + JSON.stringify(setup.value));
  const code = totp(setup.value.secret, Math.floor(Date.now() / 30_000));
  const badPassword = await app.request('/api/2fa/enable', { token, body:{ password:'incorrect-password', code } });
  if (badPassword.status !== 400) throw new Error('admin MFA enable must re-check the current password');
  const enabled = await app.request('/api/2fa/enable', { token, body:{ password:user.password, code } });
  if (enabled.status !== 200) throw new Error('admin MFA enable failed: ' + JSON.stringify(enabled.value));
  const disable = await app.request('/api/2fa/disable', { token, body:{ password:user.password } });
  if (disable.status !== 403) throw new Error('admin must not be able to disable mandatory MFA');
  const missingCode = await login();
  if (missingCode.status !== 200 || missingCode.value.need2fa !== true || missingCode.value.token) throw new Error('admin login must require TOTP after enrollment');
  const badCode = await login('000000');
  if (badCode.status !== 401 || badCode.value.token) throw new Error('admin login must reject an invalid TOTP code');
  const authenticated = await login(totp(setup.value.secret, Math.floor(Date.now() / 30_000)));
  if (authenticated.status !== 200 || authenticated.value.user.mustSetup2fa) throw new Error('admin MFA login failed');
  return authenticated.value.token;
}

module.exports = { installation, enableAdminMfa, root };
