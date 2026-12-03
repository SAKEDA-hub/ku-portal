#!/usr/bin/env node
'use strict';

// Transactional JSON-to-relational importer. Default mode only plans and validates;
// --apply is restricted to explicitly authorized *_staging / *_test databases.
// File bytes remain in private storage and are only hashed/manifisted here.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { readStoreJson } = require('../server/store');

function fail(message) { throw new Error(message); }
const cli = process.argv.slice(2);
const apply = cli.includes('--apply');
let source = path.resolve(process.env.KU_DATA_DIR || path.join(__dirname, '..', 'data'));
for (let i = 0; i < cli.length; i++) {
  if (cli[i] === '--source' && cli[i + 1]) source = path.resolve(cli[++i]);
  else if (cli[i] !== '--apply' && cli[i] !== '--dry-run') fail(`Unknown argument: ${cli[i]}`);
}
if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) fail('--source must name an existing data directory');

const records = new Map();
const blockers = [];
const notices = [];
const addBlocker = (code, count = 1) => { if (count > 0) blockers.push({ code, count }); };
const addNotice = (code, count = 1) => { if (count > 0) notices.push({ code, count }); };
const json = value => ({ __sqlType: 'jsonb', value: value == null ? {} : value });
const textArray = value => ({ __sqlType: 'text[]', value: Array.isArray(value) ? value.map(String) : [] });
const asText = value => value == null ? '' : String(value);
const asNullableText = value => value == null || value === '' ? null : String(value);
const asNumber = (value, label, { required = false, min = -Infinity, max = Infinity } = {}) => {
  if (value == null || value === '') { if (required) fail(`Invalid ${label}`); return null; }
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) fail(`Invalid ${label}`);
  return n;
};
const asInteger = (value, label, options = {}) => {
  const n=asNumber(value,label,options);
  if (n != null && !Number.isInteger(n)) fail(`Invalid ${label}`);
  return n;
};
function timestamp(value, label, required = false) {
  if (value == null || value === '') { if (required) fail(`Missing ${label}`); return null; }
  const date = typeof value === 'number' ? new Date(value) : new Date(value);
  if (!Number.isFinite(date.getTime())) fail(`Invalid ${label}`);
  return date.toISOString();
}
function dateOnly(value, label, required = false) {
  if (value == null || value === '') { if (required) fail(`Missing ${label}`); return null; }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const out = timestamp(value, label, required);
  return out ? out.slice(0, 10) : null;
}
function timeOnly(value, label, required = false) {
  if (value == null || value === '') { if (required) fail(`Missing ${label}`); return null; }
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(value));
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59 || Number(match[3] || 0) > 59) fail(`Invalid ${label}`);
  return `${String(Number(match[1])).padStart(2, '0')}:${match[2]}:${match[3] || '00'}`;
}
function splitExtra(row, used) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return {};
  return Object.fromEntries(Object.entries(row).filter(([key]) => !used.has(key)));
}
function add(table, columns, values, conflict = [columns[0]]) {
  if (columns.length !== values.length) fail(`Internal column mismatch for ${table}`);
  if (!records.has(table)) records.set(table, []);
  records.get(table).push({ columns, values, conflict });
}
const requireId = (row, label) => {
  const value = row && (row.id ?? row.userId ?? row.resultId);
  if (value == null || String(value) === '') fail(`Missing ${label} id`);
  return String(value);
};
function checkUniqueIds(rows, code, getId = row => row?.id) {
  const seen = new Set();
  for (const row of rows || []) {
    const id=getId(row);
    if (id == null || id === '') continue;
    if (seen.has(String(id))) addBlocker(code);
    seen.add(String(id));
  }
}
function compactIssues(list) {
  const totals=new Map();
  for (const issue of list) totals.set(issue.code,(totals.get(issue.code)||0)+issue.count);
  return [...totals].map(([code,count])=>({code,count}));
}
function readStore(name, encrypted = true) {
  const file = path.join(source, name);
  if (!fs.existsSync(file)) { addNotice(`${name}_not_present`); return null; }
  try { return encrypted ? readStoreJson(file) : JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { addBlocker(`${name}_unreadable`); return null; }
}
function mapEntries(value, name) {
  if (!Array.isArray(value)) { addBlocker(`${name}_not_an_array`); return []; }
  return value.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2 || !entry[1] || typeof entry[1] !== 'object') {
      addBlocker(`${name}_invalid_entry`); return null;
    }
    return { key: String(entry[0]), row: entry[1], index };
  }).filter(Boolean);
}
function arrayAt(object, key, code, required = false) {
  if (!object) return [];
  if (Array.isArray(object[key])) return object[key];
  if (required || object[key] !== undefined) addBlocker(code);
  return [];
}
function objectAt(object, key, code) {
  if (!object || object[key] == null) return {};
  if (typeof object[key] === 'object' && !Array.isArray(object[key])) return object[key];
  addBlocker(code);
  return {};
}
const psqlLiteral = value => {
  if (value == null) return 'NULL';
  if (value && value.__sqlType === 'jsonb') return `${psqlLiteral(JSON.stringify(value.value))}::jsonb`;
  if (value && value.__sqlType === 'text[]') return `ARRAY[${value.value.map(psqlLiteral).join(', ')}]::text[]`;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') { if (!Number.isFinite(value)) fail('Non-finite SQL number'); return String(value); }
  return `'${String(value).replace(/'/g, "''")}'`;
};
function sqlForPlan() {
  const statements = [];
  const tableOrder = [
    'portal.sync_state',
    'exam_sync.sync_state',
    'portal.groups','portal.users','portal.access_grants','portal.scoped_permissions','portal.teacher_group_assignments',
    'portal.subjects','portal.schedule_entries','portal.grades','portal.clubs','portal.club_memberships','portal.club_events','portal.club_attendance',
    'portal.channels','portal.attachments','portal.channel_members','portal.messages','portal.message_attachments','portal.materials','portal.material_attachments',
    'portal.course_tasks','portal.task_attachments','portal.club_posts','portal.club_post_attachments','portal.notifications','portal.help_requests',
    'portal.dorm_requests','portal.dorm_news','portal.polls','portal.poll_options','portal.poll_votes','portal.sessions','portal.audit_log','portal.legacy_state',
    'exam_sync.users','exam_sync.tests','exam_sync.rooms','exam_sync.attempts','exam_sync.writings','exam_sync.speaking_queue','exam_sync.grades',
    'exam_sync.timers','exam_sync.sessions','exam_sync.media_blobs','results.users','results.tests','portal.attachments','results.components','results.results','results.scores',
  ];
  const ordered = [...records.keys()].sort((a,b) => {
    const ai=tableOrder.indexOf(a), bi=tableOrder.indexOf(b);
    return (ai<0?tableOrder.length:ai)-(bi<0?tableOrder.length:bi);
  });
  for (const table of ordered) for (const { columns, values, conflict } of records.get(table)) {
    const keys = new Set(conflict);
    const updates = columns.filter(column => !keys.has(column));
    statements.push(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${values.map(psqlLiteral).join(', ')}) ON CONFLICT (${conflict.join(', ')}) ${updates.length ? `DO UPDATE SET ${updates.map(column => `${column} = EXCLUDED.${column}`).join(', ')}` : 'DO NOTHING'};`);
  }
  return statements.join('\n');
}
function digest(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
function numericArray(value) { return Array.isArray(value) ? value : []; }
function psql(sql, dsn) {
  let url;
  try { url=new URL(dsn); } catch { fail('KU_PG_MIGRATION_URL must be a PostgreSQL URL'); }
  if (!['postgres:','postgresql:'].includes(url.protocol) || !url.pathname.slice(1)) fail('KU_PG_MIGRATION_URL must include a PostgreSQL database name');
  const connectionEnv={
    ...process.env,
    PGHOST:url.hostname,
    PGPORT:url.port || '5432',
    PGDATABASE:decodeURIComponent(url.pathname.slice(1)),
    PGUSER:decodeURIComponent(url.username),
    PGPASSWORD:decodeURIComponent(url.password),
    PGCONNECT_TIMEOUT:process.env.PGCONNECT_TIMEOUT || '5',
  };
  const urlOptions={sslmode:'PGSSLMODE',sslrootcert:'PGSSLROOTCERT',sslcert:'PGSSLCERT',sslkey:'PGSSLKEY',application_name:'PGAPPNAME',options:'PGOPTIONS',target_session_attrs:'PGTARGETSESSIONATTRS',connect_timeout:'PGCONNECT_TIMEOUT'};
  for (const [key,environmentKey] of Object.entries(urlOptions)) {
    const value=url.searchParams.get(key);
    if (value != null) connectionEnv[environmentKey]=value;
  }
  const result = spawnSync(process.env.PSQL_BIN || 'psql', ['--no-psqlrc', '--no-password', '--set=ON_ERROR_STOP=1', '--tuples-only', '--no-align', '--field-separator=\t'], {
    input: sql, encoding: 'utf8', env: connectionEnv, maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) fail(`Could not run psql: ${result.error.message}`);
  if (result.status !== 0) fail('PostgreSQL command failed; source values were suppressed. Check the staging schema and connection.');
  return result.stdout.trim();
}
function listFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) { addBlocker('storage_symlink_present'); continue; }
    if (entry.isDirectory()) out.push(...listFiles(full).map(name => `${entry.name}/${name}`));
    else if (entry.isFile()) out.push(entry.name);
  }
  return out;
}
function attachmentInfo(filePath, label) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) { addBlocker(`${label}_not_regular_file`); return null; }
    const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    return { size: stat.size, hash };
  } catch (error) {
    if (error.code === 'ENOENT') addBlocker(`${label}_missing`);
    else addBlocker(`${label}_unreadable`);
    return null;
  }
}

try {
  const portal = readStore('db.json');
  const examSnapshot = readStore('exam-sync.json');
  const resultDb = readStore('results.json');
  if (!portal && !examSnapshot && !resultDb) fail('No supported JSON stores found');

  const sourceUsers = arrayAt(portal,'users','portal_users_invalid',!!portal);
  const sourceSubjects = arrayAt(portal,'subjects','portal_subjects_invalid',!!portal);
  const sourceSchedule = arrayAt(portal,'schedule','portal_schedule_invalid',!!portal);
  const sourceGrades = arrayAt(portal,'grades','portal_grades_invalid',!!portal);
  const sourceFiles=arrayAt(portal,'files','portal_files_invalid');
  const rawClubs=arrayAt(portal,'clubs','portal_clubs_invalid');
  const sourcePolls=arrayAt(portal,'polls','portal_polls_invalid');
  const sourceHelp=arrayAt(portal,'help','portal_help_invalid');
  if (portal?.chat != null && (typeof portal.chat !== 'object' || Array.isArray(portal.chat))) addBlocker('portal_chat_invalid');
  const sourceChat=portal?.chat && typeof portal.chat==='object' && !Array.isArray(portal.chat)?portal.chat:{};
  const chat={...sourceChat,
    msgs:arrayAt(sourceChat,'msgs','portal_chat_messages_invalid'),
    materials:arrayAt(sourceChat,'materials','portal_chat_materials_invalid'),
    tasks:arrayAt(sourceChat,'tasks','portal_chat_tasks_invalid'),
    reads:objectAt(sourceChat,'reads','portal_chat_reads_invalid'),
  };
  if (portal?.dorm != null && (typeof portal.dorm !== 'object' || Array.isArray(portal.dorm))) addBlocker('portal_dorm_invalid');
  const dorm=portal?.dorm && typeof portal.dorm==='object' && !Array.isArray(portal.dorm)?portal.dorm:{};
  const dormRequests=arrayAt(dorm,'requests','dorm_requests_invalid'), dormNews=arrayAt(dorm,'news','dorm_news_invalid');
  const sourceClubs=rawClubs.map(club=>{
    if (!club || typeof club!=='object' || Array.isArray(club)) { addBlocker('club_record_invalid'); return {}; }
    return {...club,
      members:arrayAt(club,'members','club_members_invalid'),
      events:arrayAt(club,'events','club_events_invalid'),
      posts:arrayAt(club,'posts','club_posts_invalid'),
      chat:arrayAt(club,'chat','club_chat_invalid'),
      since:objectAt(club,'since','club_since_invalid'),
      requests:objectAt(club,'requests','club_requests_invalid'),
    };
  });
  for (const user of sourceUsers) if (user?.inbox !== undefined && !Array.isArray(user.inbox)) addBlocker('portal_inbox_invalid');
  checkUniqueIds(sourceUsers,'portal_user_duplicate_id');
  checkUniqueIds(sourceSubjects,'portal_subject_duplicate_id');
  checkUniqueIds(sourceSchedule,'portal_schedule_duplicate_id');
  checkUniqueIds(sourceGrades,'portal_grade_duplicate_id');
  checkUniqueIds(sourceFiles,'portal_file_duplicate_id');
  checkUniqueIds(sourceClubs,'portal_club_duplicate_id');
  checkUniqueIds(sourcePolls,'portal_poll_duplicate_id');
  checkUniqueIds(sourceHelp,'portal_help_duplicate_id');
  checkUniqueIds(dormRequests,'dorm_request_duplicate_id');
  checkUniqueIds(dormNews,'dorm_news_duplicate_id');
  checkUniqueIds(sourceClubs.flatMap(club=>club?.events || []),'club_event_duplicate_id');
  checkUniqueIds(sourceClubs.flatMap(club=>club?.posts || []),'club_post_duplicate_id');
  const userIds = new Set(sourceUsers.map(row => String(row?.id || '')).filter(Boolean));
  const subjectIds = new Set(sourceSubjects.map(row => String(row?.id || '')).filter(Boolean));
  const clubIds = new Set(sourceClubs.map(row => String(row?.id || '')).filter(Boolean));
  const accessDir = path.join(source, 'access');
  const groupsByTeacher = new Map();
  const permsByUser = new Map();
  const grantsByUser = new Map();
  const groupCodes = new Set();
  const idDigest = id => digest(id);
  for (const user of sourceUsers) {
    if (!user?.id) { addBlocker('portal_user_id_missing'); continue; }
    if (user.group) groupCodes.add(String(user.group));
    const userDigest = digest(JSON.stringify([user.id, user.email, user.role, user.group || '', user.createdAt || 0]));
    const grantPath = path.join(accessDir, `${userDigest}.json`);
    if (fs.existsSync(grantPath)) {
      try {
        const grant = JSON.parse(fs.readFileSync(grantPath, 'utf8')).grant;
        if (/^[a-f0-9]{32}$/.test(grant || '')) grantsByUser.set(String(user.id), grant);
        else addBlocker('access_grant_invalid');
      } catch { addBlocker('access_grant_unreadable'); }
    }
    if (user.role === 'teacher') {
      const groupPath = path.join(accessDir, `groups-${idDigest(user.id)}.json`);
      if (fs.existsSync(groupPath)) try {
        const groups = JSON.parse(fs.readFileSync(groupPath, 'utf8')).groups;
        if (!Array.isArray(groups)) addBlocker('teacher_groups_invalid');
        else {
          groupsByTeacher.set(String(user.id), [...new Set(groups.map(String).filter(Boolean))]);
          groups.forEach(group => groupCodes.add(String(group)));
        }
      } catch { addBlocker('teacher_groups_unreadable'); }
    }
    const permsPath = path.join(accessDir, `perms-${idDigest(user.id)}.json`);
    if (fs.existsSync(permsPath)) try { permsByUser.set(String(user.id), JSON.parse(fs.readFileSync(permsPath, 'utf8'))); }
    catch { addBlocker('scoped_permissions_unreadable'); }
  }
  sourceSchedule.forEach(row => { if (row?.group) groupCodes.add(String(row.group)); });

  for (const group of groupCodes) add('portal.groups', ['code', 'is_legacy', 'attributes'], [group, true, json({ source: 'json' })]);

  const logins = new Set(), emails = new Set();
  for (const user of sourceUsers) {
    const id = requireId(user, 'portal user');
    const role = String(user.role || '');
    if (!['student', 'teacher', 'staff'].includes(role)) { addBlocker('portal_user_role_unsupported'); continue; }
    if (typeof user.password === 'string' && user.password) addBlocker('portal_plaintext_password_present');
    const login = asNullableText(user.login), email = asNullableText(user.email);
    for (const [value, seen, code] of [[login, logins, 'portal_duplicate_login'], [email, emails, 'portal_duplicate_email']]) {
      if (value) { const key = value.trim().toLowerCase(); if (seen.has(key)) addBlocker(code); seen.add(key); }
    }
    add('portal.users', ['id', 'role', 'login', 'email', 'password_hash', 'password_salt', 'password_algorithm', 'group_code', 'program', 'first_name', 'last_name', 'middle_name', 'department', 'settings', 'attributes', 'created_at'], [
      id, role, login, email, asNullableText(user.passHash || user.passwordHash), asNullableText(user.salt || user.passwordSalt), asNullableText(user.passAlgo || user.passwordAlgorithm), asNullableText(user.group), asNullableText(user.program), asNullableText(user.firstName), asNullableText(user.lastName), asNullableText(user.middleName), asNullableText(user.dept || user.department), json(user.settings || {}), json(splitExtra(user, new Set(['id','role','login','email','password','passHash','passwordHash','salt','passwordSalt','passAlgo','passwordAlgorithm','group','program','firstName','lastName','middleName','dept','department','settings']))), timestamp(user.createdAt, 'portal user createdAt'),
    ]);
  }
  for (const [userId, grantHash] of grantsByUser) add('portal.access_grants', ['user_id', 'grant_hash'], [userId, grantHash]);
  for (const [userId, groups] of groupsByTeacher) for (const group of groups) add('portal.teacher_group_assignments', ['teacher_id', 'group_code'], [userId, group], ['teacher_id', 'group_code']);
  for (const [userId, perms] of permsByUser) {
    for (const permission of ['admin', 'dorm', 'results']) if (perms?.[permission] === true || (permission === 'results' && perms?.school === true)) {
      add('portal.scoped_permissions', ['user_id', 'permission', 'scope_type', 'scope_id'], [userId, permission, 'global', '*'], ['user_id', 'permission', 'scope_type', 'scope_id']);
    }
    for (const club of Array.isArray(perms?.clubs) ? new Set(perms.clubs.map(String)) : []) {
      if (club === '*') add('portal.scoped_permissions', ['user_id', 'permission', 'scope_type', 'scope_id'], [userId, 'clubs', 'global', '*'], ['user_id', 'permission', 'scope_type', 'scope_id']);
      else add('portal.scoped_permissions', ['user_id', 'permission', 'scope_type', 'scope_id'], [userId, 'clubs', 'club', club], ['user_id', 'permission', 'scope_type', 'scope_id']);
    }
  }

  for (const subject of sourceSubjects) {
    const id = requireId(subject, 'subject');
    if (subject.teacherId && !userIds.has(String(subject.teacherId))) addBlocker('subject_teacher_unresolved');
    add('portal.subjects', ['id', 'teacher_id', 'name', 'discipline', 'attributes'], [id, userIds.has(String(subject.teacherId)) ? String(subject.teacherId) : null, asText(subject.name || subject.title), asNullableText(subject.discipline || subject.kind), json(splitExtra(subject, new Set(['id','teacherId','name','title','discipline','kind'])))]);
  }
  for (const row of sourceSchedule) {
    const id = requireId(row, 'schedule entry');
    const subjectId = String(row.subjectId || '');
    const groupCode = String(row.group || '');
    if (!subjectIds.has(subjectId)) addBlocker('schedule_subject_unresolved');
    if (!groupCode) addBlocker('schedule_group_missing');
    if (row.teacherId && !userIds.has(String(row.teacherId))) addBlocker('schedule_teacher_unresolved');
    const day = asInteger(row.day ?? row.weekday, 'schedule weekday', { required: true, min: 0, max: 6 });
    const startTime=timeOnly(row.start ?? row.startTime ?? row.startsAt, 'schedule start', true);
    const endTime=timeOnly(row.end ?? row.endTime ?? row.endsAt, 'schedule end', true);
    if (startTime>=endTime) addBlocker('schedule_time_range_invalid');
    add('portal.schedule_entries', ['id','subject_id','teacher_id','group_code','weekday','starts_at','ends_at','lesson_type','room','attributes'], [
      id, subjectId, userIds.has(String(row.teacherId)) ? String(row.teacherId) : null, groupCode, day,
      startTime,endTime,
      asText(row.type || row.lessonType), asText(row.room), json(splitExtra(row, new Set(['id','subjectId','teacherId','group','day','weekday','start','startTime','startsAt','end','endTime','endsAt','type','lessonType','room']))),
    ]);
  }
  for (const row of sourceGrades) {
    const id = requireId(row, 'portal grade');
    if (!userIds.has(String(row.studentId || ''))) addBlocker('grade_student_unresolved');
    if (!subjectIds.has(String(row.subjectId || ''))) addBlocker('grade_subject_unresolved');
    if (row.teacherId && !userIds.has(String(row.teacherId))) addBlocker('grade_teacher_unresolved');
    add('portal.grades', ['id','student_id','subject_id','teacher_id','score','recorded_on','attributes'], [
      id, String(row.studentId || ''), String(row.subjectId || ''), userIds.has(String(row.teacherId)) ? String(row.teacherId) : null,
      asNumber(row.score, 'portal grade score', { required: true, min: 0, max: 100 }), dateOnly(row.date || row.recordedOn, 'portal grade date'),
      json(splitExtra(row, new Set(['id','studentId','subjectId','teacherId','score','date','recordedOn']))),
    ]);
  }

  const filesById = new Map();
  const fileRows = sourceFiles;
  const uploads = listFiles(path.join(source, 'uploads'));
  const uploadNames = new Set(uploads);
  for (const file of fileRows) {
    const id = requireId(file, 'portal file');
    if (!/^[a-f0-9]{24}$/.test(id)) { addBlocker('portal_attachment_id_invalid'); continue; }
    if (file.owner && !userIds.has(String(file.owner))) addBlocker('portal_attachment_owner_unresolved');
    const target = path.join(source, 'uploads', id);
    const info = attachmentInfo(target, 'portal_attachment_blob');
    if (!info) continue;
    if (Number.isFinite(Number(file.size)) && Number(file.size) !== info.size) addBlocker('portal_attachment_size_mismatch');
    filesById.set(id, file);
    add('portal.attachments', ['id','owner_id','storage_scope','storage_key','filename','mime_type','size_bytes','sha256','created_at','attributes'], [
      id, userIds.has(String(file.owner)) ? String(file.owner) : null, 'portal', id, asText(file.name || id), asNullableText(file.mime), info.size, info.hash, timestamp(file.at, 'portal attachment date'), json(splitExtra(file, new Set(['id','owner','name','mime','size','at']))),
    ]);
  }
  if (uploads.some(name => !fileRows.some(file => String(file?.id) === name))) addBlocker('portal_untracked_upload_blob', uploads.length - fileRows.filter(file => uploadNames.has(String(file?.id))).length);

  const channelRows = new Map();
  const memberRows = new Map();
  function channel(channelId, attrs = {}) {
    const id = String(channelId || '');
    if (!id) { addBlocker('channel_id_missing'); return null; }
    let row = channelRows.get(id);
    if (row) return row;
    let kind = 'direct', subjectId = null, clubId = null;
    const subjectMatch = /^s:([^:]+)(?::.*)?$/.exec(id);
    const clubMatch = /^club:([^:]+):(feed|chat)$/.exec(id);
    if (subjectMatch) { kind = 'subject'; subjectId = subjectMatch[1]; if (!subjectIds.has(subjectId)) addBlocker('channel_subject_unresolved'); }
    else if (clubMatch) { clubId = clubMatch[1]; kind = clubMatch[2] === 'feed' ? 'club_feed' : 'club_chat'; if (!clubIds.has(clubId)) addBlocker('channel_club_unresolved'); }
    row = { id, kind, subjectId, clubId };
    channelRows.set(id, row);
    add('portal.channels', ['id','kind','subject_id','club_id','attributes'], [id, kind, subjectId, clubId, json(attrs)]);
    if (kind === 'direct') {
      const match = /^d:([^:]+):([^:]+)$/.exec(id);
      if (match) for (const userId of [match[1], match[2]]) if (userIds.has(userId)) addMember(id, userId);
    }
    return row;
  }
  function addMember(channelId, userId, joinedAt = null) {
    if (!userIds.has(String(userId))) return;
    const key = `${channelId}\0${userId}`;
    if (memberRows.has(key)) return;
    memberRows.set(key, true);
    add('portal.channel_members', ['channel_id','user_id','joined_at'], [channelId, String(userId), timestamp(joinedAt ?? Date.now(), 'channel membership date', true)], ['channel_id','user_id']);
  }
  for (const row of [...(chat.msgs || []), ...(chat.materials || []), ...(chat.tasks || [])]) channel(row.ch);
  for (const [userId, reads] of Object.entries(chat.reads || {})) for (const channelId of Object.keys(reads || {})) channel(channelId);
  for (const club of sourceClubs) { channel(`club:${club.id}:feed`); channel(`club:${club.id}:chat`); }
  for (const row of sourceSchedule) {
    const id = `s:${row.subjectId}`; channel(id);
    addMember(id, row.teacherId);
    for (const user of sourceUsers) if (user?.role === 'student' && String(user.group || '') === String(row.group || '')) addMember(id, user.id);
  }
  for (const subject of sourceSubjects) {
    const id=`s:${subject.id}`; channel(id); addMember(id,subject.teacherId);
    const groups=new Set(sourceSchedule.filter(row=>String(row.subjectId)===String(subject.id)).map(row=>String(row.group||'')));
    for (const group of groupsByTeacher.get(String(subject.teacherId))||[]) groups.add(group);
    for (const student of sourceUsers) if (student?.role==='student' && groups.has(String(student.group||''))) addMember(id,student.id);
  }
  for (const club of sourceClubs) for (const memberId of club.members || []) {
    addMember(`club:${club.id}:feed`, memberId, club.since?.[memberId]);
    addMember(`club:${club.id}:chat`, memberId, club.since?.[memberId]);
  }
  const messageFileLinks = [];
  const allMessageIds = new Set();
  const insertMessage = (row, channelId, senderId, idPrefix = 'msg') => {
    const id = String(row.id || `${idPrefix}_${digest(JSON.stringify(row)).slice(0, 24)}`);
    if (allMessageIds.has(id)) addBlocker('message_duplicate_id');
    allMessageIds.add(id);
    if (senderId && !userIds.has(String(senderId))) addBlocker('message_sender_unresolved');
    channel(channelId);
    add('portal.messages', ['id','channel_id','sender_id','body','sent_at','attributes'], [
      id, String(channelId), userIds.has(String(senderId)) ? String(senderId) : null, asText(row.text || row.body), timestamp(row.at || row.sentAt, 'message timestamp', true), json(splitExtra(row, new Set(['id','ch','from','text','body','at','sentAt']))),
    ]);
    if (row.file?.id) messageFileLinks.push({ messageId: id, fileId: String(row.file.id) });
    if (senderId) addMember(String(channelId), senderId);
  };
  for (const row of chat.msgs || []) insertMessage(row, row.ch, row.from);
  checkUniqueIds(chat.materials,'material_duplicate_id');
  checkUniqueIds(chat.tasks,'task_duplicate_id');

  for (const row of chat.materials || []) {
    const subjectId = String(row.ch || '').replace(/^s:/, '').split(':')[0];
    if (!subjectIds.has(subjectId)) addBlocker('material_subject_unresolved');
    if (row.teacherId && !userIds.has(String(row.teacherId))) addBlocker('material_teacher_unresolved');
    const id = requireId(row, 'material');
    channel(row.ch);
    add('portal.materials', ['id','subject_id','teacher_id','kind','title','body','published_at','attributes'], [
      id, subjectId, userIds.has(String(row.teacherId)) ? String(row.teacherId) : null, asText(row.kind || 'other'), asText(row.title), asText(row.text || row.body), timestamp(row.at, 'material timestamp', true), json(splitExtra(row, new Set(['id','ch','teacherId','kind','title','text','body','at']))),
    ]);
    addMember(String(row.ch), row.teacherId);
    if (row.file?.id) add('portal.material_attachments', ['material_id','attachment_id'], [id, String(row.file.id)], ['material_id','attachment_id']);
  }
  for (const row of chat.tasks || []) {
    const subjectId = String(row.ch || '').replace(/^s:/, '').split(':')[0];
    if (!subjectIds.has(subjectId)) addBlocker('task_subject_unresolved');
    if (row.teacherId && !userIds.has(String(row.teacherId))) addBlocker('task_teacher_unresolved');
    const id = requireId(row, 'course task');
    channel(row.ch);
    add('portal.course_tasks', ['id','subject_id','teacher_id','title','body','due_on','published_at','attributes'], [
      id, subjectId, userIds.has(String(row.teacherId)) ? String(row.teacherId) : null, asText(row.title), asText(row.text || row.body), dateOnly(row.due, 'course task due date', true), timestamp(row.at, 'course task timestamp', true), json(splitExtra(row, new Set(['id','ch','teacherId','title','text','body','due','at']))),
    ]);
    addMember(String(row.ch), row.teacherId);
    if (row.file?.id) add('portal.task_attachments', ['task_id','attachment_id'], [id, String(row.file.id)], ['task_id','attachment_id']);
  }
  for (const link of messageFileLinks) {
    if (!filesById.has(link.fileId)) addBlocker('message_attachment_metadata_missing');
    else add('portal.message_attachments', ['message_id','attachment_id'], [link.messageId, link.fileId], ['message_id','attachment_id']);
  }
  for (const [userId, reads] of Object.entries(chat.reads || {})) {
    if (!userIds.has(userId)) { addBlocker('message_read_user_unresolved'); continue; }
    for (const [channelId, readAt] of Object.entries(reads || {})) add('portal.message_reads', ['channel_id','user_id','read_at'], [String(channelId), userId, timestamp(readAt, 'message read timestamp', true)], ['channel_id','user_id']);
  }
  for (const [userId, reads] of Object.entries(portal?.clubReads || {})) {
    if (!userIds.has(userId)) { addBlocker('club_read_user_unresolved'); continue; }
    for (const [key, readAt] of Object.entries(reads || {})) {
      const match=/^(ch|chat):(.+)$/.exec(key);
      if (!match || !clubIds.has(match[2])) { addNotice('club_read_receipt_unmapped'); continue; }
      const channelId=`club:${match[2]}:${match[1]==='ch'?'feed':'chat'}`;
      channel(channelId);
      add('portal.message_reads',['channel_id','user_id','read_at'],[channelId,userId,timestamp(readAt,'club read timestamp',true)],['channel_id','user_id']);
    }
  }

  for (const club of sourceClubs) {
    const clubId = requireId(club, 'club');
    add('portal.clubs', ['id','name','description','weekly_schedule','attributes'], [clubId, asText(club.name), asText(club.desc || club.description), json(club.weekly || {}), json(splitExtra(club, new Set(['id','name','desc','description','weekly','members','since','requests','events','posts','chat'])))]);
    const membership = new Map();
    for (const userId of club.members || []) membership.set(String(userId), { status: 'member', joinedAt: club.since?.[userId] });
    for (const [userId, requestedAt] of Object.entries(club.requests || {})) if (!membership.has(userId)) membership.set(userId, { status: 'requested', requestedAt });
    for (const [userId, state] of membership) {
      if (!userIds.has(userId)) { addBlocker('club_member_unresolved'); continue; }
      add('portal.club_memberships', ['club_id','user_id','status','joined_at','requested_at'], [clubId,userId,state.status,timestamp(state.joinedAt,'club join timestamp'),timestamp(state.requestedAt,'club request timestamp')], ['club_id','user_id']);
    }
    for (const event of club.events || []) {
      const eventId = requireId(event, 'club event');
      if (event.by && !userIds.has(String(event.by))) addBlocker('club_event_author_unresolved');
      const people=arrayAt(event,'people','club_event_people_invalid'), absentList=arrayAt(event,'absent','club_event_absent_invalid');
      add('portal.club_events', ['id','club_id','title','description','event_date','starts_at','ends_at','place','capacity','hours','created_by','attributes'], [
        eventId, clubId, asText(event.title), asText(event.text || event.description), dateOnly(event.date, 'club event date', true), timeOnly(event.time, 'club event start'), timeOnly(event.endTime, 'club event end'), asText(event.place), asInteger(event.limit, 'club event capacity', { min: 0 }), asNumber(event.hours, 'club event hours', { min: 0 }), userIds.has(String(event.by)) ? String(event.by) : null,
        json(splitExtra(event, new Set(['id','title','text','description','date','time','endTime','place','limit','hours','by','people','absent']))),
      ]);
      const absent = new Set(absentList);
      for (const userId of people) {
        if (!userIds.has(String(userId))) { addBlocker('club_attendance_user_unresolved'); continue; }
        add('portal.club_attendance', ['event_id','user_id','status','recorded_at'], [eventId,String(userId),absent.has(userId) ? 'absent' : (dateOnly(event.date,'club event date') < new Date().toISOString().slice(0,10) ? 'attended' : 'registered'), null], ['event_id','user_id']);
      }
      for (const userId of absent) if (!people.includes(userId)) addBlocker('club_absence_without_attendance');
    }
    for (const post of club.posts || []) {
      const postId = requireId(post, 'club post');
      add('portal.club_posts', ['id','club_id','author_id','body','posted_at','attributes'], [postId,clubId,userIds.has(String(post.by)) ? String(post.by) : null,asText(post.text || post.body),timestamp(post.at,'club post timestamp',true),json(splitExtra(post,new Set(['id','by','text','body','at'])))]);
      if (post.file?.id) {
        if (!filesById.has(String(post.file.id))) addBlocker('club_post_attachment_metadata_missing');
        else add('portal.club_post_attachments',['post_id','attachment_id'],[postId,String(post.file.id)],['post_id','attachment_id']);
      }
    }
    for (const message of club.chat || []) insertMessage(message, `club:${clubId}:chat`, message.from, 'clubmsg');
  }

  const notificationIds=new Set();
  for (const user of sourceUsers) for (const [index, item] of (Array.isArray(user.inbox) ? user.inbox : []).entries()) {
    const id = String(item?.id || `inbox_${digest(`${user.id}:${index}`).slice(0,24)}`);
    if (notificationIds.has(id)) addBlocker('notification_duplicate_id');
    notificationIds.add(id);
    const at = timestamp(item?.at, 'notification timestamp', true);
    add('portal.notifications', ['id','user_id','kind','created_at','read_at','payload'], [id,String(user.id),asText(item?.type || 'legacy'),at,item?.read ? at : null,json(item || {})]);
  }
  for (const item of sourceHelp) {
    const id = requireId(item, 'help request');
    const status = ['new','work','done','rejected'].includes(item.status) ? item.status : (addBlocker('help_status_invalid'), 'new');
    if (item.by && !userIds.has(String(item.by))) addBlocker('help_author_unresolved');
    if (item.replyBy && !userIds.has(String(item.replyBy))) addBlocker('help_replier_unresolved');
    add('portal.help_requests', ['id','author_id','category','body','status','created_at','reply','replied_at','replied_by','attributes'], [id,userIds.has(String(item.by)) ? String(item.by) : null,asText(item.category),asText(item.text),status,timestamp(item.at,'help request timestamp',true),asText(item.reply),timestamp(item.replyAt,'help reply timestamp'),userIds.has(String(item.replyBy)) ? String(item.replyBy) : null,json(splitExtra(item,new Set(['id','by','category','text','status','at','reply','replyAt','replyBy'])))]);
  }
  for (const item of dormRequests) {
    const id = requireId(item, 'dorm request');
    const status = ['new','work','done','rejected'].includes(item.status) ? item.status : (addBlocker('dorm_status_invalid'), 'new');
    if (item.by && !userIds.has(String(item.by))) addBlocker('dorm_request_author_unresolved');
    add('portal.dorm_requests',['id','author_id','kind','category','room','body','status','is_anonymous','created_at','updated_at','reply','attributes'],[id,userIds.has(String(item.by)) ? String(item.by) : null,asText(item.kind),asText(item.category),asText(item.room),asText(item.text),status,!!item.anon,timestamp(item.at,'dorm request timestamp',true),timestamp(item.updated,'dorm request update'),asText(item.reply),json(splitExtra(item,new Set(['id','by','kind','category','room','text','status','anon','at','updated','reply'])))]);
  }
  for (const item of dormNews) {
    const id = requireId(item, 'dorm news');
    if (item.by && !userIds.has(String(item.by))) addBlocker('dorm_news_author_unresolved');
    add('portal.dorm_news',['id','tag','title','body','author','author_id','published_at','attributes'],[id,asText(item.tag || 'info'),asText(item.title),asText(item.text),asText(item.author),userIds.has(String(item.by)) ? String(item.by) : null,timestamp(item.at,'dorm news timestamp',true),json(splitExtra(item,new Set(['id','tag','title','text','author','by','at'])))]);
  }
  for (const poll of sourcePolls) {
    const pollId = requireId(poll, 'poll');
    if (poll.createdBy && !userIds.has(String(poll.createdBy))) addBlocker('poll_creator_unresolved');
    const opts=arrayAt(poll,'opts','poll_options_invalid',true), pollCounts=arrayAt(poll,'counts','poll_counts_invalid',true), voters=objectAt(poll,'voters','poll_voters_invalid');
    if (opts.length!==pollCounts.length) addBlocker('poll_option_count_mismatch');
    if (!poll.salt && Object.keys(voters).length) addBlocker('poll_salt_missing');
    const recordedVotes=pollCounts.reduce((sum,value)=>sum+(Number.isFinite(Number(value))?Number(value):0),0);
    const voterHashes=Object.entries(voters).filter(([,voted])=>!!voted).length;
    if (recordedVotes!==voterHashes) addBlocker('poll_vote_totals_mismatch');
    add('portal.polls',['id','question','audience','group_codes','salt','ends_at','closed_at','created_by','created_at','attributes'],[pollId,asText(poll.q),poll.audience === 'students' || (poll.groups || []).length ? 'students' : 'all',textArray(poll.groups),asText(poll.salt),timestamp(poll.endsAt,'poll end timestamp',true),timestamp(poll.closedAt,'poll close timestamp'),userIds.has(String(poll.createdBy)) ? String(poll.createdBy) : null,timestamp(poll.createdAt,'poll creation timestamp',true),json(splitExtra(poll,new Set(['id','q','audience','groups','salt','endsAt','closedAt','createdBy','createdAt','opts','counts','voters'])))]);
    for (const [index, option] of opts.entries()) add('portal.poll_options',['poll_id','option_index','label','vote_count'],[pollId,index,asText(typeof option === 'string' ? option : option?.label || option?.text),asInteger(pollCounts[index] || 0,'poll vote count',{min:0})],['poll_id','option_index']);
    for (const [voterHash, voted] of Object.entries(voters)) {
      if (!/^[a-f0-9]{64}$/i.test(voterHash)) { addBlocker('poll_voter_hash_invalid'); continue; }
      if (voted) add('portal.poll_votes',['poll_id','voter_hash'],[pollId,String(voterHash)],['poll_id','voter_hash']);
    }
  }

  for (const [tokenHash, userId] of Object.entries(portal?.sessions || {})) {
    const meta = portal?.sessMeta?.[tokenHash] || {};
    if (!userIds.has(String(userId)) || !/^(?:sha256:)?[a-f0-9]{64}$/i.test(tokenHash) || !meta.grant) { addNotice('portal_session_dropped'); continue; }
    const hash = tokenHash.replace(/^sha256:/, '').toLowerCase();
    const created = timestamp(meta.created || meta.lastSeen, 'portal session created', true);
    const lastSeen = timestamp(meta.lastSeen || meta.created, 'portal session lastSeen', true);
    add('portal.sessions',['token_hash','session_id','user_id','grant_hash','created_at','last_seen_at','user_agent','ip_address','attributes'],[hash,asText(meta.sid || hash.slice(0,12)),String(userId),asText(meta.grant),created,lastSeen,asText(meta.ua),net.isIP(String(meta.ip || '')) ? String(meta.ip) : null,json(splitExtra(meta,new Set(['sid','uid','grant','created','lastSeen','ua','ip'])))]);
  }
  if (portal) {
    add('portal.sync_state',['state_key','revision'],['main',0],['state_key']);
    const mappedRoot=new Set(['users','subjects','schedule','grades','files','chat','clubs','polls','help','dorm','sessions','sessMeta','clubReads']);
    for (const [key,value] of Object.entries(portal)) if (!mappedRoot.has(key)) add('portal.legacy_state',['source_key','value'],[`portal.${key}`,json(value)],['source_key']);
    for (const [key,value] of Object.entries(chat)) if (!['msgs','materials','tasks','reads'].includes(key)) add('portal.legacy_state',['source_key','value'],[`portal.chat.${key}`,json(value)],['source_key']);
    for (const [key,value] of Object.entries(dorm)) if (!['requests','news'].includes(key)) add('portal.legacy_state',['source_key','value'],[`portal.dorm.${key}`,json(value)],['source_key']);
    if (portal.clubReads) add('portal.legacy_state',['source_key','value'],['portal.clubReads',json(portal.clubReads)],['source_key']);
  }

  // Audit JSONL and outstanding provisioning jobs are operational state, not business records.
  const auditDir = path.join(source, 'audit');
  if (fs.existsSync(auditDir)) for (const name of fs.readdirSync(auditDir).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))) {
    let lines;
    try { lines = fs.readFileSync(path.join(auditDir, name),'utf8').split(/\r?\n/).filter(Boolean); }
    catch { addBlocker('audit_file_unreadable'); continue; }
    for (const line of lines) try {
      const entry = JSON.parse(line);
      add('portal.audit_log',['source_key','occurred_at','event_type','actor_id','subject_id','details'],[digest(`${name}\n${line}`),timestamp(entry.at,'audit timestamp',true),asText(entry.event),asNullableText(entry.actor),asNullableText(entry.target),json({ source: name })],['source_key']);
    } catch { addBlocker('audit_line_invalid'); }
  }
  const provisioningFiles = ['portal-provision','exam-provision'].reduce((sum, name) => sum + listFiles(path.join(source,name)).length,0);
  if (provisioningFiles) addBlocker('pending_provision_jobs', provisioningFiles);

  const examDb = examSnapshot?.db && typeof examSnapshot.db==='object' && !Array.isArray(examSnapshot.db) ? examSnapshot.db : {};
  if (examSnapshot && examDb !== examSnapshot.db) addBlocker('exam_store_shape_invalid');
  if (examSnapshot) add('exam_sync.sync_state',['state_key','revision'],['main',asInteger(examSnapshot.rev ?? 0,'exam revision',{min:0})],['state_key']);
  const exam = Object.fromEntries(['users','tests','rooms','attempts','writings','queue','grades','timers'].map(name => {
    if (!examSnapshot) return [name,[]];
    if (name==='timers' && examDb[name]===undefined) return [name,[]];
    return [name,mapEntries(examDb[name],`exam_${name}`)];
  }));
  for (const name of Object.keys(exam)) checkUniqueIds(exam[name].map(entry=>({id:entry.row.id||entry.key})),`exam_${name}_duplicate_id`);
  const examUserIds = new Set(exam.users.map(entry => String(entry.row.id || entry.key)));
  const examTestIds = new Set(exam.tests.map(entry => String(entry.row.id || entry.key)));
  const examRoomIds = new Set(exam.rooms.map(entry => String(entry.row.id || entry.key)));
  for (const { row, key } of exam.users) {
    const id = String(row.id || key);
    if (!['student','teacher'].includes(row.role)) { addBlocker('exam_user_role_invalid'); continue; }
    if (typeof row.password==='string' && row.password) addBlocker('exam_plaintext_password_present');
    const portalUserId=String(row.portalUserId || (userIds.has(id)?id:''));
    add('exam_sync.users',['id','portal_user_id','login','name','role','password_hash','password_salt','password_algorithm','profile'],[id,userIds.has(portalUserId)?portalUserId:null,asText(row.login),asText(row.name),row.role,asNullableText(row.passHash || row.passwordHash),asNullableText(row.salt),asNullableText(row.passAlgo),json(splitExtra(row,new Set(['id','login','name','role','password','passHash','passwordHash','salt','passAlgo'])))]);
  }
  for (const { row, key } of exam.tests) {
    const id=String(row.id || key), owner=userIds.size && examUserIds.has(String(row.ownerId)) ? String(row.ownerId) : null;
    add('exam_sync.tests',['id','owner_id','title','kind','definition','updated_at'],[id,owner,asText(row.title),asNullableText(row.kind),json(row),timestamp(row.updatedAt,'exam test update')]);
  }
  for (const { row, key } of exam.rooms) {
    const id=String(row.id || key);
    const roomStart=timestamp(row.startAt ?? row.startsAt,'exam room start'), roomEnd=timestamp(row.endAt ?? row.endsAt,'exam room end');
    if (roomStart && roomEnd && roomStart>=roomEnd) addBlocker('exam_room_time_range_invalid');
    add('exam_sync.rooms',['id','owner_id','title','starts_at','ends_at','room_data'],[id,examUserIds.has(String(row.ownerId))?String(row.ownerId):null,asText(row.title),roomStart,roomEnd,json(row)]);
  }
  for (const { row, key } of exam.attempts) {
    const id=String(row.id || key);
    if (!examUserIds.has(String(row.userId))) addBlocker('exam_attempt_user_unresolved');
    if (!examRoomIds.has(String(row.roomId))) addBlocker('exam_attempt_room_unresolved');
    if (!examTestIds.has(String(row.testId))) addBlocker('exam_attempt_test_unresolved');
    add('exam_sync.attempts',['id','user_id','room_id','test_id','started_at','finished_at','score','max_score','percentage','details','attributes'],[id,String(row.userId),String(row.roomId),String(row.testId),timestamp(row.startedAt,'exam attempt start'),timestamp(row.finishedAt,'exam attempt finish'),asNumber(row.score,'exam attempt score'),asNumber(row.maxScore ?? row.max,'exam attempt max score'),asNumber(row.percentage ?? row.percent,'exam attempt percent',{min:0,max:100}),json(row.details || []),json(splitExtra(row,new Set(['id','userId','roomId','testId','startedAt','finishedAt','score','max','maxScore','percent','percentage','details'])))]);
  }
  for (const { row, key } of exam.writings) {
    const id=String(row.id || key);
    if (!examUserIds.has(String(row.userId))) addBlocker('exam_writing_user_unresolved');
    if (!examRoomIds.has(String(row.roomId))) addBlocker('exam_writing_room_unresolved');
    add('exam_sync.writings',['id','user_id','room_id','body','word_count','submitted_at','attributes'],[id,String(row.userId),String(row.roomId),asText(row.text || row.body),asInteger(row.wordCount ?? row.words ?? 0,'exam writing word count',{min:0}),timestamp(row.submittedAt,'exam writing submission'),json(splitExtra(row,new Set(['id','userId','roomId','text','body','wordCount','words','submittedAt'])))]);
  }
  for (const { row, key } of exam.queue) {
    const id=String(row.id || key), status=['waiting','called','live','done'].includes(row.status)?row.status:(addBlocker('exam_queue_status_invalid'),'waiting');
    if (!examUserIds.has(String(row.userId))) addBlocker('exam_queue_user_unresolved');
    if (!examRoomIds.has(String(row.roomId))) addBlocker('exam_queue_room_unresolved');
    add('exam_sync.speaking_queue',['id','user_id','room_id','status','added_at','attributes'],[id,String(row.userId),String(row.roomId),status,timestamp(row.addedAt,'exam queue timestamp',true),json(splitExtra(row,new Set(['id','userId','roomId','status','addedAt'])))]);
  }
  for (const { row } of exam.grades) {
    const part=['test','writing','speaking','reading','listening'].includes(row.part)?row.part:'test';
    if (!['test','writing','speaking','reading','listening'].includes(row.part)) addBlocker('exam_grade_part_invalid');
    if (!examUserIds.has(String(row.userId))) addBlocker('exam_grade_user_unresolved');
    if (!examRoomIds.has(String(row.roomId))) addBlocker('exam_grade_room_unresolved');
    add('exam_sync.grades',['room_id','user_id','part','score','max_score','comment','graded_at','graded_by','attributes'],[String(row.roomId),String(row.userId),part,asNumber(row.score,'exam grade score',{required:true,min:0}),asNumber(row.maxScore ?? row.max,'exam grade max score',{required:true,min:0}),asText(row.comment),timestamp(row.gradedAt,'exam grade timestamp'),asNullableText(row.gradedBy || row.by),json(splitExtra(row,new Set(['roomId','userId','part','score','max','maxScore','comment','gradedAt','by','gradedBy'])) )],['room_id','user_id','part']);
  }
  for (const { row, key } of exam.timers) {
    const id=String(row.id || key), part=['test','writing'].includes(row.part)?row.part:'test';
    if (!examUserIds.has(String(row.userId))) addBlocker('exam_timer_user_unresolved');
    if (!examRoomIds.has(String(row.roomId))) addBlocker('exam_timer_room_unresolved');
    add('exam_sync.timers',['id','user_id','room_id','part','test_id','started_at','time_limit_minutes','paused_milliseconds','away_at','frozen','attributes'],[id,String(row.userId),String(row.roomId),part,asNullableText(row.testId),timestamp(row.startedAt,'exam timer start',true),asInteger(row.limit ?? row.timeLimitMinutes ?? 0,'exam timer limit',{min:0}),asInteger(row.pauseMs ?? row.pausedMilliseconds ?? 0,'exam timer paused time',{min:0}),timestamp(row.awayAt,'exam timer away'),!!row.frozen,json(splitExtra(row,new Set(['id','userId','roomId','part','testId','startedAt','limit','timeLimitMinutes','pauseMs','pausedMilliseconds','awayAt','frozen'])))]);
  }
  const examSessionsPath = path.join(source,'exam-sessions.json');
  if (fs.existsSync(examSessionsPath)) {
    let sessions;
    try { sessions=JSON.parse(fs.readFileSync(examSessionsPath,'utf8')); } catch { addBlocker('exam_sessions_unreadable'); sessions={}; }
    for (const [tokenHash, session] of Object.entries(sessions || {})) {
      if (!/^[a-f0-9]{64}$/.test(tokenHash) || !examUserIds.has(String(session?.uid)) || !Number.isFinite(session?.expires)) { addNotice('exam_session_dropped'); continue; }
      add('exam_sync.sessions',['token_hash','user_id','password_fingerprint','portal_session_hash','expires_at','attributes'],[tokenHash,String(session.uid),asText(session.hash),session.portalSession?asText(session.portalSession):null,timestamp(session.expires,'exam session expiry',true),json({ gradingUntil: session.gradingUntil || 0 })]);
    }
  }
  const mediaRefs = new Map();
  const refRegex=/^ku-media:v1:([a-f0-9]{64}):([A-Za-z0-9_-]+)$/;
  const visitMedia=node=>{
    if(typeof node==='string') { const match=refRegex.exec(node); if(match) mediaRefs.set(match[1],match[2]); }
    else if(Array.isArray(node)) node.forEach(visitMedia);
    else if(node&&typeof node==='object') Object.values(node).forEach(visitMedia);
  };
  visitMedia(examDb);
  for (const [hash,mime64] of mediaRefs) {
    let mime;
    try { mime=Buffer.from(mime64,'base64url').toString('utf8'); } catch { addBlocker('exam_media_reference_invalid'); continue; }
    const bytesPath=path.join(source,'exam-media',hash);
    const info=attachmentInfo(bytesPath,'exam_media_blob');
    if (!info) continue;
    const expected=crypto.createHash('sha256').update(mime).update('\0').update(fs.readFileSync(bytesPath)).digest('hex');
    if (expected!==hash) addBlocker('exam_media_hash_mismatch');
    add('exam_sync.media_blobs',['sha256','storage_key','mime_type','size_bytes','attributes'],[hash,hash,mime,info.size,json({source:'exam-media'})]);
  }
  const examMediaFiles=listFiles(path.join(source,'exam-media')).filter(name=>/^[a-f0-9]{64}$/.test(name));
  const unreferencedMedia=examMediaFiles.filter(name=>!mediaRefs.has(name));
  if (unreferencedMedia.length) addBlocker('exam_unreferenced_media_blob',unreferencedMedia.length);

  if (resultDb) {
    const resultUsers=arrayAt(resultDb,'users','results_users_invalid',true), tests=arrayAt(resultDb,'tests','results_tests_invalid',true), components=arrayAt(resultDb,'components','results_components_invalid',true), results=arrayAt(resultDb,'results','results_rows_invalid',true), scores=arrayAt(resultDb,'scores','results_scores_invalid',true);
    for (const [rows,code] of [[resultUsers,'results_user_duplicate_id'],[tests,'results_test_duplicate_id'],[components,'results_component_duplicate_id'],[results,'results_row_duplicate_id']]) checkUniqueIds(rows,code);
    const resultUserIds=new Set(resultUsers.map(row=>String(row?.id||''))), resultTestIds=new Set(tests.map(row=>String(row?.id||''))), componentIds=new Set(components.map(row=>String(row?.id||''))), resultIds=new Set(results.map(row=>String(row?.id||'')));
    for (const row of resultUsers) {
      const id=requireId(row,'results user');
      const portalUserId=String(row.portalUserId || (userIds.has(id)?id:''));
      if (portalUserId && !userIds.has(portalUserId)) addBlocker('results_portal_user_unresolved');
      add('results.users',['id','portal_user_id','username','role','direction','cohort_year','group_code','student_number','attributes'],[id,userIds.has(portalUserId)?portalUserId:null,asText(row.username),asText(row.role),asNullableText(row.direction),asInteger(row.year ?? row.cohort_year,'results user cohort year'),asNullableText(row.group),asNullableText(row.number),json(splitExtra(row,new Set(['id','username','role','direction','year','cohort_year','group','number','portal','portalUserId'])))]);
    }
    for (const row of tests) { const id=requireId(row,'results test'); add('results.tests',['id','title','owner_id','attributes'],[id,asText(row.title),asNullableText(row.ownerId),json(splitExtra(row,new Set(['id','title','ownerId'])))]); }
    for (const row of components) {
      const id=requireId(row,'results component');
      if (!resultTestIds.has(String(row.testId))) addBlocker('results_component_test_unresolved');
      let documentKey=null;
      if (row.docxFilename) {
        const info=/^[A-Za-z0-9_-]{1,100}$/.test(id) ? attachmentInfo(path.join(source,'results-files',`${id}.docx`),'results_component_document') : (addBlocker('results_component_id_invalid'),null);
        if (info) {
          documentKey=`results-files/${id}.docx`;
          add('portal.attachments',['id','owner_id','storage_scope','storage_key','filename','mime_type','size_bytes','sha256','created_at','attributes'],[`results_${id}`,null,'results',documentKey,asText(row.docxFilename),'application/vnd.openxmlformats-officedocument.wordprocessingml.document',info.size,info.hash,null,json({componentId:id})]);
        }
      }
      add('results.components',['id','test_id','skill','max_points','document_key','attributes'],[id,String(row.testId),asText(row.skill),asInteger(row.maxPoints,'results component maxPoints',{required:true,min:1}),documentKey,json(splitExtra(row,new Set(['id','testId','skill','maxPoints','docxFilename'])))]);
    }
    for (const row of results) {
      const id=requireId(row,'academic result');
      if (!resultUserIds.has(String(row.userId))) addBlocker('results_row_user_unresolved');
      if (!resultTestIds.has(String(row.testId))) addBlocker('results_row_test_unresolved');
      add('results.results',['id','user_id','test_id','total_score','attributes'],[id,String(row.userId),String(row.testId),asNumber(row.totalScore ?? 0,'academic result total',{min:0}),json(splitExtra(row,new Set(['id','userId','testId','totalScore'])))]);
    }
    for (const row of scores) {
      if (!resultIds.has(String(row.resultId))) addBlocker('results_score_result_unresolved');
      if (!componentIds.has(String(row.componentId))) addBlocker('results_score_component_unresolved');
      add('results.scores',['result_id','component_id','points'],[String(row.resultId),String(row.componentId),asNumber(row.points,'result component points',{required:true,min:0})],['result_id','component_id']);
    }
    const resultFiles=listFiles(path.join(source,'results-files'));
    const referencedResultFiles=new Set(components.filter(row=>row?.docxFilename&&/^[A-Za-z0-9_-]{1,100}$/.test(String(row.id||''))).map(row=>`${row.id}.docx`));
    const unreferencedResults=resultFiles.filter(name=>!referencedResultFiles.has(name));
    if (unreferencedResults.length) addBlocker('results_unreferenced_document_blob',unreferencedResults.length);
  }

  const counts = Object.fromEntries([...records].map(([table, entries]) => [table, entries.length]));
  const plan = sqlForPlan();
  if (apply) {
    const dsn=process.env.KU_PG_MIGRATION_URL || '';
    if (!dsn) fail('Set KU_PG_MIGRATION_URL to a non-production PostgreSQL database');
    const database=psql('SELECT current_database();',dsn);
    if (!/(?:_staging|_test)$/i.test(database)) fail(`Refusing database "${database}": its name must end in _staging or _test`);
    if (process.env.KU_PG_ALLOW_JSON_IMPORT !== '1') fail('Set KU_PG_ALLOW_JSON_IMPORT=1 to explicitly import JSON data');
    if (blockers.length) fail(`Import blocked by ${blockers.reduce((n,x)=>n+x.count,0)} source issue(s); run the dry-run and resolve them first`);
    const requiredVersion = examSnapshot ? '002' : '001';
    const migrated=psql(`SELECT EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version = '${requiredVersion}');`,dsn)==='t';
    if (!migrated) fail('Apply db/migrations first');
    psql(`BEGIN;\n${plan}\nCOMMIT;`,dsn);
    process.stdout.write(JSON.stringify({mode:'imported',database,counts,notices:compactIssues(notices),transaction:'committed',fileBytesCopied:0},null,2)+'\n');
  } else {
    process.stdout.write(JSON.stringify({mode:'dry-run',source:'provided-data-directory',counts,blockers:compactIssues(blockers),notices:compactIssues(notices),files:{metadataRows:counts['portal.attachments']||0,bytesCopied:0},writes:{database:0,files:0}},null,2)+'\n');
    if (blockers.length) process.exitCode=2;
  }
} catch (error) {
  process.stderr.write(`[postgres-json-import] ${error.message}\n`);
  process.exitCode=1;
}
