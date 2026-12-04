'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { installation } = require('./harness');

const VALID_JPEG_FRAME = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
// Минимальный валидный заголовок EBML (WebM)
const VALID_WEBM_CHUNK = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]).toString('base64');

test('exam-sync enables camera Permissions-Policy only on /exam-sync/ while portal stays locked down', async t => {
  const app = installation(t, true);
  await app.start();

  const portalRes = await app.request('/');
  assert.equal(portalRes.status, 200);
  assert.match(portalRes.headers.get('permissions-policy') || '', /camera=\(\)/);

  const examRes = await app.request('/exam-sync/');
  assert.equal(examRes.status, 200);
  const pp = examRes.headers.get('permissions-policy') || '';
  assert.match(pp, /camera=\(self\)/);
  assert.match(pp, /display-capture=\(self\)/);
});

test('proctoring enforces consent and mandatory camera recording, validates frames/chunks, and allows teacher playback', async t => {
  const app = installation(t, true);
  await app.start();

  const studentLogin = await app.request('/exam-sync/api/login', { body: { login: 'user', password: '1' } });
  assert.equal(studentLogin.status, 200);
  const sToken = studentLogin.value.token;

  const teacherLogin = await app.request('/exam-sync/api/login', { body: { login: 'teacher', password: 'admin' } });
  assert.equal(teacherLogin.status, 200);
  const tToken = teacherLogin.value.token;

  // 1. Без согласия стартовать прокторинг нельзя
  const noConsent = await app.request('/exam-sync/api/proctor/start', {
    token: sToken,
    body: { roomId: 'r-demo', testId: 't-grammar', cameraActive: true, consentAccepted: false }
  });
  assert.equal(noConsent.status, 403);

  // 2. Подтверждаем соглашение (отказ accepted:false отклоняется)
  const badConsent = await app.request('/exam-sync/api/proctor/consent', {
    token: sToken,
    body: { accepted: false }
  });
  assert.equal(badConsent.status, 400);

  const okConsent = await app.request('/exam-sync/api/proctor/consent', {
    token: sToken,
    body: { accepted: true, version: '2.0', roomId: 'r-demo', testId: 't-grammar' }
  });
  assert.equal(okConsent.status, 200);
  assert.ok(okConsent.value.consent.acceptedAt > 0);

  // 3. Даже с согласием без включённой камеры старт запрещён
  const noCam = await app.request('/exam-sync/api/proctor/start', {
    token: sToken,
    body: { roomId: 'r-demo', testId: 't-grammar', consentAccepted: true, cameraActive: false }
  });
  assert.equal(noCam.status, 403);

  // 4. Преподаватель не может вызывать студенческий /start
  const teacherStart = await app.request('/exam-sync/api/proctor/start', {
    token: tToken,
    body: { roomId: 'r-demo', testId: 't-grammar', consentAccepted: true, cameraActive: true }
  });
  assert.equal(teacherStart.status, 403);

  // 5. Корректный старт с согласием и камерой создаёт запись
  const started = await app.request('/exam-sync/api/proctor/start', {
    token: sToken,
    body: {
      roomId: 'r-demo',
      testId: 't-grammar',
      examTitle: 'Grammar: Present & Past',
      consentAccepted: true,
      cameraActive: true,
      recordingActive: true,
      recordingMimeType: 'video/webm',
      screenShareActive: false
    }
  });
  assert.equal(started.status, 200);
  const recId = started.value.recordingId;
  assert.match(recId, /^rec-[a-f0-9]{16}$/);

  // 6. XSS / SVG в кадрах экрана и камеры отклоняются
  const xssScreen = await app.request('/exam-sync/api/proctor/screen', {
    token: sToken,
    body: { frame: 'data:image/svg+xml,<svg onload=alert(1)>' }
  });
  assert.equal(xssScreen.status, 400);

  const xssCam = await app.request('/exam-sync/api/proctor/camera', {
    token: sToken,
    body: { frame: 'data:image/jpeg;base64,AAA" onerror="alert(1)' }
  });
  assert.equal(xssCam.status, 400);

  // 7. Валидный кадр камеры и валидный WebM чанк принимаются; поддельный видеофайл отклоняется
  const okCamFrame = await app.request('/exam-sync/api/proctor/camera', {
    token: sToken,
    body: { frame: VALID_JPEG_FRAME, recordingActive: true }
  });
  assert.equal(okCamFrame.status, 200);

  const badChunk = await app.request('/exam-sync/api/proctor/recording/chunk', {
    token: sToken,
    body: { recordingId: recId, mimeType: 'video/webm', data: Buffer.from('not-a-webm-file').toString('base64') }
  });
  assert.equal(badChunk.status, 400);

  const okChunk = await app.request('/exam-sync/api/proctor/recording/chunk', {
    token: sToken,
    body: { recordingId: recId, mimeType: 'video/webm', data: VALID_WEBM_CHUNK }
  });
  assert.equal(okChunk.status, 200);
  assert.equal(okChunk.value.chunks, 1);
  assert.ok(okChunk.value.bytes > 0);

  // 8. Преподаватель видит студента, кадр камеры, согласие и список записей
  const state = await app.request('/exam-sync/api/proctor/state', { token: tToken });
  assert.equal(state.status, 200);
  assert.equal(state.value.liveStudents.length, 1);
  assert.equal(state.value.liveStudents[0].cameraActive, true);
  assert.equal(state.value.liveStudents[0].consentAccepted, true);
  assert.equal(state.value.liveStudents[0].cameraFrame, VALID_JPEG_FRAME);
  assert.equal(state.value.recordings.length, 1);
  assert.equal(state.value.recordings[0].id, recId);

  // 9. Преподаватель может воспроизвести запись (включая Range-запрос), а студент — нет
  const studentPlay = await app.request(`/exam-sync/api/proctor/recordings/${recId}`, { token: sToken });
  assert.equal(studentPlay.status, 403);

  const teacherPlay = await app.request(`/exam-sync/api/proctor/recordings/${recId}`, { token: tToken });
  assert.equal(teacherPlay.status, 200);
  assert.equal(teacherPlay.headers.get('content-type'), 'video/webm');

  const teacherRange = await app.request(`/exam-sync/api/proctor/recordings/${recId}?token=${tToken}`, {
    headers: { Range: 'bytes=0-3' }
  });
  assert.equal(teacherRange.status, 206);
  assert.match(teacherRange.headers.get('content-range') || '', /^bytes 0-3\//);

  // 10. Фиксация нарушения + команда блокировки/сброса + завершение экзамена
  const viol = await app.request('/exam-sync/api/proctor/violation', {
    token: sToken,
    body: { type: 'camera_stopped', label: 'Камера отключена', severity: 'critical', details: 'Тест' }
  });
  assert.equal(viol.status, 200);
  assert.equal(viol.value.violationsCount, 1);

  const badCmd = await app.request('/exam-sync/api/proctor/command', {
    token: tToken,
    body: { studentId: studentLogin.value.user.id, command: 'arbitrary_cmd' }
  });
  assert.equal(badCmd.status, 400);

  const lockCmd = await app.request('/exam-sync/api/proctor/command', {
    token: tToken,
    body: { studentId: studentLogin.value.user.id, command: 'lock', message: 'Проверка' }
  });
  assert.equal(lockCmd.status, 200);
  assert.equal(lockCmd.value.live.status, 'locked');

  const fin = await app.request('/exam-sync/api/proctor/finish', {
    token: sToken,
    body: { status: 'finished' }
  });
  assert.equal(fin.status, 200);

  const stateAfter = await app.request('/exam-sync/api/proctor/state', { token: tToken });
  assert.equal(stateAfter.value.recordings[0].status, 'finished');
  assert.ok(stateAfter.value.recordings[0].endedAt > 0);
});

test('guard.js extracts Exam Builder and shuffled test snapshots and blocks exam without active camera', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const posted = [];
  const listeners = new Map();
  const makeEl = (tag) => ({
    tagName: String(tag || 'DIV').toUpperCase(),
    id: '', className: '', innerHTML: '', textContent: '', disabled: false, checked: false,
    dataset: {}, children: [],
    classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); }, contains(c) { return this.set.has(c); } },
    setAttribute() {}, removeAttribute() {},
    appendChild(ch) { this.children.push(ch); ch.parentElement = this; return ch; },
    prepend(ch) { this.children.unshift(ch); ch.parentElement = this; return ch; },
    remove() { this.removed = true; },
    addEventListener(ev, fn) { (this._ev || (this._ev = {}))[ev] = fn; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getContext() { return { drawImage() {}, getImageData() { return { data: new Uint8ClampedArray(32 * 24 * 4).fill(128) }; } }; },
    toDataURL() { return VALID_JPEG_FRAME; },
    play: async () => {}
  });

  const body = makeEl('body');
  const appEl = makeEl('div');
  appEl.id = 'app';
  const doc = {
    body,
    hidden: false,
    fullscreenElement: null,
    activeElement: null,
    documentElement: { requestFullscreen: async () => {} },
    createElement: makeEl,
    getElementById: (id) => (id === 'app' ? appEl : null),
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    removeEventListener(ev) { listeners.delete(ev); }
  };

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 1),
    location: { hostname: 'example.edu', search: '' },
    isSecureContext: true,
    navigator: {
      onLine: true,
      maxTouchPoints: 0,
      mediaDevices: {
        getUserMedia: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); }
      }
    },
    screen: { availWidth: 1920, availHeight: 1080 },
    innerWidth: 1920, innerHeight: 1080,
    document: doc,
    addEventListener() {}, removeEventListener() {},
    fetch: async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => ({ ok: true, recordingId: 'rec-0123456789abcdef' }) };
    },
    SYNC: { token: 'a'.repeat(64), demo: false },
    ME: { id: 'u-1', role: 'student', name: 'Тест Студент' },
    D: { rooms: [{ id: 'r1', title: 'Экзамен 1' }] },
    S: {
      view: 'run',
      run: {
        kind: 'exam',
        roomId: 'r1',
        secs: ['test', 'writing'],
        sec: 1,
        test: {
          id: 't-eb',
          title: 'IELTS Mock',
          exam: {
            sections: {
              test: { tasks: [{ id: 'q1', type: 'mc', question: 'Pick A', options: ['A', 'B'] }] },
              writing: { tasks: [{ id: 'w1', type: 'essay', question: 'Write essay' }] }
            }
          }
        },
        answers: { q1: 0, w1: 'My essay text' }
      }
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const guardSrc = fs.readFileSync(path.join(__dirname, '..', 'exam-sync', 'proctor', 'guard.js'), 'utf8');
  vm.runInContext(guardSrc, sandbox);

  const guard = sandbox.KUProctorGuard;
  assert.ok(guard);
  assert.equal(guard.isCameraHealthy(), false);

  // Старт без камеры немедленно включает блокировку экзамена
  await guard.start();
  assert.equal(guard.isActive(), true);
  assert.equal(guard.isBlocked(), true);
  assert.equal(body.classList.contains('pr-exam-blocked'), true);

  // Проверяем синхронизацию ответов для Exam Builder (r.test.exam + r.secs)
  guard.syncAnswers();
  await new Promise(r => setTimeout(r, 250));
  const ansCall = posted.find(p => p.url === 'api/proctor/answers');
  assert.ok(ansCall, 'answers snapshot must be sent for Exam Builder runs');
  assert.equal(ansCall.body.totalQuestions, 2);
  assert.equal(ansCall.body.answeredCount, 2);
  assert.equal(ansCall.body.currentQuestionIndex, 1);
  assert.equal(ansCall.body.answers.q1, 0);
  assert.equal(ansCall.body.answers.w1, 'My essay text');

  // Проверяем перемешанный обычный тест (r.order)
  sandbox.S.run = {
    roomId: 'r1',
    order: [1, 0],
    pos: 0,
    test: {
      id: 't-std',
      title: 'Shuffled Test',
      questions: [
        { id: 'q0', type: 'single', text: 'First original', options: ['X', 'Y'] },
        { id: 'q1', type: 'match', text: 'Match Q', pairs: [{ label: 'a', right: '1' }] }
      ]
    },
    answers: { 0: 1, 1: { map: { 0: 0 } } },
    aux: {}
  };
  posted.length = 0;
  guard.syncAnswers();
  await new Promise(r => setTimeout(r, 250));
  const stdCall = posted.find(p => p.url === 'api/proctor/answers');
  assert.ok(stdCall);
  assert.equal(stdCall.body.totalQuestions, 2);
  assert.equal(stdCall.body.answeredCount, 2);
  assert.equal(stdCall.body.questionMeta[0].text, 'Match Q');
  assert.equal(stdCall.body.questionMeta[1].text, 'First original');

  guard.stop('finished');
  assert.equal(guard.isActive(), false);
  assert.equal(guard.isBlocked(), false);
});

