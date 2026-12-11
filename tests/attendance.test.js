'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { installation } = require('./harness');

function unzipXml(buf, targetName) {
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const method = buf.readUInt16LE(off + 8);
    const compLen = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.toString('utf8', off + 30, off + 30 + nameLen);
    const dataStart = off + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compLen);
    if (name === targetName) {
      return (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
    }
    off = dataStart + compLen;
  }
  return '';
}

test('teacher attendance: auto-detects live multi-group lecture, saves Anki/list marks, updates late student, and exports valid .xlsx', async (t) => {
  const app = installation(t);
  await app.start();

  const teacher = { role: 'teacher', firstName: 'Айгерим', lastName: 'Мусина', email: 'att.t@ku.test', password: 'Password123!' };
  const s1 = { role: 'student', firstName: 'Данияр', lastName: 'Иванов', email: 'att.s1@ku.test', password: 'Password123!', group: 'ИСУ2025-1' };
  const s2 = { role: 'student', firstName: 'Аружан', lastName: 'Серик', email: 'att.s2@ku.test', password: 'Password123!', group: 'ИСУ2025-2' };
  const s3 = { role: 'student', firstName: 'Тимур', lastName: 'Алимов', email: 'att.s3@ku.test', password: 'Password123!', group: 'ИСУ2025-3' };

  for (const p of [teacher, s1, s2, s3]) {
    assert.equal((await app.request('/api/auth/register', { body: p })).status, 202);
  }
  const users = JSON.parse(fs.readFileSync(path.join(app.data, 'db.json'), 'utf8')).users;
  const idOf = (p) => users.find((u) => u.email === p.email).id;
  for (const p of [teacher, s1, s2, s3]) app.cli('approve', idOf(p));
  app.cli('groups', idOf(teacher), 'ИСУ2025-1, ИСУ2025-2, ИСУ2025-3');

  const tTok = (await app.request('/api/auth/login', { body: teacher })).value.token;
  const sTok = (await app.request('/api/auth/login', { body: s1 })).value.token;

  // Студенту API посещаемости преподавателя закрыто
  const forbid = await app.request('/api/teacher/attendance/context', { token: sTok });
  assert.equal(forbid.status, 403);

  // Создаём предмет и общую лекцию в Пн 10:00–11:20 сразу на 3 группы
  const sub = (await app.request('/api/teacher/subjects', { token: tTok, body: { name: 'Алгоритмы' } })).value;
  for (const grp of ['ИСУ2025-1', 'ИСУ2025-2', 'ИСУ2025-3']) {
    const r = await app.request('/api/teacher/schedule', {
      token: tTok,
      body: { subjectId: sub.id, type: 'Лек.', group: grp, day: 0, startTime: '10:00', endTime: '11:20', room: 'Актовый зал' },
    });
    assert.equal(r.status, 200);
  }

  // Автоопределение текущей пары во время лекции (Пн, 10:15) объединяет все 3 группы в один слот
  const ctx = await app.request('/api/teacher/attendance/context?day=0&time=10:15&date=2026-12-14', { token: tTok });
  assert.equal(ctx.status, 200);
  assert.equal(ctx.value.suggested.matchKind, 'live');
  assert.equal(ctx.value.suggested.subjectId, sub.id);
  assert.deepEqual(ctx.value.suggested.groups, ['ИСУ2025-1', 'ИСУ2025-2', 'ИСУ2025-3']);

  // Загружаем сессию и проверяем, что все 3 студента пришли со своими группами
  const qs = new URLSearchParams({
    date: '2026-12-14',
    subjectId: sub.id,
    groups: ctx.value.suggested.groups.join(','),
    slotKey: ctx.value.suggested.slotKey,
  });
  const sess = await app.request('/api/teacher/attendance/session?' + qs.toString(), { token: tTok });
  assert.equal(sess.status, 200);
  assert.equal(sess.value.students.length, 3);
  assert.deepEqual(sess.value.students.map((x) => x.group), ['ИСУ2025-1', 'ИСУ2025-2', 'ИСУ2025-3']);

  // Проходим карточки: s1 = present, s2 = absent, s3 = present
  const saved1 = await app.request('/api/teacher/attendance/save', {
    token: tTok,
    body: {
      date: '2026-12-14',
      subjectId: sub.id,
      type: 'Лек.',
      start: '10:00',
      end: '11:20',
      room: 'Актовый зал',
      slotKey: ctx.value.suggested.slotKey,
      groups: ctx.value.suggested.groups,
      marks: { [idOf(s1)]: 'present', [idOf(s2)]: 'absent', [idOf(s3)]: 'present' },
    },
  });
  assert.equal(saved1.status, 200);
  assert.deepEqual(saved1.value.counts, { total: 3, present: 2, absent: 1, unmarked: 0 });

  // Студент s2 опоздал — преподаватель нажимает «Здесь» рядом с его ФИО
  const saved2 = await app.request('/api/teacher/attendance/save', {
    token: tTok,
    body: {
      date: '2026-12-14',
      subjectId: sub.id,
      type: 'Лек.',
      start: '10:00',
      end: '11:20',
      room: 'Актовый зал',
      slotKey: ctx.value.suggested.slotKey,
      groups: ctx.value.suggested.groups,
      marks: { [idOf(s1)]: 'present', [idOf(s2)]: 'present', [idOf(s3)]: 'absent' },
    },
  });
  assert.equal(saved2.status, 200);
  assert.equal(saved2.value.id, saved1.value.id, 'повторное сохранение обновляет ту же ведомость');
  assert.deepEqual(saved2.value.counts, { total: 3, present: 2, absent: 1, unmarked: 0 });

  // Скачиваем Excel (.xlsx) и проверяем валидность ZIP + XML листа с кириллицей, группами и статусами
  const baseUrl = /KU Portal: (http:\/\/127\.0\.0\.1:\d+)/.exec(app.output())[1];
  const expRes = await fetch(baseUrl + '/api/teacher/attendance/export?' + qs.toString(), {
    headers: { Authorization: 'Bearer ' + tTok },
  });
  assert.equal(expRes.status, 200);
  assert.match(expRes.headers.get('content-type') || '', /spreadsheetml\.sheet/);
  assert.match(expRes.headers.get('content-disposition') || '', /\.xlsx/);
  const buf = Buffer.from(await expRes.arrayBuffer());
  assert.equal(buf.readUInt32LE(0), 0x04034b50, 'Excel .xlsx должен быть валидным ZIP-архивом');
  const sheetXml = unzipXml(buf, 'xl/worksheets/sheet1.xml');
  assert.match(sheetXml, /Алгоритмы/);
  assert.match(sheetXml, /Иванов Данияр/);
  assert.match(sheetXml, /ИСУ2025-2/);
  assert.match(sheetXml, /Присутствует/);
  assert.match(sheetXml, /Отсутствует/);
});

