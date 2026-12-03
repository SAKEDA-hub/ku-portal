'use strict';
/*
 * Админ-панель портала (/admin/, API /api/admin/*) — для глобальных и групповых администраторов.
 * Пользователи и заявки на регистрацию, допуск (approve/revoke), группы преподавателей, служебные права,
 * сброс пароля (временный пароль показывается один раз), удаление пользователя, копия базы.
 * Любое изменение (допуск, группы, права, сброс пароля, удаление) и копия базы требуют повторного ввода пароля
 * администратора раз в час (confirm): украденного токена сеанса недостаточно, чтобы выдать себе права.
 * Другого администратора панель не меняет (только команды на хосте) — один взломанный админ не захватит остальных.
 *
 * Команды оператора без панели записывают проверяемые задания в PostgreSQL; JSON-очередь оставлена
 * только для изолированного тестового и демо-режима.
 */
const crypto = require('crypto');
const { spawn } = require('node:child_process');
const fs = require('fs');
const path = require('path');
const access = require('./access');
const { scrubUsers } = require('./cleanup');
const { GROUP_CATALOG } = require('./groups');
const { encryptionKey, isEncrypted, readStoreJson, writeStoreJson } = require('./store');

const CONFIRM_MS = 60 * 60 * 1000;
const TEMP_PASSWORD_MS = 72 * 60 * 60 * 1000; // временный пароль действует 3 суток — потом только новый сброс
const FILE_ID_RE = /^[\w-]{1,100}$/;
const ID_RE = /^[a-z]{2,5}_\d{1,9}$/;
const PROVISION_DIR = 'portal-provision';
const ROTATION_LEDGER = 'account-rotation-batches.json';
const BATCH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validTestAcademicSeed(task) {
  return !!task && task.action === 'seed-test-academic-data' && BATCH_ID_RE.test(task.batchId || '');
}
function writeProvisionResult(DATA, batchId, result) {
  const resultDir = path.join(DATA, 'portal-provision-results');
  fs.mkdirSync(resultDir, { recursive:true, mode:0o700 });
  const resultFile = path.join(resultDir, batchId + '.json');
  fs.writeFileSync(resultFile + '.tmp', JSON.stringify(result), { mode:0o600 });
  fs.renameSync(resultFile + '.tmp', resultFile);
}
function validTestAccountImport(task) {
  if (!task || task.action !== 'import-test-accounts' || !BATCH_ID_RE.test(task.batchId) ||
      !Array.isArray(task.accounts) || task.accounts.length !== 332) return false;
  const logins = new Set(), emails = new Set(), counts = { student:0, teacher:0, staff:0 };
  for (const row of task.accounts) {
    if (!row || !['student', 'teacher', 'staff'].includes(row.role) ||
        !/^(?:STD|TCH|STF)\d{4}$/.test(row.login || '') ||
        (row.role === 'student' && !row.login.startsWith('STD')) ||
        (row.role === 'teacher' && !row.login.startsWith('TCH')) ||
        (row.role === 'staff' && !row.login.startsWith('STF')) ||
        !/^\S+@demo\.invalid$/.test(row.email || '') || !String(row.name || '').trim() ||
        row.passAlgo !== 'scrypt' || !/^[a-f0-9]{32}$/i.test(row.salt || '') || !/^[a-f0-9]{64}$/i.test(row.passHash || '') ||
        logins.has(row.login) || emails.has(row.email)) return false;
    if (row.role === 'student' && !/^ТЕСТ-[\wА-Яа-яЁё-]{1,100}$/.test(row.group || '')) return false;
    if (row.role === 'teacher' && (!Array.isArray(row.groups) || !row.groups.length || row.groups.some(g => !/^ТЕСТ-[\wА-Яа-яЁё-]{1,100}$/.test(g)))) return false;
    logins.add(row.login); emails.add(row.email); counts[row.role]++;
  }
  return counts.student === 320 && counts.teacher === 4 && counts.staff === 8;
}
function validRotation(task) {
  if (!task || task.action !== 'rotate-accounts' || !BATCH_ID_RE.test(task.batchId) ||
      !Array.isArray(task.accounts) || !task.accounts.length || task.accounts.length > 10000) return false;
  const ids = new Set();
  for (const row of task.accounts) {
    if (!row || !ID_RE.test(row.userId) || ids.has(row.userId) || row.passAlgo !== 'scrypt' ||
        !/^[a-f0-9]{32}$/i.test(row.salt) || !/^[a-f0-9]{64}$/i.test(row.passHash)) return false;
    ids.add(row.userId);
  }
  return true;
}
function rotationLedger(DATA) {
  try {
    const ledger = readStoreJson(path.join(DATA, ROTATION_LEDGER));
    if (!ledger || !Array.isArray(ledger.applied) || !ledger.applied.every(id => BATCH_ID_RE.test(id))) throw new Error('Неверный журнал смены паролей');
    return ledger;
  } catch (error) {
    if (error.code === 'ENOENT') return { applied: [] };
    throw error;
  }
}
function stageBundledRotations({ DATA, bundleDir, enqueueProvisionJob }) {
  if (!encryptionKey()) throw new Error('Для пакетной смены паролей требуется KU_DATA_ENCRYPTION_KEY');
  const provisionDir = path.join(DATA, PROVISION_DIR);
  const applied = new Set(enqueueProvisionJob ? [] : rotationLedger(DATA).applied);
  let staged = 0;
  const queued = [];
  for (const name of fs.readdirSync(bundleDir).filter(name => name.endsWith('.json.enc')).sort()) {
    const file = path.join(bundleDir, name), stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('Файл пакета должен быть обычным и доступным только владельцу: ' + name);
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isEncrypted(envelope)) throw new Error('Пакет должен быть зашифрован: ' + name);
    const task = readStoreJson(file);
    if (!validRotation(task) || name !== task.batchId + '.json.enc') throw new Error('Неверный пакет смены паролей: ' + name);
    if (applied.has(task.batchId)) continue;
    if (enqueueProvisionJob) { queued.push(task); staged++; continue; }
    fs.mkdirSync(provisionDir, { recursive: true, mode: 0o700 });
    const target = path.join(provisionDir, task.batchId + '.json');
    if (fs.existsSync(target)) {
      if (JSON.stringify(readStoreJson(target)) !== JSON.stringify(task)) throw new Error('Пакет с этим UUID уже находится в очереди и отличается: ' + name);
    } else { writeStoreJson(target, task); staged++; }
  }
  if (enqueueProvisionJob) return Promise.all(queued.map(task => enqueueProvisionJob('portal', task))).then(() => staged);
  return staged;
}
// временный пароль: без похожих символов (0/O, 1/l/I), удобно продиктовать
const TEMP_ALPHABET = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
function tempPassword(length = 12) {
  let out = '';
  for (const b of crypto.randomBytes(length)) out += TEMP_ALPHABET[b % TEMP_ALPHABET.length];
  return out;
}