test('session lobby enforces teacher list admission, latecomer approval, dual camera+screen recording, snapshots, and strict teacher isolation', async t => {
  const app = installation(t, true);
  await app.start();

  // Входим через портал для второго преподавателя (teacher2@demo.kz), который ведёт ту же группу ИСУ-26-2-а по другому предмету
  const fs = require('node:fs');
  const path = require('node:path');
  const demoCreds = JSON.parse(fs.readFileSync(path.join(app.data, 'demo', 'demo-credentials.json'), 'utf8'));
  const t2Portal = await app.request('/api/auth/login', { body: { identifier: 'teacher2@demo.kz', password: demoCreds['teacher2@demo.kz'] } });
  assert.equal(t2Portal.status, 200);
  const t2Handoff = await app.request('/api/exam/handoff', { token: t2Portal.value.token, body: {} });
  assert.equal(t2Handoff.status, 200);
  const t2Exam = await app.request('/exam-sync/api/portal/redeem', { body: { code: t2Handoff.value.code } });
  assert.equal(t2Exam.status, 200);
  const t2Token = t2Exam.value.token;

  const teacherLogin = await app.request('/exam-sync/api/login', { body: { login: 'teacher', password: 'admin' } });
  const s1Login = await app.request('/exam-sync/api/login', { body: { login: 'user', password: '1' } });
  const s2Login = await app.request('/exam-sync/api/login', { body: { login: 'user1', password: '1' } });
  const tToken = teacherLogin.value.token;
  const s1Token = s1Login.value.token;
  const s2Token = s2Login.value.token;

  // Коллега (teacher2) НЕ видит комнаты, работы и сессии первого преподавателя (r-demo принадлежит u-teacher)
  const t2State = await app.request('/exam-sync/api/state', { token: t2Token });
  assert.equal(t2State.status, 200);
  assert.equal(t2State.value.db.rooms.some(r => r.id === 'r-demo'), false);

  // Студент 1 заходит в зал ожидания без PIN-кода -> ждёт допуска преподавателя
  const s1Join = await app.request('/exam-sync/api/proctor/lobby/join', {
    token: s1Token,
    body: { roomId: 'r-demo', cameraReady: true, screenReady: true, screenSurface: 'monitor' }
  });
  assert.equal(s1Join.status, 200);
  assert.equal(s1Join.value.gate.myStatus, 'waiting');
  assert.equal(s1Join.value.gate.late, false);

  // Коллега (teacher2) НЕ может управлять чужим залом ожидания (403)
  const t2Manage = await app.request('/exam-sync/api/proctor/lobby/manage', {
    token: t2Token,
    body: { roomId: 'r-demo', action: 'start_session' }
  });
  assert.equal(t2Manage.status, 403);

  // Владелец комнаты открывает сессию -> Студент 1 допущен
  const startSess = await app.request('/exam-sync/api/proctor/lobby/manage', {
    token: tToken,
    body: { roomId: 'r-demo', action: 'start_session' }
  });
  assert.equal(startSess.status, 200);
  assert.equal(startSess.value.gate.phase, 'started');
  assert.equal(startSess.value.gate.entries[0].status, 'approved');

  // Студент 2 опоздал -> помечен late:true и ждёт отдельного разрешения
  const s2Join = await app.request('/exam-sync/api/proctor/lobby/join', {
    token: s2Token,
    body: { roomId: 'r-demo', cameraReady: true, screenReady: true, screenSurface: 'monitor' }
  });
  assert.equal(s2Join.status, 200);
  assert.equal(s2Join.value.gate.myStatus, 'waiting');
  assert.equal(s2Join.value.gate.late, true);

  // Владелец отдельно допускает опоздавшего Студента 2
  const approveLate = await app.request('/exam-sync/api/proctor/lobby/manage', {
    token: tToken,
    body: { roomId: 'r-demo', action: 'approve', studentId: s2Login.value.user.id }
  });
  assert.equal(approveLate.status, 200);
  const s2Lobby = await app.request('/exam-sync/api/proctor/lobby', { token: s2Token });
  assert.equal(s2Lobby.value.gates['r-demo'].myStatus, 'approved');

  // Сервер отклоняет попытку старта с неполным экраном (window вместо monitor)
  await app.request('/exam-sync/api/proctor/consent', { token: s1Token, body: { accepted: true } });
  const badSurface = await app.request('/exam-sync/api/proctor/start', {
    token: s1Token,
    body: { roomId: 'r-demo', testId: 't-grammar', consentAccepted: true, cameraActive: true, screenShareActive: true, screenSurface: 'window' }
  });
  assert.equal(badSurface.status, 403);

  // Корректный старт + загрузка видео камеры И экрана + снимки нарушения
  const okStart = await app.request('/exam-sync/api/proctor/start', {
    token: s1Token,
    body: { roomId: 'r-demo', testId: 't-grammar', consentAccepted: true, cameraActive: true, screenShareActive: true, screenSurface: 'monitor' }
  });
  assert.equal(okStart.status, 200);
  const recId = okStart.value.recordingId;

  const camChunk = await app.request('/exam-sync/api/proctor/recording/chunk', {
    token: s1Token,
    body: { recordingId: recId, track: 'camera', mimeType: 'video/webm', data: VALID_WEBM_CHUNK }
  });
  assert.equal(camChunk.status, 200);

  const scrChunk = await app.request('/exam-sync/api/proctor/recording/chunk', {
    token: s1Token,
    body: { recordingId: recId, track: 'screen', mimeType: 'video/webm', data: VALID_WEBM_CHUNK }
  });
  assert.equal(scrChunk.status, 200);
  assert.equal(scrChunk.value.track, 'screen');

  const violRes = await app.request('/exam-sync/api/proctor/violation', {
    token: s1Token,
    body: { type: 'tab_leave', label: 'Уход со страницы', severity: 'critical', cameraSnap: VALID_JPEG_FRAME, screenSnap: VALID_JPEG_FRAME }
  });
  assert.equal(violRes.status, 200);
  const viol = violRes.value.violation;
  assert.equal(viol.hasCamSnap, true);
  assert.equal(viol.hasScreenSnap, true);
  assert.equal(viol.recordingId, recId);

  // Владелец может смотреть оба видео (camera и screen) и оба снимка нарушения
  assert.equal((await app.request(`/exam-sync/api/proctor/recordings/${recId}?track=camera`, { token: tToken })).status, 200);
  assert.equal((await app.request(`/exam-sync/api/proctor/recordings/${recId}?track=screen`, { token: tToken })).status, 200);
  assert.equal((await app.request(`/exam-sync/api/proctor/snapshots/${viol.id}?track=cam`, { token: tToken })).status, 200);
  assert.equal((await app.request(`/exam-sync/api/proctor/snapshots/${viol.id}?track=screen`, { token: tToken })).status, 200);

  // Коллега (teacher2) НЕ видит ни записей, ни живых студентов, ни нарушений, ни снимков чужой сессии
  const t2Proctor = await app.request('/exam-sync/api/proctor/state', { token: t2Token });
  assert.equal(t2Proctor.status, 200);
  assert.equal(t2Proctor.value.liveStudents.length, 0);
  assert.equal(t2Proctor.value.recordings.length, 0);
  assert.equal(t2Proctor.value.violations.length, 0);
  assert.equal((await app.request(`/exam-sync/api/proctor/recordings/${recId}?track=camera`, { token: t2Token })).status, 404);
  assert.equal((await app.request(`/exam-sync/api/proctor/snapshots/${viol.id}?track=screen`, { token: t2Token })).status, 404);
});