test('cohort seed creates 4 teachers (TCH2601..TCH2604) and 20 students (ISU-26-1, BT-26-1) with login===password, schedule, attendance, and weekly grades', async (t) => {
  const app = installation(t, true);
  await app.start();

  for (const login of ['TCH2601', 'TCH2602', 'TCH2603', 'TCH2604']) {
    const res = await app.request('/api/auth/login', { body: { identifier: login, password: login } });
    assert.equal(res.status, 200, `${login} must log in with password === login`);
    assert.equal(res.value.user.role, 'teacher');
  }

  // TCH2601 ведёт общую лекцию по английскому для обеих групп (Пн 09:00–10:30) — в посещаемости сразу 20 студентов
  const t1Login = await app.request('/api/auth/login', { body: { identifier: 'TCH2601', password: 'TCH2601' } });
  const t1Ctx = await app.request('/api/teacher/attendance/context?day=0&time=09:15&date=2026-12-14', { token: t1Login.value.token });
  assert.equal(t1Ctx.status, 200);
  assert.equal(t1Ctx.value.suggested.matchKind, 'live');
  assert.deepEqual(t1Ctx.value.suggested.groups, ['BT-26-1', 'ISU-26-1']);
  const t1Qs = new URLSearchParams({
    date: '2026-12-14',
    subjectId: t1Ctx.value.suggested.subjectId,
    groups: t1Ctx.value.suggested.groups.join(','),
    slotKey: t1Ctx.value.suggested.slotKey,
  });
  const t1Sess = await app.request('/api/teacher/attendance/session?' + t1Qs.toString(), { token: t1Login.value.token });
  assert.equal(t1Sess.status, 200);
  assert.equal(t1Sess.value.students.length, 20, 'joint lecture must include all 20 students from ISU-26-1 and BT-26-1');

  const isuLogin = await app.request('/api/auth/login', { body: { identifier: 'ISU6656', password: 'ISU6656' } });
  assert.equal(isuLogin.status, 200);
  assert.equal(isuLogin.value.user.group, 'ISU-26-1');
  const isuSched = await app.request('/api/schedule', { token: isuLogin.value.token });
  assert.ok(isuSched.value.items.length >= 4, 'ISU-26-1 must have scheduled classes');
  const isuRating = await app.request('/api/rating', { token: isuLogin.value.token });
  assert.equal(isuRating.value.total, 10, 'ISU-26-1 must have 10 students in group rating');
  assert.ok(isuRating.value.subjects.some((s) => s.weeks.filter((w) => w.score != null).length >= 3));

  const btLogin = await app.request('/api/auth/login', { body: { identifier: 'BT3321', password: 'BT3321' } });
  assert.equal(btLogin.status, 200);
  assert.equal(btLogin.value.user.group, 'BT-26-1');
  const btSched = await app.request('/api/schedule', { token: btLogin.value.token });
  assert.ok(btSched.value.items.length >= 5, 'BT-26-1 must have scheduled classes');
  const btRating = await app.request('/api/rating', { token: btLogin.value.token });
  assert.equal(btRating.value.total, 10, 'BT-26-1 must have 10 students in group rating');
  assert.ok(btRating.value.subjects.some((s) => s.weeks.filter((w) => w.score != null).length >= 3));
});
