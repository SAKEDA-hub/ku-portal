'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeJsonAtomic } = require('./store');

const demo = process.env.DEMO === '1';
const dataRoot = path.resolve(process.env.KU_DATA_DIR || path.join(__dirname, '..', 'data'));
function canonicalPath(candidate) {
  let existing = path.resolve(candidate);
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  return path.resolve(fs.realpathSync(existing), path.relative(existing, path.resolve(candidate)));
}
function assertPrivateDataRoot(candidate, projectRoot = path.resolve(__dirname, '..')) {
  const resolvedData = canonicalPath(candidate);
  for (const folder of ['public', 'ku-message', 'exam-sync', 'results', 'admin']) {
    const webRoot = canonicalPath(path.join(projectRoot, folder));
    const relative = path.relative(webRoot, resolvedData);
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
      throw new Error('KU_DATA_DIR должен находиться за пределами каталогов веб-интерфейса');
    }
  }
  return path.resolve(candidate);
}
assertPrivateDataRoot(dataRoot);
const dataDir = demo ? path.join(dataRoot, 'demo') : dataRoot;
const accessDir = path.join(dataDir, 'access');
let postgresAccess = null;

function configurePostgresAccess(state) {
  postgresAccess = state || null;
}
function postgresAccessState() { return postgresAccess; }

function userDigest(user) {
  return crypto.createHash('sha256').update(JSON.stringify([
    user.id, user.email, user.role, user.group || '', user.createdAt || 0,
  ])).digest('hex');
}
const grantFile = user => path.join(accessDir, userDigest(user) + '.json');
// ключ — только ID (ID не переиспользуются), чтобы закрепления не терялись при изменении профиля
const idFile = (kind, user) => path.join(accessDir, kind + '-' + crypto.createHash('sha256').update(String(user.id)).digest('hex') + '.json');
const groupsFile = user => idFile('groups', user);
const permsFile = user => idFile('perms', user);