test('grading.js accurately scores match ({map} and array) and gaps questions without leaking keys', () => {
  const { studentQuestion, scoreQuestion } = require('../exam-sync/grading');

  const matchQ = {
    id: 'm1', type: 'match', text: 'Match', points: 4, partial: true,
    pairs: [
      { label: 'cat', right: 'кот' },
      { label: 'dog', right: 'собака' }
    ]
  };
  // sorted rights: ['кот', 'собака'] -> 0:'кот', 1:'собака'
  const byMap = scoreQuestion(matchQ, { map: { 0: 0, 1: 1 } });
  assert.equal(byMap.earned, 4);
  assert.equal(byMap.status, 'correct');

  const byArr = scoreQuestion(matchQ, [0, 1]);
  assert.equal(byArr.earned, 4);

  const gapsQ = {
    id: 'g1', type: 'gaps', text: 'Fill', body: 'She [went] to [school/university].', points: 2, partial: true, caseSensitive: false
  };
  const proj = studentQuestion(gapsQ);
  assert.equal(proj.body, 'She [] to [].');
  assert.equal(proj.body.includes('went'), false);

  const fullGaps = scoreQuestion(gapsQ, ['Went', 'university']);
  assert.equal(fullGaps.earned, 2);
  assert.equal(fullGaps.status, 'correct');

  const partGaps = scoreQuestion(gapsQ, ['went', 'home']);
  assert.equal(partGaps.earned, 1);
  assert.equal(partGaps.status, 'partial');
});