/* Удалить вложения пользователя с диска: ID только из базы, но проверяется формат, ошибка не прерывает запрос */
function removeUploads(fileStorageDir, ids) {
  for (const id of ids) {
    if (!FILE_ID_RE.test(String(id))) { console.error('[admin] пропущено вложение с неверным ID'); continue; }
    try { fs.rmSync(path.join(fileStorageDir, 'uploads', id), { force: true }); } catch (error) { console.error('[admin] вложение не удалено:', id, error.code); }
  }
}

/* Применить новый пароль к пользователю: все сеансы завершаются, при входе портал попросит сменить пароль */
function applyNewPassword(user, hash, { reset2fa, dropUserSessions }) {
  Object.assign(user, { salt: hash.salt, passHash: hash.passHash, passAlgo: hash.passAlgo });
  delete user.password;
  user.passChangedAt = Date.now();
  user.mustChangePassword = true;
  user.tempPasswordUntil = Date.now() + TEMP_PASSWORD_MS;
  delete user.passReset; // ссылка из письма восстановления больше не действует
  if (reset2fa) delete user.totp;
  dropUserSessions(user.id);
}

function createAdmin(ctx) {
  const { getDB, saveDB, ok, bad, sec, audit, passError, reqToken, dropUserSessions, isOnline, DATA, FILE_STORAGE = DATA, allowDocumentSnapshots = true, help, clearRotationBackups, nid, seedTestExams } = ctx;
  const approveUser = ctx.approveUser || access.approve;
  const setTeacherGroups = ctx.setTeacherGroups || access.setGroups;
  const getTeacherGroups = ctx.getTeacherGroups || access.groupsOf;
  const forgetUser = ctx.forgetUser || access.forget;
  const provisionQueue = ctx.provisionQueue;
  const confirmed = new Map(); // токен сеанса (отпечаток) → до какого времени не спрашивать пароль
  const provisionDir = path.join(DATA, PROVISION_DIR);

  const isGlobalAdmin = u => !!u && !u.demo && !!access.grantOf(u) && access.permsOf(u).admin;
  const groupAdminGroups = u => access.permsOf(u).groupAdminGroups || [];
  const isAdmin = u => isGlobalAdmin(u) || (!!u && !u.demo && !!access.grantOf(u) && groupAdminGroups(u).length > 0);
  const userById = id => (typeof id === 'string' && ID_RE.test(id) ? getDB().users.find(x => x.id === id) : null);
  const view = x => ({
    id: x.id, role: x.role, fio: x.fio, email: x.email, login: x.login || '', group: x.group || '', createdAt: x.createdAt || null,
    lastSeen: x.lastSeen || null, online: isOnline(x), access: !!access.grantOf(x), demo: !!x.demo,
    groups: x.role === 'teacher' ? access.groupsOf(x) || [] : undefined, perms: access.permsOf(x),
    twoFactor: !!(x.totp && x.totp.enabled), mustChangePassword: !!x.mustChangePassword,
  });
  function isConfirmed(req) {
    const tok = reqToken(req), until = confirmed.get(tok);
    if (until && until > Date.now()) return true;
    confirmed.delete(tok);
    return false;
  }
  function confirm(req) {
    const now = Date.now();
    for (const [tok, until] of confirmed) if (until <= now) confirmed.delete(tok); // старые подтверждения не копятся
    confirmed.set(reqToken(req), now + CONFIRM_MS);
  }
  function needConfirm(res) { res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: 'Подтвердите пароль администратора', needConfirm: true })); }

  function backupBundle() {
    const readJson = name => { try { return JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8')); } catch { return null; } };
    const accessDir = path.join(DATA, 'access'), accessFiles = {};
    try { for (const f of fs.readdirSync(accessDir)) if (f.endsWith('.json')) accessFiles[f] = readJson(path.join('access', f)); } catch { /* каталога ещё нет */ }
    return { createdAt: new Date().toISOString(), db: getDB(), results: readJson('results.json'), examSync: readJson('exam-sync.json'), access: accessFiles };
  }
  function streamPostgresBackup(res) {
    const dsn = String(process.env.KU_PG_RUNTIME_URL || '').trim();
    if (!dsn) return bad(res, 503, 'Не настроено подключение к PostgreSQL');
    let uri;
    try { uri = new URL(dsn); } catch { return bad(res, 503, 'Некорректная строка подключения PostgreSQL'); }
    const env = { ...process.env };
    if (uri.hostname) env.PGHOST = uri.hostname;
    if (uri.port) env.PGPORT = uri.port;
    if (uri.username) env.PGUSER = decodeURIComponent(uri.username);
    if (uri.password) env.PGPASSWORD = decodeURIComponent(uri.password);
    if (uri.searchParams.has('sslmode')) env.PGSSLMODE = uri.searchParams.get('sslmode');
    const database = decodeURIComponent(uri.pathname.replace(/^\//, ''));
    if (!database) return bad(res, 503, 'В строке подключения не указана база PostgreSQL');
    return new Promise(resolve => {
      const child = spawn(process.env.PG_DUMP_BIN || 'pg_dump', ['--no-password','--no-owner','--format=custom',`--dbname=${database}`], { env, stdio:['ignore','pipe','pipe'] });
      let stderr = '';
      child.stderr.setEncoding('utf8'); child.stderr.on('data', part => { stderr = (stderr + part).slice(-2000); });
      child.once('error', error => {
        console.error('[admin] pg_dump не запущен:', error.message);
        if (!res.headersSent) bad(res, 503, 'На сервере не найден pg_dump'); else res.destroy();
        resolve();
      });
      child.once('close', code => {
        if (code !== 0) {
          console.error('[admin] pg_dump завершился с ошибкой:', stderr.trim() || code);
          if (!res.headersSent) bad(res, 500, 'Не удалось создать копию PostgreSQL'); else res.destroy();
        }
        resolve();
      });
      res.writeHead(200, { 'Content-Type':'application/vnd.postgresql.custom', 'Cache-Control':'no-store',
        'Content-Disposition':`attachment; filename="ku-portal-backup-${new Date().toISOString().slice(0,10)}.dump"` });
      child.stdout.pipe(res);
    });
  }

  async function handle(p, req, res, u, body) {
    if (!p.startsWith('/api/admin/')) return false;
    if (!isAdmin(u)) return bad(res, 403, 'Нет доступа к админ-панели');
    const db = getDB();

    if (p === '/api/admin/users' && req.method === 'GET') {
      const scopes = groupAdminGroups(u);
      const visibleUsers = isGlobalAdmin(u) ? db.users : db.users.filter(x => x.role === 'student' && scopes.includes(String(x.group || '')));
      const items = visibleUsers.map(view).sort((a, b) => (a.access - b.access) || (b.createdAt || 0) - (a.createdAt || 0));
      // группы для выбора: справочник (server/groups.js) и прежние группы студентов, которых в нём нет
      const catalog = GROUP_CATALOG;
      const groups = isGlobalAdmin(u) ? [...new Set(db.users.filter(x => x.role === 'student' && x.group).map(x => x.group))].filter(g => !catalog.includes(g)).sort() : [];
      const clubs = isGlobalAdmin(u) ? (db.clubs || []).map(c => ({ id: c.id, name: c.name })) : [];
      return ok(res, { items, groups, catalog: isGlobalAdmin(u) ? catalog : [], clubs, me: u.id, confirmed: isConfirmed(req), globalAdmin: isGlobalAdmin(u) });
    }
    // обращения преподавателей (server/help.js): список — без пароля, ответ — как любое изменение, после подтверждения
    if (p === '/api/admin/help' && req.method === 'GET') {
      if (!isGlobalAdmin(u)) return bad(res, 403, 'Групповому администратору недоступны обращения');
      return ok(res, { items: help ? help.listAll() : [] });
    }
    if (req.method !== 'POST') return bad(res, 404, 'Не найдено');

    if (p === '/api/admin/confirm') {
      const pe = await passError(u, String(body.password || ''));
      if (pe) { audit('admin.confirm.fail', u.id, u.id); return bad(res, pe[0], pe[1] || 'Неверный пароль'); }
      confirm(req);
      return ok(res, { confirmed: true });
    }
    if (p === '/api/admin/backup') {
      if (!isGlobalAdmin(u)) return bad(res, 403, 'Групповому администратору недоступна копия базы');
      if (!isConfirmed(req)) return needConfirm(res);
      audit('admin.backup', u.id, u.id);
      if (process.env.KU_PORTAL_DRIVER === 'postgres' || (!process.env.KU_PORTAL_DRIVER && process.env.NODE_ENV !== 'test' && !access.demo)) return streamPostgresBackup(res);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Disposition': `attachment; filename="ku-portal-backup-${new Date().toISOString().slice(0, 10)}.json"`,
      });
      return res.end(JSON.stringify(backupBundle()));
    }

    if (!isConfirmed(req)) return needConfirm(res);
    if (p === '/api/admin/help/reply') {
      if (!help) return bad(res, 404, 'Не найдено');
      const r = help.reply(u, body);
      if (r.error) return bad(res, r.error[0], r.error[1]);
      audit('portal.help.reply', u.id, String(body.id || ''));
      return ok(res, r);
    }
    const target = userById(body.id);
    if (!target) return bad(res, 404, 'Пользователь не найден');
    const self = target.id === u.id;
    const targetPerms = access.permsOf(target);
    if (!isGlobalAdmin(u)) {
      const scopes = groupAdminGroups(u);
      if (!['/api/admin/approve', '/api/admin/revoke'].includes(p) || target.role !== 'student' || !scopes.includes(String(target.group || '')) || targetPerms.admin || targetPerms.groupAdminGroups.length) {
        return bad(res, 403, 'Групповой администратор может менять допуск только студентам своей группы');
      }
    }
    if (!self && (targetPerms.admin || targetPerms.groupAdminGroups.length)) return bad(res, 403, 'Другого администратора можно изменить только командой на сервере (scripts/access.js)');

    if (p === '/api/admin/approve') {
      if (target.demo) return bad(res, 400, 'Демо-аккаунт нельзя подтвердить');
      access.approve(target);
      await saveDB();
      audit('portal.approve', u.id, target.id);
      return ok(res, { user: view(target) });
    }
    if (p === '/api/admin/revoke') {
      if (self) return bad(res, 400, 'Нельзя закрыть доступ самому себе');
      access.revoke(target); dropUserSessions(target.id);
      await saveDB();
      audit('portal.revoke', u.id, target.id);
      return ok(res, { user: view(target) });
    }
    if (p === '/api/admin/groups') {
      if (target.role !== 'teacher') return bad(res, 400, 'Группы назначаются только преподавателю');
      const list = Array.isArray(body.groups) ? body.groups : String(body.groups || '').split(',');
      if (list.length > 50) return bad(res, 400, 'Слишком много групп');
      access.setGroups(target, access.normalizeGroups(list));
      await saveDB();
      audit('portal.groups', u.id, target.id);
      return ok(res, { user: view(target) });
    }
    if (p === '/api/admin/perms') {
      const perms = body.perms && typeof body.perms === 'object' ? body.perms : {};
      if (self && perms.admin !== true) return bad(res, 400, 'Нельзя снять право администратора с самого себя');
      if (Array.isArray(perms.clubs) && perms.clubs.length > 100) return bad(res, 400, 'Слишком много клубов');
      access.setPerms(target, perms);
      await saveDB();
      audit('portal.role', u.id, target.id);
      return ok(res, { user: view(target) });
    }
    if (p === '/api/admin/reset-password') {
      if (self) return bad(res, 400, 'Свой пароль меняйте в Кабинете → Безопасность');
      if (target.demo) return bad(res, 400, 'Демо-аккаунт нельзя изменить');
      const password = tempPassword(), hash = {};
      await sec.setPassword(hash, password);
      if (!getDB().users.includes(target)) return bad(res, 404, 'Пользователь не найден');
      applyNewPassword(target, hash, { reset2fa: body.reset2fa === true, dropUserSessions });
      await saveDB();
      audit('portal.password.reset', u.id, target.id);
      return ok(res, { password, user: view(target) });
    }
    if (p === '/api/admin/delete') {
      if (self) return bad(res, 400, 'Нельзя удалить самого себя');
      if (String(body.confirmEmail || '').trim().toLowerCase() !== target.email) return bad(res, 400, 'Для удаления введите email пользователя');
      dropUserSessions(target.id);
      access.forget(target);
      const files = scrubUsers(db, [target.id], { keepTeaching: true });
      await saveDB();
      audit('portal.delete', u.id, target.id);
      removeUploads(FILE_STORAGE, files);
      return ok(res);
    }
    return bad(res, 404, 'Не найдено');
  }

  /* Поручения оператора с хоста (scripts/access.js reset-password): новый хеш пароля для пользователя */
  // неприменимое поручение откладывается (*.failed) — оператор видит его, а не теряет молча
  const keep = file => { try { fs.renameSync(file, file + '.failed'); } catch (error) { console.error('[admin] не удалось отложить поручение:', path.basename(file), error.code); } };
  async function applyProvision() {
    let jobs;
    if (provisionQueue) jobs = (await provisionQueue.claimProvisionJobs('portal')).map(job => ({ ...job, name:job.id, file:null }));
    else {
      let names;
      try { names = fs.readdirSync(provisionDir).filter(f => f.endsWith('.json')).sort(); } catch (error) {
        if (error.code !== 'ENOENT') console.error('[admin] поручения не прочитаны:', error.code);
        return;
      }
      jobs = names.map(name => ({ name, file:path.join(provisionDir,name), payload:null }));
    }
    if (!jobs.length) return;
    const finish = (job, result) => provisionQueue ? provisionQueue.completeProvisionJob(job.id,result) : fs.rmSync(job.file,{force:true});
    const fail = (job,error) => provisionQueue ? provisionQueue.failProvisionJob(job.id,error) : keep(job.file);
    let changed = false;
    for (const job of jobs) {
      const { name, file } = job;
      let task = null;
      try {
        task = job.payload || readStoreJson(file);
        if (task.action === 'portal-access') {
          const user = getDB().users.find(row => row.id === task.userId);
          if (!user || user.demo) throw new Error('Пользователь не найден или является демо-аккаунтом');
          if (task.operation === 'approve') approveUser(user);
          else if (task.operation === 'revoke') { access.revoke(user); dropUserSessions(user.id); }
          else if (task.operation === 'groups' && user.role === 'teacher' && Array.isArray(task.groups) && task.groups.length <= 50) {
            setTeacherGroups(user, access.normalizeGroups(task.groups));
          } else if (task.operation === 'role' && task.perms && typeof task.perms === 'object' && !Array.isArray(task.perms)) {
            access.setPerms(user, task.perms);
          } else throw new Error('Неверное поручение управления доступом');
          await saveDB();
          audit('portal.' + task.operation, 'operator', user.id);
          await finish(job);
          continue;
        }
        if (task.action === 'rotate-accounts') {
          if (!validRotation(task) || !clearRotationBackups) throw new Error('Неверный пакет смены паролей');
          const ledger = provisionQueue ? { applied:[] } : rotationLedger(DATA);
          if (!ledger.applied.includes(task.batchId)) {
            const users = task.accounts.map(row => getDB().users.find(x => x.id === row.userId));
            if (users.some(user => !user || user.demo)) throw new Error('Пользователь из пакета не найден или является демо-аккаунтом');
            const originals = users.map(user => ({ ...user }));
            try {
              task.accounts.forEach((row, index) => applyNewPassword(users[index], row, { reset2fa:false, dropUserSessions:() => {} }));
              await saveDB();
            } catch (error) {
              users.forEach((user, index) => { for (const key of Object.keys(user)) delete user[key]; Object.assign(user, originals[index]); });
              throw error;
            }
            users.forEach(user => { dropUserSessions(user.id); audit('portal.password.reset', 'operator', user.id); });
            await saveDB();
            clearRotationBackups();
            if (!provisionQueue) {
              ledger.applied.push(task.batchId);
              writeStoreJson(path.join(DATA, ROTATION_LEDGER), ledger);
            }
          }
          await finish(job);
          continue;
        }
        if (task.action === 'import-test-accounts') {
          if (!validTestAccountImport(task) || access.demo) throw new Error('Неверное поручение импорта тестовых аккаунтов или включён DEMO-режим');
          const db = getDB(), additions = [], existing = [];
          for (const row of task.accounts) {
            const emailMatch = db.users.find(user => String(user.email || '').toLowerCase() === row.email);
            const loginMatch = db.users.find(user => String(user.login || '').toUpperCase() === row.login);
            if (emailMatch || loginMatch) {
              if (emailMatch !== loginMatch || !emailMatch?.syntheticTestAccount || emailMatch.role !== row.role) {
                throw new Error(`Тестовый логин или email уже занят: ${row.login}`);
              }
              existing.push({ row, user:emailMatch });
              continue;
            }
            additions.push(row);
          }
          let backupFile = null;
          if (allowDocumentSnapshots) {
            const backupDir = path.join(DATA, 'backups');
            fs.mkdirSync(backupDir, { recursive:true, mode:0o700 });
            backupFile = path.join(backupDir, `db-before-test-accounts-${task.batchId}.json`);
            writeStoreJson(backupFile, db);
          }
          const ids = [], oldSeq = { ...(db.seq || {}) };
          try {
            for (const row of additions) {
              const prefix = row.role === 'teacher' ? 'tch' : row.role === 'staff' ? 'stf' : 'std';
              let id;
              do { id = nid(prefix); } while (db.users.some(user => user.id === id) || ids.includes(id));
              const user = { id, role:row.role, fio:row.name, firstName:row.name,
                email:row.email, login:row.login, group:row.group || '', program:'ku', createdAt:Date.now(),
                syntheticTestAccount:true, testAccountBatch:task.batchId,
                salt:row.salt, passHash:row.passHash, passAlgo:'scrypt' };
              db.users.push(user); ids.push(user.id);
            }
            for (const { row, user } of [...existing, ...additions.map((row, index) => ({ row, user:db.users.find(u => u.id === ids[index]) }))]) {
              approveUser(user);
              if (user.role === 'teacher') setTeacherGroups(user, row.groups);
            }
            if (additions.length) await saveDB();
          } catch (error) {
            db.users = db.users.filter(user => !ids.includes(user.id));
            db.seq = oldSeq;
            for (const id of ids) {
              const user = { id, email:'test-import-cleanup@demo.invalid' };
              try { forgetUser(user); } catch { }
            }
            throw error;
          }
          const result = {
            batchId:task.batchId, imported:additions.length, alreadyPresent:existing.length,
            total:task.accounts.length, completedAt:new Date().toISOString(), backup:backupFile ? path.basename(backupFile) : 'PostgreSQL transaction',
          };
          if (provisionQueue) await finish(job,result);
          else {
            const resultDir = path.join(DATA, 'portal-provision-results');
            fs.mkdirSync(resultDir, { recursive:true, mode:0o700 });
            const resultFile = path.join(resultDir, task.batchId + '.json');
            fs.writeFileSync(resultFile + '.tmp', JSON.stringify(result), { mode:0o600 });
            fs.renameSync(resultFile + '.tmp', resultFile);
            await finish(job);
          }
          continue;
        }
        if (task.action === 'seed-test-academic-data') {
          if (!validTestAcademicSeed(task) || access.demo) throw new Error('Неверное поручение тестового учебного наполнения или включён DEMO-режим');
          const db = getDB();
          const marker = 'production-test-academic-seed-v1';
          if (db[marker]) {
            const seeded = db[marker];
            const result = { batchId:task.batchId, alreadySeeded:true, seededStudents:seeded.students?.length || 2,
              seededTeachers:seeded.teachers?.length || 2, groups:seeded.groups?.length || 2, courses:seeded.courses || 10,
              materials:40, club:'test-student-activity', backup:allowDocumentSnapshots?`db-before-test-academic-${seeded.batchId}.json`:'PostgreSQL transaction', completedAt:new Date().toISOString() };
            if (provisionQueue) await finish(job,result); else { writeProvisionResult(DATA,task.batchId,result); await finish(job); }
            continue;
          }
          const students = ['STD0001', 'STD0002'].map(login => db.users.find(user => user.login === login && user.role === 'student' && user.syntheticTestAccount));
          const teachers = ['TCH0001', 'TCH0002'].map(login => db.users.find(user => user.login === login && user.role === 'teacher' && user.syntheticTestAccount));
          if (students.some(user => !user) || teachers.some(user => !user)) throw new Error('Не найдены импортированные тестовые аккаунты STD0001/2 и TCH0001/2');
          if (students.some(user => !/^ТЕСТ-/.test(user.group || '')) || teachers.some(user => !(getTeacherGroups(user) || []).some(group => /^ТЕСТ-/.test(group)))) {
            throw new Error('Тестовые аккаунты не привязаны к изолированным группам с префиксом ТЕСТ-');
          }
          let backupFile = null;
          if (allowDocumentSnapshots) {
            const backupDir = path.join(DATA, 'backups');
            fs.mkdirSync(backupDir, { recursive:true, mode:0o700 });
            backupFile = path.join(backupDir, `db-before-test-academic-${task.batchId}.json`);
            writeStoreJson(backupFile, db);
          }
          const original = JSON.parse(JSON.stringify(db));
          const groups = [...new Set(students.map(user => user.group))];
          try {
            db.chat = db.chat || {};
            for (const key of ['msgs', 'materials', 'tasks']) if (!Array.isArray(db.chat[key])) db.chat[key] = [];
            if (!Array.isArray(db.files)) db.files = [];
            if (!Array.isArray(db.clubs)) db.clubs = [];
            if (!db.clubReads) db.clubReads = {};
            const now = Date.now(), DAY = 86400000;
            for (const teacher of teachers) {
              const assigned = [...new Set([...(getTeacherGroups(teacher) || []), ...groups])];
              setTeacherGroups(teacher, assigned);
            }
            const catalogs = [
              [
                ['Академический английский', 'english', 'Практика'], ['Математика и статистика', 'math', 'Лекция'],
                ['Основы программирования', 'python', 'Лабораторная'], ['Базы данных', 'databases', 'Практика'],
                ['История Казахстана', 'politology', 'Лекция'],
              ],
              [
                ['Академический английский', 'english', 'Практика'], ['Биохимия', 'biochem', 'Лекция'],
                ['Микробиология', 'microbio', 'Лабораторная'], ['Биология клетки', 'other', 'Практика'],
                ['Генетика', 'genetics', 'Лекция'],
              ],
            ];
            const slots = [['08:30','09:50'],['10:00','11:20'],['11:30','12:50'],['13:00','14:20'],['14:30','15:50']];
            const courseRows = [];
            groups.forEach((group, gi) => catalogs[gi].forEach(([name, discipline, type], i) => {
              const teacher = teachers[(i + gi) % teachers.length];
              const courseKey = `${marker}:${group}:${discipline}`;
              let subject = db.subjects.find(row => row.demoCourseKey === courseKey);
              if (!subject) {
                subject = { id:nid('sub'), name, teacherId:teacher.id, discipline, demoCourseKey:courseKey, syntheticTestCourse:true };
                db.subjects.push(subject);
              }
              if (!db.schedule.some(row => row.demoCourseKey === courseKey)) {
                db.schedule.push({ id:nid('sc'), subjectId:subject.id, teacherId:teacher.id, type, group,
                  day:(i + gi) % 5, start:slots[i][0], end:slots[i][1], room:`Тестовый корпус ${gi + 1}, ауд. ${201 + i}`, demoCourseKey:courseKey });
              }
              courseRows.push({ subject, teacher, group, student:students[gi], discipline });
            }));
            for (const { subject, teacher, group, student, discipline } of courseRows) {
              const gradeKey = `${marker}:${student.id}:${subject.id}:grade`;
              if (!db.grades.some(row => row.demoKey === gradeKey)) {
                const score = 76 + ((student.id.length + subject.id.length * 3) % 23);
                db.grades.push({ id:nid('gr'), studentId:student.id, subjectId:subject.id, teacherId:teacher.id,
                  score, date:new Date(now - (8 + (score % 6) * 5) * DAY).toISOString().slice(0,10), demoKey:gradeKey });
              }
              const channel = 's:' + subject.id;
              const materials = [
                ['lecture', 'Лекция 1 — конспект.txt', `Ключевые понятия курса «${subject.name}». Демонстрационный конспект для проверки загрузки материалов.`],
                ['lecture', 'Лекция 2 — примеры.txt', `Примеры и вопросы для повторения по курсу «${subject.name}». Учебный тестовый файл.`],
                ['practice', 'Практика 1 — задания.txt', `Практические задания по теме курса «${subject.name}». Данные тестовые.`],
                ['practice', 'Практика 2 — самостоятельная.txt', `Самостоятельная работа по курсу «${subject.name}». Демонстрационный материал.`],
              ];
              materials.forEach(([kind, filename, text], index) => {
                const key = `${marker}:${subject.id}:material:${index + 1}`;
                if (db.chat.materials.some(row => row.demoKey === key)) return;
                const content = Buffer.from(`KU Portal — ${filename}\nПредмет: ${subject.name}\n\n${text}\n`, 'utf8');
                const fileId = crypto.createHash('sha256').update(key).digest('hex').slice(0,24);
                const filePath = path.join(FILE_STORAGE, 'uploads', fileId);
                fs.mkdirSync(path.dirname(filePath), { recursive:true, mode:0o700 });
                if (fs.existsSync(filePath) && !fs.readFileSync(filePath).equals(content)) throw new Error('Конфликт файла тестового материала');
                if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, content, { flag:'wx', mode:0o600 });
                const file = { id:fileId, name:filename, size:content.length, owner:teacher.id, at:now, demoKey:key };
                db.files.push(file);
                db.chat.materials.push({ id:nid('mat'), ch:channel, teacherId:teacher.id, kind, title:filename.replace(/\.txt$/,''),
                  text, file:{ id:fileId, name:filename, size:content.length }, at:now - (4 - index) * DAY, pinned:false, demoKey:key });
              });
              const taskKey = `${marker}:${subject.id}:task`;
              if (!db.chat.tasks.some(row => row.demoKey === taskKey)) db.chat.tasks.push({ id:nid('tsk'), ch:channel, teacherId:teacher.id,
                title:`Практическая работа: ${subject.name}`, text:'Тестовое задание. Ответы не влияют на официальные оценки.',
                due:new Date(now + 14 * DAY).toISOString().slice(0,10), file:null, at:now - 2 * DAY, demoKey:taskKey });
              const discussion = [
                [teacher.id, `Добрый день! Материалы по предмету «${subject.name}» опубликованы.`],
                [student.id, 'Спасибо, материалы вижу. Начну с конспекта лекции.'],
                [teacher.id, 'К практическому занятию выполните задания из приложенного файла.'],
                [student.id, 'Понял(а), подготовлю решения к следующей паре.'],
              ];
              discussion.forEach(([from, text], index) => {
                const key = `${marker}:${subject.id}:message:${index + 1}`;
                if (!db.chat.msgs.some(row => row.demoKey === key)) db.chat.msgs.push({ id:nid('msg'), ch:channel, from, text, file:null, at:now - (4 - index) * DAY, demoKey:key });
              });
              const dm = 'd:' + [student.id, teacher.id].sort().join(':');
              const direct = [[student.id,'Здравствуйте! Подскажите, пожалуйста, по заданию курса.'],[teacher.id,'Здравствуйте! Откройте инструкцию к практической работе и подготовьте вопросы.'],[student.id,'Спасибо, разберу материалы перед занятием.']];
              direct.forEach(([from, text], index) => {
                const key = `${marker}:${student.id}:${teacher.id}:${subject.id}:dm:${index + 1}`;
                if (!db.chat.msgs.some(row => row.demoKey === key)) db.chat.msgs.push({ id:nid('msg'), ch:dm, from, text, file:null, at:now - (3 - index) * DAY, demoKey:key });
              });
            }
            const clubId = 'test-student-activity';
            let club = db.clubs.find(row => row.id === clubId);
            if (!club) {
              club = { id:clubId, name:'Тестовая группа KU', icon:'msg', desc:'Отдельный клуб для проверки тестовых аккаунтов и переписок.',
                weekly:{ day:2, time:'16:00', place:'Онлайн', title:'Тестовая встреча', hours:1 }, members:[], since:{}, requests:{}, events:[], posts:[], chat:[] };
              db.clubs.push(club);
            }
            club.members = [...new Set([...(club.members || []), ...students.map(user => user.id), ...teachers.map(user => user.id)])];
            club.since = club.since || {};
            for (const user of [...students, ...teachers]) club.since[user.id] = club.since[user.id] || now - 20 * DAY;
            club.posts = club.posts || []; club.chat = club.chat || []; club.events = club.events || [];
            const posts = ['Добро пожаловать в тестовую группу KU!','Обсудим расписание и материалы на этой неделе.','Напомню: тестовые задания доступны в предметных чатах.','Если заметили проблему в портале, напишите сюда.'];
            const chats = ['Всем привет! Проверяю тестовый клуб.','Привет! Вижу расписание и предметы.','Материалы к практике уже открываются.','Отлично, продолжаем проверку портала.'];
            posts.forEach((text,index) => { const key=`${marker}:club:post:${index+1}`; if (!club.posts.some(row=>row.demoKey===key)) club.posts.push({id:nid('cp'),by:[...students,...teachers][index%4].id,text,at:now-(4-index)*DAY,demoKey:key}); });
            chats.forEach((text,index) => { const key=`${marker}:club:chat:${index+1}`; if (!club.chat.some(row=>row.demoKey===key)) club.chat.push({id:nid('cm'),from:[...students,...teachers][index%4].id,text,at:now-(4-index)*DAY,demoKey:key}); });
            club.events = club.events.filter(row => !String(row.demoKey || '').startsWith(marker + ':club:event:'));
            for (let i=0;i<3;i++) club.events.push({ id:nid('ev'), title:['Знакомство тестовой группы','Обсуждение учебных материалов','Проверка работы клуба'][i],
              text:'Учебное тестовое событие клуба.', date:new Date(now-(14-i*5)*DAY).toISOString().slice(0,10), time:'16:00', endTime:'17:00', place:'Онлайн',
              limit:0,hours:1,people:students.map(user=>user.id),absent:[],by:teachers[i%2].id,at:now-(14-i*5)*DAY,demoKey:`${marker}:club:event:${i+1}` });
            db[marker] = { batchId:task.batchId, at:new Date().toISOString(), students:students.map(user=>user.login), teachers:teachers.map(user=>user.login),
              groups, courses:courseRows.length };
            await saveDB();
            if (typeof seedTestExams === 'function') seedTestExams();
          } catch (error) {
            for (const key of Object.keys(db)) delete db[key];
            Object.assign(db, original);
            throw error;
          }
          const result = { batchId:task.batchId, seededStudents:2, seededTeachers:2,
            groups:groups.length, courses:10, materials:40, club:'test-student-activity', backup:backupFile ? path.basename(backupFile) : 'PostgreSQL transaction', completedAt:new Date().toISOString() };
          if (provisionQueue) await finish(job,result); else { writeProvisionResult(DATA,task.batchId,result); await finish(job); }
          continue;
        }
        const user = getDB().users.find(x => x.id === task.userId);
        if (task.action === 'reset-password' && user && !user.demo && task.salt && task.passHash && task.passAlgo === 'scrypt') {
          applyNewPassword(user, task, { reset2fa: task.reset2fa === true, dropUserSessions });
          audit('portal.password.reset', 'operator', user.id);
          changed = true;
        } else { console.error('[admin] поручение пропущено (неизвестный пользователь или неверные данные):', name); await fail(job,'Неизвестный пользователь или неверные данные'); continue; }
        if (provisionQueue && changed) { await saveDB(); changed = false; }
      } catch (error) {
        console.error('[admin] поручение не применено:', name, error.message);
        if (!provisionQueue && ['import-test-accounts', 'seed-test-academic-data'].includes(task?.action) && BATCH_ID_RE.test(task.batchId || '')) {
          try {
            const resultDir = path.join(DATA, 'portal-provision-results');
            fs.mkdirSync(resultDir, { recursive:true, mode:0o700 });
            const failedFile = path.join(resultDir, task.batchId + '.failed');
            fs.writeFileSync(failedFile + '.tmp', JSON.stringify({ batchId:task.batchId, error:error.message, at:new Date().toISOString() }), { mode:0o600 });
            fs.renameSync(failedFile + '.tmp', failedFile);
          } catch (writeError) { console.error('[admin] результат импорта не записан:', writeError.code || writeError.message); }
        }
        await fail(job,error); continue;
      }
      await finish(job);
    }
    if (changed) await saveDB();
  }

  return { handle, applyProvision };
}

module.exports = { createAdmin, stageBundledRotations, PROVISION_DIR, tempPassword, removeUploads, TEMP_PASSWORD_MS, validTestAccountImport, validTestAcademicSeed };
