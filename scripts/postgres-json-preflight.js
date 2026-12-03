#!/usr/bin/env node
'use strict';

// Read-only JSON-to-PostgreSQL migration preflight. It never writes files or opens a DB.
// Output contains counts and issue totals only: no names, emails, messages, tokens, or passwords.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readStoreJson } = require('../server/store');

const args = process.argv.slice(2);
let source = process.env.KU_DATA_DIR || path.resolve(__dirname, '..', 'data');
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--source' && args[i + 1]) source = args[++i];
  else if (args[i] === '--dry-run') { /* dry-run is the only supported mode */ }
  else throw new Error(`Unknown argument: ${args[i]}`);
}
source = path.resolve(source);
if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) throw new Error('--source must name an existing data directory');

const warnings = [];
const errors = [];
const counts = {};
let checkedReferences = 0;
let unresolvedReferences = 0;
const addIssue = (list, code, count = 1) => { if (count > 0) list.push({ code, count }); };
const recordCount = (domain, name, rows) => { counts[`${domain}.${name}`] = Array.isArray(rows) ? rows.length : 0; };
const arrayAt = (obj, key, domain, required = false) => {
  const value = obj && obj[key];
  if (Array.isArray(value)) return value;
  if (required) addIssue(errors, `${domain}.${key}_missing_or_invalid`);
  return [];
};
function loadStore(name, encrypted = true) {
  const file = path.join(source, name);
  if (!fs.existsSync(file)) return null;
  try { return encrypted ? readStoreJson(file) : JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { addIssue(errors, `${name}_unreadable`); return null; }
}
function refs(rows, getter, target, code) {
  let missing = 0;
  for (const row of rows) {
    const id = getter(row);
    if (id == null || id === '') continue;
    checkedReferences++;
    if (!target.has(String(id))) missing++;
  }
  unresolvedReferences += missing;
  addIssue(warnings, code, missing);
}
function uniqueCount(rows, getter) {
  const seen = new Set(); let duplicates = 0;
  for (const row of rows) {
    const value = String(getter(row) || '').trim().toLowerCase();
    if (!value) continue;
    if (seen.has(value)) duplicates++;
    seen.add(value);
  }
  return duplicates;
}
function entriesFromMap(rows) {
  return Array.isArray(rows) ? rows.map(pair => Array.isArray(pair) && pair.length === 2 ? pair[1] : null).filter(Boolean) : [];
}
function fileCount(dir) {
  return fileInventory(dir).files;
}
function fileInventory(dir) {
  const names = new Set();
  if (!fs.existsSync(dir)) return { files: 0, bytes: 0, names };
  let total = 0, bytes = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) { total++; bytes += fs.statSync(full).size; names.add(path.relative(dir, full).split(path.sep).join('/')); }
    else if (entry.isDirectory()) {
      const nested = fileInventory(full);
      total += nested.files; bytes += nested.bytes;
      for (const name of nested.names) names.add(path.relative(dir, full).split(path.sep).join('/') + '/' + name);
    }
  }
  return { files: total, bytes, names };
}
function mediaHashes(value, out = new Set()) {
  if (typeof value === 'string') {
    const match = /^ku-media:v1:([a-f0-9]{64}):[A-Za-z0-9_-]+$/.exec(value);
    if (match) out.add(match[1]);
  } else if (Array.isArray(value)) value.forEach(item => mediaHashes(item, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(item => mediaHashes(item, out));
  return out;
}

const portal = loadStore('db.json');
if (!portal) addIssue(warnings, 'portal_store_not_present');
const portalCounts = {};
if (portal) {
  const users = arrayAt(portal, 'users', 'portal', true);
  const subjects = arrayAt(portal, 'subjects', 'portal', true);
  const schedule = arrayAt(portal, 'schedule', 'portal', true);
  const grades = arrayAt(portal, 'grades', 'portal', true);
  for (const key of ['users', 'subjects', 'schedule', 'grades', 'files', 'clubs', 'polls', 'help']) {
    const rows = arrayAt(portal, key, 'portal');
    portalCounts[key] = rows.length;
  }
  portalCounts.messages = Array.isArray(portal.chat?.msgs) ? portal.chat.msgs.length : 0;
  portalCounts.materials = Array.isArray(portal.chat?.materials) ? portal.chat.materials.length : 0;
  portalCounts.courseTasks = Array.isArray(portal.chat?.tasks) ? portal.chat.tasks.length : 0;
  portalCounts.clubs = Array.isArray(portal.clubs) ? portal.clubs.length : 0;
  portalCounts.clubPosts = (portal.clubs || []).reduce((n, club) => n + (Array.isArray(club.posts) ? club.posts.length : 0), 0);
  portalCounts.clubMessages = (portal.clubs || []).reduce((n, club) => n + (Array.isArray(club.chat) ? club.chat.length : 0), 0);
  portalCounts.clubEvents = (portal.clubs || []).reduce((n, club) => n + (Array.isArray(club.events) ? club.events.length : 0), 0);
  portalCounts.clubMemberships = (portal.clubs || []).reduce((n, club) => n + (Array.isArray(club.members) ? club.members.length : 0), 0);
  portalCounts.clubRequests = (portal.clubs || []).reduce((n, club) => n + Object.keys(club.requests || {}).length, 0);
  portalCounts.dormRequests = Array.isArray(portal.dorm?.requests) ? portal.dorm.requests.length : 0;
  portalCounts.dormNews = Array.isArray(portal.dorm?.news) ? portal.dorm.news.length : 0;
  portalCounts.notifications = users.reduce((n, user) => n + (Array.isArray(user.inbox) ? user.inbox.length : 0), 0);
  portalCounts.sessions = Object.keys(portal.sessions || {}).length;
  counts.portal = portalCounts;

  const userIds = new Set(users.map(u => String(u?.id || '')).filter(Boolean));
  const subjectIds = new Set(subjects.map(s => String(s?.id || '')).filter(Boolean));
  const groupCodes = new Set(users.map(u => String(u?.group || '')).filter(Boolean));
  for (const row of schedule) if (row?.group) groupCodes.add(String(row.group));

  // Access grants, teacher groups, and scoped permissions live in sidecar files.
  const accessDir = path.join(source, 'access');
  let grantCount = 0, teacherGroupAssignments = 0, scopedPermissionAssignments = 0;
  const groupsByTeacher = [];
  const userIdsForAccess = new Set(users.map(u => String(u?.id || '')).filter(Boolean));
  const readSidecar = file => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { addIssue(errors, 'access_sidecar_unreadable'); return null; }
  };
  const idDigest = id => crypto.createHash('sha256').update(String(id)).digest('hex');
  for (const user of users) {
    if (!user?.id) continue;
    const userDigest = crypto.createHash('sha256').update(JSON.stringify([
      user.id, user.email, user.role, user.group || '', user.createdAt || 0,
    ])).digest('hex');
    if (fs.existsSync(path.join(accessDir, `${userDigest}.json`))) grantCount++;
    if (user.role === 'teacher') {
      const groupFile = path.join(accessDir, `groups-${idDigest(user.id)}.json`);
      if (fs.existsSync(groupFile)) {
        const record = readSidecar(groupFile);
        if (Array.isArray(record?.groups)) {
          teacherGroupAssignments += record.groups.length;
          for (const group of record.groups) if (group) groupCodes.add(String(group));
          groupsByTeacher.push(...record.groups.filter(Boolean).map(group => ({ teacherId: user.id, group: String(group) })));
        }
      }
    }
    const permissionFile = path.join(accessDir, `perms-${idDigest(user.id)}.json`);
    if (fs.existsSync(permissionFile)) {
      const record = readSidecar(permissionFile);
      if (Array.isArray(record?.clubs)) scopedPermissionAssignments += record.clubs.length;
      for (const name of ['dorm', 'results', 'admin']) if (record?.[name] === true) scopedPermissionAssignments++;
    }
  }
  counts.portal.accessGrants = grantCount;
  counts.portal.teacherGroupAssignments = teacherGroupAssignments;
  counts.portal.scopedPermissionAssignments = scopedPermissionAssignments;
  refs(groupsByTeacher, row => row.teacherId, userIdsForAccess, 'portal_teacher_group_teacher_unresolved');

  refs(subjects, row => row?.teacherId, userIds, 'portal_subject_teacher_unresolved');
  refs(schedule, row => row?.subjectId, subjectIds, 'portal_schedule_subject_unresolved');
  refs(schedule, row => row?.teacherId, userIds, 'portal_schedule_teacher_unresolved');
  refs(grades, row => row?.studentId, userIds, 'portal_grade_student_unresolved');
  refs(grades, row => row?.subjectId, subjectIds, 'portal_grade_subject_unresolved');
  refs(grades, row => row?.teacherId, userIds, 'portal_grade_teacher_unresolved');
  addIssue(warnings, 'portal_duplicate_login', uniqueCount(users, row => row?.login));
  addIssue(warnings, 'portal_duplicate_email', uniqueCount(users, row => row?.email));
  refs(Object.values(portal.sessions || {}).map(uid => ({ uid })), row => row.uid, userIds, 'portal_session_user_unresolved');
  const messages = arrayAt(portal.chat, 'msgs', 'portal.chat');
  const materials = arrayAt(portal.chat, 'materials', 'portal.chat');
  const tasks = arrayAt(portal.chat, 'tasks', 'portal.chat');
  refs(Object.keys(portal.chat?.reads || {}).map(userId => ({ userId })), row => row.userId, userIds, 'portal_chat_read_user_unresolved');
  refs(messages, row => row?.from, userIds, 'portal_message_sender_unresolved');
  refs(materials, row => row?.teacherId, userIds, 'portal_material_teacher_unresolved');
  refs(tasks, row => row?.teacherId, userIds, 'portal_task_teacher_unresolved');
  const clubs = arrayAt(portal, 'clubs', 'portal');
  const clubMembers = clubs.flatMap(club => (club.members || []).map(userId => ({ userId })));
  const clubRequests = clubs.flatMap(club => Object.keys(club.requests || {}).map(userId => ({ userId })));
  const clubPeople = clubs.flatMap(club => (club.events || []).flatMap(event => [
    ...(event.people || []), ...(event.absent || []),
  ].map(userId => ({ userId }))));
  const clubAuthors = clubs.flatMap(club => [
    ...(club.posts || []).map(row => ({ userId: row.by })),
    ...(club.chat || []).map(row => ({ userId: row.from })),
  ]);
  refs(clubMembers, row => row.userId, userIds, 'portal_club_member_unresolved');
  refs(clubRequests, row => row.userId, userIds, 'portal_club_request_unresolved');
  refs(clubPeople, row => row.userId, userIds, 'portal_club_event_user_unresolved');
  refs(clubAuthors, row => row.userId, userIds, 'portal_club_message_user_unresolved');
  refs(arrayAt(portal.dorm, 'requests', 'portal.dorm'), row => row?.by, userIds, 'portal_dorm_request_user_unresolved');
  refs(arrayAt(portal, 'help', 'portal'), row => row?.by, userIds, 'portal_help_author_unresolved');
  refs(arrayAt(portal, 'polls', 'portal'), row => row?.createdBy, userIds, 'portal_poll_creator_unresolved');
  const fileReferences = [...messages, ...materials, ...tasks, ...clubAuthors]
    .map(row => row?.file?.id).filter(Boolean).map(id => ({ id }));
  const fileIds = new Set(arrayAt(portal, 'files', 'portal').map(f => String(f?.id || '')).filter(Boolean));
  refs(fileReferences, row => row.id, fileIds, 'portal_file_reference_unresolved');
  counts.portal.knownGroupCodes = groupCodes.size;

  const fileRows = arrayAt(portal, 'files', 'portal');
  const uploadRoot = path.join(source, 'uploads');
  const uploads = fileInventory(uploadRoot);
  const safeUploadIds = [...fileIds].filter(id => /^[a-f0-9]{24}$/.test(id));
  const missingUploads = safeUploadIds.filter(id => !uploads.names.has(id)).length;
  const mismatchedSizes = fileRows.filter(row => /^[a-f0-9]{24}$/.test(String(row?.id || '')) &&
    uploads.names.has(String(row.id)) && Number.isFinite(Number(row.size)) &&
    fs.statSync(path.join(uploadRoot, row.id)).size !== Number(row.size)).length;
  addIssue(warnings, 'portal_attachment_blob_missing', missingUploads);
  addIssue(warnings, 'portal_attachment_id_invalid', fileIds.size - safeUploadIds.length);
  addIssue(warnings, 'portal_attachment_size_mismatch', mismatchedSizes);
  addIssue(warnings, 'portal_untracked_upload_blob', uploads.files - safeUploadIds.filter(id => uploads.names.has(id)).length);
  counts.portal.uploadBlobs = uploads.files;
  counts.portal.uploadBytes = uploads.bytes;
}

const examSnapshot = loadStore('exam-sync.json');
if (!examSnapshot) addIssue(warnings, 'exam_store_not_present');
if (examSnapshot) {
  const examDb = examSnapshot.db || {};
  const examCounts = {};
  const mapped = {};
  for (const name of ['users', 'tests', 'rooms', 'attempts', 'writings', 'queue', 'grades', 'timers']) {
    mapped[name] = entriesFromMap(examDb[name]);
    examCounts[name] = mapped[name].length;
  }
  counts.examSync = examCounts;
  const examUsers = new Set(mapped.users.map(row => String(row?.id || '')).filter(Boolean));
  const testIds = new Set(mapped.tests.map(row => String(row?.id || '')).filter(Boolean));
  const roomIds = new Set(mapped.rooms.map(row => String(row?.id || '')).filter(Boolean));
  for (const name of ['attempts', 'writings', 'queue', 'grades', 'timers']) {
    refs(mapped[name], row => row?.userId, examUsers, `exam_${name}_user_unresolved`);
    refs(mapped[name], row => row?.roomId, roomIds, `exam_${name}_room_unresolved`);
  }
  refs(mapped.attempts, row => row?.testId, testIds, 'exam_attempt_test_unresolved');
  const sessionFile = path.join(source, 'exam-sessions.json');
  if (fs.existsSync(sessionFile)) {
    const sessions = loadStore('exam-sessions.json', false) || {};
    const sessionRows = Object.values(sessions).filter(row => row && typeof row === 'object').map(row => ({ uid: row.uid }));
    counts.examSync.sessions = sessionRows.length;
    refs(sessionRows, row => row.uid, examUsers, 'exam_session_user_unresolved');
  } else counts.examSync.sessions = 0;
  const examMedia = path.join(source, 'exam-media');
  const media = fileInventory(examMedia);
  const referenced = mediaHashes(examSnapshot.db);
  const actualHashes = new Set([...media.names].filter(name => /^[a-f0-9]{64}$/.test(name)));
  addIssue(warnings, 'exam_media_blob_missing', [...referenced].filter(hash => !actualHashes.has(hash)).length);
  addIssue(warnings, 'exam_unreferenced_media_blob', [...actualHashes].filter(hash => !referenced.has(hash)).length);
  counts.examSync.mediaBlobs = actualHashes.size;
  counts.examSync.referencedMediaBlobs = referenced.size;
  counts.examSync.mediaBytes = media.bytes;
}

const resultStore = loadStore('results.json');
if (!resultStore) addIssue(warnings, 'results_store_not_present');
if (resultStore) {
  const users = arrayAt(resultStore, 'users', 'results', true);
  const tests = arrayAt(resultStore, 'tests', 'results', true);
  const components = arrayAt(resultStore, 'components', 'results', true);
  const results = arrayAt(resultStore, 'results', 'results', true);
  const scores = arrayAt(resultStore, 'scores', 'results', true);
  const resultFiles = fileInventory(path.join(source, 'results-files'));
  const expectedDocx = new Set(components.filter(row => row?.docxFilename && /^[A-Za-z0-9_-]{1,120}$/.test(String(row.id || '')))
    .map(row => `${row.id}.docx`));
  addIssue(warnings, 'results_component_document_missing', [...expectedDocx].filter(name => !resultFiles.names.has(name)).length);
  addIssue(warnings, 'results_unreferenced_document_blob', [...resultFiles.names].filter(name => !expectedDocx.has(name)).length);
  counts.results = { users: users.length, tests: tests.length, components: components.length, results: results.length, scores: scores.length,
    fileBlobs: resultFiles.files, fileBytes: resultFiles.bytes };
  refs(components, row => row?.testId, new Set(tests.map(x => String(x?.id || ''))), 'results_component_test_unresolved');
  refs(results, row => row?.userId, new Set(users.map(x => String(x?.id || ''))), 'results_row_user_unresolved');
  refs(results, row => row?.testId, new Set(tests.map(x => String(x?.id || ''))), 'results_row_test_unresolved');
  refs(scores, row => row?.resultId, new Set(results.map(x => String(x?.id || ''))), 'results_score_result_unresolved');
  refs(scores, row => row?.componentId, new Set(components.map(x => String(x?.id || ''))), 'results_score_component_unresolved');
}

const sidecars = {
  accessFiles: fileCount(path.join(source, 'access')),
  auditFiles: fs.existsSync(path.join(source, 'audit')) ? fs.readdirSync(path.join(source, 'audit')).filter(n => n.endsWith('.jsonl')).length : 0,
  portalProvisionFiles: fileCount(path.join(source, 'portal-provision')),
  examProvisionFiles: fileCount(path.join(source, 'exam-provision')),
  backupFiles: fileCount(path.join(source, 'backups')),
  examSessionFilePresent: fs.existsSync(path.join(source, 'exam-sessions.json')),
};

const report = {
  mode: 'read-only-dry-run',
  source: path.basename(source),
  stores: counts,
  relationships: { checked: checkedReferences, unresolved: unresolvedReferences },
  sidecars,
  errors,
  warnings,
  writes: { database: 0, files: 0 },
};
process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (errors.length) process.exitCode = 2;