test('ending a session closes the room, annuls unsubmitted active work, hides it from students, and preserves submitted work', async t => {
  const app = installation(t, true);
  await app.start();

  const teacherLogin = await app.request('/exam-sync/api/login', { body: { login: 'teacher', password: 'admin' } });
  const sDoneLogin = await app.request('/exam-sync/api/login', { body: { login: 'user', password: '1' } });
  const sLateLogin = await app.request('/exam-sync/api/login', { body: { login: 'user1', password: '1' } });
  const tToken = teacherLogin.value.token;
  const sDoneToken = sDoneLogin.value.token;
  const sLateToken = sLateLogin.value.token;

  // Добавлять/продлевать время к общей сессии запрещено (400)
  const dlRes = await app.request('/exam-sync/api/proctor/lobby/manage', {
    token: tToken,
    body: { roomId: 'r-demo', action: 'set_deadline', minutes: 30 }
  });
  assert.equal(dlRes.status, 400);

  // Оба студента допущены и начинают тест t-grammar
  await app.request('/exam-sync/api/proctor/lobby/manage', { token: tToken, body: { roomId: 'r-demo', action: 'approve', studentId: sDoneLogin.value.user.id } });
  await app.request('/exam-sync/api/proctor/lobby/manage', { token: tToken, body: { roomId: 'r-demo', action: 'approve', studentId: sLateLogin.value.user.id } });

  const startDone = await app.request('/exam-sync/api/start', { token: sDoneToken, body: { roomId: 'r-demo', testId: 't-grammar' } });
  assert.equal(startDone.status, 200);
  const startLate = await app.request('/exam-sync/api/start', { token: sLateToken, body: { roomId: 'r-demo', testId: 't-grammar' } });
  assert.equal(startLate.status, 200);

  // Студент 1 успевает сдать тест до закрытия
  const sub1 = await app.request('/exam-sync/api/attempt', {
    token: sDoneToken,
    body: { roomId: 'r-demo', testId: 't-grammar', answers: [1, 1, "don't like", false, [0, 2, 4], null], times: [1, 1, 1, 1, 1, 1] }
  });
  assert.equal(sub1.status, 200);

  // Студент 2 ещё в процессе (не успел сдать), активен в прокторинге
  await app.request('/exam-sync/api/proctor/consent', { token: sLateToken, body: { accepted: true } });
  await app.request('/exam-sync/api/proctor/start', {
    token: sLateToken,
    body: { roomId: 'r-demo', testId: 't-grammar', consentAccepted: true, cameraActive: true, screenShareActive: true, screenSurface: 'monitor' }
  });

  // Сессия завершается досрочно преподавателем (красная кнопка)
  const endRes = await app.request('/exam-sync/api/proctor/lobby/manage', {
    token: tToken,
    body: { roomId: 'r-demo', action: 'end_session' }
  });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.value.gate.phase, 'ended');
  assert.equal(endRes.value.gate.closedEarly, true);
  assert.equal(endRes.value.closedEarly, true);
  assert.ok(endRes.value.endedAt > 0);
  assert.ok(endRes.value.annulledCount >= 1);

  // Повторно открыть уже завершённую сессию нельзя (400)
  const reopenRes = await app.request('/exam-sync/api/proctor/lobby/manage', {
    token: tToken,
    body: { roomId: 'r-demo', action: 'start_session' }
  });
  assert.equal(reopenRes.status, 400);

  // У преподавателя сессия остаётся в истории (db.rooms) как завершённая досрочно вместе со сданными работами!
  const teacherStateAfter = await app.request('/exam-sync/api/state', { token: tToken });
  const archivedRoom = teacherStateAfter.value.db.rooms.find(r => r.id === 'r-demo');
  assert.ok(archivedRoom);
  assert.equal(archivedRoom.open, false);
  assert.equal(archivedRoom.closedEarly, true);
  assert.ok(archivedRoom.endedAt > 0);
  assert.equal(teacherStateAfter.value.db.attempts.some(a => a.roomId === 'r-demo' && a.userId === sDoneLogin.value.user.id), true);

  // 1. Попытка Студента 2 сдать работу ПОСЛЕ закрытия отклонена (403), его таймер очищен, работа аннулирована
  const lateSubmit = await app.request('/exam-sync/api/attempt', {
    token: sLateToken,
    body: { roomId: 'r-demo', testId: 't-grammar', answers: [1, 1, "don't like", false, [0, 2, 4], null], times: [1, 1, 1, 1, 1, 1] }
  });
  assert.equal(lateSubmit.status, 403);

  const lateState = await app.request('/exam-sync/api/state', { token: sLateToken });
  assert.equal(lateState.value.db.attempts.some(a => a.roomId === 'r-demo' && a.testId === 't-grammar'), false);
  assert.equal(lateState.value.db.timers.some(tm => tm.roomId === 'r-demo'), false);
  // Комната исчезла из списка у несдавшего ученика
  assert.equal(lateState.value.db.rooms.some(r => r.id === 'r-demo'), false);

  // 2. Попытка Студента 1, который УСПЕЛ сдать вовремя, полностью сохранена!
  const doneState = await app.request('/exam-sync/api/state', { token: sDoneToken });
  assert.equal(doneState.value.db.attempts.some(a => a.roomId === 'r-demo' && a.testId === 't-grammar'), true);

  // 3. Преподаватель видит запись об аннулировании Студента 2 в /proctor/state
  const tProctor = await app.request('/exam-sync/api/proctor/state', { token: tToken });
  assert.ok(tProctor.value.annulled.some(a => a.studentId === sLateLogin.value.user.id && a.roomId === 'r-demo'));
  assert.equal(tProctor.value.annulled.some(a => a.studentId === sDoneLogin.value.user.id), false);
});

