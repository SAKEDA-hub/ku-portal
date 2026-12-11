'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore, writeJsonAtomic } = require('../server/store');
const { createExamPostgres } = require('../server/exam-postgres');
const { readJson, clientIp, HttpError, sendStatic } = require('../server/http');
const { createLimiter, checkPassword, setPassword, setPasswordSync, PASSWORD_MIN, htmlPolicy } = require('../server/security');
const { collections, view, publicUser, startTest, submitTest, submitWriting, applyChanges, validId } = require('./model');
const { syncPortalUsers } = require('./identity');
const { createMediaStore } = require('./media-store');
const { createProctorHub } = require('./proctor-hub');

const empty = () => ({ format: 2, rev: 0, db: Object.fromEntries(collections.map(c => [c, []])) });
function valid(snapshot) {
  return snapshot && Number.isSafeInteger(snapshot.rev) && snapshot.rev >= 0 &&
    snapshot.db && Array.isArray(snapshot.db.users) && collections.every(c =>
      (c === 'timers' && snapshot.db[c] === undefined) || (Array.isArray(snapshot.db[c]) &&
      snapshot.db[c].every(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' &&
        entry[1] && typeof entry[1] === 'object')));
}

function createExamSync({ base = '/exam-sync', dataFile, demo = false, seedFile = path.join(__dirname, 'seed.json'),
  resolvePortalHandoff = async () => null, validatePortalSession = () => false, verifyPortalPassword = async () => false,
  getPortalAccounts = () => [], onRoomsOpened = null }) {
  const directory = path.dirname(dataFile);
  const driver = String(process.env.KU_EXAM_DRIVER || ((process.env.NODE_ENV === 'test' || demo) ? 'json' : 'postgres')).toLowerCase();
  if (!['json', 'postgres'].includes(driver)) throw new Error('KU_EXAM_DRIVER must be json or postgres');
  if (driver === 'json' && process.env.NODE_ENV !== 'test' && !demo) throw new Error('JSON exam storage is restricted to tests and isolated demo mode');
  const postgres = driver === 'postgres' ? createExamPostgres({ mediaDir: path.join(process.env.KU_FILE_STORAGE_DIR || directory, 'exam-media') }) : null;
  const audit = require('../server/audit').createAudit(directory);
  const mediaDirectory = postgres ? path.join(process.env.KU_FILE_STORAGE_DIR || directory, 'exam-media') : path.join(directory, 'exam-media');
  const mediaStore = createMediaStore(mediaDirectory, path.join(directory, 'backups'));
  let examWriteQueue = Promise.resolve();
  const runExamWrite = (fn) => {
    if (!postgres) return Promise.resolve(fn());
    const task = examWriteQueue.catch(() => {}).then(fn);
    examWriteQueue = task.catch(() => {});
    return task;
  };
  const setRoomSchedule = (roomId, patch) => runExamWrite(async () => {
    const existing = db.rooms.get(roomId);
    if (!existing) return null;
    const next = nextDb();
    const updated = { ...existing, ...patch };
    next.rooms.set(roomId, updated);
    await persist(next);
    return updated;
  });
  const clearStudentTimers = (studentId, roomId) => runExamWrite(async () => {
    let changed = false;
    const next = nextDb();
    for (const [key, tm] of next.timers) {
      if (tm && tm.userId === studentId && tm.roomId === roomId) {
        next.timers.delete(key);
        changed = true;
      }
    }
    if (changed) await persist(next);
    return changed;
  });
  const clearRoomTimers = (roomId) => runExamWrite(async () => {
    let changed = false;
    const next = nextDb();
    for (const [key, tm] of next.timers) {
      if (tm && tm.roomId === roomId) {
        next.timers.delete(key);
        changed = true;
      }
    }
    if (changed) await persist(next);
    return changed;
  });
  const proctorHub = createProctorHub({ directory, getDb: () => db, setRoomSchedule, clearStudentTimers, clearRoomTimers });
  const index = fs.readFileSync(path.join(__dirname, 'index.html'));
  const policy = htmlPolicy(index);
  const store = postgres ? null : createStore({ file: dataFile, backupDir: path.join(directory, 'backups'), space: 0, valid,
    empty: () => demo ? JSON.parse(fs.readFileSync(seedFile, 'utf8')) : empty() });
  let rev = 0;
  let db = Object.fromEntries(collections.map(c => [c, new Map(empty().db[c] || [])]));
  /* Сеансы переживают перезапуск сервера (обновление во время экзамена не выкидывает студентов):
     в exam-sessions.json лежат только sha256 токена и отпечаток хеша пароля, сами токены не сохраняются */
  const sessionsFile = path.join(directory, 'exam-sessions.json');
  const digest = raw => crypto.createHash('sha256').update(raw).digest('hex');
  const fingerprint = passHash => passHash ? digest('pass:' + passHash).slice(0, 32) : '';
  const sessions = new Map(); // sha256(токен) → { uid, hash, gradingUntil, expires }
  let sessionSaveQueue = Promise.resolve();
  if (!postgres) try {
    for (const [key, s] of Object.entries(JSON.parse(fs.readFileSync(sessionsFile, 'utf8')))) {
      if (/^[a-f0-9]{64}$/.test(key) && s && typeof s.uid === 'string' && typeof s.hash === 'string' &&
          Number.isFinite(s.expires) && s.expires > Date.now()) sessions.set(key, { uid: s.uid, hash: s.hash, portalSession: typeof s.portalSession === 'string' ? s.portalSession : '', gradingUntil: 0, expires: s.expires });
    }
  } catch (error) { if (error.code !== 'ENOENT') console.error('[exam-sync] сеансы не загружены:', error.message); }
  function saveSessions() {
    if (postgres) {
      sessionSaveQueue = sessionSaveQueue.catch(() => {}).then(() => postgres.saveSessions([...sessions])).catch(error => {
        console.error('[exam-sync] сеансы не записаны:', error.message);
        process.nextTick(() => process.exit(1));
        throw error;
      });
      return sessionSaveQueue;
    }
    try {
      writeJsonAtomic(sessionsFile, Object.fromEntries([...sessions].map(([key, s]) => [key, { uid: s.uid, hash: s.hash, ...(s.portalSession ? { portalSession: s.portalSession } : {}), expires: s.expires }])));
    } catch (error) { console.error('[exam-sync] сеансы не сохранены:', error.code || error.message); }
  }
  const streams = new Map();
const loginLimit = createLimiter({ max: 50, windowMs: 15 * 60_000 });
const accountLimit = createLimiter({ max: 10, windowMs: 15 * 60_000 });
const passwordLimit = createLimiter({ max: 8, windowMs: 15 * 60_000 });
const dummy = {}; setPasswordSync(dummy, crypto.randomUUID());
const uidByLogin = login => [...db.users.values()].find(u => u.login.toLowerCase() === login);
const canonicalGroup = value => {
  const m = /^(ИСУ|БТ|ISU|BT|BM|BD)-?(20\d{2}|\d{2})-(\d+)$/.exec(String(value || '').normalize('NFKC').trim().toUpperCase());
  if (!m) return String(value || '').trim().toUpperCase();
  const faculty = ({ ISU:'ИСУ', BT:'БТ' })[m[1]] || m[1];
  return `${faculty}-${String(Number(m[2]) % 100).padStart(2, '0')}-${Number(m[3])}`;
};
const isRoomOpenAt = (room, now) => {
  if (!room || room.closedEarly) return false;
  const hasRange = Number.isFinite(room.startAt) || Number.isFinite(room.endAt);
  return hasRange
    ? (!Number.isFinite(room.startAt) || now >= room.startAt) && (!Number.isFinite(room.endAt) || now < room.endAt)
    : room.open === true || (room.durMode === 'none' && room.open !== false);
};
const roomGroupsOf = room => (Array.isArray(room?.groups) && room.groups.length
  ? room.groups
  : Array.isArray(room?.subgroups) ? room.subgroups : []);
const roomOpenSignature = room => `${Number.isFinite(room?.startAt) ? room.startAt : 0}:${Number.isFinite(room?.endAt) ? room.endAt : 0}:${room?.open === true ? 1 : 0}`;
const announcedOpenWindows = new Map();
let announcedReady = false;
function seedAnnouncedOpenRooms(now = Date.now()) {
  announcedOpenWindows.clear();
  for (const room of db.rooms.values()) {
    if (isRoomOpenAt(room, now)) announcedOpenWindows.set(room.id, roomOpenSignature(room));
  }
  announcedReady = true;
}
function checkNewlyOpenedRooms(now = Date.now()) {
  if (!announcedReady) return [];
  const opened = [];
  const stillOpen = new Set();
  for (const room of db.rooms.values()) {
    if (!isRoomOpenAt(room, now)) continue;
    stillOpen.add(room.id);
    const sig = roomOpenSignature(room);
    if (announcedOpenWindows.get(room.id) !== sig) {
      announcedOpenWindows.set(room.id, sig);
      opened.push({
        id: room.id,
        title: room.title || '',
        groups: roomGroupsOf(room).map(canonicalGroup).filter(Boolean),
        ownerId: room.ownerId || '',
        openSig: sig,
      });
    }
  }
  for (const id of [...announcedOpenWindows.keys()]) {
    if (!stillOpen.has(id)) announcedOpenWindows.delete(id);
  }
  if (opened.length && typeof onRoomsOpened === 'function') {
    try { onRoomsOpened(opened); } catch {}
  }
  return opened;
}

  function persist(next, previous = db) {
    const nextRev = rev + 1;
    const media = mediaStore.externalize(Object.fromEntries(collections.map(c => [c, [...next[c]]])));
    const saved = { format: 2, rev: nextRev, db: media.data };
    mediaStore.snapshot(new Date().toISOString().slice(0, 10));
    const finish = () => {
      db = Object.fromEntries(collections.map(c => [c, new Map(media.data[c])]));
      rev = nextRev;
      mediaStore.prune(media.data);
      for (const [res, token] of streams) {
        if (!sessionFor(token)) { res.end(); streams.delete(res); }
        else res.write('data: ' + JSON.stringify({ rev }) + '\n\n');
      }
      checkNewlyOpenedRooms();
    };
    if (postgres) return postgres.save({ snapshot: saved, previous, expectedRevision: rev }).then(finish);
    store.save(saved);
    finish();
  }

  function sessionFor(token) {
    const s = sessions.get(token);
    if (!s) return null;
    if (s.expires <= Date.now() || fingerprint(db.users.get(s.uid)?.passHash) !== s.hash ||
        (s.portalSession && !validatePortalSession(s.portalSession))) {
      sessions.delete(token); saveSessions(); return null;
    }
    return s;
  }
  function invalidate(uid, except) {
    for (const [token, session] of sessions) if (session.uid === uid && token !== except) sessions.delete(token);
    saveSessions();
  }
  const pingTimer = setInterval(() => {
    for (const token of sessions.keys()) sessionFor(token);
    for (const [res, token] of streams) {
      if (!sessionFor(token)) { res.end(); streams.delete(res); }
      else res.write(': ping\n\n');
    }
  }, 25_000);
  pingTimer.unref();
  const openWatchTimer = setInterval(() => {
    try { checkNewlyOpenedRooms(); } catch {}
  }, 10_000);
  openWatchTimer.unref();

  function current(s) {
    const user = db.users.get(s.uid);
    return { rev, user: publicUser(user), gradingUntil: s.gradingUntil || 0, db: mediaStore.hydrate(view(db, user)) };
  }
  const requireSession = token => {
    const session = sessionFor(token);
    if (!session) throw new HttpError(401, 'Войдите в онлайн-экзамен');
    return session;
  };
  const requirePassword = async (user, password, session) => {
    const release = passwordLimit.reserve(user.id);
    if (!release) throw new HttpError(429, 'Слишком много попыток');
    const valid = typeof password === 'string' && password.length <= 256 && (user.authSource === 'portal'
      ? await verifyPortalPassword(session?.portalSession, password)
      : await checkPassword(user, password));
    if (!valid) throw new HttpError(403, 'Неверный пароль');
    release();
  };
  const nextDb = () => Object.fromEntries(collections.map(c => [c, new Map(db[c])]));
  function seedDemoCourseExams(next, accounts) {
    const syntheticProduction = !demo && accounts.some(account => account?.syntheticTestAccount && /^STD000[12]$/.test(account.login || ''));
    if (!demo && !syntheticProduction) return;
    const teachers = new Map(accounts.filter(a => a?.role === 'teacher').map(a => [a.id, a]));
    const questionBanks = {
      english: [['Choose the correct past form: “She ___ to class yesterday.”', ['went', 'goes', 'go', 'going'], 0],
        ['Choose the correct article: “___ university has a new library.”', ['The', 'An', 'A', 'No article'], 0],
        ['Choose the correct form: “They have ___ the assignment.”', ['finished', 'finish', 'finishing', 'finishes'], 0]],
      math: [['Solve the equation: 2x = 10.', ['5', '2', '10', '-5'], 0],
        ['What is the mean of 2, 4, and 6?', ['4', '3', '6', '12'], 0],
        ['What is the probability of heads on a fair coin?', ['1/2', '1/4', '1', '0'], 0]],
      python: [['What does print(2 ** 3) display?', ['8', '6', '9', '23'], 0],
        ['Which type stores an ordered, changeable collection?', ['list', 'tuple', 'bool', 'float'], 0],
        ['What does len("KU") return?', ['2', '1', '3', '0'], 0]],
      databases: [['Which SQL command reads rows from a table?', ['SELECT', 'DROP', 'ALTER', 'GRANT'], 0],
        ['Which key uniquely identifies a row?', ['Primary key', 'Foreign key', 'Index only', 'View'], 0],
        ['Which clause filters rows before grouping?', ['WHERE', 'ORDER BY', 'HAVING', 'LIMIT'], 0]],
      biochem: [['Which molecules commonly catalyze biochemical reactions?', ['Enzymes', 'Lipids', 'Mineral salts', 'Water only'], 0],
        ['Which molecule carries genetic information?', ['DNA', 'ATP', 'Glucose', 'Cholesterol'], 0],
        ['What is the basic unit of a protein?', ['Amino acid', 'Nucleotide', 'Fatty acid', 'Monosaccharide'], 0]],
      microbio: [['What color do Gram-positive bacteria retain after Gram staining?', ['Violet', 'Red', 'Green', 'Colorless'], 0],
        ['Which instrument is used to observe bacteria?', ['Microscope', 'Barometer', 'Telescope', 'Calorimeter'], 0],
        ['What is a common method for sterilizing heat-resistant lab media?', ['Autoclaving', 'Freezing', 'Filtering through paper', 'Sun drying'], 0]],
      politology: [['Which principle divides state power among branches?', ['Separation of powers', 'Censorship', 'Central planning', 'Isolationism'], 0],
        ['What is a constitution?', ['A state’s fundamental law', 'A campaign poster', 'A court verdict', 'A tax receipt'], 0],
        ['Which institution usually debates and adopts national laws?', ['Legislature', 'Museum', 'Central bank', 'University senate'], 0]],
      other: [['Which structure controls what enters and leaves a cell?', ['Cell membrane', 'Ribosome', 'Nucleolus', 'Golgi vesicle'], 0],
        ['Which organelle is the main site of cellular respiration?', ['Mitochondrion', 'Chloroplast', 'Lysosome', 'Vacuole'], 0],
        ['Which molecule is the main hereditary material in most cells?', ['DNA', 'Starch', 'Cellulose', 'Triglyceride'], 0]],
    };
    const syntheticTeacherIds = new Set(accounts.filter(account => account?.syntheticTestAccount && /^TCH000[12]$/.test(account.login || '')).map(account => account.id));
    const courses = new Map();
    for (const account of accounts) for (const course of account?.courses || []) {
      if (!course?.id || !course.name || !teachers.has(course.teacherId)) continue;
      if (!demo && (!account.syntheticTestAccount || !syntheticTeacherIds.has(course.teacherId) || !(course.groups || []).length || (course.groups || []).some(group => !/^ТЕСТ-/.test(group)))) continue;
      for (const group of course.groups || []) {
        const key = `${course.id}:${group}`;
        if (!courses.has(key)) courses.set(key, { ...course, group });
      }
    }
    for (const course of courses.values()) {
      const key = `demo-course-exam-v1:${course.id}:${course.group}`;
      if ([...next.rooms.values()].some(room => room.demoKey === key)) continue;
      const suffix = crypto.createHash('sha256').update(key).digest('hex').slice(0, 18);
      const testId = `demo_test_${suffix}`, roomId = `demo_room_${suffix}`;
      const now = Date.now();
      const offsetDays = 14 + (parseInt(suffix.slice(0, 2), 16) % 28);
      const startsAt = now + offsetDays * 86400_000;
      const teacher = teachers.get(course.teacherId);
      const questions = questionBanks[course.discipline] || questionBanks.other;
      const test = { id: testId, title: `Промежуточный контроль: ${course.name}`, ownerId: course.teacherId,
        timeLimit: 15, passPercent: 60, shuffle: true, showAnswers: true,
        description: 'Демонстрационный вариант экзамена курса.', demoKey: key,
        questions: questions.map(([text, options, correct], i) => ({ id: `q${i + 1}`, type: 'single', text, options, correct, points: 1 })) };
      next.tests.set(testId, test);
      next.rooms.set(roomId, { id: roomId, title: `Экзамен — ${course.name}`,
        description: `Плановый демонстрационный экзамен курса для группы ${course.group}. Преподаватель: ${teacher.fio}.`,
        ownerId: course.teacherId, groups: [course.group],
        test: { on: true, testIds: [testId], max: 3 }, writing: { on: false }, speaking: { on: false },
        open: false, startAt: startsAt, endAt: startsAt + 2 * 3600_000, createdAt: now, demoKey: key });
    }
  }
  function seedPortalTestExams() {
    const next = nextDb();
    const before = next.rooms.size + next.tests.size;
    seedDemoCourseExams(next, getPortalAccounts());
    if (!postgres && next.rooms.size + next.tests.size !== before) persist(next);
  }
  function prepareSnapshot(loaded) {
    const migratedMedia = mediaStore.externalize(loaded.db);
    loaded.db = migratedMedia.data;
    rev = loaded.rev;
    db = Object.fromEntries(collections.map(c => [c, new Map(loaded.db[c] || [])]));
    const previous = Object.fromEntries(collections.map(c => [c, new Map([...db[c]].map(([key, row]) => [key, structuredClone(row)]))]));

    // Legacy clients received the complete user table. Keep IDs and coursework, require new credentials.
    let migrated = loaded.format !== 2 || migratedMedia.changed;
    if (migrated) for (const [id, old] of db.users) {
      const u = publicUser(old);
      if (demo && typeof old.password === 'string') setPasswordSync(u, old.password);
      db.users.set(id, u);
    }
    const provisionDir = path.join(directory, 'exam-provision');
    const processed = [];
    const accountEvents = [];
    const completedJobs = [], failedJobs = [];
    for (const job of loaded.provisionJobs || []) {
      try {
        const p = job.payload || {}, old = uidByLogin(String(p.login || '').toLowerCase());
        if (p.action === 'exam-disable') {
          if (old) { db.users.set(old.id, publicUser(old)); migrated = true; accountEvents.push(['exam.disable', old.id]); }
        } else if (p.action === 'exam-reset' && ['teacher','student'].includes(p.role) && p.passAlgo === 'scrypt' && p.passHash && p.salt) {
          if (old && old.role !== p.role) throw new Error('Роль в поручении exam-reset расходится с ролью в базе');
          if (old?.provisionVersion !== p.version) {
            const id = old?.id || crypto.randomUUID();
            accountEvents.push(['exam.reset', id]);
            db.users.set(id, { id, login:p.login, name:p.name, role:p.role, passAlgo:'scrypt', passHash:p.passHash, salt:p.salt, provisionVersion:p.version });
            migrated = true;
          }
        } else throw new Error('Неверное поручение управления аккаунтом экзамена');
        completedJobs.push(job);
      } catch (error) { failedJobs.push({ job, error }); }
    }
    if (!postgres && fs.existsSync(provisionDir)) {
      for (const file of fs.readdirSync(provisionDir).filter(n => /^\d+-[a-f0-9-]{36}\.json$/.test(n)).sort()) {
        const p = JSON.parse(fs.readFileSync(path.join(provisionDir, file), 'utf8'));
        const old = uidByLogin(p.login);
        processed.push(file);
        if (p.action === 'exam-disable') {
          if (old) { db.users.set(old.id, publicUser(old)); migrated = true; accountEvents.push(['exam.disable', old.id]); }
          continue;
        }
        if (old && old.role !== p.role) throw new Error('Роль в поручении exam-reset расходится с ролью в базе');
        if (old?.provisionVersion === p.version) continue;
        const id = old?.id || crypto.randomUUID();
        accountEvents.push(['exam.reset', id]);
        db.users.set(id, { id, login: p.login, name: p.name, role: p.role, passAlgo: 'scrypt',
          passHash: p.passHash, salt: p.salt, provisionVersion: p.version });
        migrated = true;
      }
    }
    // Add archive templates idempotently; never reset existing tests, rooms, attempts, grades, or timers.
    try {
      const baseData = JSON.parse(fs.readFileSync(path.join(__dirname, 'base-exams.json'), 'utf8'));
      const ownerMeta = { 't-aronov':['evgeney-aronov', 'евгений аронов'], 't-temirshol':['gilmira-temirshol', 'гильмира темиршол'], 't-vasilievna':['elena-vasilievna', 'елена васильевна'], 't-kosgahmenova':['dayana-kosgahmenova', 'даяна косгахменова'] };
      for (const source of baseData.tests || []) {
        const [login, name] = ownerMeta[source.ownerId] || [];
        const owner = [...db.users.values()].find(u => u.role === 'teacher' && (u.login.toLowerCase() === login || String(u.name || '').trim().toLowerCase() === name));
        if (!owner) continue;
        const test = { ...source, ownerId:owner.id };
        const sourceRoom = (baseData.rooms || []).find(r => r.test?.testIds?.includes(source.id));
        const linkedRoom = sourceRoom && { ...sourceRoom, ownerId:owner.id, open:true };
        const existing = db.tests.get(test.id);
        const inUse = linkedRoom && [...db.attempts.values(), ...db.writings.values(), ...db.queue.values(), ...db.grades.values()].some(x => x.roomId === linkedRoom.id || x.testId === source.id);
        if (!existing) { db.tests.set(test.id, test); migrated = true; }
        else if (existing.kind === 'exam' && existing.baseKey === test.baseKey && !inUse && existing.baseSkillsVersion < test.baseSkillsVersion) {
          db.tests.set(test.id, { ...test, ...existing, exam:test.exam, baseSkillsVersion:test.baseSkillsVersion }); migrated = true;
        }
        if (linkedRoom && !db.rooms.has(linkedRoom.id)) { db.rooms.set(linkedRoom.id, linkedRoom); migrated = true; }
      }
    } catch (error) { if (error.code !== 'ENOENT') console.error('[exam-sync] базовые экзамены не добавлены:', error.message); }

    const finish = () => {
      seedAnnouncedOpenRooms();
      for (const [event, id] of accountEvents) audit(event, 'operator', id);
      for (const file of processed) fs.unlinkSync(path.join(provisionDir, file));
      if (postgres) return Promise.all([
        ...completedJobs.map(job => postgres.completeProvisionJob(job.id)),
        ...failedJobs.map(({ job,error }) => postgres.failProvisionJob(job.id,error)),
      ]);
    };
    if (migrated) {
      const committed = persist(db, previous);
      if (committed && typeof committed.then === 'function') return committed.then(finish);
    }
    finish();
  }
  const ready = postgres ? postgres.load().then(async loaded => {
    loaded.provisionJobs = await postgres.claimProvisionJobs();
    await prepareSnapshot(loaded);
    for (const [key, session] of await postgres.loadSessions()) sessions.set(key, session);
  }) : Promise.resolve(prepareSnapshot(store.load()));
  const json = async (res, value, status = 200) => {
    if (postgres) await sessionSaveQueue;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value)); return true;
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== base && !url.pathname.startsWith(base + '/')) return false;
    await ready;
    const route = url.pathname.slice(base.length);
    res.setHeader('Cache-Control', 'no-store');
    if (!route && req.method === 'GET') {
      res.writeHead(301, { Location: base + '/' + url.search }); res.end(); return true;
    }
    if (['GET', 'HEAD'].includes(req.method) && ['/', '/index.html'].includes(route)) {
      res.setHeader('Content-Security-Policy', policy);
      res.setHeader('Permissions-Policy', 'camera=(self), display-capture=(self), fullscreen=(self), microphone=(), geolocation=(), payment=()');
      sendStatic(req, res, 'exam-sync/index.html', index, { 'Content-Type': 'text/html; charset=utf-8' }); return true;
    }
    if (route === '/client.js' && req.method === 'GET') {
      sendStatic(req, res, 'exam-sync/client.js', fs.readFileSync(path.join(__dirname, 'client.js')), { 'Content-Type': 'text/javascript; charset=utf-8' }); return true;
    }
    if (req.method === 'GET' && route === '/portal-refine.css') {
      sendStatic(req, res, 'exam-sync/portal-refine.css', fs.readFileSync(path.join(__dirname, 'portal-refine.css')), { 'Content-Type': 'text/css; charset=utf-8' }); return true;
    }
    if (req.method === 'GET' && /^\/fonts\/montserrat-(?:cyrillic|cyrillic-ext|latin)-(?:400|500|600|700|800)-normal\.woff2$/.test(route)) {
      const file = path.join(__dirname, '..', 'public', route.slice(1));
      sendStatic(req, res, 'public' + route, fs.readFileSync(file), { 'Content-Type': 'font/woff2', 'Cache-Control': 'public, max-age=31536000, immutable' }); return true;
    }
    if (req.method === 'GET' && route.startsWith('/eb/')) {
      const name = route.slice(4);
      if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|md)$/.test(name)) throw new HttpError(404, 'Не найдено');
      const file = path.join(__dirname, 'eb', name);
      if (!file.startsWith(path.join(__dirname, 'eb') + path.sep) || !fs.existsSync(file)) throw new HttpError(404, 'Не найдено');
      sendStatic(req, res, 'exam-sync/eb/' + name, fs.readFileSync(file), { 'Content-Type': name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/markdown; charset=utf-8' }); return true;
    }
    if (req.method === 'GET' && route.startsWith('/proctor/')) {
      const name = route.slice(9);
      if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|css)$/.test(name)) throw new HttpError(404, 'Не найдено');
      const file = path.join(__dirname, 'proctor', name);
      if (!file.startsWith(path.join(__dirname, 'proctor') + path.sep) || !fs.existsSync(file)) throw new HttpError(404, 'Не найдено');
      sendStatic(req, res, 'exam-sync/proctor/' + name, fs.readFileSync(file), { 'Content-Type': name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8' }); return true;
    }
    if (route === '/api/info' && req.method === 'GET') return json(res, { demo });
    if (route === '/api/portal/redeem' && req.method === 'POST') {
      const body = await readJson(req, 4096);
      const handoff = await resolvePortalHandoff(String(body.code || ''));
      if (!handoff || !handoff.user || !handoff.sessionId) throw new HttpError(401, 'Ссылка для входа истекла — откройте экзамен из KU Portal');
      const next = nextDb();
      const portalAccounts = handoff.accounts || getPortalAccounts();
      syncPortalUsers(next, portalAccounts);
      seedDemoCourseExams(next, portalAccounts);
      const user = [...next.users.values()].find(row => row.portalUserId === handoff.user.id && row.portalActive);
      if (!user) throw new HttpError(403, 'Для этого аккаунта экзамен недоступен');
      await persist(next);
      const token = crypto.randomBytes(32).toString('hex');
      const session = { uid: user.id, hash: fingerprint(user.passHash), portalSession: handoff.sessionId,
        gradingUntil: 0, expires: Date.now() + 12 * 3600_000 };
      sessions.set(digest(token), session); saveSessions();
      return json(res, { token, ...current(session) });
    }
    if (route === '/api/login' && req.method === 'POST') {
      const body = await readJson(req, 4096);
      let login = String(body.login || '').trim().toLowerCase();
      const ip = clientIp(req);
      let portalAliasEmail = '';
      if (demo) {
        const portalAliases = {
          'teacher@demo.kz': ['teacher', 'teacher@demo.kz'],
          'teacher': ['teacher', 'teacher@demo.kz'],
          'tch0666': ['teacher', 'teacher@demo.kz'],
          'teacher2@demo.kz': ['teacher2@demo.kz', 'teacher2@demo.kz'],
          'teacher3@demo.kz': ['teacher3@demo.kz', 'teacher3@demo.kz'],
          'student@demo.kz': ['user', 'student@demo.kz'],
          'user': ['user', 'student@demo.kz'],
          'isu9711': ['user', 'student@demo.kz'],
          'student2@demo.kz': ['user1', 'student2@demo.kz'],
          'user1': ['user1', 'student2@demo.kz'],
          'bt3925': ['user1', 'student2@demo.kz'],
          'student': ['user', 'student@demo.kz'],
          'student2': ['user1', 'student2@demo.kz'],
        };
        if (portalAliases[login]) {
          portalAliasEmail = portalAliases[login][1];
          login = portalAliases[login][0];
        }
      }
      if (loginLimit.blocked(ip) || accountLimit.blocked(login)) throw new HttpError(429, 'Слишком много попыток');
      const releaseIp = loginLimit.reserve(ip), releaseAccount = accountLimit.reserve(login);
      let user = uidByLogin(login);
      if (!user && demo && portalAliasEmail) {
        const pa = (getPortalAccounts() || []).find(a => String(a.email || '').toLowerCase() === portalAliasEmail);
        if (pa) user = [...db.users.values()].find(u => u.portalUserId === pa.id || u.id === pa.id);
      }
      const hash = user?.passHash;
      let ok = user?.authSource !== 'portal' && typeof body.password === 'string' && body.password.length <= 256 && await checkPassword(hash ? user : dummy, body.password);
      const demoShortcut = demo && user && typeof body.password === 'string' && (
        (user.role === 'teacher' && body.password === 'admin') ||
        (user.role === 'student' && body.password === '1')
      );
      if (!ok && demoShortcut) ok = true;
      if (!ok && demo && user && portalAliasEmail && typeof body.password === 'string') {
        try {
          const creds = JSON.parse(fs.readFileSync(path.join(directory, 'demo-credentials.json'), 'utf8'));
          if (creds[portalAliasEmail] && creds[portalAliasEmail] === body.password) ok = true;
        } catch {}
      }
      if (!ok || (!demoShortcut && (!hash || db.users.get(user.id)?.passHash !== hash))) throw new HttpError(401, 'Неверный логин или пароль');
      releaseIp(); releaseAccount();
      const token = crypto.randomBytes(32).toString('hex');
      const session = { uid: user.id, hash: fingerprint(hash), gradingUntil: 0, expires: Date.now() + 12 * 3600_000 };
      sessions.set(digest(token), session); saveSessions();
      return json(res, { token, ...current(session) });
    }
    const rawHeader = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
    const allowQueryToken = route === '/api/proctor/events' || route.startsWith('/api/proctor/recordings/') || route.startsWith('/api/proctor/snapshots/');
    const rawQuery = allowQueryToken ? (/^[a-f0-9]{64}$/.exec(url.searchParams.get('token') || '')?.[0] || '') : '';
    const raw = rawHeader || rawQuery;
    const token = raw && digest(raw); // дальше сеанс ищется по отпечатку токена
    const s = requireSession(token);
    const user = db.users.get(s.uid);
    if (route.startsWith('/api/proctor/')) {
      return await proctorHub.handle(req, res, route, user);
    }
    if (route === '/api/state' && req.method === 'GET') {
      if (url.searchParams.get('since') === String(rev)) { res.writeHead(304); res.end(); return true; }
      return json(res, current(s));
    }
    if (route === '/api/events' && req.method === 'GET') {
      for (const [old, key] of streams) if (key === token) { old.end(); streams.delete(old); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      res.write('data: ' + JSON.stringify({ rev }) + '\n\n');
      streams.set(res, token); res.on('close', () => streams.delete(res)); return true;
    }
    if (req.method !== 'POST') throw new HttpError(404, 'Не найдено');
    const syncLimit = (+process.env.EXAM_MAX_BODY_MB > 0 ? +process.env.EXAM_MAX_BODY_MB : 32) * 1024 * 1024;
    const limit = { '/api/sync': syncLimit, '/api/attempt': 1_000_000, '/api/writing': 500_000 };
    const body = await readJson(req, limit[route] || 8192);
    requireSession(token);
    if (route === '/api/logout') { sessions.delete(token); saveSessions(); proctorHub.disconnectUser(user.id); return json(res, { ok: true }); }
    if (route === '/api/grade-lock') { s.gradingUntil = 0; return json(res, { gradingUntil: 0 }); }
    if (route === '/api/password' || route === '/api/grade-unlock') {
      if (route === '/api/password' && user.authSource === 'portal') throw new HttpError(403, 'Пароль этого аккаунта меняется в KU Portal');
      await requirePassword(user, body.password, s); requireSession(token);
      if (route === '/api/grade-unlock') {
        if (user.role !== 'teacher') throw new HttpError(403, 'Нет доступа');
        s.gradingUntil = Date.now() + 3600_000; return json(res, { gradingUntil: s.gradingUntil });
      }
      if (typeof body.next !== 'string' || body.next.length < PASSWORD_MIN || body.next.length > 256) throw new HttpError(400, 'Пароль должен содержать от 8 до 256 символов');
      const changed = { ...user }; await setPassword(changed, body.next); requireSession(token);
      const next = nextDb(); next.users.set(user.id, changed); await persist(next);
      s.hash = fingerprint(changed.passHash); s.gradingUntil = 0;
      sessions.set(token, s); invalidate(user.id, token);
      audit('exam.password', user.id, user.id);
      return json(res, { ok: true });
    }
    if (route === '/api/student') {
      if (user.role !== 'teacher') throw new HttpError(403, 'Нет доступа');
      if (user.authSource === 'portal') throw new HttpError(403, 'Создавайте и подтверждайте аккаунты через KU Portal');
      const id = body.id || crypto.randomUUID(), old = db.users.get(id);
      if (!validId(id) || (body.id && old?.role !== 'student')) throw new HttpError(400, 'Студент не найден');
      const login = String(body.login || '').trim().toLowerCase(), name = String(body.name || '').trim();
      if (!login || login.length > 100 || !name || name.length > 150) throw new HttpError(400, 'Укажите логин и имя');
      const changed = { ...old, id, role: 'student', login, name };
      if (!old || body.password) {
        if (typeof body.password !== 'string' || body.password.length < PASSWORD_MIN || body.password.length > 256) throw new HttpError(400, 'Пароль должен содержать от 8 до 256 символов');
        await setPassword(changed, body.password);
      }
      requireSession(token);
      if (db.users.get(id) !== old || (uidByLogin(login) && uidByLogin(login).id !== id)) throw new HttpError(409, 'Логин занят или запись изменилась');
      const next = nextDb(); next.users.set(id, changed); await persist(next);
      audit('exam.student.save', user.id, id);
      if (body.password) invalidate(id);
      return json(res, current(s));
    }
    const next = nextDb(), now = Date.now();
    let result = {};
    if (route === '/api/student/delete') {
      if (user.role !== 'teacher' || db.users.get(body.id)?.role !== 'student') throw new HttpError(403, 'Нет доступа');
      if (user.authSource === 'portal') throw new HttpError(403, 'Управление аккаунтами выполняется в KU Portal');
      next.users.delete(body.id);
      for (const col of ['attempts', 'grades', 'queue', 'writings', 'timers']) {
        for (const [key, row] of next[col]) if (row.userId === body.id) next[col].delete(key);
      }
    } else if (route === '/api/start') result = startTest(next, user, body, now);
    else if (route === '/api/attempt') result = submitTest(next, user, body, now);
    else if (route === '/api/writing') result = submitWriting(next, user, body, now);
    else if (route === '/api/sync') {
      if (body.rev !== rev) throw new HttpError(409, 'Данные изменились. Обновите и повторите действие');
      applyChanges(next, user, s, body.changes, now);
    } else throw new HttpError(404, 'Не найдено');
    await persist(next);
    if (route === '/api/student/delete') audit('exam.student.delete', user.id, body.id);
    if (route === '/api/sync' && body.changes.grades) audit('exam.grades', user.id, 'grades');
    return json(res, { ...current(s), ...result });
  }
  handle.openRooms = user => {
    const now = Date.now();
    return [...db.rooms.values()].filter(room => {
      if (!isRoomOpenAt(room, now)) return false;
      const groups = roomGroupsOf(room);
      if (user?.role === 'teacher') {
        return room.ownerId === user.id;
      }
      if (!groups.length) return true;
      return groups.some(group => canonicalGroup(group) === canonicalGroup(user?.group));
    }).map(room => ({ id: room.id, title: room.title }));
  };
  handle.checkOpenRooms = checkNewlyOpenedRooms;
  handle.canonicalGroup = canonicalGroup;
  handle.seedPortalTestExams = seedPortalTestExams;
  handle.ready = ready;
  handle.close = async () => { clearInterval(pingTimer); clearInterval(openWatchTimer); await sessionSaveQueue; await postgres?.close(); };
  return handle;
}

module.exports = { createExamSync };
