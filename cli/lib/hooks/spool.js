'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_ENTRIES = 500;
const MAX_BYTES = 5 * 1024 * 1024;

function cacheHome() {
  return process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
}

function hookSpoolDir() {
  return path.resolve(process.env.CR_HOOK_SPOOL_DIR || path.join(cacheHome(), 'crewrouter', 'hook-spool'));
}

function ensureSpoolDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`spool 目录不是普通目录：${dir}`);
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  return dir;
}

function entryName(now, random) {
  const suffix = (typeof random === 'function' ? random : crypto.randomBytes)(4).toString('hex');
  return `${String(now).padStart(13, '0')}-${suffix}.json`;
}

function listSpoolEntries(dir = hookSpoolDir()) {
  let names;
  try { names = fs.readdirSync(dir); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  for (const name of names) {
    if (!/^\d{13}-[a-f0-9]+\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      entries.push({ file, name, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch { /* disappear during scan */ }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries;
}

function pruneSpool(dir, { maxEntries = MAX_ENTRIES, maxBytes = MAX_BYTES } = {}) {
  const entries = listSpoolEntries(dir);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  let count = entries.length;
  for (const entry of entries) {
    if (count <= maxEntries && total <= maxBytes) break;
    try { fs.unlinkSync(entry.file); } catch { continue; }
    count -= 1;
    total -= entry.size;
  }
  return listSpoolEntries(dir);
}

function enqueueSpool(payload, { dir = hookSpoolDir(), now = Date.now(), random } = {}) {
  ensureSpoolDir(dir);
  const file = path.join(dir, entryName(now, random));
  const record = { version: 1, created_at: now, payload };
  const temporary = `${file}.${process.pid}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
    try { fs.fchmodSync(fd, 0o600); } catch { /* best effort */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(temporary); } catch { /* ignore */ }
  }
  pruneSpool(dir);
  return file;
}

function readSpoolEntry(entry) {
  try {
    const record = JSON.parse(fs.readFileSync(entry.file, 'utf8'));
    if (!record || typeof record !== 'object' || !record.payload || typeof record.payload !== 'object') return null;
    return { ...entry, payload: record.payload, createdAt: record.created_at };
  } catch {
    return null;
  }
}

function removeSpool(file) {
  try { fs.unlinkSync(file); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function spoolStats(dir = hookSpoolDir()) {
  const entries = listSpoolEntries(dir);
  return {
    dir,
    count: entries.length,
    bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    oldest: entries[0] ? entries[0].name : null,
    newest: entries.length ? entries[entries.length - 1].name : null,
  };
}

module.exports = {
  MAX_ENTRIES,
  MAX_BYTES,
  hookSpoolDir,
  ensureSpoolDir,
  listSpoolEntries,
  pruneSpool,
  enqueueSpool,
  readSpoolEntry,
  removeSpool,
  spoolStats,
};