function grantOf(user) {
  if (demo) return 'demo';
  if (user.demo) return null;
  if (postgresAccess) return postgresAccess.grants.get(String(user.id)) || null;
  try {
    const grant = JSON.parse(fs.readFileSync(grantFile(user), 'utf8')).grant;
    return typeof grant === 'string' && /^[a-f0-9]{32}$/.test(grant) ? grant : null;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function approve(user) {
  if (user.demo) throw new Error('Общий демо-аккаунт нельзя подтвердить');
  if (postgresAccess) {
    if (!grantOf(user)) postgresAccess.grants.set(String(user.id), crypto.randomBytes(16).toString('hex'));
    return;
  }
  fs.mkdirSync(accessDir, { recursive: true, mode: 0o700 });
  if (!grantOf(user)) writeJsonAtomic(grantFile(user), { grant: crypto.randomBytes(16).toString('hex') });
}

function revoke(user) {
  if (postgresAccess) { postgresAccess.grants.delete(String(user.id)); return; }
  fs.rmSync(grantFile(user), { force: true });
}
/* Удаление пользователя: допуск, группы и права (ID не переиспользуются, но файлы не должны оставаться) */
function forget(user) {
  if (postgresAccess) {
    postgresAccess.grants.delete(String(user.id));
    postgresAccess.groups.delete(String(user.id));
    for (const [key, value] of postgresAccess.permissions) if (value.userId === String(user.id)) postgresAccess.permissions.delete(key);
    return;
  }
  for (const file of [grantFile(user), groupsFile(user), permsFile(user)]) fs.rmSync(file, { force: true });
}

/* Группы преподавателя назначает оператор (node scripts/access.js groups <ID> "<группы>").
   null — назначений ещё не было (сервер при запуске переносит группы из текущего расписания). */
const GROUP_MAX = 100;
function normalizeGroups(list) {
  return [...new Set(list.map(g => String(g).trim()).filter(g => g && g.length <= GROUP_MAX))];
}
function groupsOf(user) {
  if (postgresAccess) {
    const groups = postgresAccess.groups.get(String(user.id));
    return Array.isArray(groups) ? normalizeGroups(groups) : null;
  }
  let text;
  try { text = fs.readFileSync(groupsFile(user), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    console.error('[access] группы преподавателя не прочитаны:', user.id, error.code);
    return [];
  }
  try {
    const groups = JSON.parse(text).groups;
    return Array.isArray(groups) ? normalizeGroups(groups) : [];
  } catch {
    console.error('[access] файл групп повреждён, доступ к группам закрыт:', user.id);
    return [];
  }
}
function setGroups(user, groups) {
  if (postgresAccess) { postgresAccess.groups.set(String(user.id), normalizeGroups(groups)); return; }
  fs.mkdirSync(accessDir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(groupsFile(user), { groups: normalizeGroups(groups) });
}

/* Служебные права сверх роли. groupAdminGroups — управление допуском студентов только назначенных групп;
   admin — глобальная админ-панель. */
const NO_PERMS = Object.freeze({ clubs: Object.freeze([]), dorm: false, results: false, admin: false, groupAdminGroups: Object.freeze([]) });
const CLUB_ID = /^[\w-]{1,64}$/;
function normalizePerms(p) {
  const clubs = Array.isArray(p && p.clubs) ? [...new Set(p.clubs.map(String).filter(c => c === '*' || CLUB_ID.test(c)))] : [];
  return { clubs: clubs.includes('*') ? ['*'] : clubs, dorm: !!(p && p.dorm === true), results: !!(p && (p.results === true || p.school === true)), admin: !!(p && p.admin === true), groupAdminGroups: normalizeGroups(Array.isArray(p && p.groupAdminGroups) ? p.groupAdminGroups : []) }; // school — прежнее имя права
}
function permsOf(user) {
  if (postgresAccess) {
    const result = { clubs: [], dorm: false, results: false, admin: false, groupAdminGroups: [] };
    for (const item of postgresAccess.permissions.values()) if (item.userId === String(user.id)) {
      if (item.permission === 'clubs') {
        if (item.scopeType === 'global') result.clubs = ['*'];
        else if (!result.clubs.includes('*')) result.clubs.push(item.scopeId);
      } else if (item.permission === 'admin' && item.scopeType === 'group') result.groupAdminGroups.push(item.scopeId);
      else if (item.scopeType === 'global') result[item.permission] = true;
    }
    return normalizePerms(result);
  }
  let text;
  try { text = fs.readFileSync(permsFile(user), 'utf8'); } catch (error) {
    if (error.code !== 'ENOENT') console.error('[access] права не прочитаны:', user.id, error.code);
    return NO_PERMS;
  }
  try { return normalizePerms(JSON.parse(text)); } catch {
    console.error('[access] файл прав повреждён, права сняты:', user.id);
    return NO_PERMS;
  }
}
function setPerms(user, perms) {
  if (postgresAccess) {
    for (const [key, value] of postgresAccess.permissions) if (value.userId === String(user.id)) postgresAccess.permissions.delete(key);
    const next = normalizePerms(perms);
    const put = (permission, scopeType, scopeId) => {
      const item = { userId: String(user.id), permission, scopeType, scopeId };
      postgresAccess.permissions.set([item.userId, permission, scopeType, scopeId].join('\0'), item);
    };
    for (const permission of ['admin','dorm','results']) if (next[permission]) put(permission,'global','*');
    for (const group of next.groupAdminGroups) put('admin','group',group);
    for (const club of next.clubs) put('clubs',club === '*' ? 'global' : 'club',club);
    return next;
  }
  fs.mkdirSync(accessDir, { recursive: true, mode: 0o700 });
  const next = normalizePerms(perms);
  writeJsonAtomic(permsFile(user), next);
  return next;
}

module.exports = { demo, dataDir, grantOf, approve, revoke, forget, groupsOf, setGroups, normalizeGroups, permsOf, setPerms, assertPrivateDataRoot, configurePostgresAccess, postgresAccessState };
