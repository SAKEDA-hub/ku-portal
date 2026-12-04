'use strict';
/* Хранилище базы в JSON-файле, устойчивое к сбоям:
 *   запись атомарная — во временный файл, fsync, переименование (при падении посреди записи старый файл цел);
 *   раз в сутки — копия в backupDir (db-ГГГГ-ММ-ДД.json): состояние до первой записи за день, не перезаписывается;
 *   хранится keep последних;
 *   испорченный файл (не JSON или не проходит valid) не заменяется пустой базой: он откладывается
 *   (db.json.corrupt-<время>) и база берётся из последней копии; если копий нет — запуск останавливается с ошибкой,
 *   файл остаётся как был; файла нет, а копии есть — база тоже берётся из копии (пустая — только при первом запуске).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { randomUUID } = crypto;

function encryptionKey() {
  const value = process.env.KU_DATA_ENCRYPTION_KEY || '';
  if (!value) return null;
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('KU_DATA_ENCRYPTION_KEY должен содержать 64 шестнадцатеричных символа');
  return Buffer.from(value, 'hex');
}
function isEncrypted(value) { return !!value && typeof value === 'object' && value._kuEncrypted === 1 && value.alg === 'A256GCM'; }
function encodeStoredJson(data, key = encryptionKey()) {
  const plain = JSON.stringify(data);
  if (!key) return plain;
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return JSON.stringify({ _kuEncrypted: 1, alg: 'A256GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') });
}
function decodeStoredJson(value, key = encryptionKey()) {
  const data = typeof value === 'string' ? JSON.parse(value) : value;
  if (!isEncrypted(data)) return data;
  if (!key) throw new Error('Для чтения зашифрованной базы задайте KU_DATA_ENCRYPTION_KEY');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(data.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(data.tag, 'base64'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data.data, 'base64')), decipher.final()]).toString('utf8'));
  } catch { throw new Error('Не удалось расшифровать базу: ключ неверен или данные изменены'); }
}
function readStoreJson(file) { return decodeStoredJson(fs.readFileSync(file, 'utf8')); }
function writeStoreJson(file, data, space) {
  const key = encryptionKey();
  if (!key) return writeJsonAtomic(file, data, space);
  const tmp = `${file}.${randomUUID()}.tmp`, fd = fs.openSync(tmp, 'wx', 0o600);
  try { try { fs.writeFileSync(fd, encodeStoredJson(data, key)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}

function writeJsonAtomic(file, data, space) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(data, null, space)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const tmpOf = (file) => `${file}.tmp`;
const today = () => new Date().toISOString().slice(0, 10);

function createStore({ file, backupDir, keep = 14, empty, valid = () => true, space = 1 }) {
  const name = path.basename(file, '.json');
  // DEMO always uses its isolated file-backed store under data/demo/. A hosting
  // panel may inherit legacy KU_DB_DRIVER variables; ignore them in DEMO mode.
  const driver = process.env.DEMO === '1' ? 'json' : String(process.env.KU_DB_DRIVER || 'json').toLowerCase();
  if (driver !== 'json') throw new Error('KU_DB_DRIVER=mysql больше не поддерживается — используйте PostgreSQL (KU_PORTAL_DRIVER=postgres) или файловое хранилище');
  const key = encryptionKey();
  const backups = () => (fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((f) => f.startsWith(name + '-') && f.endsWith('.json')).sort() : []);
  let backedUp = '';

  /* копия дня — текущий файл до записи; уже существующую за сегодня не трогаем */
  function backup() {
    const day = today();
    if (backedUp === day) return;
    if (!fs.existsSync(file)) return; // базы ещё нет — копировать нечего, копия будет при следующей записи
    const target = path.join(backupDir, `${name}-${day}.json`);
    if (!fs.existsSync(target)) {
      fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      writeStoreJson(target, readValid(file), space);
      const all = backups();
      for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.unlinkSync(path.join(backupDir, old));
    }
    backedUp = day;
  }
  function readValid(f) { const d = readStoreJson(f); if (!valid(d)) throw new Error('неверная структура'); return d; }
  function encryptLocalFiles() {
    if (!key) return;
    for (const f of [file, ...backups().map(name => path.join(backupDir, name))]) {
      try {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (!isEncrypted(raw)) writeStoreJson(f, readValid(f), space);
      } catch { /* обычная загрузка ниже решает, можно ли восстановиться из исправной копии */ }
    }
  }
  /* последняя исправная копия: восстановленные данные пишутся во временный файл, и только потом испорченный
     файл (если есть) откладывается — сбой посередине не оставит базу без файла */
  function restore(reason) {
    for (const b of backups().reverse()) {
      let data;
      try { data = readValid(path.join(backupDir, b)); } catch { continue; } // копия тоже испорчена — берём старше
      const tmp = tmpOf(file);
      writeStoreJson(tmp, data, space);
      const aside = fs.existsSync(file) ? `${file}.corrupt-${Date.now()}` : '';
      if (aside) fs.renameSync(file, aside);
      fs.renameSync(tmp, file);
      console.error(`[store] ${path.basename(file)}: ${reason} — восстановлено из ${b}${aside ? ', испорченный файл: ' + path.basename(aside) : ''}`);
      return data;
    }
    return null;
  }

  function load() {
    encryptLocalFiles();
    if (!fs.existsSync(file)) {
      if (!backups().length) return empty();
      const data = restore('файла нет');
      if (!data) throw new Error(`${path.basename(file)} отсутствует, исправной резервной копии нет`);
      return data;
    }
    try { return readValid(file); } catch (e) {
      const data = restore(`повреждён (${e.message})`);
      if (data) return data;
      throw new Error(`${path.basename(file)} повреждён и резервных копий нет — запуск остановлен, файл не тронут (${e.message})`);
    }
  }

  function replace(data) {
    writeStoreJson(file, data, space);
  }
  function save(data) {
    try { backup(); } catch (e) { console.error('[store] резервная копия:', e.message); }
    writeStoreJson(file, data, space);
  }

  function clearBackups() {
    for (const old of backups()) fs.unlinkSync(path.join(backupDir, old));
  }

  return { load, save, replace, clearBackups };
}

module.exports = { createStore, writeJsonAtomic, writeStoreJson, readStoreJson, isEncrypted, encodeStoredJson, decodeStoredJson, encryptionKey };
