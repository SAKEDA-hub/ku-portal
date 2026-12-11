'use strict';

// The portal cache is reconstructed from normalized rows. Writes are row-level
// inserts/updates/deletes committed as one transaction; no JSON document is
// persisted as the application database.
const { Pool } = require('pg');
const { HttpError } = require('./http');
const crypto = require('node:crypto');
const { isAllowedPostgresDatabase, postgresTargetDescription } = require('./postgres-target');

const json = value => JSON.stringify(value == null ? {} : value);
const extras = (row, known) => Object.fromEntries(Object.entries(row || {}).filter(([key]) => !known.has(key)));
const millis = value => value == null ? null : new Date(value).getTime();
const date = value => value == null || value === '' ? null : new Date(value);
const dateOnly = value => value == null ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
const timeOnly = value => value == null ? null : value instanceof Date ? value.toISOString().slice(11, 16) : String(value).slice(0, 5);
const idOf = value => String(value || '');
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');

const TABLES = {
  groups: { table: 'portal.groups', pk: ['code'] }, users: { table: 'portal.users', pk: ['id'] },
  access: { table: 'portal.access_grants', pk: ['user_id'] }, teacherGroups: { table: 'portal.teacher_group_assignments', pk: ['teacher_id','group_code'] },
  permissions: { table: 'portal.scoped_permissions', pk: ['user_id','permission','scope_type','scope_id'] },
  sessions: { table: 'portal.sessions', pk: ['token_hash'] }, subjects: { table: 'portal.subjects', pk: ['id'] },
  schedule: { table: 'portal.schedule_entries', pk: ['id'] }, grades: { table: 'portal.grades', pk: ['id'] },
  attachments: { table: 'portal.attachments', pk: ['id'] }, channels: { table: 'portal.channels', pk: ['id'] },
  members: { table: 'portal.channel_members', pk: ['channel_id','user_id'] }, messages: { table: 'portal.messages', pk: ['id'] },
  messageAttachments: { table: 'portal.message_attachments', pk: ['message_id','attachment_id'] },
  reads: { table: 'portal.message_reads', pk: ['channel_id','user_id'] }, materials: { table: 'portal.materials', pk: ['id'] },
  materialAttachments: { table: 'portal.material_attachments', pk: ['material_id','attachment_id'] },
  tasks: { table: 'portal.course_tasks', pk: ['id'] }, taskAttachments: { table: 'portal.task_attachments', pk: ['task_id','attachment_id'] },
  clubs: { table: 'portal.clubs', pk: ['id'] }, memberships: { table: 'portal.club_memberships', pk: ['club_id','user_id'] },
  events: { table: 'portal.club_events', pk: ['id'] }, attendance: { table: 'portal.club_attendance', pk: ['event_id','user_id'] },
  posts: { table: 'portal.club_posts', pk: ['id'] }, postAttachments: { table: 'portal.club_post_attachments', pk: ['post_id','attachment_id'] },
  notifications: { table: 'portal.notifications', pk: ['id'] }, help: { table: 'portal.help_requests', pk: ['id'] },
  dormRequests: { table: 'portal.dorm_requests', pk: ['id'] }, dormNews: { table: 'portal.dorm_news', pk: ['id'] },
  polls: { table: 'portal.polls', pk: ['id'] }, options: { table: 'portal.poll_options', pk: ['poll_id','option_index'] },
  votes: { table: 'portal.poll_votes', pk: ['poll_id','voter_hash'] }, legacy: { table: 'portal.legacy_state', pk: ['source_key'] },
};
const UPSERT_ORDER = ['groups','users','access','teacherGroups','permissions','subjects','schedule','grades','attachments','clubs','memberships','events','posts','postAttachments','channels','members','messages','messageAttachments','reads','materials','materialAttachments','tasks','taskAttachments','notifications','help','dormRequests','dormNews','polls','options','votes','sessions','legacy'];
const DELETE_ORDER = [...UPSERT_ORDER].reverse();