test('proctoring allows mobile screenSurface=mobile while blocking desktop partial screen, and lobby/join validates room availability', async t => {
  const app = installation(t, true);
  await app.start();

  const teacherLogin = await app.request('/exam-sync/api/login', { body: { login: 'teacher', password: 'admin' } });
  const studentLogin = await app.request('/exam-sync/api/login', { body: { login: 'user', password: '1' } });
  const tToken = teacherLogin.value.token;
  const sToken = studentLogin.value.token;

  // Несуществующая комната в lobby/join отклоняется (404)
  const missingJoin = await app.request('/exam-sync/api/proctor/lobby/join', {
    token: sToken,
    body: { roomId: 'room-does-not-exist', cameraReady: true }
  });
  assert.equal(missingJoin.status, 404);

  // Преподаватель создаёт закрытую комнату (open:false, без дат) через /api/sync
  const state0 = await app.request('/exam-sync/api/state', { token: tToken });
  assert.equal(state0.status, 200);
  const syncRes = await app.request('/exam-sync/api/sync', {
    token: tToken,
    body: {
      rev: state0.value.rev,
      changes: {
        rooms: {
          del: [],
          up: [
            {
              id: 'room-closed-none',
              title: 'Закрытая сессия',
              forSession: true,
              open: false,
              durMode: 'none',
              groups: [],
              test: { on: true, testIds: ['t-grammar'], max: 10 },
              writing: { on: false },
              speaking: { on: false }
            }
          ]
        }
      }
    }
  });
  assert.equal(syncRes.status, 200);

  const closedJoin = await app.request('/exam-sync/api/proctor/lobby/join', {
    token: sToken,
    body: { roomId: 'room-closed-none', cameraReady: true }
  });
  assert.equal(closedJoin.status, 403);

  // Мобильный вход: deviceType='mobile', screenSurface='mobile', screenShareActive=false -> разрешён (200)
  await app.request('/exam-sync/api/proctor/consent', { token: sToken, body: { accepted: true } });
  const mobileStart = await app.request('/exam-sync/api/proctor/start', {
    token: sToken,
    body: {
      roomId: 'r-demo',
      testId: 't-grammar',
      consentAccepted: true,
      cameraActive: true,
      screenShareActive: false,
      screenSurface: 'mobile',
      deviceType: 'mobile'
    }
  });
  assert.equal(mobileStart.status, 200);
  await app.request('/exam-sync/api/proctor/finish', { token: sToken, body: { status: 'finished' } });

  // Но на десктопе попытка подменить screenSurface='mobile' или 'browser' отклоняется (403)
  const desktopFakeMobile = await app.request('/exam-sync/api/proctor/start', {
    token: sToken,
    body: {
      roomId: 'r-demo',
      testId: 't-grammar',
      consentAccepted: true,
      cameraActive: true,
      screenShareActive: false,
      screenSurface: 'mobile',
      deviceType: 'desktop'
    }
  });
  assert.equal(desktopFakeMobile.status, 403);
});

