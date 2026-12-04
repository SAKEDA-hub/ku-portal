'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installation } = require('./harness');

const person = (email, role, group = '') => ({ lastName: 'Test', firstName: role, email, role, group, password: 'password-' + role + '-1' });
const ADMIN = person('messages-admin@example.test', 'staff');
const TEACHER = person('messages-teacher@example.test', 'teacher');
const STUDENT = person('messages-student@example.test', 'student', 'ИСУ2025-1');

async function setup(t) {
  const app = installation(t);
  await app.start();
  const people = [ADMIN, TEACHER, STUDENT];
  for (const user of people) assert.equal((await app.request('/api/auth/register', { body: user })).status, 202);
  const users = JSON.parse(fs.readFileSync(path.join(app.data, 'db.json'), 'utf8')).users;
  const id = (user) => users.find((row) => row.email === user.email).id;
  for (const user of people) app.cli('approve', id(user));
  app.cli('role', id(ADMIN), 'admin');
  app.cli('groups', id(TEACHER), STUDENT.group);
  const tokens = {};
  for (const user of people) tokens[user.email] = (await app.request('/api/auth/login', { body: user })).value.token;
  const as = (user, route, body) => app.request(route, { token: tokens[user.email], body });
  return { app, as };
}

test('only the course teacher can pin and unpin a course material', async (t) => {
  const { app, as } = await setup(t);
  const subject = (await as(TEACHER, '/api/teacher/subjects', { name: 'Демо-предмет' })).value;
  const ch = 's:' + subject.id;
  const material = (await as(TEACHER, '/api/message/material', { ch, kind: 'other', title: 'Демо файл' })).value;

  assert.equal((await as(STUDENT, '/api/message/material/pin', { id: material.id, on: true })).status, 403);
  assert.deepEqual((await as(TEACHER, '/api/message/material/pin', { id: material.id, on: true })).value, { pinned: true });
  let view = (await as(STUDENT, '/api/message/open?ch=' + encodeURIComponent(ch))).value;
  assert.equal(view.materials.find((row) => row.id === material.id).pinned, true);
  assert.deepEqual((await as(TEACHER, '/api/message/material/pin', { id: material.id, on: false })).value, { pinned: false });
  view = (await as(STUDENT, '/api/message/open?ch=' + encodeURIComponent(ch))).value;
  assert.equal(view.materials.find((row) => row.id === material.id).pinned, false);
});

test('demo course files are seeded once and remain pinned after restart', async (t) => {
  const app = installation(t, true);
  await app.start();
  const demoData = path.join(app.data, 'demo');
  const read = () => JSON.parse(fs.readFileSync(path.join(demoData, 'db.json'), 'utf8'));
  const first = read().chat.materials.filter((row) => row.demoKey && row.demoKey.startsWith('ku-portal-demo-course-material-v1:'));
  assert.ok(first.length > 0);
  assert.ok(first.every((row) => row.pinned && row.file && row.file.name.endsWith('.txt')));
  const file = path.join(demoData, 'uploads', first[0].file.id);
  assert.ok(fs.statSync(file).mode & 0o400);
  await app.stop();
  await app.start();
  const second = read().chat.materials.filter((row) => row.demoKey && row.demoKey.startsWith('ku-portal-demo-course-material-v1:'));
  assert.equal(second.length, first.length);
  assert.ok(second.every((row) => row.pinned));
});

test('DM send/delete push instant SSE events via /api/message/events and markRead is idempotent when no new messages exist', async (t) => {
  const { app, as } = await setup(t);
  const baseMatch = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output());
  assert.ok(baseMatch, 'Server base URL should be printed on startup');
  const baseUrl = baseMatch[1];

  const teacherLogin = (await app.request('/api/auth/login', { body: TEACHER })).value;
  const studentLogin = (await app.request('/api/auth/login', { body: STUDENT })).value;
  const dmCh = 'd:' + [teacherLogin.user.id, studentLogin.user.id].sort().join(':');

  // Студент подписывается на SSE-поток сообщений
  const sseAbort = new AbortController();
  const sseRes = await fetch(baseUrl + '/api/message/events', {
    headers: { Authorization: 'Bearer ' + studentLogin.token },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  async function waitEvent(name, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (chunk.includes(`event: ${name}`)) {
          const dataLine = chunk.split('\n').find(l => l.startsWith('data: '));
          return dataLine ? JSON.parse(dataLine.slice(6)) : null;
        }
        continue;
      }
      const next = await Promise.race([
        reader.read(),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`Timeout waiting for SSE event ${name}`)), Math.max(50, deadline - Date.now())))
      ]);
      if (next.done) break;
      buf += dec.decode(next.value, { stream: true });
    }
    throw new Error(`SSE event ${name} not received`);
  }

  const connected = await waitEvent('connected');
  assert.equal(connected.ok, true);

  // Преподаватель отправляет сообщение -> студент мгновенно получает dm_msg по SSE
  const sent = await as(TEACHER, '/api/message/send', { ch: dmCh, text: 'Привет, быстрая доставка!' });
  assert.equal(sent.status, 200);
  assert.equal(sent.value.item.text, 'Привет, быстрая доставка!');
  assert.ok(sent.value.item.id);

  const dmEvt = await waitEvent('dm_msg');
  assert.equal(dmEvt.ch, dmCh);
  assert.equal(dmEvt.item.id, sent.value.item.id);
  assert.equal(dmEvt.item.text, 'Привет, быстрая доставка!');

  // Студент открывает чат (помечает прочитанным), повторный open не меняет timestamp прочтения
  const open1 = await as(STUDENT, '/api/message/open?ch=' + encodeURIComponent(dmCh));
  assert.equal(open1.status, 200);
  const tOpen1 = await as(TEACHER, '/api/message/open?ch=' + encodeURIComponent(dmCh));
  const firstReadAt = tOpen1.value.otherRead;
  assert.ok(firstReadAt > 0, 'otherRead should be set after student reads message');

  await new Promise(r => setTimeout(r, 40));
  await as(STUDENT, '/api/message/open?ch=' + encodeURIComponent(dmCh));
  const tOpen2 = await as(TEACHER, '/api/message/open?ch=' + encodeURIComponent(dmCh));
  assert.equal(tOpen2.value.otherRead, firstReadAt, 'repeated open with no new messages must not rewrite read timestamp');

  // Удаление сообщения мгновенно доставляется по SSE (dm_del)
  const delRes = await as(TEACHER, '/api/message/delete', { id: sent.value.item.id });
  assert.equal(delRes.status, 200);
  const delEvt = await waitEvent('dm_del');
  assert.equal(delEvt.ch, dmCh);
  assert.equal(delEvt.id, sent.value.item.id);

  sseAbort.abort();
});
