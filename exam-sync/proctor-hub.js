'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { readJson, HttpError } = require('../server/http');
const { writeJsonAtomic } = require('../server/store');

const SAFE_IMAGE_RE = /^data:image\/(jpeg|webp|png);base64,([A-Za-z0-9+/=]+)$/;
const SAFE_REC_ID_RE = /^rec-[a-f0-9]{16}$/;
const SAFE_VIOL_ID_RE = /^v-[a-f0-9]{10}$/;
const SAFE_ROOM_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const ALLOWED_VIDEO_MIMES = new Map([
  ['video/webm', '.webm'],
  ['video/mp4', '.mp4'],
]);
const IMAGE_MIME_MAP = {
  jpeg: { mime: 'image/jpeg', ext: '.jpg' },
  webp: { mime: 'image/webp', ext: '.webp' },
  png: { mime: 'image/png', ext: '.png' }
};
const MAX_FRAME_BYTES = 600_000;
const MAX_CHUNK_BYTES = 2_500_000;
const MAX_RECORDING_BYTES = 50 * 1024 * 1024;
const MAX_STORED_RECORDINGS = 60;
const STALE_HEARTBEAT_MS = 20_000;
const FINISHED_RETENTION_MS = 30 * 60_000;
const ALLOWED_FINISH_STATUS = new Set(['finished', 'terminated', 'aborted', 'annulled']);

function baseVideoMime(raw) {
  const clean = String(raw || '').split(';')[0].trim().toLowerCase();
  return ALLOWED_VIDEO_MIMES.has(clean) ? clean : '';
}

function validFirstChunkMagic(mime, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  if (mime === 'video/webm') {
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }
  if (mime === 'video/mp4') {
    return buf.slice(4, 8).toString('ascii') === 'ftyp';
  }
  return false;
}

function stripFrames(rec) {
  if (!rec) return rec;
  const { screenFrame, cameraFrame, ...light } = rec;
  return {
    ...light,
    hasScreenFrame: Boolean(screenFrame),
    hasCameraFrame: Boolean(cameraFrame)
  };
}

/**
 * Модуль прокторинга и зала ожидания для exam-sync:
 * - строгая изоляция преподавателей (каждый видит только свои сессии, работы, записи и нарушения)
 * - зал ожидания до старта и отдельный допуск опоздавших (без лишнего PIN-кода)
 * - парная видеозапись (камера + демонстрация экрана) + снимки камеры и экрана в момент нарушения
 */