test('unscheduled test exam (room-session-check-1 / test-session-check-1) validates, opens without dates, and scores all 5 question types', async () => {
  const { startTest, submitTest, view, applyChanges, validateTest } = require('../exam-sync/model');

  const db = {
    users: new Map([
      ['tch_1', { id: 'tch_1', login: 'teacher', name: 'Teacher', role: 'teacher', groups: ['ИСУ-26-1'] }],
      ['std_1', { id: 'std_1', login: 'student', name: 'Student', role: 'student', portalGroup: 'ИСУ-26-1' }]
    ]),
    tests: new Map(),
    rooms: new Map(),
    attempts: new Map(),
    writings: new Map(),
    queue: new Map(),
    grades: new Map(),
    timers: new Map()
  };

  const teacher = db.users.get('tch_1');
  const student = db.users.get('std_1');

  const testDef = {
    id: 'test-session-check-1',
    title: 'Тестовый экзамен для проверки сессии',
    description: 'Пробный экзамен без графика и лимита времени',
    examType: 'session',
    timeLimit: 0,
    passPercent: 60,
    shuffle: false,
    showAnswers: true,
    questions: [
      { id: 'q1', type: 'single', text: 'Протокол для камеры?', options: ['HTTP', 'HTTPS', 'FTP', 'Telnet'], correct: 1, points: 2 },
      { id: 'q2', type: 'tf', text: 'Зал ожидания используется?', correct: true, points: 2 },
      { id: 'q3', type: 'multi', text: 'Что проверяется на ПК?', options: ['Веб-камера', 'Весь экран', 'Принтер', 'Согласие'], correct: [0, 1, 3], points: 2 },
      { id: 'q4', type: 'input', text: '7 * 8?', answers: ['56'], points: 2 },
      { id: 'q5', type: 'gaps', text: 'Пропуск', body: 'Столица Казахстана — [Астана].', points: 2, caseSensitive: false }
    ]
  };
  assert.doesNotThrow(() => validateTest(testDef));

  const roomDef = {
    id: 'room-session-check-1',
    title: 'Тестовая сессия (проверка)',
    forSession: true,
    open: true,
    durMode: 'none',
    examStart: '',
    startAt: null,
    endAt: null,
    groups: [],
    subgroups: [],
    test: { on: true, testIds: [testDef.id], max: 10 },
    writing: { on: false, prompt: '', minWords: 0, max: 0, minutes: 0 },
    speaking: { on: false, prompt: '', minutes: 5, max: 0, order: 'after' }
  };
  applyChanges(db, teacher, { uid: teacher.id, gradingUntil: 0 }, {
    tests: { up: [testDef], del: [] },
    rooms: { up: [roomDef], del: [] }
  }, Date.now());
  const savedTest = db.tests.get('test-session-check-1');
  const savedRoom = db.rooms.get('room-session-check-1');
  assert.ok(savedTest && savedRoom);

  const studentView = view(db, student);
  assert.equal(studentView.rooms.some(r => r.id === savedRoom.id), true);
  assert.equal(studentView.tests.some(t => t.id === savedTest.id), true);

  // При open:false или closedEarly:true без расписания комната скрывается от студента
  db.rooms.set(savedRoom.id, { ...savedRoom, open: false });
  assert.equal(view(db, student).rooms.some(r => r.id === savedRoom.id), false);
  db.rooms.set(savedRoom.id, { ...savedRoom, open: true, closedEarly: true });
  assert.equal(view(db, student).rooms.some(r => r.id === savedRoom.id), false);
  db.rooms.set(savedRoom.id, savedRoom);

  const started = startTest(db, student, { roomId: savedRoom.id, testId: savedTest.id }, Date.now());
  assert.equal(started.test.questions.length, 5);
  assert.equal(started.timer.limit, 0);

  const { id: attemptId } = submitTest(db, student, {
    roomId: savedRoom.id,
    testId: savedTest.id,
    answers: [1, true, [0, 1, 3], '56', ['астана']],
    times: [2, 2, 2, 2, 2]
  }, Date.now() + 10_000);
  const attempt = db.attempts.get(attemptId);
  assert.ok(attempt);
  assert.equal(attempt.score, 10);
  assert.equal(attempt.max, 10);
  assert.equal(attempt.passed, true);
});