function createPortalPostgres() {
  if (process.env.DEMO === '1') throw new Error('PostgreSQL portal storage is disabled in demo mode');
  if (process.env.KU_PG_ALLOW_RUNTIME !== '1') throw new Error('Set KU_PG_ALLOW_RUNTIME=1 to enable PostgreSQL runtime storage');
  const connectionString = String(process.env.KU_PG_RUNTIME_URL || '').trim();
  if (!connectionString) throw new Error('KU_PG_RUNTIME_URL is required for PostgreSQL portal storage');
  const poolMax = Number.parseInt(process.env.KU_PG_POOL_MAX || '5', 10);
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 50) throw new Error('KU_PG_POOL_MAX must be between 1 and 50');
  const pool = new Pool({ connectionString, max: poolMax, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  pool.on('error', () => console.error('[portal] PostgreSQL connection error'));
  let revision = 0;
  let lastRows = null;

  async function checkDatabase(client) {
    const { rows } = await client.query(`SELECT current_database() AS name,
      EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version = '006') AS migrated`);
    if (!isAllowedPostgresDatabase(rows[0]?.name)) throw new Error(`PostgreSQL portal runtime requires ${postgresTargetDescription()}`);
      if (!rows[0]?.migrated) throw new Error('Apply PostgreSQL migrations through 006 before enabling portal runtime');
  }

  async function load() {
    const client = await pool.connect();
    try {
      await checkDatabase(client);
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const names = [
        'groups','users','access_grants','teacher_group_assignments','scoped_permissions','sessions','subjects','schedule_entries','grades','attachments','channels','channel_members','messages','message_attachments','message_reads','materials','material_attachments','course_tasks','task_attachments','clubs','club_memberships','club_events','club_attendance','club_posts','club_post_attachments','notifications','help_requests','dorm_requests','dorm_news','polls','poll_options','poll_votes','legacy_state','sync_state',
      ];
      const data = {};
      for (const name of names) data[name] = (await client.query(`SELECT * FROM portal.${name}${name === 'sync_state' ? " WHERE state_key='main'" : ''}`)).rows;
      revision = Number(data.sync_state[0]?.revision || 0);
      const db = decode(data);
      lastRows = encode(db, accessFrom(data));
      const memberRows = new Map(data.channel_members.map(row => [`${row.channel_id}\0${row.user_id}`,row]));
      for (const [key, row] of lastRows.members) {
        const old = memberRows.get(key);
        if (old) row.values[2] = old.joined_at;
      }
      for (const row of data.attachments.filter(item => item.storage_scope !== 'portal')) {
        const columns=['id','owner_id','storage_scope','storage_key','filename','mime_type','size_bytes','sha256','created_at','attributes'];
        const values=columns.map(column=>row[column]);
        lastRows.attachments.set(row.id,{columns,values,pkValues:[row.id]});
      }
      await client.query('COMMIT');
      return { db, access: accessFrom(data), revision };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally { client.release(); }
  }

  function decode(data) {
    const by = (table, key) => new Map(data[table].map(row => [key(row), row]));
    const users = by('users', row => row.id);
    const grants = by('access_grants', row => row.user_id);
    const teacherGroups = new Map();
    for (const row of data.teacher_group_assignments) {
      const list = teacherGroups.get(row.teacher_id) || []; list.push(row.group_code); teacherGroups.set(row.teacher_id, list);
    }
    const permissions = new Map();
    for (const row of data.scoped_permissions) {
      const p = permissions.get(row.user_id) || { clubs: [], admin: false, dorm: false, results: false, groupAdminGroups: [] };
      if (row.permission === 'clubs') { if (row.scope_type === 'global') p.clubs = ['*']; else if (!p.clubs.includes('*')) p.clubs.push(row.scope_id); }
      else if (row.permission === 'admin' && row.scope_type === 'group') p.groupAdminGroups.push(row.scope_id);
      else if (row.scope_type === 'global') p[row.permission] = true;
      permissions.set(row.user_id, p);
    }
    const fileRow = row => ({ ...row.attributes, id: row.id, name: row.filename, size: Number(row.size_bytes), owner: row.owner_id || '', at: millis(row.created_at), sha256: row.sha256 || null, ...(row.mime_type ? { mime: row.mime_type } : {}) });
    const files = data.attachments.filter(row => row.storage_scope === 'portal').map(fileRow);
    const fileById = new Map(files.map(row => [row.id, row]));
    const linkedFile = (table, ownerColumn, ownerId) => {
      const link = data[table].find(row => row[ownerColumn] === ownerId);
      if (!link) return null;
      const file = fileById.get(link.attachment_id);
      return file ? { id: file.id, name: file.name, size: file.size, ...(file.mime ? { mime: file.mime } : {}) } : null;
    };
    const messageRows = data.messages.map(row => {
      const channelId = row.channel_id;
      const attrs = row.attributes || {};
      return { ...attrs, id: row.id, ch: channelId, from: row.sender_id || '', text: row.body, at: millis(row.sent_at), file: linkedFile('message_attachments','message_id',row.id) };
    });
    const subjectRows = data.subjects.map(row => ({ ...row.attributes, id: row.id, teacherId: row.teacher_id || '', name: row.name, discipline: row.discipline || '' }));
    const scheduleRows = data.schedule_entries.map(row => ({ ...row.attributes, id: row.id, subjectId: row.subject_id, teacherId: row.teacher_id || '', group: row.group_code,
      day: row.weekday, start: timeOnly(row.starts_at), end: timeOnly(row.ends_at), type: row.lesson_type, room: row.room }));
    const gradeRows = data.grades.map(row => ({ ...row.attributes, id: row.id, studentId: row.student_id, subjectId: row.subject_id, teacherId: row.teacher_id || '', score: Number(row.score), date: dateOnly(row.recorded_on) }));
    const msgReads = {};
    for (const row of data.message_reads) {
      if (/^club:/.test(row.channel_id)) continue;
      (msgReads[row.user_id] ||= {})[row.channel_id] = millis(row.read_at);
    }
    const clubRows = data.clubs.map(row => ({ ...row.attributes, id: row.id, name: row.name, desc: row.description,
      weekly: row.weekly_schedule && Object.keys(row.weekly_schedule).length ? row.weekly_schedule : null, members: [], since: {}, requests: {}, events: [], posts: [], chat: [] }));
    const clubById = new Map(clubRows.map(row => [row.id, row]));
    for (const row of data.club_memberships) {
      const club = clubById.get(row.club_id); if (!club) continue;
      if (row.status === 'member') { club.members.push(row.user_id); if (row.joined_at) club.since[row.user_id] = millis(row.joined_at); }
      else club.requests[row.user_id] = millis(row.requested_at);
    }
    for (const row of data.club_events) {
      const club = clubById.get(row.club_id); if (!club) continue;
      const attendance = data.club_attendance.filter(item => item.event_id === row.id);
      club.events.push({ ...row.attributes, id: row.id, title: row.title, text: row.description, date: dateOnly(row.event_date), time: timeOnly(row.starts_at), endTime: timeOnly(row.ends_at), place: row.place,
        ...(row.capacity == null ? {} : { limit: Number(row.capacity) }), ...(row.hours == null ? {} : { hours: Number(row.hours) }), by: row.created_by || '',
        people: attendance.map(item => item.user_id), absent: attendance.filter(item => item.status === 'absent').map(item => item.user_id) });
    }
    for (const row of data.club_posts) {
      const club = clubById.get(row.club_id); if (!club) continue;
      club.posts.push({ ...row.attributes, id: row.id, by: row.author_id || '', text: row.body, at: millis(row.posted_at), file: linkedFile('club_post_attachments','post_id',row.id) });
    }
    for (const row of messageRows) {
      const match = /^club:([^:]+):chat$/.exec(row.ch);
      if (match && clubById.has(match[1])) clubById.get(match[1]).chat.push(row);
    }
    const polls = data.polls.map(row => {
      const options = data.poll_options.filter(item => item.poll_id === row.id).sort((a,b) => a.option_index - b.option_index);
      const voters = Object.fromEntries(data.poll_votes.filter(item => item.poll_id === row.id).map(item => [item.voter_hash, 1]));
      return { ...row.attributes, id: row.id, q: row.question, audience: row.audience, groups: row.group_codes || [], salt: row.salt, endsAt: millis(row.ends_at), closedAt: millis(row.closed_at), createdBy: row.created_by || '', createdAt: millis(row.created_at),
        opts: options.map(item => item.label), counts: options.map(item => Number(item.vote_count)), voters };
    });
    const notifications = new Map(data.notifications.map(row => [row.id, { ...row.payload, id: row.id, type: row.kind, at: millis(row.created_at), read: row.read_at != null }]));
    const userRows = data.users.map(row => {
      const fio = (row.attributes && row.attributes.fio) || [row.last_name, row.first_name, row.middle_name].filter(Boolean).join(' ') || row.login || row.email || row.id;
      return { ...row.attributes, id: row.id, role: row.role, login: row.login || '', email: row.email || '', passHash: row.password_hash || '', salt: row.password_salt || '', passAlgo: row.password_algorithm || '',
        group: row.group_code || '', program: row.program || '', fio, firstName: row.first_name || '', lastName: row.last_name || '', middleName: row.middle_name || '', dept: row.department || '', settings: row.settings || {},
        ...(row.created_at ? { createdAt: millis(row.created_at) } : {}), inbox: [...notifications.values()].filter(item => data.notifications.find(n => n.id === item.id)?.user_id === row.id).sort((a, b) => (b.at || 0) - (a.at || 0)) };
    });
    const channelRows = new Map(data.channels.map(row => [row.id, row]));
    const materials = data.materials.map(row => { const channel = data.channels.find(item => item.kind === 'subject' && item.subject_id === row.subject_id); return { ...row.attributes, id: row.id, ch: channel?.id || `s:${row.subject_id}`, teacherId: row.teacher_id || '', kind: row.kind, title: row.title, text: row.body, at: millis(row.published_at), file: linkedFile('material_attachments','material_id',row.id) }; });
    const tasks = data.course_tasks.map(row => { const channel = data.channels.find(item => item.kind === 'subject' && item.subject_id === row.subject_id); return { ...row.attributes, id: row.id, ch: channel?.id || `s:${row.subject_id}`, teacherId: row.teacher_id || '', title: row.title, text: row.body, due: dateOnly(row.due_on), at: millis(row.published_at), file: linkedFile('task_attachments','task_id',row.id) }; });
    const clubReads = {};
    for (const row of data.message_reads) {
      const match = /^club:([^:]+):(feed|chat)$/.exec(row.channel_id); if (!match) continue;
      (clubReads[row.user_id] ||= {})[`${match[2] === 'feed' ? 'ch' : 'chat'}:${match[1]}`] = millis(row.read_at);
    }
    const help = data.help_requests.map(row => ({ ...row.attributes, id: row.id, by: row.author_id || '', category: row.category, text: row.body, status: row.status,
      at: millis(row.created_at), reply: row.reply, replyAt: millis(row.replied_at), replyBy: row.replied_by || '' }));
    const dormRequests = data.dorm_requests.map(row => ({ ...row.attributes, id: row.id, by: row.author_id || '', kind: row.kind, category: row.category, room: row.room, text: row.body, status: row.status,
      anon: row.is_anonymous, at: millis(row.created_at), updated: millis(row.updated_at), reply: row.reply }));
    const dormNews = data.dorm_news.map(row => ({ ...row.attributes, id: row.id, tag: row.tag, title: row.title, text: row.body, author: row.author, by: row.author_id || '', at: millis(row.published_at) }));
    const db = { users: userRows, subjects: subjectRows, schedule: scheduleRows, grades: gradeRows, files, chat: { msgs: messageRows.filter(row => !/^club:/.test(row.ch)), materials, tasks, reads: msgReads }, clubs: clubRows, polls,
      help, dorm: { requests: dormRequests, news: dormNews }, sessions: {}, sessMeta: {}, clubReads };
    for (const row of data.sessions) {
      const token = `sha256:${row.token_hash}`; db.sessions[token] = row.user_id;
      db.sessMeta[token] = { sid: row.session_id, uid: row.user_id, grant: row.grant_hash, created: millis(row.created_at), lastSeen: millis(row.last_seen_at), ua: row.user_agent, ip: row.ip_address || '', ...(row.attributes || {}) };
    }
    const legacy = new Map(data.legacy_state.map(row => [row.source_key, row.value]));
    for (const [key, value] of legacy) {
      if (key.startsWith('portal.chat.')) db.chat[key.slice('portal.chat.'.length)] = value;
      else if (key.startsWith('portal.dorm.')) db.dorm[key.slice('portal.dorm.'.length)] = value;
      else if (key === 'portal.clubReads') db.clubReads = value;
      else if (key.startsWith('portal.')) db[key.slice('portal.'.length)] = value;
    }
    return db;
  }

  function accessFrom(data) {
    return {
      grants: new Map(data.access_grants.map(row => [row.user_id, row.grant_hash])),
      groups: new Map(data.teacher_group_assignments.reduce((map,row) => { const list = map.get(row.teacher_id) || []; list.push(row.group_code); map.set(row.teacher_id,list); return map; }, new Map())),
      permissions: new Map(data.scoped_permissions.map(row => [`${row.user_id}\0${row.permission}\0${row.scope_type}\0${row.scope_id}`, { userId: row.user_id, permission: row.permission, scopeType: row.scope_type, scopeId: row.scope_id }])),
    };
  }

  function encode(db, access) {
    const output = Object.fromEntries(Object.keys(TABLES).map(name => [name, new Map()]));
    const put = (name, key, columns, values) => {
      const pkColumns = TABLES[name].pk;
      output[name].set(key, { columns, values, pkValues: pkColumns.map(column => values[columns.indexOf(column)]) });
    };
    const known = {
      user: new Set(['id','role','login','email','password','passHash','passwordHash','salt','passwordSalt','passAlgo','passwordAlgorithm','group','program','firstName','lastName','middleName','dept','department','settings','createdAt','inbox']),
      subject: new Set(['id','teacherId','name','title','discipline','kind']),
      schedule: new Set(['id','subjectId','teacherId','group','day','weekday','start','startTime','startsAt','end','endTime','endsAt','type','lessonType','room']),
      grade: new Set(['id','studentId','subjectId','teacherId','score','date','recordedOn','assessmentId']),
    };
    const users = Array.isArray(db.users) ? db.users : [];
    const subjects = Array.isArray(db.subjects) ? db.subjects : [];
    const schedule = Array.isArray(db.schedule) ? db.schedule : [];
    const grades = Array.isArray(db.grades) ? db.grades : [];
    const clubs = Array.isArray(db.clubs) ? db.clubs : [];
    const polls = Array.isArray(db.polls) ? db.polls : [];
    const files = Array.isArray(db.files) ? db.files : [];
    const chat = db.chat && typeof db.chat === 'object' ? db.chat : {};
    const dorm = db.dorm && typeof db.dorm === 'object' ? db.dorm : {};
    const groupCodes = new Set();
    const userIds = new Set(users.map(user => idOf(user.id)));
    for (const user of users) {
      if (user.group) groupCodes.add(String(user.group));
      put('users', idOf(user.id), ['id','role','login','email','password_hash','password_salt','password_algorithm','group_code','program','first_name','last_name','middle_name','department','settings','attributes','created_at'],
        [user.id,user.role,user.login || null,user.email || null,user.passHash || user.passwordHash || null,user.salt || user.passwordSalt || null,user.passAlgo || user.passwordAlgorithm || null,user.group || null,user.program || null,user.firstName || null,user.lastName || null,user.middleName || null,user.dept || user.department || null,user.settings || {},extras(user,known.user),date(user.createdAt)]);
    }
    for (const [userId,grantHash] of access.grants) put('access', userId, ['user_id','grant_hash'], [userId,grantHash]);
    for (const [teacherId, groups] of access.groups) for (const groupCode of groups) { groupCodes.add(groupCode); put('teacherGroups',`${teacherId}\0${groupCode}`,['teacher_id','group_code'],[teacherId,groupCode]); }
    for (const item of access.permissions.values()) put('permissions',`${item.userId}\0${item.permission}\0${item.scopeType}\0${item.scopeId}`,
      ['user_id','permission','scope_type','scope_id'],[item.userId,item.permission,item.scopeType,item.scopeId]);
    for (const row of schedule) if (row.group) groupCodes.add(String(row.group));
    for (const group of groupCodes) put('groups',group,['code','is_legacy','attributes'],[group,true,{source:'portal-runtime'}]);
    for (const row of subjects) put('subjects',idOf(row.id),['id','teacher_id','name','discipline','attributes'],[row.id,row.teacherId || null,row.name || row.title || '',row.discipline || row.kind || null,extras(row,known.subject)]);
    for (const row of schedule) put('schedule',idOf(row.id),['id','subject_id','teacher_id','group_code','weekday','starts_at','ends_at','lesson_type','room','attributes'],
      [row.id,row.subjectId,row.teacherId || null,row.group,Number(row.day ?? row.weekday),timeOnly(row.start || row.startTime || row.startsAt),timeOnly(row.end || row.endTime || row.endsAt),row.type || row.lessonType || '',row.room || '',extras(row,known.schedule)]);
    for (const row of grades) put('grades',idOf(row.id),['id','student_id','subject_id','teacher_id','assessment_id','score','recorded_on','attributes'],
      [row.id,row.studentId,row.subjectId,row.teacherId || null,row.assessmentId || null,row.score,date(row.date || row.recordedOn),extras(row,known.grade)]);
    const fileIds = new Set();
    for (const row of files) {
      if (!/^[a-f0-9]{24}$/.test(idOf(row.id))) continue;
      fileIds.add(row.id);
      put('attachments',row.id,['id','owner_id','storage_scope','storage_key','filename','mime_type','size_bytes','sha256','created_at','attributes'],
        [row.id,userIds.has(idOf(row.owner)) ? row.owner : null,'portal',row.id,row.name || row.id,row.mime || null,Number(row.size || 0),row.sha256 || null,date(row.at),extras(row,new Set(['id','owner','name','mime','size','at','sha256']))]);
    }
    const channels = new Map();
    const channel = id => {
      id = String(id || ''); if (!id) return;
      let existing = channels.get(id); if (existing) return existing;
      let kind = 'direct', subjectId = null, clubId = null;
      const subjectMatch = /^s:([^:]+)(?::.*)?$/.exec(id), clubMatch = /^club:([^:]+):(feed|chat)$/.exec(id);
      if (subjectMatch) { kind='subject'; subjectId=subjectMatch[1]; }
      if (clubMatch) { clubId=clubMatch[1]; kind=clubMatch[2]==='feed'?'club_feed':'club_chat'; }
      existing={id,kind,subjectId,clubId}; channels.set(id,existing);
      put('channels',id,['id','kind','subject_id','club_id','attributes'],[id,kind,subjectId,clubId,{}]); return existing;
    };
    const member = (channelId,userId,joinedAt=null) => { if (!userIds.has(idOf(userId))) return; channel(channelId); const key=`${channelId}\0${userId}`; const old=lastRows?.members.get(key); put('members',key,['channel_id','user_id','joined_at'],[channelId,userId,date(joinedAt)||old?.values[2]||new Date()]); };
    const messageLinks = [];
    const messages = [];
    const addMessage = (row, ch, from, fallback='msg') => {
      const id = idOf(row.id) || `${fallback}_${digest(JSON.stringify(row)).slice(0,24)}`;
      channel(ch); messages.push({row,id,ch,from});
    };
    for (const row of chat.msgs || []) addMessage(row,row.ch,row.from);
    for (const club of clubs) for (const row of club.chat || []) addMessage(row,`club:${club.id}:chat`,row.from,'clubmsg');
    for (const row of [...(chat.materials||[]),...(chat.tasks||[])]) channel(row.ch);
    for (const club of clubs) { channel(`club:${club.id}:feed`); channel(`club:${club.id}:chat`); }
    for (const row of schedule) { const c=`s:${row.subjectId}`; member(c,row.teacherId); for (const user of users) if (user.role==='student' && user.group===row.group) member(c,user.id); }
    for (const subject of subjects) {
      const c=`s:${subject.id}`; member(c,subject.teacherId);
      const groups=new Set(schedule.filter(item=>item.subjectId===subject.id).map(item=>String(item.group||'')));
      for(const group of access.groups.get(idOf(subject.teacherId))||[]) groups.add(group);
      for (const user of users) if (user.role==='student'&&groups.has(String(user.group||''))) member(c,user.id);
    }
    for (const club of clubs) for (const uid of club.members || []) { member(`club:${club.id}:feed`,uid,club.since?.[uid]); member(`club:${club.id}:chat`,uid,club.since?.[uid]); }
    for (const c of channels.values()) if (c.kind === 'direct') {
      const pair=/^d:([^:]+):([^:]+)$/.exec(c.id); if(pair) { member(c.id,pair[1]); member(c.id,pair[2]); }
    }
    for (const {row,id,ch,from} of messages) {
      put('messages',id,['id','channel_id','sender_id','body','sent_at','attributes'],[id,ch,userIds.has(idOf(from))?from:null,row.text||row.body||'',date(row.at||row.sentAt)||new Date(),extras(row,new Set(['id','ch','from','text','body','at','sentAt','file']))]);
      member(ch,from);
      if (row.file?.id && fileIds.has(String(row.file.id))) messageLinks.push([id,String(row.file.id)]);
    }
    for (const [id,fileId] of messageLinks) put('messageAttachments',`${id}\0${fileId}`,['message_id','attachment_id'],[id,fileId]);
    for (const [uid, reads] of Object.entries(chat.reads || {})) for (const [ch, at] of Object.entries(reads || {})) {
      channel(ch); put('reads',`${ch}\0${uid}`,['channel_id','user_id','read_at'],[ch,uid,date(at)]);
    }
    for (const [uid, receipts] of Object.entries(db.clubReads || {})) for (const [key, at] of Object.entries(receipts || {})) {
      const match=/^(ch|chat):(.+)$/.exec(key); if(!match) continue;
      const ch=`club:${match[2]}:${match[1]==='ch'?'feed':'chat'}`;
      channel(ch); put('reads',`${ch}\0${uid}`,['channel_id','user_id','read_at'],[ch,uid,date(at)]);
    }
    for (const row of chat.materials || []) {
      const subjectId = String(row.ch || '').replace(/^s:/,'').split(':')[0];
      put('materials',idOf(row.id),['id','subject_id','teacher_id','kind','title','body','published_at','attributes'],[row.id,subjectId,row.teacherId||null,row.kind||'other',row.title||'',row.text||row.body||'',date(row.at)||new Date(),extras(row,new Set(['id','ch','teacherId','kind','title','text','body','at','file']))]);
      member(row.ch,row.teacherId); if(row.file?.id&&fileIds.has(String(row.file.id))) put('materialAttachments',`${row.id}\0${row.file.id}`,['material_id','attachment_id'],[row.id,row.file.id]);
    }
    for (const row of chat.tasks || []) {
      const subjectId = String(row.ch || '').replace(/^s:/,'').split(':')[0];
      put('tasks',idOf(row.id),['id','subject_id','teacher_id','title','body','due_on','published_at','attributes'],[row.id,subjectId,row.teacherId||null,row.title||'',row.text||row.body||'',dateOnly(row.due),date(row.at)||new Date(),extras(row,new Set(['id','ch','teacherId','title','text','body','due','at','file']))]);
      member(row.ch,row.teacherId); if(row.file?.id&&fileIds.has(String(row.file.id))) put('taskAttachments',`${row.id}\0${row.file.id}`,['task_id','attachment_id'],[row.id,row.file.id]);
    }
    for (const club of clubs) {
      const cid=idOf(club.id);
      put('clubs',cid,['id','name','description','weekly_schedule','attributes'],[cid,club.name||'',club.desc||club.description||'',club.weekly||{},extras(club,new Set(['id','name','desc','description','weekly','members','since','requests','events','posts','chat']))]);
      const members=new Map(); for(const uid of club.members||[]) members.set(String(uid),{status:'member',joined:club.since?.[uid]});
      for(const [uid,at] of Object.entries(club.requests||{})) if(!members.has(uid)) members.set(uid,{status:'requested',requested:at});
      for(const [uid,state] of members) put('memberships',`${cid}\0${uid}`,['club_id','user_id','status','joined_at','requested_at'],[cid,uid,state.status,date(state.joined),date(state.requested)]);
      for(const event of club.events||[]) {
        const eid=idOf(event.id), people=new Set(event.people||[]), absent=new Set(event.absent||[]);
        put('events',eid,['id','club_id','title','description','event_date','starts_at','ends_at','place','capacity','hours','created_by','attributes'],[eid,cid,event.title||'',event.text||event.description||'',dateOnly(event.date),timeOnly(event.time),timeOnly(event.endTime),event.place||'',event.limit??null,event.hours??null,event.by||null,extras(event,new Set(['id','title','text','description','date','time','endTime','place','limit','hours','by','people','absent']))]);
        for(const uid of people) put('attendance',`${eid}\0${uid}`,['event_id','user_id','status','recorded_at'],[eid,uid,absent.has(uid)?'absent':(dateOnly(event.date)<new Date().toISOString().slice(0,10)?'attended':'registered'),null]);
      }
      for(const post of club.posts||[]) {
        const pid=idOf(post.id); put('posts',pid,['id','club_id','author_id','body','posted_at','attributes'],[pid,cid,post.by||null,post.text||post.body||'',date(post.at)||new Date(),extras(post,new Set(['id','by','text','body','at','file']))]);
        if(post.file?.id&&fileIds.has(String(post.file.id))) put('postAttachments',`${pid}\0${post.file.id}`,['post_id','attachment_id'],[pid,post.file.id]);
      }
    }
    for (const user of users) for (const item of user.inbox || []) {
      const nid=idOf(item.id)||`inbox_${digest(`${user.id}:${JSON.stringify(item)}`).slice(0,24)}`;
      put('notifications',nid,['id','user_id','kind','created_at','read_at','payload'],[nid,user.id,item.type||'legacy',date(item.at)||new Date(),item.read?date(item.at)||new Date():null,item]);
    }
    for (const row of db.help || []) put('help',idOf(row.id),['id','author_id','category','body','status','created_at','reply','replied_at','replied_by','attributes'],[row.id,row.by||null,row.category||'',row.text||'',row.status||'new',date(row.at)||new Date(),row.reply||'',date(row.replyAt),row.replyBy||null,extras(row,new Set(['id','by','category','text','status','at','reply','replyAt','replyBy']))]);
    for (const row of dorm.requests || []) put('dormRequests',idOf(row.id),['id','author_id','kind','category','room','body','status','is_anonymous','created_at','updated_at','reply','attributes'],[row.id,row.by||null,row.kind||'',row.category||'',row.room||'',row.text||'',row.status||'new',!!row.anon,date(row.at)||new Date(),date(row.updated),row.reply||'',extras(row,new Set(['id','by','kind','category','room','text','status','anon','at','updated','reply']))]);
    for (const row of dorm.news || []) put('dormNews',idOf(row.id),['id','tag','title','body','author','author_id','published_at','attributes'],[row.id,row.tag||'info',row.title||'',row.text||'',row.author||'',row.by||null,date(row.at)||new Date(),extras(row,new Set(['id','tag','title','text','author','by','at']))]);
    for (const poll of polls) {
      const pid=idOf(poll.id), opts=poll.opts||[], counts=poll.counts||[];
      put('polls',pid,['id','question','audience','group_codes','salt','ends_at','closed_at','created_by','created_at','attributes'],[pid,poll.q||'',poll.audience==='students'||(poll.groups||[]).length?'students':'all',poll.groups||[],poll.salt||'',date(poll.endsAt)||new Date(),date(poll.closedAt),poll.createdBy||null,date(poll.createdAt)||new Date(),extras(poll,new Set(['id','q','audience','groups','salt','endsAt','closedAt','createdBy','createdAt','opts','counts','voters']))]);
      for(let i=0;i<opts.length;i++) put('options',`${pid}\0${i}`,['poll_id','option_index','label','vote_count'],[pid,i,typeof opts[i]==='string'?opts[i]:opts[i]?.label||opts[i]?.text||'',Number(counts[i]||0)]);
      for(const [hash,voted] of Object.entries(poll.voters||{})) if(voted) put('votes',`${pid}\0${hash}`,['poll_id','voter_hash'],[pid,hash]);
    }
    const sessions=db.sessions||{}, sessMeta=db.sessMeta||{};
    for(const [rawHash,userId] of Object.entries(sessions)) {
      const hash=rawHash.replace(/^sha256:/,'').toLowerCase(), meta=sessMeta[rawHash]||{};
      if(!/^[a-f0-9]{64}$/.test(hash)) continue;
      put('sessions',hash,['token_hash','session_id','user_id','grant_hash','created_at','last_seen_at','user_agent','ip_address','attributes'],[hash,meta.sid||hash.slice(0,12),userId,meta.grant||'',date(meta.created)||new Date(),date(meta.lastSeen||meta.created)||new Date(),meta.ua||'',meta.ip||null,extras(meta,new Set(['sid','uid','grant','created','lastSeen','ua','ip']))]);
    }
    const knownRoots=new Set(['users','subjects','schedule','grades','files','chat','clubs','polls','help','dorm','sessions','sessMeta','clubReads']);
    for(const [key,value] of Object.entries(db)) if(!knownRoots.has(key)) put('legacy',`portal.${key}`,['source_key','value'],[`portal.${key}`,json(value)]);
    for(const [key,value] of Object.entries(chat)) if(!['msgs','materials','tasks','reads'].includes(key)) put('legacy',`portal.chat.${key}`,['source_key','value'],[`portal.chat.${key}`,json(value)]);
    for(const [key,value] of Object.entries(dorm)) if(!['requests','news'].includes(key)) put('legacy',`portal.dorm.${key}`,['source_key','value'],[`portal.dorm.${key}`,json(value)]);
    // Preserve attachment rows owned by the results service; the portal runtime
    // writes only its own upload metadata in this shared table.
    for (const [key,row] of lastRows?.attachments || []) if (row.values[row.columns.indexOf('storage_scope')] !== 'portal') output.attachments.set(key,row);
    return output;
  }

  async function save(db, access) {
    if (!lastRows) throw new Error('PostgreSQL portal repository is not loaded');
    const nextRows = encode(db, access);
    let client, lastStatement = 'BEGIN';
    try {
      client = await pool.connect(); await client.query(lastStatement);
      lastStatement = `SELECT revision FROM portal.sync_state WHERE state_key='main' FOR UPDATE`;
      const current = await client.query(lastStatement);
      const storedRevision = Number(current.rows[0]?.revision ?? -1);
      if (storedRevision !== revision) throw new HttpError(409,'Данные портала изменились. Перезапустите сервер и повторите действие');
      for (const name of DELETE_ORDER) {
        const spec=TABLES[name], old=lastRows[name], next=nextRows[name];
        for(const [key,row] of old) if(!next.has(key)) {
          const where=spec.pk.map((column,i)=>`${column}=$${i+1}`).join(' AND ');
          lastStatement = `DELETE FROM ${spec.table} WHERE ${where}`;
          await client.query(lastStatement,row.pkValues);
        }
      }
      for (const name of UPSERT_ORDER) {
        const spec=TABLES[name], old=lastRows[name], next=nextRows[name];
        for(const [key,row] of next) {
          const previous=old.get(key);
          if(previous && JSON.stringify(previous.values)===JSON.stringify(row.values)) continue;
          const cols=row.columns, pk=spec.pk;
          const placeholders=cols.map((_,i)=>`$${i+1}`).join(',');
          const conflict=pk.join(',');
          const updates=cols.filter(col=>!pk.includes(col)).map(col=>`${col}=EXCLUDED.${col}`).join(',');
          lastStatement = `INSERT INTO ${spec.table} (${cols.join(',')}) VALUES (${placeholders}) ON CONFLICT (${conflict}) ${updates?`DO UPDATE SET ${updates}`:'DO NOTHING'}`;
          await client.query(lastStatement,row.values);
        }
      }
      revision++;
      lastStatement = `UPDATE portal.sync_state SET revision=$1,updated_at=now() WHERE state_key='main'`;
      await client.query(lastStatement,[revision]);
      lastStatement = 'COMMIT'; await client.query(lastStatement);
      lastRows=nextRows;
      return revision;
    } catch(error) {
      if(client) { try { await client.query('ROLLBACK'); } catch {} }
      if(error instanceof HttpError) throw error;
      error.query ||= lastStatement;
      throw new Error('PostgreSQL portal transaction failed; changes were not committed', { cause:error });
    } finally { client?.release(); }
  }

  async function enqueueProvisionJob(target, task) {
    const id = String(task.id || task.batchId || crypto.randomUUID());
    const jobType = String(task.action || '');
    if (!['portal', 'exam'].includes(target) || !jobType) throw new Error('Invalid provisioning job');
    const { rows } = await pool.query(`SELECT current_database() AS name,
      EXISTS (SELECT 1 FROM ku_meta.schema_migrations WHERE version='005') AS migrated`);
    if (!isAllowedPostgresDatabase(rows[0]?.name) || !rows[0]?.migrated) throw new Error(`Provisioning jobs require ${postgresTargetDescription()} with the required migrations`);
    await pool.query(`INSERT INTO ku_meta.provision_jobs(id,target,job_type,payload)
      VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (id) DO NOTHING`, [id, target, jobType, json(task)]);
    return id;
  }

  async function claimProvisionJobs(target, limit = 25) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(`WITH picked AS (
        SELECT id FROM ku_meta.provision_jobs
        WHERE target=$1 AND (status='pending' OR (status='processing' AND claimed_at < now()-interval '5 minutes'))
        ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT $2
      ) UPDATE ku_meta.provision_jobs j SET status='processing', attempts=j.attempts+1, claimed_at=now()
        FROM picked WHERE j.id=picked.id RETURNING j.id,j.job_type,j.payload,j.attempts`, [target, limit]);
      await client.query('COMMIT');
      return rows.map(row => ({ id: row.id, action: row.job_type, payload: row.payload, attempts: row.attempts }));
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally { client.release(); }
  }

  async function completeProvisionJob(id, result = null) {
    await pool.query(`UPDATE ku_meta.provision_jobs SET status='completed',completed_at=now(),claimed_at=NULL,result=$2::jsonb,error=NULL WHERE id=$1`, [id, result == null ? null : json(result)]);
  }

  async function failProvisionJob(id, error) {
    await pool.query(`UPDATE ku_meta.provision_jobs SET status='failed',completed_at=now(),claimed_at=NULL,error=$2 WHERE id=$1`, [id, String(error?.message || error).slice(0, 2000)]);
  }

  return { load, save, enqueueProvisionJob, claimProvisionJobs, completeProvisionJob, failProvisionJob,
    close: () => pool.end(), get revision() { return revision; } };
}

module.exports = { createPortalPostgres };