function createProctorHub({ directory, getDb = null, setRoomSchedule = null, clearStudentTimers = null, clearRoomTimers = null }) {
  const violationsFile = path.join(directory, 'exam-proctor-violations.json');
  const recordingsIndexFile = path.join(directory, 'exam-proctor-recordings.json');
  const gatesFile = path.join(directory, 'exam-proctor-gates.json');
  const annulledFile = path.join(directory, 'exam-proctor-annulled.json');
  const recordingsDir = path.join(directory, 'proctor-recordings');
  const snapshotsDir = path.join(directory, 'proctor-snapshots');
  fs.mkdirSync(recordingsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });

  let violations = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(violationsFile, 'utf8'));
    if (Array.isArray(parsed)) violations = parsed;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[proctor-hub] журнал нарушений не загружен:', err.message);
  }

  let annulled = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(annulledFile, 'utf8'));
    if (Array.isArray(parsed)) annulled = parsed;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[proctor-hub] список аннулированных не загружен:', err.message);
  }

  let recordings = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(recordingsIndexFile, 'utf8'));
    if (Array.isArray(parsed)) {
      recordings = parsed.filter(r => r && SAFE_REC_ID_RE.test(r.id));
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[proctor-hub] индекс записей не загружен:', err.message);
  }

  const gates = new Map();
  try {
    const parsed = JSON.parse(fs.readFileSync(gatesFile, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      for (const [roomId, g] of Object.entries(parsed)) {
        if (SAFE_ROOM_ID_RE.test(roomId) && g && typeof g === 'object') {
          gates.set(roomId, {
            roomId,
            phase: ['started', 'ended'].includes(g.phase) ? g.phase : 'lobby',
            startedAt: Number(g.startedAt) || 0,
            endedAt: Number(g.endedAt) || 0,
            updatedAt: Number(g.updatedAt) || Date.now(),
            entries: g.entries && typeof g.entries === 'object' ? g.entries : {}
          });
        }
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[proctor-hub] состояние допусков не загружено:', err.message);
  }

  function saveViolations() {
    try { writeJsonAtomic(violationsFile, violations); }
    catch (err) { console.error('[proctor-hub] журнал нарушений не сохранён:', err.message); }
  }

  function saveAnnulled() {
    try { writeJsonAtomic(annulledFile, annulled); }
    catch (err) { console.error('[proctor-hub] список аннулированных не сохранён:', err.message); }
  }

  function saveRecordings() {
    try { writeJsonAtomic(recordingsIndexFile, recordings); }
    catch (err) { console.error('[proctor-hub] индекс записей не сохранён:', err.message); }
  }

  function saveGates() {
    try { writeJsonAtomic(gatesFile, Object.fromEntries(gates)); }
    catch (err) { console.error('[proctor-hub] допуски не сохранены:', err.message); }
  }

  function ensureGate(roomId) {
    let gate = gates.get(roomId);
    if (!gate) {
      gate = { roomId, phase: 'lobby', startedAt: 0, updatedAt: Date.now(), entries: {} };
      gates.set(roomId, gate);
    }
    return gate;
  }

  function recordingPath(rec, track = 'camera') {
    if (track === 'screen') {
      const ext = ALLOWED_VIDEO_MIMES.get(rec.screenMimeType || rec.mimeType) || '.webm';
      return path.join(recordingsDir, rec.id + '-screen' + ext);
    }
    const ext = ALLOWED_VIDEO_MIMES.get(rec.mimeType) || '.webm';
    const preferred = path.join(recordingsDir, rec.id + '-cam' + ext);
    const legacy = path.join(recordingsDir, rec.id + ext);
    return fs.existsSync(legacy) && !fs.existsSync(preferred) ? legacy : preferred;
  }

  function saveSnapshotDataUrl(violId, track, dataUrl) {
    if (typeof dataUrl !== 'string' || dataUrl.length > MAX_FRAME_BYTES) return null;
    const m = SAFE_IMAGE_RE.exec(dataUrl);
    if (!m) return null;
    const meta = IMAGE_MIME_MAP[m[1]];
    if (!meta) return null;
    const fileName = `${violId}-${track}${meta.ext}`;
    const full = path.join(snapshotsDir, fileName);
    try {
      fs.writeFileSync(full, Buffer.from(m[2], 'base64'), { mode: 0o600 });
      return { file: fileName, mime: meta.mime };
    } catch {
      return null;
    }
  }

  function removeViolationSnapshots(v) {
    if (!v) return;
    if (v.camSnapFile) { try { fs.unlinkSync(path.join(snapshotsDir, path.basename(v.camSnapFile))); } catch {} }
    if (v.screenSnapFile) { try { fs.unlinkSync(path.join(snapshotsDir, path.basename(v.screenSnapFile))); } catch {} }
  }

  function pruneOldRecordings() {
    if (recordings.length <= MAX_STORED_RECORDINGS) return;
    const removed = recordings.splice(MAX_STORED_RECORDINGS);
    for (const rec of removed) {
      try { fs.unlinkSync(recordingPath(rec, 'camera')); } catch {}
      try { fs.unlinkSync(recordingPath(rec, 'screen')); } catch {}
    }
    saveRecordings();
  }

  const clients = new Set();
  const liveStudents = new Map();
  const consents = new Map();

  // Строгая изоляция: преподаватель видит ТОЛЬКО комнаты и данные, где room.ownerId === teacher.id
  function teacherCanManageRoom(teacher, roomId) {
    if (!teacher || teacher.role !== 'teacher') return false;
    const db = typeof getDb === 'function' ? getDb() : null;
    if (!db || !db.rooms) return true;
    const room = db.rooms.get(roomId);
    if (!room) return false;
    return room.ownerId === teacher.id;
  }

  function teacherCanSeeRecord(teacher, record) {
    if (!teacher || teacher.role !== 'teacher') return false;
    if (!record) return false;
    const db = typeof getDb === 'function' ? getDb() : null;
    if (!db || !db.rooms) return true;
    if (record.roomId && !db.rooms.has(record.roomId)) return false;
    if (record.ownerId) return record.ownerId === teacher.id;
    if (record.roomId) {
      const room = db.rooms.get(record.roomId);
      return Boolean(room && room.ownerId === teacher.id);
    }
    return false;
  }

  function roomOwnerId(roomId) {
    const db = typeof getDb === 'function' ? getDb() : null;
    const room = db && db.rooms && roomId ? db.rooms.get(roomId) : null;
    return room ? String(room.ownerId || '') : '';
  }

  function sendSse(res, event, data) {
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
  }

  function broadcast(event, data, filterFn = null) {
    for (const client of clients) {
      if (!filterFn || filterFn(client)) sendSse(client.res, event, data);
    }
  }

  function broadcastToTeachers(event, data, scopeRecord) {
    broadcast(event, data, c => c.role === 'teacher' && teacherCanSeeRecord(c.user, scopeRecord));
  }

  function serializeGateForTeacher(gate) {
    const list = Object.values(gate.entries || {}).sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0));
    return {
      roomId: gate.roomId,
      phase: gate.phase,
      startedAt: gate.startedAt || 0,
      endedAt: gate.endedAt || 0,
      closedEarly: Boolean(gate.closedEarly),
      reason: gate.reason || '',
      updatedAt: gate.updatedAt || 0,
      entries: list
    };
  }

  function serializeGateForStudent(gate, studentId) {
    const mine = gate.entries ? gate.entries[studentId] || null : null;
    return {
      roomId: gate.roomId,
      phase: gate.phase,
      startedAt: gate.startedAt || 0,
      endedAt: gate.endedAt || 0,
      closedEarly: Boolean(gate.closedEarly),
      myStatus: mine ? mine.status : 'none',
      late: Boolean(mine && mine.late),
      approvedAt: mine ? mine.approvedAt || 0 : 0
    };
  }

  function groupCode(value) {
    const text = String(value || '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
    const match = /^(ИСУ|БТ|ISU|BT|BM|BD)-?(20\d{2}|\d{2})-(\d+)$/.exec(text);
    if (!match) return text;
    const faculty = ({ ISU: 'ИСУ', BT: 'БТ' })[match[1]] || match[1];
    return faculty + '-' + String(Number(match[2]) % 100).padStart(2, '0') + '-' + String(Number(match[3]));
  }

  function roomAllowsStudent(room, student) {
    if (!room) return false;
    const groups = Array.isArray(room.groups) && room.groups.length ? room.groups
      : Array.isArray(room.subgroups) && room.subgroups.length ? room.subgroups : [];
    if (!groups.length) return true;
    const stGroup = groupCode(student?.portalGroup || student?.group || '');
    return groups.some(g => groupCode(g) === stGroup);
  }

  function publicGatesForUser(user) {
    const out = {};
    const db = typeof getDb === 'function' ? getDb() : null;
    const now = Date.now();
    const hasDbRooms = Boolean(db && db.rooms);
    const roomIds = new Set(hasDbRooms ? [...db.rooms.keys()] : [...gates.keys()]);
    for (const roomId of roomIds) {
      const room = hasDbRooms ? db.rooms.get(roomId) : null;
      const roomEnded = Boolean(room && (room.closedEarly || (Number.isFinite(room.endAt) && room.endAt <= now)));
      const stored = gates.get(roomId);
      const gate = stored
        ? (roomEnded && stored.phase !== 'ended'
          ? { ...stored, phase: 'ended', endedAt: stored.endedAt || room.endedAt || room.endAt || now, closedEarly: Boolean(stored.closedEarly || room.closedEarly) }
          : stored)
        : {
          roomId,
          phase: roomEnded ? 'ended' : 'lobby',
          startedAt: 0,
          endedAt: roomEnded ? (room.endedAt || room.endAt || now) : 0,
          closedEarly: Boolean(room && room.closedEarly),
          updatedAt: 0,
          entries: {}
        };
      if (user.role === 'teacher') {
        if (teacherCanManageRoom(user, roomId)) out[roomId] = serializeGateForTeacher(gate);
      } else if (!room || roomAllowsStudent(room, user)) {
        out[roomId] = serializeGateForStudent(gate, user.id);
      }
    }
    return out;
  }

  function broadcastGateUpdate(gate, targetStudentId = '') {
    const teacherPayload = serializeGateForTeacher(gate);
    broadcast('lobby_update', teacherPayload, c => c.role === 'teacher' && teacherCanManageRoom(c.user, gate.roomId));
    for (const client of clients) {
      if (client.role === 'student' && (!targetStudentId || client.userId === targetStudentId)) {
        sendSse(client.res, 'lobby_update', serializeGateForStudent(gate, client.userId));
      }
    }
  }

  function publicLiveList(teacher) {
    return [...liveStudents.values()]
      .filter(rec => !teacher || teacherCanSeeRecord(teacher, rec))
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  }

  function publicViolationsList(teacher, limit = 150) {
    return violations
      .filter(v => !teacher || teacherCanSeeRecord(teacher, v))
      .slice(0, limit);
  }

  function publicRecordingsList(teacher, limit = 40) {
    return recordings
      .filter(r => !teacher || teacherCanSeeRecord(teacher, r))
      .slice(0, limit);
  }

  function publicAnnulledList(teacher, limit = 100) {
    return annulled
      .filter(a => !teacher || teacherCanSeeRecord(teacher, a))
      .slice(0, limit);
  }

  function recordAnnulment({ roomId, studentId, studentName, group, examTitle, part = 'test', reason = 'session_expired', skipClearTimer = false }) {
    if (!roomId || !studentId) return null;
    const existing = annulled.find(a => a.roomId === roomId && a.studentId === studentId && a.part === part);
    if (existing) return existing;
    const entry = {
      id: 'an-' + crypto.randomBytes(5).toString('hex'),
      roomId,
      ownerId: roomOwnerId(roomId),
      studentId,
      studentName: studentName || 'Студент',
      group: group || '',
      examTitle: examTitle || 'Онлайн-экзамен',
      part,
      reason,
      annulledAt: Date.now()
    };
    annulled.unshift(entry);
    if (annulled.length > 400) annulled.length = 400;
    saveAnnulled();
    if (!skipClearTimer && typeof clearStudentTimers === 'function') {
      try { Promise.resolve(clearStudentTimers(studentId, roomId)).catch(() => {}); } catch {}
    }
    broadcastToTeachers('work_annulled', entry, entry);
    return entry;
  }

  async function expireRoomSession(roomId, reason = 'session_expired') {
    const now = Date.now();
    const db = typeof getDb === 'function' ? getDb() : null;
    const room = db && db.rooms ? db.rooms.get(roomId) : null;
    const gate = ensureGate(roomId);
    const alreadyEnded = gate.phase === 'ended';
    gate.phase = 'ended';
    gate.endedAt = gate.endedAt || now;
    gate.closedEarly = Boolean(gate.closedEarly || reason === 'teacher_ended');
    gate.reason = reason || gate.reason || 'session_expired';
    gate.updatedAt = now;

    // Помечаем ожидающих как не успевших
    for (const entry of Object.values(gate.entries)) {
      if (entry.status === 'waiting') {
        entry.status = 'rejected';
        entry.updatedAt = now;
      }
    }
    saveGates();

    // Аннулируем всех студентов, кто прямо сейчас не успел сдать работу в этой комнате
    let annulledCount = 0;
    for (const st of liveStudents.values()) {
      if (st.roomId === roomId && (st.status === 'active' || st.status === 'locked')) {
        st.status = 'annulled';
        st.cameraActive = false;
        st.recordingActive = false;
        st.screenShareActive = false;
        st.lastSeen = now;
        if (st.recordingId) {
          const rec = recordings.find(r => r.id === st.recordingId);
          if (rec) {
            rec.status = 'annulled';
            rec.endedAt = now;
            rec.updatedAt = now;
            saveRecordings();
            broadcastToTeachers('recording_update', rec, rec);
          }
        }
        recordAnnulment({
          roomId,
          studentId: st.studentId,
          studentName: st.studentName,
          group: st.group,
          examTitle: st.examTitle || (room ? room.title : 'Сессия'),
          part: st.kind === 'exam' ? 'exam' : 'test',
          reason,
          skipClearTimer: true
        });
        broadcastToTeachers('student_update', stripFrames(st), st);
        annulledCount += 1;
      }
    }

    // Также чистим незавершённые серверные таймеры по этой комнате одной транзакцией (тест / письмо)
    if (db && db.timers) {
      const staleTimers = [...db.timers.values()].filter(tm => tm && tm.roomId === roomId);
      for (const tm of staleTimers) {
        const u = db.users ? db.users.get(tm.userId) : null;
        recordAnnulment({
          roomId,
          studentId: tm.userId,
          studentName: u ? (u.name || u.login) : 'Студент',
          group: u ? (u.portalGroup || u.group || '') : '',
          examTitle: tm.title || (room ? room.title : 'Сессия'),
          part: tm.part || 'test',
          reason,
          skipClearTimer: true
        });
        annulledCount += 1;
      }
      if (staleTimers.length) {
        if (typeof clearRoomTimers === 'function') {
          try { await clearRoomTimers(roomId); } catch {}
        } else if (typeof clearStudentTimers === 'function') {
          for (const tm of staleTimers) {
            try { await clearStudentTimers(tm.userId, roomId); } catch {}
          }
        }
      }
    }

    broadcastGateUpdate(gate);
    if (!alreadyEnded || annulledCount > 0) {
      const msg = reason === 'teacher_ended'
        ? 'Сессия завершена преподавателем досрочно. Несданная часть работы закрыта и аннулирована.'
        : 'Время сессии вышло. Несданная часть работы закрыта и аннулирована.';
      broadcast('session_expired', {
        roomId,
        roomTitle: room ? room.title : 'Сессия',
        endedAt: gate.endedAt,
        closedEarly: Boolean(gate.closedEarly),
        reason,
        message: msg
      }, c => c.role === 'student' || teacherCanManageRoom(c.user, roomId));
    }
    return { gate, annulledCount };
  }

  function upsertStudent(user, patch = {}) {
    const prevConsent = consents.get(user.id) || null;
    const existing = liveStudents.get(user.id) || {
      studentId: user.id,
      studentName: user.name || user.login || 'Студент',
      group: user.portalGroup || user.group || '',
      roomId: '',
      ownerId: '',
      roomTitle: '',
      testId: '',
      examTitle: '',
      kind: 'test',
      startedAt: Date.now(),
      lastSeen: Date.now(),
      status: 'active',
      consentAccepted: Boolean(prevConsent?.acceptedAt),
      consentAt: prevConsent?.acceptedAt || 0,
      cameraActive: false,
      cameraFrame: null,
      cameraUpdatedAt: 0,
      recordingActive: false,
      recordingId: '',
      recordingBytes: 0,
      recordingChunks: 0,
      screenBytes: 0,
      screenShareActive: false,
      screenSurface: '',
      fullscreenActive: false,
      online: true,
      deviceType: 'desktop',
      viewport: null,
      screenSize: null,
      screenFrame: null,
      screenUpdatedAt: 0,
      answers: {},
      questionMeta: [],
      answeredCount: 0,
      totalQuestions: 0,
      currentQuestionIndex: 0,
      violationsCount: 0,
      lastViolation: null
    };
    const nextRoomId = patch.roomId !== undefined ? patch.roomId : existing.roomId;
    const nextOwnerId = patch.ownerId || (nextRoomId ? roomOwnerId(nextRoomId) : existing.ownerId) || existing.ownerId;
    const next = {
      ...existing,
      ...patch,
      roomId: nextRoomId,
      ownerId: nextOwnerId,
      studentId: user.id,
      studentName: user.name || existing.studentName,
      group: user.portalGroup || user.group || existing.group,
      lastSeen: Date.now()
    };
    liveStudents.set(user.id, next);
    return next;
  }

  function recordViolationInternal(user, payload) {
    const existing = upsertStudent(user, {});
    const now = Date.now();
    const id = 'v-' + crypto.randomBytes(5).toString('hex');
    const rec = existing.recordingId ? recordings.find(r => r.id === existing.recordingId) : null;
    const offsetSec = rec ? Math.max(0, Math.floor((now - (rec.startedAt || now)) / 1000)) : 0;

    // Сохраняем снимки камеры и экрана в момент нарушения (из свежих данных или последнего кадра)
    const camSnap = saveSnapshotDataUrl(id, 'cam', payload.cameraSnap || existing.cameraFrame);
    const screenSnap = saveSnapshotDataUrl(id, 'screen', payload.screenSnap || existing.screenFrame);

    const rId = existing.roomId || String(payload.roomId || '');
    const entry = {
      id,
      timestamp: now,
      studentId: user.id,
      studentName: user.name || user.login || 'Студент',
      group: user.portalGroup || user.group || '',
      roomId: rId,
      ownerId: existing.ownerId || roomOwnerId(rId),
      examTitle: existing.examTitle || String(payload.examTitle || 'Онлайн-экзамен'),
      type: String(payload.type || 'other').slice(0, 64),
      label: String(payload.label || 'Подозрительное действие').slice(0, 200),
      severity: ['critical', 'warning', 'info'].includes(payload.severity) ? payload.severity : 'warning',
      details: String(payload.details || '').slice(0, 400),
      simulated: Boolean(payload.simulated),
      recordingId: existing.recordingId || '',
      offsetSec,
      hasCamSnap: Boolean(camSnap),
      hasScreenSnap: Boolean(screenSnap),
      camSnapFile: camSnap ? camSnap.file : '',
      camSnapMime: camSnap ? camSnap.mime : '',
      screenSnapFile: screenSnap ? screenSnap.file : '',
      screenSnapMime: screenSnap ? screenSnap.mime : ''
    };
    violations.unshift(entry);
    if (violations.length > 500) {
      const dropped = violations.splice(500);
      for (const old of dropped) removeViolationSnapshots(old);
    }
    saveViolations();

    existing.violationsCount = (existing.violationsCount || 0) + 1;
    existing.lastViolation = entry;
    existing.lastSeen = now;
    if (rec) {
      rec.violationsCount = existing.violationsCount;
      saveRecordings();
    }
    broadcastToTeachers('violation', { violation: entry, student: stripFrames(existing) }, existing);
    return { violation: entry, violationsCount: existing.violationsCount };
  }

  // Контроль срока закрытия сессий (каждые 2 с): автоматически закрывает просроченные комнаты и аннулирует несданные части
  const deadlineTimer = setInterval(() => {
    const db = typeof getDb === 'function' ? getDb() : null;
    if (!db || !db.rooms) return;
    const now = Date.now();
    for (const room of db.rooms.values()) {
      if (Number.isFinite(room.endAt) && room.endAt <= now) {
        const gate = gates.get(room.id);
        const hasActive = [...liveStudents.values()].some(st => st.roomId === room.id && (st.status === 'active' || st.status === 'locked'));
        const hasTimers = db.timers && [...db.timers.values()].some(tm => tm && tm.roomId === room.id);
        const hasWaiting = gate && Object.values(gate.entries || {}).some(e => e.status === 'waiting');
        if ((gate && gate.phase !== 'ended') || hasActive || hasTimers || hasWaiting) {
          expireRoomSession(room.id, 'deadline_reached').catch(() => {});
        }
      }
    }
  }, 2000);
  deadlineTimer.unref();

  const maintenanceTimer = setInterval(() => {
    const now = Date.now();
    for (const client of clients) {
      try { client.res.write(': ping\n\n'); }
      catch { clients.delete(client); }
    }
    for (const [uid, st] of liveStudents) {
      if ((st.status === 'active' || st.status === 'locked') && st.online && (now - (st.lastSeen || 0) > STALE_HEARTBEAT_MS)) {
        st.online = false;
        st.cameraActive = false;
        st.recordingActive = false;
        st.screenShareActive = false;
        broadcastToTeachers('student_update', stripFrames(st), st);
      } else if (!['active', 'locked'].includes(st.status) && (now - (st.lastSeen || 0) > FINISHED_RETENTION_MS)) {
        liveStudents.delete(uid);
      }
    }
  }, 10_000);
  maintenanceTimer.unref();

  const json = (res, value, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
    return true;
  };

  function disconnectUser(userId) {
    for (const client of clients) {
      if (client.userId === userId) {
        try { client.res.end(); } catch {}
        clients.delete(client);
      }
    }
  }

  function hasActiveCameraSession(studentId, roomId, testId) {
    const st = liveStudents.get(studentId);
    if (!st) return false;
    const fresh = (Date.now() - (st.lastSeen || 0)) <= STALE_HEARTBEAT_MS * 2;
    const roomOk = !roomId || !st.roomId || st.roomId === roomId;
    const testOk = !testId || !st.testId || st.testId === testId;
    return Boolean(st.consentAccepted && st.cameraActive && st.status === 'active' && fresh && roomOk && testOk);
  }

  async function handle(req, res, route, user) {
    if (!route.startsWith('/api/proctor/')) return false;

    // --- SSE поток ---
    if (req.method === 'GET' && route === '/api/proctor/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write('\n');
      const client = { res, role: user.role, userId: user.id, user };
      clients.add(client);
      sendSse(res, 'connected', {
        role: user.role,
        userId: user.id,
        liveStudents: user.role === 'teacher' ? publicLiveList(user) : [],
        violations: user.role === 'teacher' ? publicViolationsList(user, 150) : [],
        recordings: user.role === 'teacher' ? publicRecordingsList(user, 40) : [],
        annulled: user.role === 'teacher' ? publicAnnulledList(user, 100) : [],
        gates: publicGatesForUser(user)
      });
      req.on('close', () => clients.delete(client));
      return true;
    }

    // --- Снимок состояния ---
    if (req.method === 'GET' && route === '/api/proctor/state') {
      if (user.role !== 'teacher') {
        return json(res, {
          own: liveStudents.get(user.id) || null,
          consent: consents.get(user.id) || null,
          gates: publicGatesForUser(user)
        });
      }
      return json(res, {
        liveStudents: publicLiveList(user),
        violations: publicViolationsList(user, 200),
        recordings: publicRecordingsList(user, 40),
        annulled: publicAnnulledList(user, 100),
        gates: publicGatesForUser(user)
      });
    }

    // --- Статус залов ожидания ---
    if (req.method === 'GET' && route === '/api/proctor/lobby') {
      return json(res, { gates: publicGatesForUser(user) });
    }

    // --- Список записей ---
    if (req.method === 'GET' && route === '/api/proctor/recordings') {
      if (user.role !== 'teacher') throw new HttpError(403, 'Доступно только преподавателю');
      return json(res, { recordings: publicRecordingsList(user, 60) });
    }

    // --- Снимок камеры/экрана в момент нарушения (только преподаватель-владелец) ---
    if (req.method === 'GET' && route.startsWith('/api/proctor/snapshots/')) {
      if (user.role !== 'teacher') throw new HttpError(403, 'Доступно только преподавателю');
      const violId = route.slice('/api/proctor/snapshots/'.length);
      if (!SAFE_VIOL_ID_RE.test(violId)) throw new HttpError(404, 'Снимок не найден');
      const viol = violations.find(v => v.id === violId);
      if (!viol || !teacherCanSeeRecord(user, viol)) throw new HttpError(404, 'Снимок не найден');
      const url = new URL(req.url, 'http://localhost');
      const track = url.searchParams.get('track') === 'screen' ? 'screen' : 'cam';
      const fileName = track === 'screen' ? viol.screenSnapFile : viol.camSnapFile;
      const mime = track === 'screen' ? (viol.screenSnapMime || 'image/jpeg') : (viol.camSnapMime || 'image/jpeg');
      if (!fileName) throw new HttpError(404, 'Снимок отсутствует');
      const full = path.join(snapshotsDir, path.basename(fileName));
      if (!fs.existsSync(full)) throw new HttpError(404, 'Снимок отсутствует');
      const buf = fs.readFileSync(full);
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
      res.end(buf);
      return true;
    }

    // --- Воспроизведение / скачивание видеозаписи (track=camera | screen) с Range ---
    if (req.method === 'GET' && route.startsWith('/api/proctor/recordings/')) {
      if (user.role !== 'teacher') throw new HttpError(403, 'Доступно только преподавателю');
      const recId = route.slice('/api/proctor/recordings/'.length);
      if (!SAFE_REC_ID_RE.test(recId)) throw new HttpError(404, 'Запись не найдена');
      const rec = recordings.find(r => r.id === recId);
      if (!rec || !teacherCanSeeRecord(user, rec)) throw new HttpError(404, 'Запись не найдена');
      const url = new URL(req.url, 'http://localhost');
      const track = url.searchParams.get('track') === 'screen' ? 'screen' : 'camera';
      const file = recordingPath(rec, track);
      if (!fs.existsSync(file)) throw new HttpError(404, 'Файл записи отсутствует');
      const stat = fs.statSync(file);
      const total = stat.size;
      const mime = track === 'screen' ? (rec.screenMimeType || rec.mimeType || 'video/webm') : (rec.mimeType || 'video/webm');
      const range = req.headers.range;
      const commonHeaders = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'Content-Disposition': `inline; filename="${rec.id}-${track}${ALLOWED_VIDEO_MIMES.get(mime) || '.webm'}"`
      };
      if (range && /^bytes=\d*-\d*$/.test(range)) {
        const [startStr, endStr] = range.slice(6).split('-');
        const start = startStr ? parseInt(startStr, 10) : 0;
        const end = endStr ? Math.min(parseInt(endStr, 10), total - 1) : total - 1;
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          res.end();
          return true;
        }
        res.writeHead(206, {
          ...commonHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': end - start + 1
        });
        fs.createReadStream(file, { start, end }).pipe(res);
        return true;
      }
      res.writeHead(200, { ...commonHeaders, 'Content-Length': total });
      fs.createReadStream(file).pipe(res);
      return true;
    }

    if (req.method !== 'POST') throw new HttpError(404, 'Не найдено');

    // --- Вход студента в зал ожидания (без PIN-кода — контроль через список и допуск преподавателя) ---
    if (route === '/api/proctor/lobby/join') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, 8192);
      const roomId = String(body.roomId || '').trim();
      if (!SAFE_ROOM_ID_RE.test(roomId)) throw new HttpError(400, 'Некорректная комната');
      const db = typeof getDb === 'function' ? getDb() : null;
      const room = db && db.rooms ? db.rooms.get(roomId) : null;
      if (db && db.rooms && !room) {
        throw new HttpError(404, 'Сессия не найдена');
      }
      if (room && !roomAllowsStudent(room, user)) {
        throw new HttpError(403, 'Эта сессия назначена другим группам');
      }
      const gate = ensureGate(roomId);
      const now = Date.now();
      if (gate.phase === 'ended' || (room && (room.closedEarly || (Number.isFinite(room.endAt) && room.endAt <= now)))) {
        throw new HttpError(403, 'Сессия уже завершена и закрыта');
      }
      if (room && Number.isFinite(room.startAt) && now < room.startAt) {
        throw new HttpError(403, 'Сессия ещё не началась');
      }
      if (room && room.open === false && !Number.isFinite(room.startAt) && !Number.isFinite(room.endAt)) {
        throw new HttpError(403, 'Сессия пока закрыта преподавателем');
      }
      const existing = gate.entries[user.id];

      if (existing && existing.status === 'approved') {
        existing.cameraReady = Boolean(body.cameraReady);
        existing.screenReady = Boolean(body.screenReady);
        existing.screenSurface = String(body.screenSurface || '');
        existing.updatedAt = Date.now();
        saveGates();
        broadcastGateUpdate(gate, user.id);
        return json(res, { ok: true, gate: serializeGateForStudent(gate, user.id) });
      }

      const isLate = gate.phase === 'started';
      const entry = {
        studentId: user.id,
        studentName: user.name || user.login || 'Студент',
        group: user.portalGroup || user.group || '',
        roomId,
        joinedAt: existing?.joinedAt || Date.now(),
        updatedAt: Date.now(),
        status: 'waiting',
        late: isLate,
        cameraReady: Boolean(body.cameraReady),
        screenReady: Boolean(body.screenReady),
        screenSurface: String(body.screenSurface || '')
      };
      gate.entries[user.id] = entry;
      gate.updatedAt = Date.now();
      saveGates();
      broadcastGateUpdate(gate);

      if (isLate) {
        const db = typeof getDb === 'function' ? getDb() : null;
        const room = db && db.rooms ? db.rooms.get(roomId) : null;
        broadcast('late_arrival', {
          id: 'late-' + crypto.randomBytes(4).toString('hex'),
          roomId,
          roomTitle: room ? room.title : 'Сессия',
          studentId: user.id,
          studentName: entry.studentName,
          group: entry.group,
          timestamp: Date.now()
        }, c => c.role === 'teacher' && teacherCanManageRoom(c.user, roomId));
      }
      return json(res, { ok: true, gate: serializeGateForStudent(gate, user.id) });
    }

    // --- Управление залом ожидания и допуском (только владелец комнаты) ---
    if (route === '/api/proctor/lobby/manage') {
      if (user.role !== 'teacher') throw new HttpError(403, 'Доступно только преподавателю');
      const body = await readJson(req, 16_000);
      const roomId = String(body.roomId || '').trim();
      const action = String(body.action || '').trim();
      if (!SAFE_ROOM_ID_RE.test(roomId)) throw new HttpError(400, 'Некорректная комната');
      if (!teacherCanManageRoom(user, roomId)) throw new HttpError(403, 'Нет доступа к этой комнате');

      const gate = ensureGate(roomId);
      const now = Date.now();
      let targetSid = '';

      if (action !== 'end_session' && gate.phase === 'ended') {
        throw new HttpError(400, 'Сессия уже завершена и перенесена в историю');
      }

      if (action === 'start_session') {
        gate.phase = 'started';
        gate.startedAt = now;
        const onlyIds = Array.isArray(body.studentIds) && body.studentIds.length ? new Set(body.studentIds.map(String)) : null;
        for (const entry of Object.values(gate.entries)) {
          if (entry.status === 'waiting' && (!onlyIds || onlyIds.has(entry.studentId))) {
            entry.status = 'approved';
            entry.approvedAt = now;
            entry.approvedBy = user.id;
          }
        }
      } else if (action === 'approve') {
        targetSid = String(body.studentId || '');
        if (!targetSid) throw new HttpError(400, 'Укажите studentId');
        const entry = gate.entries[targetSid];
        if (entry) {
          entry.status = 'approved';
          entry.approvedAt = now;
          entry.approvedBy = user.id;
        } else {
          gate.entries[targetSid] = {
            studentId: targetSid,
            studentName: String(body.studentName || 'Студент'),
            group: String(body.group || ''),
            roomId,
            joinedAt: now,
            updatedAt: now,
            status: 'approved',
            late: gate.phase === 'started',
            approvedAt: now,
            approvedBy: user.id
          };
        }
      } else if (action === 'reject') {
        targetSid = String(body.studentId || '');
        if (!targetSid) throw new HttpError(400, 'Укажите studentId');
        if (gate.entries[targetSid]) {
          gate.entries[targetSid].status = 'rejected';
          gate.entries[targetSid].updatedAt = now;
        }
      } else if (action === 'lock_lobby') {
        gate.phase = 'lobby';
      } else if (action === 'reset_lobby') {
        gate.phase = 'lobby';
        gate.startedAt = 0;
        gate.endedAt = 0;
        gate.entries = {};
      } else if (action === 'end_session') {
        if (typeof setRoomSchedule === 'function') {
          await setRoomSchedule(roomId, { open: false, endAt: now - 1000, closedEarly: true, endedAt: now });
        }
        const resEnd = await expireRoomSession(roomId, 'teacher_ended');
        return json(res, {
          ok: true,
          gate: serializeGateForTeacher(resEnd.gate),
          annulledCount: resEnd.annulledCount,
          endedAt: resEnd.gate.endedAt,
          closedEarly: true
        });
      } else {
        throw new HttpError(400, 'Неизвестное действие');
      }

      gate.updatedAt = now;
      saveGates();
      broadcastGateUpdate(gate, targetSid);
      return json(res, { ok: true, gate: serializeGateForTeacher(gate) });
    }

    // --- Подтверждение соглашения студента ---
    if (route === '/api/proctor/consent') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, 8192);
      if (body.accepted !== true) {
        throw new HttpError(400, 'Необходимо подтвердить согласие на прокторинг и запись камеры');
      }
      const consent = {
        acceptedAt: Date.now(),
        version: String(body.version || '2.2').slice(0, 32),
        cameraConsent: true,
        screenConsent: body.screenConsent !== false,
        roomId: String(body.roomId || '').slice(0, 100),
        testId: String(body.testId || '').slice(0, 100)
      };
      consents.set(user.id, consent);
      return json(res, { ok: true, consent });
    }

    // --- Старт живого экзамена ---
    if (route === '/api/proctor/start') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, 64_000);
      const savedConsent = consents.get(user.id);
      const consentAccepted = Boolean(body.consentAccepted || savedConsent?.acceptedAt);
      if (!consentAccepted) {
        throw new HttpError(403, 'Необходимо принять соглашение на прокторинг перед началом экзамена');
      }
      if (body.cameraActive !== true) {
        throw new HttpError(403, 'Включённая камера обязательна для прохождения онлайн-экзамена');
      }
      const isMobileOnly = body.deviceType === 'mobile' && !body.screenShareActive && body.screenSurface === 'mobile';
      if (body.screenSurface && body.screenSurface !== 'monitor' && !isMobileOnly) {
        throw new HttpError(403, 'Для демонстрации необходимо выбрать весь экран устройства');
      }
      const consentAt = savedConsent?.acceptedAt || Date.now();
      if (!savedConsent) {
        consents.set(user.id, {
          acceptedAt: consentAt,
          version: String(body.consentVersion || '2.2').slice(0, 32),
          cameraConsent: true,
          screenConsent: Boolean(body.screenShareActive),
          roomId: String(body.roomId || '').slice(0, 100),
          testId: String(body.testId || '').slice(0, 100)
        });
      }

      const rId = String(body.roomId || '').slice(0, 100);
      const owner = roomOwnerId(rId);
      const recMime = baseVideoMime(body.recordingMimeType) || 'video/webm';
      const screenRecMime = baseVideoMime(body.screenRecordingMimeType) || recMime;
      const recordingId = 'rec-' + crypto.randomBytes(8).toString('hex');
      const now = Date.now();
      const recMeta = {
        id: recordingId,
        studentId: user.id,
        studentName: user.name || user.login || 'Студент',
        group: user.portalGroup || user.group || '',
        roomId: rId,
        ownerId: owner,
        roomTitle: String(body.roomTitle || '').slice(0, 200),
        testId: String(body.testId || '').slice(0, 100),
        examTitle: String(body.examTitle || 'Онлайн-экзамен').slice(0, 200),
        mimeType: recMime,
        screenMimeType: screenRecMime,
        consentAt,
        startedAt: now,
        updatedAt: now,
        endedAt: 0,
        status: 'recording',
        bytes: 0,
        chunks: 0,
        screenBytes: 0,
        screenChunks: 0,
        violationsCount: 0
      };
      recordings.unshift(recMeta);
      pruneOldRecordings();
      saveRecordings();

      const record = upsertStudent(user, {
        roomId: recMeta.roomId,
        ownerId: owner,
        roomTitle: recMeta.roomTitle,
        testId: recMeta.testId,
        examTitle: recMeta.examTitle,
        kind: body.kind === 'exam' ? 'exam' : 'test',
        startedAt: now,
        status: 'active',
        consentAccepted: true,
        consentAt,
        cameraActive: true,
        recordingActive: Boolean(body.recordingActive),
        recordingId,
        recordingBytes: 0,
        recordingChunks: 0,
        screenBytes: 0,
        screenShareActive: Boolean(body.screenShareActive),
        screenSurface: String(body.screenSurface || '').slice(0, 32),
        fullscreenActive: Boolean(body.fullscreenActive),
        online: true,
        deviceType: body.deviceType === 'mobile' ? 'mobile' : 'desktop',
        viewport: body.viewport || null,
        screenSize: body.screenSize || null,
        answers: body.answers || {},
        questionMeta: Array.isArray(body.questionMeta) ? body.questionMeta : [],
        answeredCount: Number(body.answeredCount) || 0,
        totalQuestions: Number(body.totalQuestions) || 0,
        currentQuestionIndex: Number(body.currentQuestionIndex) || 0,
        violationsCount: 0,
        lastViolation: null
      });
      broadcastToTeachers('student_update', stripFrames(record), record);
      broadcastToTeachers('recording_update', recMeta, recMeta);
      return json(res, { ok: true, live: stripFrames(record), recordingId });
    }

    // --- Heartbeat телеметрии ---
    if (route === '/api/proctor/heartbeat') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, 32_000);
      const record = upsertStudent(user, {
        cameraActive: Boolean(body.cameraActive),
        recordingActive: Boolean(body.recordingActive),
        screenShareActive: Boolean(body.screenShareActive),
        screenSurface: typeof body.screenSurface === 'string' ? body.screenSurface.slice(0, 32) : undefined,
        fullscreenActive: Boolean(body.fullscreenActive),
        online: body.online !== false,
        deviceType: body.deviceType === 'mobile' ? 'mobile' : 'desktop',
        viewport: body.viewport || null,
        screenSize: body.screenSize || null,
        currentQuestionIndex: Number(body.currentQuestionIndex) || 0
      });
      broadcastToTeachers('student_update', stripFrames(record), record);
      return json(res, { ok: true });
    }

    // --- Кадр экрана ---
    if (route === '/api/proctor/screen') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, MAX_FRAME_BYTES + 4096);
      if (typeof body.frame !== 'string' || body.frame.length > MAX_FRAME_BYTES || !SAFE_IMAGE_RE.test(body.frame)) {
        throw new HttpError(400, 'Некорректный кадр экрана');
      }
      const record = upsertStudent(user, {
        screenFrame: body.frame,
        screenUpdatedAt: Date.now(),
        screenShareActive: true,
        screenSurface: body.screenSurface ? String(body.screenSurface).slice(0, 32) : 'monitor',
        online: true
      });
      broadcastToTeachers('screen_frame', {
        studentId: user.id,
        screenFrame: record.screenFrame,
        screenUpdatedAt: record.screenUpdatedAt,
        screenShareActive: true
      }, record);
      return json(res, { ok: true });
    }

    // --- Кадр камеры ---
    if (route === '/api/proctor/camera') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, MAX_FRAME_BYTES + 4096);
      if (typeof body.frame !== 'string' || body.frame.length > MAX_FRAME_BYTES || !SAFE_IMAGE_RE.test(body.frame)) {
        throw new HttpError(400, 'Некорректный кадр камеры');
      }
      const record = upsertStudent(user, {
        cameraFrame: body.frame,
        cameraUpdatedAt: Date.now(),
        cameraActive: true,
        recordingActive: body.recordingActive !== false,
        online: true
      });
      broadcastToTeachers('camera_frame', {
        studentId: user.id,
        cameraFrame: record.cameraFrame,
        cameraUpdatedAt: record.cameraUpdatedAt,
        cameraActive: true,
        recordingActive: record.recordingActive
      }, record);
      return json(res, { ok: true });
    }

    // --- Видеофрагмент записи (track: 'camera' | 'screen') ---
    if (route === '/api/proctor/recording/chunk') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, Math.ceil(MAX_CHUNK_BYTES * 1.45) + 4096);
      const recId = String(body.recordingId || '');
      const track = body.track === 'screen' ? 'screen' : 'camera';
      if (!SAFE_REC_ID_RE.test(recId)) throw new HttpError(400, 'Некорректный идентификатор записи');
      const rec = recordings.find(r => r.id === recId && r.studentId === user.id);
      if (!rec) throw new HttpError(404, 'Сессия записи не найдена');
      if (typeof body.data !== 'string' || !body.data || !/^[A-Za-z0-9+/=]+$/.test(body.data)) {
        throw new HttpError(400, 'Некорректный фрагмент видео');
      }
      const buf = Buffer.from(body.data, 'base64');
      if (!buf.length || buf.length > MAX_CHUNK_BYTES) {
        throw new HttpError(400, 'Недопустимый размер фрагмента видео');
      }
      const curBytes = track === 'screen' ? (rec.screenBytes || 0) : (rec.bytes || 0);
      const curChunks = track === 'screen' ? (rec.screenChunks || 0) : (rec.chunks || 0);
      if (curBytes + buf.length > MAX_RECORDING_BYTES) {
        throw new HttpError(413, 'Достигнут лимит размера видеозаписи');
      }

      const incomingMime = baseVideoMime(body.mimeType);
      if (curChunks === 0) {
        const mime = incomingMime || (track === 'screen' ? rec.screenMimeType : rec.mimeType) || 'video/webm';
        if (track === 'screen') rec.screenMimeType = mime;
        else rec.mimeType = mime;
        if (!validFirstChunkMagic(mime, buf)) {
          throw new HttpError(400, 'Неподдерживаемый формат видеозаписи');
        }
      }

      const file = recordingPath(rec, track);
      fs.appendFileSync(file, buf, { mode: 0o600 });
      try { if (process.platform !== 'win32') fs.chmodSync(file, 0o600); } catch {}

      if (track === 'screen') {
        rec.screenBytes = curBytes + buf.length;
        rec.screenChunks = curChunks + 1;
      } else {
        rec.bytes = curBytes + buf.length;
        rec.chunks = curChunks + 1;
      }
      rec.updatedAt = Date.now();
      saveRecordings();

      const live = liveStudents.get(user.id);
      if (live && live.recordingId === rec.id) {
        live.recordingBytes = rec.bytes;
        live.recordingChunks = rec.chunks;
        live.screenBytes = rec.screenBytes || 0;
        live.recordingActive = true;
        live.cameraActive = true;
        live.lastSeen = Date.now();
      }
      broadcastToTeachers('recording_update', rec, rec);
      return json(res, {
        ok: true,
        track,
        bytes: track === 'screen' ? rec.screenBytes : rec.bytes,
        chunks: track === 'screen' ? rec.screenChunks : rec.chunks
      });
    }

    // --- Живые ответы ---
    if (route === '/api/proctor/answers') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, 256_000);
      const record = upsertStudent(user, {
        answers: body.answers && typeof body.answers === 'object' ? body.answers : {},
        ...(Array.isArray(body.questionMeta) ? { questionMeta: body.questionMeta } : {}),
        answeredCount: Number(body.answeredCount) || 0,
        totalQuestions: Number(body.totalQuestions) || 0,
        currentQuestionIndex: Number(body.currentQuestionIndex) || 0
      });
      broadcastToTeachers('answers_update', {
        studentId: user.id,
        answers: record.answers,
        questionMeta: record.questionMeta,
        answeredCount: record.answeredCount,
        totalQuestions: record.totalQuestions,
        currentQuestionIndex: record.currentQuestionIndex,
        lastSeen: record.lastSeen
      }, record);
      return json(res, { ok: true });
    }

    // --- Фиксация нарушения (со снимками камеры и экрана) ---
    if (route === '/api/proctor/violation') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, MAX_FRAME_BYTES * 2 + 16_000);
      const result = recordViolationInternal(user, body);
      return json(res, result);
    }

    // --- Явная фиксация аннулирования несданной части студентом при истечении времени сессии ---
    if (route === '/api/proctor/annul') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, 8192);
      const roomId = String(body.roomId || '').trim();
      if (!SAFE_ROOM_ID_RE.test(roomId)) throw new HttpError(400, 'Некорректная комната');
      const part = ['test', 'writing', 'exam'].includes(body.part) ? body.part : 'test';
      const entry = recordAnnulment({
        roomId,
        studentId: user.id,
        studentName: user.name || user.login || 'Студент',
        group: user.portalGroup || user.group || '',
        examTitle: String(body.examTitle || 'Онлайн-экзамен').slice(0, 200),
        part,
        reason: String(body.reason || 'session_expired').slice(0, 64)
      });
      const live = liveStudents.get(user.id);
      if (live && live.roomId === roomId) {
        live.status = 'annulled';
        live.cameraActive = false;
        live.recordingActive = false;
        live.screenShareActive = false;
        broadcastToTeachers('student_update', stripFrames(live), live);
      }
      return json(res, { ok: true, annulled: entry });
    }

    // --- Завершение экзамена ---
    if (route === '/api/proctor/finish') {
      if (user.role !== 'student') throw new HttpError(403, 'Доступно только студенту');
      const body = await readJson(req, 8192);
      const status = ALLOWED_FINISH_STATUS.has(body.status) ? body.status : 'finished';
      const existing = liveStudents.get(user.id);
      if (existing) {
        existing.status = status;
        existing.screenShareActive = false;
        existing.cameraActive = false;
        existing.recordingActive = false;
        existing.lastSeen = Date.now();
        if (existing.recordingId) {
          const rec = recordings.find(r => r.id === existing.recordingId);
          if (rec) {
            rec.status = status;
            rec.endedAt = Date.now();
            rec.updatedAt = rec.endedAt;
            saveRecordings();
            broadcastToTeachers('recording_update', rec, rec);
          }
        }
        broadcastToTeachers('student_update', stripFrames(existing), existing);
      }
      return json(res, { ok: true });
    }

    // --- Команды преподавателя ---
    if (route === '/api/proctor/command') {
      if (user.role !== 'teacher') throw new HttpError(403, 'Доступно только преподавателю');
      const body = await readJson(req, 16_000);
      const studentId = String(body.studentId || '');
      const command = String(body.command || '');
      const ALLOWED_COMMANDS = new Set(['warn', 'lock', 'unlock', 'reset_violations', 'terminate']);
      if (!studentId || !ALLOWED_COMMANDS.has(command)) {
        throw new HttpError(400, 'Укажите корректные studentId и command');
      }

      const existing = liveStudents.get(studentId);
      if (existing && !teacherCanSeeRecord(user, existing)) {
        throw new HttpError(403, 'Нет доступа к этому студенту');
      }
      if (existing) {
        if (command === 'lock') existing.status = 'locked';
        if (command === 'unlock') existing.status = 'active';
        if (command === 'terminate') {
          existing.status = 'terminated';
          existing.cameraActive = false;
          existing.recordingActive = false;
          existing.screenShareActive = false;
        }
        if (command === 'reset_violations') {
          existing.violationsCount = 0;
          existing.lastViolation = null;
          const removed = violations.filter(v => v.studentId === studentId && teacherCanSeeRecord(user, v));
          for (const v of removed) removeViolationSnapshots(v);
          violations = violations.filter(v => !(v.studentId === studentId && teacherCanSeeRecord(user, v)));
          saveViolations();
          broadcastToTeachers('violations_cleared', { studentId }, existing);
        }
        broadcastToTeachers('student_update', stripFrames(existing), existing);
      }
      broadcast('teacher_command', {
        studentId,
        command,
        message: String(body.message || '').slice(0, 400),
        teacherName: user.name || 'Преподаватель',
        timestamp: Date.now()
      }, c => c.userId === studentId);
      return json(res, { ok: true, live: stripFrames(existing) || null });
    }

    // --- Очистка журнала нарушений (только свои записи преподавателя) ---
    if (route === '/api/proctor/violations/clear') {
      if (user.role !== 'teacher') throw new HttpError(403, 'Доступно только преподавателю');
      const body = await readJson(req, 4096);
      const targetSid = typeof body.studentId === 'string' && body.studentId ? body.studentId : '';
      if (targetSid) {
        const removed = violations.filter(v => v.studentId === targetSid && teacherCanSeeRecord(user, v));
        for (const v of removed) removeViolationSnapshots(v);
        violations = violations.filter(v => !(v.studentId === targetSid && teacherCanSeeRecord(user, v)));
        const existing = liveStudents.get(targetSid);
        if (existing && teacherCanSeeRecord(user, existing)) {
          existing.violationsCount = 0;
          existing.lastViolation = null;
          broadcastToTeachers('student_update', existing, existing);
        }
      } else {
        const removed = violations.filter(v => teacherCanSeeRecord(user, v));
        for (const v of removed) removeViolationSnapshots(v);
        violations = violations.filter(v => !teacherCanSeeRecord(user, v));
        for (const st of liveStudents.values()) {
          if (teacherCanSeeRecord(user, st)) {
            st.violationsCount = 0;
            st.lastViolation = null;
            broadcastToTeachers('student_update', st, st);
          }
        }
      }
      saveViolations();
      broadcast('violations_cleared', { studentId: targetSid }, c => c.role === 'teacher' && c.userId === user.id);
      return json(res, { ok: true });
    }

    throw new HttpError(404, 'Не найдено');
  }

  return { handle, disconnectUser, hasActiveCameraSession };
}

module.exports = { createProctorHub };
