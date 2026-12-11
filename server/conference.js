'use strict';
/*
 * KU Message — видео- и аудиоконференции (/api/message/conf/*).
 * Преподаватель создаёт конференцию (аудиолекция, практика или видеоконференция) по своему предмету;
 * подключаются только преподаватель предмета и студенты закреплённых за предметом групп.
 * Включает WebRTC-сигналинг (offer/answer/ice), управление микрофоном, необязательной камерой,
 * демонстрацией экрана (преподаватель всегда + выдача/отзыв прав студентам), «поднять руку» и чат эфира.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MODES = new Set(['audio_lecture', 'practice', 'video']);
const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice', 'ice_batch', 'meta']);
const REACTIONS = new Set(['👍', '👏', '❤️', '🔥', '❓']);
const RECORDING_MIMES = new Set(['video/webm', 'video/mp4', 'audio/webm', 'audio/mp4', 'audio/ogg']);
const MAX_TITLE = 140;
const MAX_CHAT = 800;
const MAX_CHAT_HISTORY = 120;
const MAX_CONF_HISTORY = 60;
const MAX_REPORT_MESSAGES = 40;
const MAX_SIGNAL_BYTES = 64 * 1024;
const MAX_PENDING_SIGNALS = 128;
const PENDING_SIGNAL_TTL_MS = 30_000;
const STALE_PEER_MS = 65_000;
const TURN_CREDENTIAL_TTL_SEC = 12 * 60 * 60;
const MAX_RECORDING_BYTES = 500 * 1024 * 1024;
const MAX_TOTAL_RECORDINGS_BYTES = 4096 * 1024 * 1024;
const RECORDING_TICKET_TTL_MS = 2 * 60 * 60 * 1000;
const RECORDING_PENDING_TTL_MS = 15 * 60 * 1000;

function normalizeRecMime(raw) {
  const base = String(raw || '').split(';')[0].trim().toLowerCase();
  return RECORDING_MIMES.has(base) ? base : '';
}

function hasValidMediaMagic(buf, mime) {
  if (!buf || buf.length < 4) return false;
  if (mime === 'video/webm' || mime === 'audio/webm') {
    return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  }
  if (mime === 'video/mp4' || mime === 'audio/mp4') {
    return buf.length >= 8 && buf.toString('ascii', 4, 8) === 'ftyp';
  }
  if (mime === 'audio/ogg') {
    return buf.toString('ascii', 0, 4) === 'OggS';
  }
  return false;
}

function recExtOf(mime) {
  if (mime === 'video/mp4' || mime === 'audio/mp4') return 'mp4';
  if (mime === 'audio/ogg') return 'ogg';
  return 'webm';
}

const BASE_ICE_SERVERS = (() => {
  if (process.env.KU_ICE_SERVERS) {
    try {
      const parsed = JSON.parse(process.env.KU_ICE_SERVERS);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  // Не более 2 STUN-серверов по умолчанию: большее число замедляет ICE-сбор и вызывает предупреждения браузера.
  // Для сложных корпоративных/мобильных Symmetric NAT задайте TURN через KU_ICE_SERVERS или KU_TURN_URLS (+ KU_TURN_SECRET или KU_TURN_USERNAME/KU_TURN_CREDENTIAL).
  return [
    {
      urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun.cloudflare.com:3478'
      ]
    }
  ];
})();

function buildIceServers(viewer) {
  const list = BASE_ICE_SERVERS.map(item => Object.assign({}, item));
  const rawTurnUrls = String(process.env.KU_TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (rawTurnUrls.length) {
    const turnSecret = String(process.env.KU_TURN_SECRET || '').trim();
    const turnUser = String(process.env.KU_TURN_USERNAME || '').trim();
    const turnCred = String(process.env.KU_TURN_CREDENTIAL || '').trim();
    if (turnSecret) {
      const exp = Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SEC;
      const uid = viewer && viewer.id ? String(viewer.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) : 'u';
      const username = `${exp}:${uid || 'u'}`;
      const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');
      list.push({ urls: rawTurnUrls, username, credential });
    } else if (turnUser && turnCred) {
      list.push({ urls: rawTurnUrls, username: turnUser, credential: turnCred });
    }
  }
  return list;
}

const clip = (s, n) => String(s == null ? '' : s).trim().slice(0, n);

function createConferences(ctx) {
  const { access, spacesOf, notifySubject, subjName, teacherFio, getDB, saveDB, notifyUsers, markDirty, RECORDINGS_DIR } = ctx;
  const recDir = RECORDINGS_DIR || '';
  if (recDir && !fs.existsSync(recDir)) {
    try { fs.mkdirSync(recDir, { recursive: true, mode: 0o700 }); } catch {}
  }
  // Временные подписанные билеты для <video src> с Range-запросами (не раскрывают Bearer-токен сеанса)
  const recordingTickets = new Map(); // ticket -> { recId, confId, userId, exp }

  function recordingPath(recId) {
    if (!recDir || !/^[a-f0-9]{24}$/.test(String(recId || ''))) return '';
    return path.join(recDir, recId);
  }

  function removeRecordingFile(rec) {
    if (!rec || !rec.id) return;
    for (const [tk, meta] of recordingTickets.entries()) {
      if (meta && meta.recId === rec.id) recordingTickets.delete(tk);
    }
    const p = recordingPath(rec.id);
    if (p) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    }
  }

  function totalRecordingsBytes() {
    let total = 0;
    const seen = new Set();
    for (const r of live.values()) {
      if (r.recording && r.recording.id && !seen.has(r.recording.id)) {
        seen.add(r.recording.id);
        total += Number(r.recording.size) || 0;
      }
    }
    for (const h of historyStore()) {
      if (h.recording && h.recording.id && !seen.has(h.recording.id)) {
        seen.add(h.recording.id);
        total += Number(h.recording.size) || 0;
      }
    }
    return total;
  }

  function issueRecordingTicket(rec, confId, userId) {
    if (!rec || !rec.id) return null;
    const now = Date.now();
    if (recordingTickets.size > 400) {
      for (const [k, v] of recordingTickets.entries()) {
        if (!v || v.exp <= now) recordingTickets.delete(k);
      }
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    recordingTickets.set(ticket, { recId: rec.id, confId, userId, exp: now + RECORDING_TICKET_TTL_MS });
    return {
      id: rec.id,
      mime: rec.mime,
      size: rec.size,
      durationMs: rec.durationMs || 0,
      createdAt: rec.createdAt || 0,
      url: `/api/message/conf/recording/${rec.id}?t=${ticket}`
    };
  }

  function findRecordingOwner(recId) {
    for (const r of live.values()) {
      if (r.recording && r.recording.id === recId) return { target: r, isLive: true };
    }
    for (const h of historyStore()) {
      if (h.recording && h.recording.id === recId) return { target: h, isLive: false };
    }
    return null;
  }

  function canAccessHistory(u, h) {
    if (!u || !h || u.role === 'staff') return false;
    if (u.id === h.teacherId) return true;
    if (u.role !== 'student') return false;
    const a = access(u, h.ch);
    if (a && a.ok) return true;
    if (Array.isArray(h.groups) && u.group && h.groups.includes(u.group)) return true;
    if (Array.isArray(h.students) && h.students.some(s => s.userId === u.id)) return true;
    return false;
  }

  function isRecPending(h) {
    return Boolean(h && !h.recording && h.recordingPending && (Date.now() - (h.endedAt || 0) < RECORDING_PENDING_TTL_MS));
  }

  function buildStudentReport(h, u) {
    const mine = Array.isArray(h.students) ? h.students.find(s => s.userId === u.id) : null;
    return {
      id: h.id,
      ch: h.ch,
      subjectId: h.subjectId,
      subjectTitle: h.subjectTitle,
      teacherFio: h.teacherFio,
      title: h.title,
      mode: h.mode,
      status: 'ended',
      createdAt: h.createdAt,
      endedAt: h.endedAt,
      durationMs: h.durationMs || Math.max(0, (h.endedAt || 0) - (h.createdAt || 0)),
      allowRecording: h.allowRecording !== false,
      recordingPending: isRecPending(h),
      recording: h.recording ? issueRecordingTicket(h.recording, h.id, u.id) : null,
      myAttendance: mine ? {
        status: mine.status,
        firstJoinedAt: mine.firstJoinedAt || 0,
        lastLeftAt: mine.lastLeftAt || 0,
        totalMs: mine.totalMs || 0,
        stayPct: mine.stayPct || 0,
        joinCount: mine.joinCount || 0,
        hadMic: Boolean(mine.hadMic),
        hadCam: Boolean(mine.hadCam),
        hadScreen: Boolean(mine.hadScreen),
        handsRaised: mine.handsRaised || 0,
        chatCount: mine.chatCount || 0
      } : {
        status: 'absent',
        firstJoinedAt: 0,
        lastLeftAt: 0,
        totalMs: 0,
        stayPct: 0,
        joinCount: 0,
        hadMic: false,
        hadCam: false,
        hadScreen: false,
        handsRaised: 0,
        chatCount: 0
      }
    };
  }

  function streamRecordingFile(req, res, rec, title, forceDownload) {
    const filePath = recordingPath(rec.id);
    if (!filePath || !fs.existsSync(filePath)) return bad(res, 404, 'Файл записи не найден');
    let stat;
    try { stat = fs.statSync(filePath); } catch { return bad(res, 404, 'Файл записи не найден'); }
    const total = stat.size;
    const safeTitle = clip(title || 'conference', 80).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || 'conference';
    const fileName = `${safeTitle}.${recExtOf(rec.mime)}`;
    const baseHeaders = {
      'Content-Type': rec.mime || 'video/webm',
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`
    };
    const rangeHdr = String(req.headers.range || '');
    if (rangeHdr && total > 0) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr.trim());
      if (!m || (!m[1] && !m[2])) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return true;
      }
      let start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
      let end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
      if (!m[1]) end = total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return true;
      }
      const chunkLen = end - start + 1;
      res.writeHead(206, Object.assign({}, baseHeaders, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': chunkLen
      }));
      if (req.method === 'HEAD') { res.end(); return true; }
      fs.createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
      return true;
    }
    res.writeHead(200, Object.assign({}, baseHeaders, { 'Content-Length': total }));
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
    return true;
  }

  function saveUploadedRecording(req, res, target, isLive, confId, mime, durationMs, u) {
    if (!recDir) return bad(res, 500, 'Хранилище записей не настроено');
    const recId = crypto.randomBytes(12).toString('hex');
    const tmpPath = path.join(recDir, recId + '.tmp');
    const finalPath = path.join(recDir, recId);
    const maxLen = MAX_RECORDING_BYTES;
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > maxLen) {
      req.resume();
      return bad(res, 413, 'Запись превышает лимит 500 МБ');
    }
    return new Promise((resolve) => {
      let settled = false;
      let written = 0;
      const headChunks = [];
      let headLen = 0;
      const ws = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
      const fail = (code, msg) => {
        if (settled) return;
        settled = true;
        try { ws.destroy(); } catch {}
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
        req.resume();
        bad(res, code, msg);
        resolve(true);
      };
      ws.on('error', () => fail(500, 'Не удалось сохранить запись'));
      req.on('aborted', () => fail(400, 'Загрузка записи прервана'));
      req.on('error', () => fail(400, 'Ошибка чтения потока записи'));
      req.on('data', (chunk) => {
        if (settled) return;
        written += chunk.length;
        if (written > maxLen) return fail(413, 'Запись превышает лимит 500 МБ');
        if (headLen < 16) {
          headChunks.push(chunk);
          headLen += chunk.length;
        }
        if (!ws.write(chunk)) req.pause();
      });
      ws.on('drain', () => { if (!settled) req.resume(); });
      req.on('end', () => {
        if (settled) return;
        ws.end();
      });
      ws.on('finish', () => {
        if (settled) return;
        if (written < 16) return fail(400, 'Пустая запись конференции');
        const head = Buffer.concat(headChunks);
        if (!hasValidMediaMagic(head, mime)) {
          return fail(400, 'Неподдерживаемый формат записи');
        }
        const prevSize = target.recording ? (Number(target.recording.size) || 0) : 0;
        if (totalRecordingsBytes() - prevSize + written > MAX_TOTAL_RECORDINGS_BYTES) {
          return fail(413, 'Превышена квота хранения записей конференций');
        }
        try {
          fs.renameSync(tmpPath, finalPath);
        } catch {
          return fail(500, 'Не удалось завершить сохранение записи');
        }
        if (target.recording && target.recording.id !== recId) {
          removeRecordingFile(target.recording);
        }
        const rec = {
          id: recId,
          mime,
          size: written,
          durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
          createdAt: Date.now()
        };
        target.recording = rec;
        target.recordingPending = false;
        if (isLive) {
          target.recordingActive = false;
          target.recordingStartedAt = 0;
          broadcast(target.id, 'conf_update', {
            confId: target.id,
            allowStudentScreen: target.allowStudentScreen,
            screenAllowedIds: [...target.screenAllowedIds],
            screenDeniedIds: target.screenDeniedIds ? [...target.screenDeniedIds] : [],
            micBlockedIds: target.micBlockedIds ? [...target.micBlockedIds] : [],
            allowRecording: target.allowRecording !== false,
            recordingActive: false,
            recordingStartedAt: 0,
            hasRecording: true
          });
        } else {
          persistHistory();
          if (notifyUsers) notifyUsers(audienceIds(target), 'conf_recording_ready', { confId, hasRecording: true });
        }
        settled = true;
        ok(res, { recording: issueRecordingTicket(rec, confId, u.id) });
        resolve(true);
      });
    });
  }

  // Конференции живут в оперативной памяти: отвечаем сразу, не блокируя WebRTC-сигналинг очередью записи PostgreSQL
  function writeJsonNow(res, code, obj) {
    if (!res || res.destroyed || res.headersSent) return;
    const payload = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(payload);
  }
  const ok = (res, obj) => writeJsonNow(res, 200, obj || { ok: true });
  const bad = (res, code, msg) => writeJsonNow(res, code, { error: msg });

  function audienceIds(r) {
    const ids = new Set();
    if (r.teacherId) ids.add(r.teacherId);
    const groups = new Set(r.groups || []);
    const db = getDB();
    for (const u of (db && db.users) || []) {
      if (u.role === 'student' && groups.has(u.group)) ids.add(u.id);
    }
    return [...ids];
  }

  function bannerSummary(r) {
    return {
      id: r.id,
      ch: r.ch,
      subjectId: r.subjectId,
      subjectTitle: r.subjectTitle,
      teacherId: r.teacherId,
      teacherFio: r.teacherFio,
      title: r.title,
      mode: r.mode,
      createdAt: r.createdAt,
      participantCount: r.peers.size
    };
  }

  // Активные конференции в памяти: id -> room object
  const live = new Map();
  // Запасное хранилище истории (если getDB недоступен)
  const fallbackHistory = [];
  // SSE-клиенты: Set<{ res, confId, userId, role }>
  const streams = new Set();

  function historyStore() {
    const db = getDB && getDB();
    if (!db) return fallbackHistory;
    if (!Array.isArray(db.confHistory)) db.confHistory = [];
    return db.confHistory;
  }

  function persistHistory() {
    try {
      if (saveDB) saveDB();
      else if (markDirty) markDirty();
    } catch {}
  }

  function displayNameOf(u) {
    if (!u) return '';
    return u.fio || [u.lastName, u.firstName, u.middleName].filter(Boolean).join(' ') || u.login || u.id || '';
  }

  function ensureAttendanceRec(r, peer) {
    if (!r || !peer || !peer.userId) return null;
    if (!r.attendance) r.attendance = new Map();
    let rec = r.attendance.get(peer.userId);
    if (!rec) {
      rec = {
        userId: peer.userId,
        fio: peer.fio || peer.userId,
        role: peer.role || 'student',
        group: peer.group || '',
        firstJoinedAt: 0,
        lastLeftAt: 0,
        activeSince: 0,
        totalMs: 0,
        joinCount: 0,
        hadMic: false,
        hadCam: false,
        hadScreen: false,
        handsRaised: 0,
        chatCount: 0,
        reactionsCount: 0
      };
      r.attendance.set(peer.userId, rec);
    } else {
      if (peer.fio) rec.fio = peer.fio;
      if (peer.group) rec.group = peer.group;
    }
    return rec;
  }

  function recordAttendanceJoin(r, peer, now) {
    const rec = ensureAttendanceRec(r, peer);
    if (!rec) return;
    if (!rec.firstJoinedAt) rec.firstJoinedAt = now;
    if (!rec.activeSince) {
      rec.activeSince = now;
      rec.joinCount += 1;
    }
    if (peer.micOn) rec.hadMic = true;
    if (peer.camOn) rec.hadCam = true;
    if (peer.screenOn) rec.hadScreen = true;
  }

  function recordAttendanceLeave(r, userId, now) {
    if (!r || !r.attendance) return;
    const rec = r.attendance.get(userId);
    if (!rec) return;
    if (rec.activeSince) {
      rec.totalMs += Math.max(0, now - rec.activeSince);
      rec.activeSince = 0;
    }
    rec.lastLeftAt = now;
  }

  function buildFinishedReport(r, endedAt) {
    const durationMs = Math.max(0, endedAt - r.createdAt);
    const db = getDB && getDB();
    const groupsSet = new Set(r.groups || []);
    const attendanceMap = r.attendance || new Map();

    // Закрываем активные интервалы для всех, кто оставался в эфире до завершения
    for (const rec of attendanceMap.values()) {
      if (rec.activeSince) {
        rec.totalMs += Math.max(0, endedAt - rec.activeSince);
        rec.activeSince = 0;
        rec.lastLeftAt = endedAt;
      }
    }

    // Собираем полный список студентов закреплённых групп + любых подключившихся студентов
    const rosterById = new Map();
    for (const u of (db && db.users) || []) {
      if (u.role === 'student' && groupsSet.has(u.group)) {
        rosterById.set(u.id, { userId: u.id, fio: displayNameOf(u), group: u.group || '' });
      }
    }
    for (const rec of attendanceMap.values()) {
      if (rec.role === 'student' && !rosterById.has(rec.userId)) {
        rosterById.set(rec.userId, { userId: rec.userId, fio: rec.fio, group: rec.group || '' });
      }
    }

    const students = [];
    for (const base of rosterById.values()) {
      const rec = attendanceMap.get(base.userId);
      const joined = Boolean(rec && rec.joinCount > 0);
      const totalMs = joined ? Math.min(durationMs || rec.totalMs, rec.totalMs) : 0;
      const pct = joined
        ? (durationMs > 0 ? Math.min(100, Math.round((totalMs / durationMs) * 100)) : 100)
        : 0;
      // Для реальных занятий (>= 2 мин) присутствие < 40% отмечаем как «Частично»
      const status = !joined
        ? 'absent'
        : (durationMs >= 120_000 && totalMs < durationMs * 0.4 ? 'partial' : 'present');
      students.push({
        userId: base.userId,
        fio: base.fio,
        group: base.group || '',
        status,
        firstJoinedAt: joined ? rec.firstJoinedAt : 0,
        lastLeftAt: joined ? (rec.lastLeftAt || endedAt) : 0,
        totalMs,
        stayPct: pct,
        joinCount: joined ? rec.joinCount : 0,
        hadMic: Boolean(rec && rec.hadMic),
        hadCam: Boolean(rec && rec.hadCam),
        hadScreen: Boolean(rec && rec.hadScreen),
        suspended: Boolean(r.bannedUsers && r.bannedUsers.has(base.userId)),
        handsRaised: rec ? (rec.handsRaised || 0) : 0,
        chatCount: rec ? (rec.chatCount || 0) : 0,
        reactionsCount: rec ? (rec.reactionsCount || 0) : 0
      });
    }

    const statusOrder = { present: 0, partial: 1, absent: 2 };
    students.sort((a, b) => {
      const sd = statusOrder[a.status] - statusOrder[b.status];
      if (sd !== 0) return sd;
      const gd = String(a.group || '').localeCompare(String(b.group || ''), 'ru');
      if (gd !== 0) return gd;
      return String(a.fio || '').localeCompare(String(b.fio || ''), 'ru');
    });

    const invitedCount = students.length;
    const presentCount = students.filter(s => s.status === 'present').length;
    const partialCount = students.filter(s => s.status === 'partial').length;
    const absentCount = students.filter(s => s.status === 'absent').length;
    const attendedCount = presentCount + partialCount;
    const attendancePct = invitedCount ? Math.round((attendedCount / invitedCount) * 100) : 0;
    const attendedList = students.filter(s => s.status !== 'absent');
    const avgStayMs = attendedList.length
      ? Math.round(attendedList.reduce((acc, s) => acc + s.totalMs, 0) / attendedList.length)
      : 0;
    const handsTotal = students.reduce((acc, s) => acc + s.handsRaised, 0);

    const groupNames = [...new Set([...(r.groups || []), ...students.map(s => s.group).filter(Boolean)])];
    const groupStats = groupNames.map(g => {
      const inG = students.filter(s => s.group === g);
      const attG = inG.filter(s => s.status !== 'absent').length;
      return {
        group: g,
        invited: inG.length,
        attended: attG,
        absent: inG.length - attG,
        pct: inG.length ? Math.round((attG / inG.length) * 100) : 0
      };
    });

    return {
      id: r.id,
      ch: r.ch,
      subjectId: r.subjectId,
      subjectTitle: r.subjectTitle,
      groups: r.groups,
      teacherId: r.teacherId,
      teacherFio: r.teacherFio,
      title: r.title,
      mode: r.mode,
      status: 'ended',
      createdAt: r.createdAt,
      endedAt,
      durationMs,
      peakParticipants: r.peakParticipants || 0,
      allowRecording: r.allowRecording !== false,
      recordingPending: Boolean(r.allowRecording !== false && !r.recording && r.recordingPending),
      recording: r.recording ? { ...r.recording } : null,
      stats: {
        durationMs,
        invitedCount,
        attendedCount,
        presentCount,
        partialCount,
        absentCount,
        attendancePct,
        avgStayMs,
        peakParticipants: r.peakParticipants || 0,
        chatCount: r.chatCount || r.messages.length,
        reactionsCount: r.reactionsCount || 0,
        handsTotal,
        groupStats
      },
      students,
      messages: r.messages.slice(-MAX_REPORT_MESSAGES)
    };
  }

  function historyListItem(h, viewer) {
    const canViewReport = Boolean(viewer && viewer.role === 'teacher' && viewer.id === h.teacherId);
    const isStudentViewer = Boolean(viewer && viewer.role === 'student' && canAccessHistory(viewer, h));
    const base = {
      id: h.id,
      ch: h.ch,
      subjectId: h.subjectId,
      subjectTitle: h.subjectTitle,
      groups: h.groups || [],
      teacherId: h.teacherId,
      teacherFio: h.teacherFio,
      title: h.title,
      mode: h.mode,
      status: 'ended',
      createdAt: h.createdAt,
      endedAt: h.endedAt,
      durationMs: h.durationMs || Math.max(0, (h.endedAt || 0) - (h.createdAt || 0)),
      peakParticipants: h.peakParticipants || 0,
      hasReport: canViewReport,
      canView: canViewReport || isStudentViewer,
      allowRecording: h.allowRecording !== false,
      hasRecording: Boolean(h.recording && h.recording.id),
      recordingPending: isRecPending(h)
    };
    if (canViewReport && h.stats) {
      base.stats = h.stats;
    } else if (isStudentViewer) {
      const mine = Array.isArray(h.students) ? h.students.find(s => s.userId === viewer.id) : null;
      base.myAttendance = mine
        ? { status: mine.status, totalMs: mine.totalMs || 0, stayPct: mine.stayPct || 0 }
        : { status: 'absent', totalMs: 0, stayPct: 0 };
    }
    return base;
  }

  function sendSse(res, event, data) {
    if (!res || res.destroyed || res.writableEnded) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function broadcast(confId, event, data, filterFn = null) {
    for (const c of [...streams]) {
      if (c.confId !== confId) continue;
      if (filterFn && !filterFn(c)) continue;
      if (!sendSse(c.res, event, data)) {
        streams.delete(c);
      }
    }
  }

  function peerPublic(p, r) {
    return {
      userId: p.userId,
      fio: p.fio,
      role: p.role,
      group: p.group || '',
      micOn: Boolean(p.micOn),
      micLocked: Boolean(r && r.micBlockedIds && r.micBlockedIds.has(p.userId)),
      camOn: Boolean(p.camOn),
      screenOn: Boolean(p.screenOn),
      handRaised: Boolean(p.handRaised),
      handRaisedAt: p.handRaised ? (p.handRaisedAt || 0) : 0,
      joinedAt: p.joinedAt,
      sessionGen: p.sessionGen || 1
    };
  }

  function roomSummary(r, viewer) {
    const participants = [...r.peers.values()].map(p => peerPublic(p, r));
    const isHost = Boolean(viewer && viewer.id === r.teacherId);
    const screenDeniedIds = r.screenDeniedIds ? [...r.screenDeniedIds] : [];
    const micBlockedIds = r.micBlockedIds ? [...r.micBlockedIds] : [];
    const canShareScreen = Boolean(
      isHost ||
      (viewer && canUserShareScreen(r, viewer.id))
    );
    const micLocked = Boolean(!isHost && viewer && r.micBlockedIds && r.micBlockedIds.has(viewer.id));
    const isBanned = Boolean(!isHost && viewer && r.bannedUsers && r.bannedUsers.has(viewer.id));
    const bannedUsers = isHost && r.bannedUsers
      ? [...r.bannedUsers.values()].map(b => ({
          userId: b.userId,
          fio: b.fio,
          group: b.group || '',
          bannedAt: b.bannedAt || 0
        }))
      : undefined;
    return {
      id: r.id,
      ch: r.ch,
      subjectId: r.subjectId,
      subjectTitle: r.subjectTitle,
      groups: r.groups,
      teacherId: r.teacherId,
      teacherFio: r.teacherFio,
      title: r.title,
      mode: r.mode,
      status: r.status,
      allowStudentScreen: Boolean(r.allowStudentScreen),
      allowRecording: r.allowRecording !== false,
      autoRecord: Boolean(r.allowRecording !== false && r.autoRecord),
      recordingActive: Boolean(r.recordingActive),
      recordingStartedAt: r.recordingActive ? (r.recordingStartedAt || 0) : 0,
      hasRecording: Boolean(r.recording && r.recording.id),
      screenAllowedIds: [...r.screenAllowedIds],
      screenDeniedIds,
      micBlockedIds,
      canShareScreen,
      micLocked,
      isHost,
      isBanned,
      ...(bannedUsers ? { bannedUsers } : {}),
      createdAt: r.createdAt,
      endedAt: r.endedAt || 0,
      participantCount: participants.length,
      peakParticipants: r.peakParticipants || participants.length,
      participants,
      screenSharerId: participants.find(p => p.screenOn)?.userId || ''
    };
  }

  function roomFull(r, viewer) {
    return {
      ...roomSummary(r, viewer),
      messages: r.messages.slice(-MAX_CHAT_HISTORY),
      iceServers: buildIceServers(viewer)
    };
  }

  function canAccessRoom(u, r) {
    if (!u || !r) return false;
    if (u.id === r.teacherId) return true;
    const a = access(u, r.ch);
    return Boolean(a && a.ok);
  }

  function canUserShareScreen(r, userId) {
    if (!r || !userId) return false;
    if (userId === r.teacherId) return true;
    if (r.screenDeniedIds && r.screenDeniedIds.has(userId)) return false;
    return Boolean(r.allowStudentScreen || r.screenAllowedIds.has(userId));
  }

  function removePeer(r, userId, reason = 'left') {
    if (!r || !r.peers.has(userId)) return false;
    recordAttendanceLeave(r, userId, Date.now());
    r.peers.delete(userId);
    if (r.pendingSignals) r.pendingSignals.delete(userId);
    for (const c of streams) {
      if (c.confId === r.id && c.userId === userId) {
        try { c.res.end(); } catch {}
        streams.delete(c);
      }
    }
    broadcast(r.id, 'peer_left', { confId: r.id, userId, reason, participantCount: r.peers.size });
    if (notifyUsers) notifyUsers(audienceIds(r), 'conf_update', { id: r.id, participantCount: r.peers.size });
    return true;
  }

  function finishRoom(r, reason = 'host_ended', opts = null) {
    if (!r || r.status !== 'live') return r;
    r.status = 'ended';
    r.endedAt = Date.now();
    if (opts && opts.recordingPending && r.allowRecording !== false && !r.recording) {
      r.recordingPending = true;
    }
    const summary = buildFinishedReport(r, r.endedAt);
    broadcast(r.id, 'conf_ended', { confId: r.id, endedAt: r.endedAt, reason });
    if (notifyUsers) notifyUsers(audienceIds(r), 'conf_ended', { confId: r.id, endedAt: r.endedAt, reason });
    for (const c of [...streams]) {
      if (c.confId === r.id) {
        try { c.res.end(); } catch {}
        streams.delete(c);
      }
    }
    r.peers.clear();
    if (r.pendingSignals) r.pendingSignals.clear();
    live.delete(r.id);
    const list = historyStore();
    list.unshift(summary);
    if (list.length > MAX_CONF_HISTORY) {
      const dropped = list.splice(MAX_CONF_HISTORY);
      for (const item of dropped) {
        if (item && item.recording) removeRecordingFile(item.recording);
      }
    }
    persistHistory();
    return summary;
  }

  // Пинг SSE каждые 12с держит соединение через прокси стабильным и очищает «подвисших» участников
  const timer = setInterval(() => {
    const now = Date.now();
    for (const c of [...streams]) {
      try {
        c.res.write(': ping\n\n');
        const r = live.get(c.confId);
        const p = r && r.peers.get(c.userId);
        if (p) p.lastSeen = now;
      } catch {
        streams.delete(c);
      }
    }
    for (const r of live.values()) {
      for (const [uid, p] of [...r.peers.entries()]) {
        const hasStream = [...streams].some(c => c.confId === r.id && c.userId === uid);
        if (!hasStream && now - (p.lastSeen || 0) > STALE_PEER_MS) {
          removePeer(r, uid, 'timeout');
        }
      }
    }
  }, 12_000);
  timer.unref();

  async function handle(p, req, res, u, body, url) {
    if (!p.startsWith('/api/message/conf')) return false;

    // --- Потоковый просмотр/скачивание записи конференции (Range 206, подписанный билет ?t=... ИЛИ Bearer-токен) ---
    const recMatch = /^\/api\/message\/conf\/recording\/([a-f0-9]{24})$/.exec(p);
    if (recMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const recId = recMatch[1];
      const ticket = String((url && url.searchParams.get('t')) || '').trim();
      const found = findRecordingOwner(recId);
      if (!found || !found.target || !found.target.recording) return bad(res, 404, 'Запись не найдена');
      let allowed = false;
      if (ticket) {
        const meta = recordingTickets.get(ticket);
        if (meta && meta.recId === recId && meta.exp > Date.now()) {
          allowed = true;
        } else if (meta && meta.exp <= Date.now()) {
          recordingTickets.delete(ticket);
        }
      }
      if (!allowed && u) {
        allowed = found.isLive ? canAccessRoom(u, found.target) : canAccessHistory(u, found.target);
      }
      if (!allowed) return bad(res, u ? 403 : 401, u ? 'Нет доступа к этой записи' : 'Не авторизован');
      const forceDownload = Boolean(url && url.searchParams.get('download') === '1');
      return streamRecordingFile(req, res, found.target.recording, found.target.title, forceDownload);
    }

    if (!u) return bad(res, 401, 'Не авторизован');
    if (u.role === 'staff') return bad(res, 403, 'Конференции доступны преподавателям и студентам');

    // --- Загрузка видеозаписи конференции (только преподаватель-организатор, если запись не отключена) ---
    if (p === '/api/message/conf/recording' && req.method === 'POST') {
      if (u.role !== 'teacher') { req.resume(); return bad(res, 403, 'Сохранять запись может только преподаватель'); }
      const confId = String((url && url.searchParams.get('id')) || '').trim();
      const durationMs = Number((url && url.searchParams.get('durationMs')) || 0);
      const mime = normalizeRecMime((url && url.searchParams.get('mime')) || req.headers['content-type']);
      if (!confId) { req.resume(); return bad(res, 400, 'Укажите конференцию'); }
      if (!mime) { req.resume(); return bad(res, 400, 'Неподдерживаемый формат записи'); }
      const liveRoom = live.get(confId);
      const histItem = liveRoom ? null : historyStore().find(h => h.id === confId);
      const target = liveRoom || histItem;
      if (!target) { req.resume(); return bad(res, 404, 'Конференция не найдена'); }
      if (target.teacherId !== u.id) { req.resume(); return bad(res, 403, 'Нет доступа к чужой конференции'); }
      if (target.allowRecording === false) { req.resume(); return bad(res, 403, 'Запись для этой конференции отключена'); }
      return saveUploadedRecording(req, res, target, Boolean(liveRoom), confId, mime, durationMs, u);
    }

    // --- Удаление записи конференции преподавателем ---
    if (p === '/api/message/conf/recording/delete' && req.method === 'POST') {
      if (u.role !== 'teacher') return bad(res, 403, 'Удалять запись может только преподаватель');
      const confId = String(body.confId || '').trim();
      if (!confId) return bad(res, 400, 'Укажите конференцию');
      const liveRoom = live.get(confId);
      const histItem = liveRoom ? null : historyStore().find(h => h.id === confId);
      const target = liveRoom || histItem;
      if (!target) return bad(res, 404, 'Конференция не найдена');
      if (target.teacherId !== u.id) return bad(res, 403, 'Нет доступа к чужой конференции');
      if (target.recording) {
        removeRecordingFile(target.recording);
        target.recording = null;
      }
      target.recordingPending = false;
      if (liveRoom) {
        liveRoom.recordingActive = false;
        liveRoom.recordingStartedAt = 0;
        broadcast(liveRoom.id, 'conf_update', {
          confId: liveRoom.id,
          allowStudentScreen: liveRoom.allowStudentScreen,
          screenAllowedIds: [...liveRoom.screenAllowedIds],
          screenDeniedIds: liveRoom.screenDeniedIds ? [...liveRoom.screenDeniedIds] : [],
          micBlockedIds: liveRoom.micBlockedIds ? [...liveRoom.micBlockedIds] : [],
          allowRecording: liveRoom.allowRecording !== false,
          recordingActive: false,
          recordingStartedAt: 0,
          hasRecording: false
        });
      } else {
        persistHistory();
        if (notifyUsers) notifyUsers(audienceIds(target), 'conf_recording_ready', { confId, hasRecording: false });
      }
      return ok(res, { ok: true });
    }

    // --- Список активных и завершённых конференций ---
    if (p === '/api/message/conf/list' && req.method === 'GET') {
      const mySpaces = spacesOf(u);
      const allowedCh = new Set(mySpaces.map(s => s.id));
      const activeList = [...live.values()]
        .filter(r => r.teacherId === u.id || allowedCh.has(r.ch))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(r => roomSummary(r, u));
      const historyList = historyStore()
        .filter(h => h.teacherId === u.id || allowedCh.has(h.ch) || canAccessHistory(u, h))
        .slice(0, 30)
        .map(h => historyListItem(h, u));
      return ok(res, { active: activeList, history: historyList });
    }

    // --- Просмотр завершённой конференции:
    //     преподаватель-организатор — полный отчёт посещаемости + запись;
    //     студент предмета — ТОЛЬКО запись конференции и своё собственное время присутствия (без данных других студентов!) ---
    if (p === '/api/message/conf/report' && req.method === 'GET') {
      const confId = String(url.searchParams.get('id') || '').trim();
      if (!confId) return bad(res, 400, 'Укажите конференцию');
      const found = historyStore().find(h => h.id === confId);
      if (!found) return bad(res, 404, 'Отчёт по этой конференции не найден');
      if (u.role === 'teacher') {
        if (found.teacherId !== u.id) return bad(res, 403, 'Нет доступа к отчёту чужой конференции');
        const report = Object.assign({}, found, {
          allowRecording: found.allowRecording !== false,
          recordingPending: isRecPending(found),
          recording: found.recording ? issueRecordingTicket(found.recording, found.id, u.id) : null
        });
        return ok(res, { role: 'teacher', report });
      }
      if (u.role === 'student') {
        if (!canAccessHistory(u, found)) return bad(res, 403, 'Нет доступа к этой конференции');
        return ok(res, { role: 'student', report: buildStudentReport(found, u) });
      }
      return bad(res, 403, 'Нет доступа');
    }

    // --- Создание конференции (только преподаватель своего предмета) ---
    if (p === '/api/message/conf/create' && req.method === 'POST') {
      if (u.role !== 'teacher') return bad(res, 403, 'Создавать конференции может только преподаватель');
      const ch = String(body.ch || '').trim();
      const a = access(u, ch);
      if (!a.ok || !a.manage || a.kind !== 'space') {
        return bad(res, 403, 'Выберите свой предмет для создания конференции');
      }
      const mode = MODES.has(body.mode) ? body.mode : 'audio_lecture';
      const defaultTitle = mode === 'audio_lecture'
        ? `Аудиолекция: ${subjName(a.subject.id)}`
        : mode === 'practice'
          ? `Практика: ${subjName(a.subject.id)}`
          : `Видеоконференция: ${subjName(a.subject.id)}`;
      const title = clip(body.title, MAX_TITLE) || defaultTitle;
      const space = spacesOf(u).find(s => s.id === ch);
      const groups = space ? space.groups : [];
      const id = 'conf-' + crypto.randomBytes(6).toString('hex');
      const allowRecording = body.allowRecording !== false;
      const autoRecord = Boolean(allowRecording && body.autoRecord);
      const room = {
        id,
        ch,
        subjectId: a.subject.id,
        subjectTitle: subjName(a.subject.id),
        groups,
        teacherId: u.id,
        teacherFio: teacherFio(u.id),
        title,
        mode,
        status: 'live',
        allowStudentScreen: Boolean(body.allowStudentScreen),
        allowRecording,
        autoRecord,
        recordingActive: false,
        recordingStartedAt: 0,
        recording: null,
        screenAllowedIds: new Set(),
        screenDeniedIds: new Set(),
        micBlockedIds: new Set(),
        bannedUsers: new Map(),
        createdAt: Date.now(),
        endedAt: 0,
        peakParticipants: 0,
        peers: new Map(),
        attendance: new Map(),
        pendingSignals: new Map(),
        messages: [],
        chatCount: 0,
        reactionsCount: 0
      };
      live.set(id, room);
      try {
        notifySubject(a.subject, {
          type: 'conf',
          kind: mode,
          title,
          subj: room.subjectTitle,
          from: u.fio,
          confId: id
        });
        if (markDirty) markDirty();
      } catch {}
      if (notifyUsers) notifyUsers(audienceIds(room), 'conf_live', { room: bannerSummary(room) });
      return ok(res, { room: roomFull(room, u) });
    }

    // --- Подключение к конференции ---
    if (p === '/api/message/conf/join' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или уже завершена');
      if (!canAccessRoom(u, r)) return bad(res, 403, 'Нет доступа к этой конференции');
      if (r.bannedUsers && r.bannedUsers.has(u.id)) {
        return bad(res, 403, 'Преподаватель отстранил вас от этого занятия');
      }

      const now = Date.now();
      const isHost = u.id === r.teacherId;
      const isMicLocked = Boolean(!isHost && r.micBlockedIds && r.micBlockedIds.has(u.id));
      const defaultMic = isHost ? true : (r.mode !== 'audio_lecture');
      const micOn = isMicLocked ? false : (typeof body.micOn === 'boolean' ? body.micOn : defaultMic);
      const camOn = typeof body.camOn === 'boolean' ? body.camOn : false;
      const existing = r.peers.get(u.id);
      const displayFio = u.fio || [u.lastName, u.firstName, u.middleName].filter(Boolean).join(' ') || u.login || u.id;
      const peer = {
        userId: u.id,
        fio: displayFio,
        role: u.role,
        group: u.group || '',
        micOn,
        camOn,
        screenOn: Boolean(existing && existing.screenOn && canUserShareScreen(r, u.id)),
        handRaised: Boolean(existing && existing.handRaised),
        handRaisedAt: existing && existing.handRaised ? (existing.handRaisedAt || now) : 0,
        joinedAt: existing ? existing.joinedAt : now,
        sessionGen: existing ? ((existing.sessionGen || 1) + 1) : 1,
        lastSeen: now
      };
      r.peers.set(u.id, peer);
      recordAttendanceJoin(r, peer, now);
      if (r.peers.size > r.peakParticipants) r.peakParticipants = r.peers.size;

      broadcast(r.id, existing ? 'peer_state' : 'peer_joined', {
        confId: r.id,
        peer: peerPublic(peer, r),
        participantCount: r.peers.size
      }, c => c.userId !== u.id);
      if (notifyUsers) notifyUsers(audienceIds(r), 'conf_update', { id: r.id, participantCount: r.peers.size });

      return ok(res, { room: roomFull(r, u), self: peerPublic(peer, r) });
    }

    // --- Выход из конференции ---
    if (p === '/api/message/conf/leave' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const r = live.get(confId);
      if (r) removePeer(r, u.id, 'left');
      return ok(res, { ok: true });
    }

    // --- Обновление своего состояния (микрофон, камера, демонстрация экрана, поднятая рука) ---
    if (p === '/api/message/conf/state' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или уже завершена');
      const peer = r.peers.get(u.id);
      if (!peer) return bad(res, 403, 'Вы не подключены к конференции');

      const att = ensureAttendanceRec(r, peer);
      if (typeof body.micOn === 'boolean') {
        if (body.micOn && u.id !== r.teacherId && r.micBlockedIds && r.micBlockedIds.has(u.id)) {
          return bad(res, 403, 'Преподаватель запретил вам включать микрофон');
        }
        peer.micOn = body.micOn;
        if (body.micOn && att) att.hadMic = true;
      }
      if (typeof body.camOn === 'boolean') {
        peer.camOn = body.camOn;
        if (body.camOn && att) att.hadCam = true;
      }
      if (typeof body.handRaised === 'boolean') {
        const wasRaised = Boolean(peer.handRaised);
        peer.handRaised = body.handRaised;
        if (body.handRaised) {
          if (!wasRaised || !peer.handRaisedAt) peer.handRaisedAt = Date.now();
          if (!wasRaised && att) att.handsRaised += 1;
        } else {
          peer.handRaisedAt = 0;
        }
      }
      if (typeof body.screenOn === 'boolean') {
        if (body.screenOn && !canUserShareScreen(r, u.id)) {
          return bad(res, 403, 'Демонстрация экрана для студентов сейчас отключена преподавателем');
        }
        // Если кто-то другой в этот момент демонстрирует экран и преподаватель запускает свой — приоритет преподавателю
        if (body.screenOn) {
          for (const other of r.peers.values()) {
            if (other.userId !== u.id && other.screenOn) {
              other.screenOn = false;
              broadcast(r.id, 'force_stop_screen', { confId: r.id, by: u.fio }, c => c.userId === other.userId);
              broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(other, r) });
            }
          }
          if (att) att.hadScreen = true;
        }
        peer.screenOn = body.screenOn;
      }
      peer.lastSeen = Date.now();
      broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
      return ok(res, { self: peerPublic(peer, r) });
    }

    // --- Модерация конференции преподавателем (права экрана, выключение микрофонов) ---
    if (p === '/api/message/conf/moderate' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или уже завершена');
      if (u.id !== r.teacherId) return bad(res, 403, 'Управлять конференцией может только её преподаватель');

      const action = String(body.action || '');
      const targetId = String(body.targetId || '');

      if (!r.screenDeniedIds) r.screenDeniedIds = new Set();
      if (!r.micBlockedIds) r.micBlockedIds = new Set();

      if (action === 'allow_student_screen') {
        r.allowStudentScreen = Boolean(body.on);
        r.screenDeniedIds.clear();
        if (!r.allowStudentScreen) {
          for (const peer of r.peers.values()) {
            if (peer.userId !== r.teacherId && peer.screenOn && !r.screenAllowedIds.has(peer.userId)) {
              peer.screenOn = false;
              broadcast(r.id, 'force_stop_screen', { confId: r.id, by: u.fio }, c => c.userId === peer.userId);
              broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
            }
          }
        }
      } else if (action === 'grant_screen') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (targetId === r.teacherId) return bad(res, 400, 'Некорректное действие для организатора');
        r.screenDeniedIds.delete(targetId);
        r.screenAllowedIds.add(targetId);
      } else if (action === 'revoke_screen') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (targetId === r.teacherId) return bad(res, 400, 'Некорректное действие для организатора');
        r.screenAllowedIds.delete(targetId);
        if (r.allowStudentScreen) r.screenDeniedIds.add(targetId);
        const peer = r.peers.get(targetId);
        if (peer && peer.screenOn) {
          peer.screenOn = false;
          broadcast(r.id, 'force_stop_screen', { confId: r.id, by: u.fio }, c => c.userId === targetId);
          broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
        }
      } else if (action === 'mute_user') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        const peer = r.peers.get(targetId);
        if (peer && peer.userId !== r.teacherId) {
          peer.micOn = false;
          broadcast(r.id, 'force_mute', { confId: r.id, by: u.fio, locked: false }, c => c.userId === targetId);
          broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
        }
      } else if (action === 'lock_mic') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (targetId === r.teacherId) return bad(res, 400, 'Нельзя ограничить микрофон организатора');
        r.micBlockedIds.add(targetId);
        const peer = r.peers.get(targetId);
        if (peer) {
          peer.micOn = false;
          broadcast(r.id, 'force_mute', { confId: r.id, by: u.fio, locked: true }, c => c.userId === targetId);
          broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
        }
      } else if (action === 'unlock_mic') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        r.micBlockedIds.delete(targetId);
        broadcast(r.id, 'mic_unlocked', { confId: r.id, by: u.fio }, c => c.userId === targetId);
        const peer = r.peers.get(targetId);
        if (peer) broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
      } else if (action === 'request_unmute') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (targetId === r.teacherId) return bad(res, 400, 'Некорректное действие для организатора');
        const peer = r.peers.get(targetId);
        if (!peer) return bad(res, 404, 'Участник не в конференции');
        if (r.micBlockedIds.has(targetId)) r.micBlockedIds.delete(targetId);
        broadcast(r.id, 'request_unmute', { confId: r.id, by: u.fio }, c => c.userId === targetId);
      } else if (action === 'stop_cam') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (targetId === r.teacherId) return bad(res, 400, 'Нельзя выключить камеру организатора');
        const peer = r.peers.get(targetId);
        if (peer && peer.camOn) {
          peer.camOn = false;
          broadcast(r.id, 'force_stop_cam', { confId: r.id, by: u.fio }, c => c.userId === targetId);
          broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
        }
      } else if (action === 'mute_all') {
        for (const peer of r.peers.values()) {
          if (peer.userId !== r.teacherId && peer.micOn) {
            peer.micOn = false;
            broadcast(r.id, 'force_mute', { confId: r.id, by: u.fio, locked: false }, c => c.userId === peer.userId);
            broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
          }
        }
      } else if (action === 'lower_hand') {
        const peer = r.peers.get(targetId);
        if (peer) {
          peer.handRaised = false;
          peer.handRaisedAt = 0;
          broadcast(r.id, 'force_lower_hand', { confId: r.id, by: u.fio }, c => c.userId === targetId);
          broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
        }
      } else if (action === 'lower_all_hands') {
        for (const peer of r.peers.values()) {
          if (peer.handRaised) {
            peer.handRaised = false;
            peer.handRaisedAt = 0;
            broadcast(r.id, 'force_lower_hand', { confId: r.id, by: u.fio }, c => c.userId === peer.userId);
            broadcast(r.id, 'peer_state', { confId: r.id, peer: peerPublic(peer, r) });
          }
        }
      } else if (action === 'set_recording') {
        const wantOn = Boolean(body.on);
        if (wantOn && r.allowRecording === false) {
          return bad(res, 403, 'Запись для этой конференции отключена');
        }
        r.recordingActive = wantOn;
        r.recordingStartedAt = wantOn ? Date.now() : 0;
      } else if (action === 'kick_user') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (targetId === r.teacherId) return bad(res, 400, 'Нельзя удалить организатора конференции');
        const peer = r.peers.get(targetId);
        if (!peer) return bad(res, 404, 'Участник не в конференции');
        broadcast(r.id, 'force_kicked', { confId: r.id, by: u.fio, title: r.title, banned: false }, c => c.userId === targetId);
        removePeer(r, targetId, 'kicked');
      } else if (action === 'ban_user') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (targetId === r.teacherId) return bad(res, 400, 'Нельзя отстранить организатора конференции');
        const peer = r.peers.get(targetId);
        const att = r.attendance && r.attendance.get(targetId);
        const db = getDB && getDB();
        const dbUser = !peer && !att && db && Array.isArray(db.users)
          ? db.users.find(x => x.id === targetId && x.role === 'student')
          : null;
        if (!peer && !att && !dbUser) return bad(res, 404, 'Участник не найден');
        if (!r.bannedUsers) r.bannedUsers = new Map();
        const banInfo = {
          userId: targetId,
          fio: (peer && peer.fio) || (att && att.fio) || displayNameOf(dbUser) || targetId,
          group: (peer && peer.group) || (att && att.group) || (dbUser && dbUser.group) || '',
          bannedAt: Date.now(),
          bannedBy: u.fio
        };
        r.bannedUsers.set(targetId, banInfo);
        r.screenAllowedIds.delete(targetId);
        r.screenDeniedIds.delete(targetId);
        r.micBlockedIds.delete(targetId);
        if (peer) {
          broadcast(r.id, 'force_kicked', { confId: r.id, by: u.fio, title: r.title, banned: true }, c => c.userId === targetId);
          removePeer(r, targetId, 'banned');
        }
        if (notifyUsers) notifyUsers([targetId], 'conf_update', { id: r.id, title: r.title, by: u.fio, participantCount: r.peers.size, isBanned: true });
      } else if (action === 'unban_user') {
        if (!targetId) return bad(res, 400, 'Укажите участника');
        if (r.bannedUsers) r.bannedUsers.delete(targetId);
        if (notifyUsers) notifyUsers([targetId], 'conf_update', { id: r.id, participantCount: r.peers.size, isBanned: false });
      } else {
        return bad(res, 400, 'Неизвестное действие');
      }

      broadcast(r.id, 'conf_update', {
        confId: r.id,
        allowStudentScreen: r.allowStudentScreen,
        screenAllowedIds: [...r.screenAllowedIds],
        screenDeniedIds: [...r.screenDeniedIds],
        micBlockedIds: [...r.micBlockedIds],
        allowRecording: r.allowRecording !== false,
        recordingActive: Boolean(r.recordingActive),
        recordingStartedAt: r.recordingActive ? (r.recordingStartedAt || 0) : 0,
        hasRecording: Boolean(r.recording && r.recording.id)
      });
      return ok(res, { room: roomSummary(r, u) });
    }

    // --- Завершение конференции преподавателем ---
    if (p === '/api/message/conf/end' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const r = live.get(confId);
      if (!r) return bad(res, 404, 'Конференция не найдена');
      if (u.id !== r.teacherId) return bad(res, 403, 'Завершить конференцию может только преподаватель');
      const summary = finishRoom(r, 'host_ended', { recordingPending: Boolean(body.recordingPending) });
      const withRec = Object.assign({}, summary, {
        recordingPending: isRecPending(summary),
        recording: summary.recording ? issueRecordingTicket(summary.recording, summary.id, u.id) : null
      });
      return ok(res, { summary: withRec });
    }

    // --- Чат внутри конференции ---
    if (p === '/api/message/conf/chat' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или завершена');
      if (!r.peers.has(u.id)) return bad(res, 403, 'Подключитесь к конференции, чтобы писать в чат');
      const text = clip(body.text, MAX_CHAT);
      if (!text) return bad(res, 400, 'Пустое сообщение');
      const msg = {
        id: 'cm-' + crypto.randomBytes(5).toString('hex'),
        from: u.id,
        fio: u.fio,
        role: u.role,
        text,
        at: Date.now()
      };
      r.messages.push(msg);
      r.chatCount = (r.chatCount || 0) + 1;
      const chatAtt = r.attendance && r.attendance.get(u.id);
      if (chatAtt) chatAtt.chatCount += 1;
      if (r.messages.length > MAX_CHAT_HISTORY) r.messages.splice(0, r.messages.length - MAX_CHAT_HISTORY);
      broadcast(r.id, 'conf_chat', { confId: r.id, message: msg });
      return ok(res, { message: msg });
    }

    // --- Быстрые реакции в эфире (👍 👏 ❤️ 🔥 ❓) ---
    if (p === '/api/message/conf/react' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const emoji = String(body.emoji || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или завершена');
      if (!r.peers.has(u.id)) return bad(res, 403, 'Подключитесь к конференции');
      if (!REACTIONS.has(emoji)) return bad(res, 400, 'Недопустимая реакция');
      const peer = r.peers.get(u.id);
      if (peer) peer.lastSeen = Date.now();
      r.reactionsCount = (r.reactionsCount || 0) + 1;
      const reactAtt = r.attendance && r.attendance.get(u.id);
      if (reactAtt) reactAtt.reactionsCount += 1;
      broadcast(r.id, 'conf_reaction', { confId: r.id, userId: u.id, fio: u.fio, emoji, at: Date.now() });
      return ok(res, { ok: true });
    }

    // --- Резервная рассылка статуса активной речи через SSE (если у части пиров P2P DataChannel ещё не открылся) ---
    if (p === '/api/message/conf/speaking' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или завершена');
      const peer = r.peers.get(u.id);
      if (!peer) return bad(res, 403, 'Вы не подключены к конференции');
      peer.lastSeen = Date.now();
      const on = Boolean(body.on && peer.micOn !== false);
      const rawLvl = Number(body.lvl);
      const lvl = on && Number.isFinite(rawLvl) ? Math.round(Math.min(1, Math.max(0.03, rawLvl)) * 100) / 100 : 0;
      const rawSeq = Number(body.seq);
      const seq = Number.isFinite(rawSeq) ? Math.max(0, Math.floor(rawSeq)) : 0;
      broadcast(r.id, 'peer_speaking', { confId: r.id, userId: u.id, on, lvl, seq }, c => c.userId !== u.id);
      return ok(res, { ok: true });
    }

    // --- WebRTC сигналинг (offer / answer / ice + метаданные треков cam/screen) ---
    if (p === '/api/message/conf/signal' && req.method === 'POST') {
      const confId = String(body.confId || '').trim();
      const to = String(body.to || '').trim();
      const type = String(body.type || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или завершена');
      if (!r.peers.has(u.id)) return bad(res, 403, 'Вы не подключены к конференции');
      if (!to || to === u.id || !r.peers.has(to)) return bad(res, 404, 'Собеседник не в конференции');
      if (!SIGNAL_TYPES.has(type) || !body.data || typeof body.data !== 'object') {
        return bad(res, 400, 'Некорректный WebRTC-сигнал');
      }
      if (type === 'ice_batch' && (!Array.isArray(body.data.candidates) || !body.data.candidates.length || body.data.candidates.length > 64)) {
        return bad(res, 400, 'Некорректный пакет ICE-кандидатов');
      }
      const meta = body.meta && typeof body.meta === 'object' ? body.meta : null;
      const serialized = JSON.stringify({ data: body.data, meta });
      if (serialized.length > MAX_SIGNAL_BYTES) return bad(res, 413, 'Слишком большой сигнал');
      const peer = r.peers.get(u.id);
      if (peer) peer.lastSeen = Date.now();
      const payload = {
        confId: r.id,
        from: u.id,
        type,
        data: body.data,
        ...(meta ? { meta } : {})
      };
      let delivered = false;
      for (const c of [...streams]) {
        if (c.confId === r.id && c.userId === to) {
          if (sendSse(c.res, 'signal', payload)) {
            delivered = true;
          } else {
            streams.delete(c);
          }
        }
      }
      // Если SSE-поток собеседника ещё открывается после /join или оборвался — буферизуем сигнал, чтобы не терять offer/answer/ICE
      if (!delivered) {
        if (!r.pendingSignals) r.pendingSignals = new Map();
        const now = Date.now();
        const q = (r.pendingSignals.get(to) || []).filter(item => now - item.at < PENDING_SIGNAL_TTL_MS);
        q.push({ at: now, payload });
        if (q.length > MAX_PENDING_SIGNALS) {
          // При переполнении сначала отбрасываем старые ICE-кандидаты, сохраняя offer/answer/meta
          while (q.length > MAX_PENDING_SIGNALS) {
            const iceIdx = q.findIndex(item => item.payload && (item.payload.type === 'ice' || item.payload.type === 'ice_batch'));
            if (iceIdx >= 0) q.splice(iceIdx, 1);
            else q.shift();
          }
        }
        r.pendingSignals.set(to, q);
      }
      return ok(res, { ok: true, queued: !delivered });
    }

    // --- SSE-поток событий конференции (авторизация через Authorization: Bearer) ---
    if (p === '/api/message/conf/events' && req.method === 'GET') {
      const confId = String(url.searchParams.get('id') || '').trim();
      const r = live.get(confId);
      if (!r || r.status !== 'live') return bad(res, 404, 'Конференция не найдена или завершена');
      if (!canAccessRoom(u, r)) return bad(res, 403, 'Нет доступа к этой конференции');
      if (r.bannedUsers && r.bannedUsers.has(u.id)) {
        return bad(res, 403, 'Преподаватель отстранил вас от этого занятия');
      }

      if (typeof req.setTimeout === 'function') req.setTimeout(0);
      if (typeof res.setTimeout === 'function') res.setTimeout(0);
      if (req.socket) {
        if (typeof req.socket.setKeepAlive === 'function') req.socket.setKeepAlive(true, 15_000);
        if (typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      // Закрываем прежний дублирующийся поток того же пользователя в этой же комнате
      for (const old of [...streams]) {
        if (old.confId === confId && old.userId === u.id) {
          try { old.res.end(); } catch {}
          streams.delete(old);
        }
      }
      const client = { res, confId, userId: u.id, role: u.role };
      streams.add(client);
      sendSse(res, 'connected', { room: roomFull(r, u) });
      // Мгновенно доставляем сигналы (offer/answer/ice), пришедшие пока SSE ещё устанавливался
      if (r.pendingSignals && r.pendingSignals.has(u.id)) {
        const now = Date.now();
        const queued = r.pendingSignals.get(u.id) || [];
        r.pendingSignals.delete(u.id);
        for (const item of queued) {
          if (now - item.at < PENDING_SIGNAL_TTL_MS) sendSse(res, 'signal', item.payload);
        }
      }

      req.on('close', () => {
        streams.delete(client);
        const cur = live.get(confId);
        if (!cur) return;
        const stillConnected = [...streams].some(c => c.confId === confId && c.userId === u.id);
        if (!stillConnected) {
          const peer = cur.peers.get(u.id);
          if (peer) peer.lastSeen = Date.now();
        }
      });
      return true;
    }

    return bad(res, 404, 'Не найдено');
  }

  // Экспортируем и хелпер для списка конференций внутри /api/message/list (если понадобится)
  handle.activeCountForUser = (u) => {
    if (!u || u.role === 'staff') return 0;
    const allowedCh = new Set(spacesOf(u).map(s => s.id));
    let n = 0;
    for (const r of live.values()) {
      if (r.bannedUsers && r.bannedUsers.has(u.id)) continue;
      if (r.teacherId === u.id || allowedCh.has(r.ch)) n++;
    }
    return n;
  };
  handle.activeForUser = (u) => {
    if (!u || u.role === 'staff') return [];
    const allowedCh = new Set(spacesOf(u).map(s => s.id));
    return [...live.values()]
      .filter(r => r.status === 'live' && !(r.bannedUsers && r.bannedUsers.has(u.id)) && (r.teacherId === u.id || allowedCh.has(r.ch)))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(bannerSummary);
  };
  handle.activeForSpace = (ch, viewer) => {
    for (const r of live.values()) {
      if (r.ch === ch && r.status === 'live') {
        if (viewer && r.bannedUsers && r.bannedUsers.has(viewer.id)) return null;
        return r;
      }
    }
    return null;
  };

  return handle;
}

module.exports = { createConferences };