test('guard.js entry modal separates camera and screen-share clicks (preserving user activation) and keeps offscreen camera alive', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  let getDisplayCalls = 0;
  let getUserMediaCalls = 0;
  const fakeCamTrack = { kind: 'video', readyState: 'live', enabled: true, muted: false, stop() { this.readyState = 'ended'; } };
  const fakeScreenTrack = {
    kind: 'video', readyState: 'live', enabled: true, muted: false,
    getSettings: () => ({ displaySurface: 'monitor' }),
    stop() { this.readyState = 'ended'; }
  };
  const fakeCamStream = { getVideoTracks: () => [fakeCamTrack], getTracks: () => [fakeCamTrack] };
  const fakeScreenStream = { getVideoTracks: () => [fakeScreenTrack], getTracks: () => [fakeScreenTrack] };

  const byId = new Map();
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      _id: '',
      get id() { return this._id; },
      set id(v) { this._id = String(v || ''); if (this._id) byId.set(this._id, this); },
      className: '',
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || '');
        for (const m of this._html.matchAll(/\bid="([^"]+)"/g)) {
          if (!byId.has(m[1])) {
            const sub = makeEl('div');
            sub.id = m[1];
          }
        }
      },
      textContent: '', disabled: false, checked: false, hidden: false,
      style: {}, dataset: {}, children: [],
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); }, contains(c) { return this.set.has(c); } },
      setAttribute() {}, removeAttribute() {},
      appendChild(ch) { this.children.push(ch); ch.parentElement = this; if (ch.id) byId.set(ch.id, ch); return ch; },
      prepend(ch) { this.children.unshift(ch); ch.parentElement = this; return ch; },
      remove() { this.removed = true; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); },
      addEventListener(ev, fn) { (this._ev || (this._ev = {}))[ev] = fn; },
      querySelector(sel) {
        if (sel.startsWith('#')) return byId.get(sel.slice(1)) || null;
        return null;
      },
      querySelectorAll() { return []; },
      getContext() { return { drawImage() {}, getImageData() { return { data: new Uint8ClampedArray(32 * 24 * 4).fill(128) }; } }; },
      toDataURL() { return VALID_JPEG_FRAME; },
      play: async () => {},
      videoWidth: 640, videoHeight: 480, readyState: 4
    };
    return el;
  };

  const body = makeEl('body');
  const appEl = makeEl('div'); appEl.id = 'app';
  const doc = {
    body, hidden: false, fullscreenElement: null, activeElement: null,
    documentElement: { requestFullscreen: async () => {} },
    createElement: makeEl,
    getElementById: (id) => byId.get(id) || null,
    addEventListener() {}, removeEventListener() {}
  };

  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 1),
    location: { hostname: 'example.edu', search: '' },
    isSecureContext: true,
    matchMedia: () => ({ matches: false }),
    navigator: {
      onLine: true,
      maxTouchPoints: 10, // сенсорный ноутбук (не должен считаться телефоном!)
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0',
      mediaDevices: {
        getUserMedia: async () => { getUserMediaCalls++; return fakeCamStream; },
        getDisplayMedia: async () => { getDisplayCalls++; return fakeScreenStream; }
      }
    },
    screen: { availWidth: 1920, availHeight: 1080 },
    innerWidth: 1920, innerHeight: 1080,
    document: doc,
    addEventListener() {}, removeEventListener() {},
    fetch: async (url) => {
      if (url === 'api/proctor/lobby/join') {
        return { ok: true, json: async () => ({ ok: true, gate: { phase: 'started', myStatus: 'approved', late: false } }) };
      }
      return { ok: true, json: async () => ({ ok: true, recordingId: 'rec-0123456789abcdef' }) };
    },
    SYNC: { token: 'a'.repeat(64), demo: false },
    ME: { id: 'u-1', role: 'student', name: 'Тест Студент' },
    D: { rooms: [{ id: 'r1', title: 'Экзамен 1', forSession: true }] },
    S: { view: 'rooms' }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'exam-sync', 'proctor', 'guard.js'), 'utf8'), sandbox);

  const guard = sandbox.KUProctorGuard;
  const readyPromise = guard.ensureReady({ roomId: 'r1', testId: 't1', title: 'Экзамен 1' });
  await new Promise(r => setTimeout(r, 15));

  // Шаг 1: нажатие #prAgreeBtn включает камеру, но НЕ вызывает getDisplayMedia автоматически после await!
  const chk = byId.get('prConsentCb');
  const agreeBtn = byId.get('prAgreeBtn');
  assert.ok(chk && agreeBtn);
  chk.checked = true;
  chk._ev.change({ target: chk });
  await agreeBtn._ev.click();
  assert.equal(getUserMediaCalls, 1);
  assert.equal(getDisplayCalls, 0, 'getDisplayMedia must wait for a fresh user click so browser user activation does not expire');

  // Шаг 2: отдельный клик по кнопке выбора экрана вызывает getDisplayMedia и завершает вход
  const scrBtn = byId.get('prRetryScreen');
  assert.ok(scrBtn && typeof scrBtn._ev?.click === 'function');
  await scrBtn._ev.click();
  assert.equal(getDisplayCalls, 1);

  const ok = await readyPromise;
  assert.equal(ok, true);
  assert.equal(guard.isCameraHealthy(), true);
  assert.equal(guard.isScreenHealthy(), true);
  // Скрытый хост держит видеопотоки камеры/экрана живыми после закрытия модалки
  const hiddenHost = byId.get('prHiddenMediaHost');
  assert.ok(hiddenHost && hiddenHost.children.length >= 2, 'offscreen media host must keep camera & screen video elements mounted');

  guard.stop('finished');
});
