'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash, webcrypto } = require('node:crypto');

const SOURCE_COMMIT = '6140828b5d2831af20851305f1dbd5758d2b041a';
const ALGORITHM_VERSION = 'lm-detector-shared-v2-crewrouter.1';
const BUNDLED_VERSION = 'bundled';
const FILES = ['fingerprint-core.mjs', 'challenge-browser.mjs', 'data/unified_bank.json', 'data/shared_detector.bin', 'LICENSE'];
const MAX_DETECTOR_BYTES = 32 * 1024 * 1024;
const MAX_BANK_BYTES = 262144;
const MAX_CORE_BYTES = 131072;
const MAX_METADATA_BYTES = 16384;
const VERSION_RE = /^[a-zA-Z0-9._-]{1,80}$/;
let assetsPromise;
let corePromise;
const bankCache = new Map();

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function defaultPool() {
  try { return require('../models/database').pool; } catch (_) { return null; }
}

async function readBounded(file, maximum) {
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum) throw new Error('ModelTrace 资源超出大小限制');
    const buffer = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maximum) throw new Error('ModelTrace 资源超出大小限制');
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

function freezeTree(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}

function validateBundledMetadata(metadata) {
  if (metadata.schema !== 'crewrouter-modeltrace-metadata-v1' || metadata.source_commit !== SOURCE_COMMIT
      || metadata.algorithm_version !== ALGORITHM_VERSION || !/^[a-f0-9]{64}$/.test(metadata.bank_hash || '') || !metadata.files) {
    throw new Error('无效 ModelTrace 版本信息');
  }
}

function validateStoredMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || metadata.schema !== 'crewrouter-modeltrace-metadata-v1'
      || typeof metadata.algorithm_version !== 'string' || !metadata.algorithm_version
      || !/^[a-f0-9]{64}$/.test(metadata.bank_hash || '') || !/^[a-f0-9]{64}$/.test(metadata.detector_hash || '')
      || !metadata.files || typeof metadata.files !== 'object') {
    throw new Error('无效 ModelTrace 版本信息');
  }
}

async function loadBundledAssets() {
  if (!assetsPromise) assetsPromise = (async () => {
    // __dirname changes to the bundle root in release and Desktop builds.
    const candidates = [path.join(__dirname, '../../public'), path.join(__dirname, 'public'), path.join(__dirname, '../public')];
    let root;
    for (const candidate of candidates) {
      try {
        await fs.access(path.join(candidate, 'vendor/modeltrace/metadata.json'));
        root = path.join(candidate, 'vendor/modeltrace');
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    if (!root) throw new Error('缺少 ModelTrace 发布资源');
    const metadata = JSON.parse((await readBounded(path.join(root, 'metadata.json'), MAX_METADATA_BYTES)).toString('utf8'));
    validateBundledMetadata(metadata);
    const contents = {};
    for (const file of FILES) {
      const info = metadata.files[file];
      if (!info || !/^[a-f0-9]{64}$/.test(info.sha256 || '') || !Number.isSafeInteger(info.bytes) || info.bytes < 1) throw new Error('无效 ModelTrace 资源校验信息');
      const bytes = await readBounded(path.join(root, file), file.endsWith('.bin') ? MAX_DETECTOR_BYTES : file.endsWith('.json') ? MAX_BANK_BYTES : MAX_CORE_BYTES);
      if (bytes.length !== info.bytes || sha256(bytes) !== info.sha256) throw new Error(`ModelTrace 资源校验失败: ${file}`);
      contents[file] = bytes;
    }
    if (metadata.bank_hash !== metadata.files['data/unified_bank.json'].sha256) throw new Error('ModelTrace 库版本校验失败');
    if (metadata.detector_hash !== metadata.files['data/shared_detector.bin'].sha256) throw new Error('LM Detector 检测器版本校验失败');
    return { root, metadata: freezeTree(metadata), contents };
  })().catch(error => { assetsPromise = undefined; throw error; });
  return assetsPromise;
}

async function loadBundledMetadata() {
  const { metadata } = await loadBundledAssets();
  return metadata;
}

async function loadFingerprintModule() {
  const { root } = await loadBundledAssets();
  if (!globalThis.crypto) globalThis.crypto = webcrypto;
  return import(pathToFileURL(path.join(root, 'fingerprint-core.mjs')).href);
}

function normalizeVersionInput(version) {
  if (version && typeof version === 'object') {
    if (typeof version.asset_version === 'string' && VERSION_RE.test(version.asset_version)) return version.asset_version;
    if (typeof version.version === 'string' && VERSION_RE.test(version.version)) return version.version;
    return null;
  }
  if (typeof version === 'string' && VERSION_RE.test(version)) return version;
  return null;
}

async function resolveVersionId(version, db) {
  if (version == null || version === '') return BUNDLED_VERSION;
  const direct = normalizeVersionInput(version);
  if (direct) return direct;
  if (version && typeof version === 'object' && /^[a-f0-9]{64}$/.test(version.bank_hash || '')) {
    const pool = db === undefined ? defaultPool() : db;
    if (pool) {
      try {
        const row = (await pool.query('SELECT version FROM model_trace_banks WHERE bank_hash=$1 ORDER BY is_active DESC, created_at DESC LIMIT 1', [version.bank_hash])).rows[0];
        if (row?.version) return row.version;
      } catch (_) { /* 表不存在或数据库不可用时回退内置库 */ }
    }
    if (version.bank_hash === (await loadBundledAssets()).metadata.bank_hash) return BUNDLED_VERSION;
  }
  return BUNDLED_VERSION;
}

async function getActiveVersion(db) {
  const pool = db === undefined ? defaultPool() : db;
  if (!pool) return BUNDLED_VERSION;
  try {
    const row = (await pool.query('SELECT version FROM model_trace_banks WHERE is_active = TRUE LIMIT 1')).rows[0];
    if (row?.version && VERSION_RE.test(row.version)) return row.version;
  } catch (_) { /* 表未迁移或数据库不可用时使用内置库 */ }
  return BUNDLED_VERSION;
}

async function loadStoredVersion(version, db) {
  if (!db) throw new Error('指纹库版本不可用');
  const row = (await db.query(`SELECT version, built_at, source, source_meta, bank_hash, detector_hash, algorithm_version,
    candidate_count, manifest, bank, bank_text, detector, is_active, created_at, activated_at
    FROM model_trace_banks WHERE version=$1`, [version])).rows[0];
  if (!row) throw Object.assign(new Error('指纹库版本不存在'), { status: 404 });
  const metadata = row.manifest;
  validateStoredMetadata(metadata);
  if (metadata.bank_hash !== row.bank_hash || metadata.detector_hash !== row.detector_hash) throw new Error('ModelTrace 库版本校验失败');
  const bankBytes = Buffer.from(row.bank_text, 'utf8');
  const detectorBytes = Buffer.from(row.detector);
  if (sha256(bankBytes) !== row.bank_hash) throw new Error('ModelTrace 库版本校验失败');
  if (sha256(detectorBytes) !== row.detector_hash) throw new Error('LM Detector 检测器版本校验失败');
  const bundled = await loadBundledAssets();
  const contents = {
    'fingerprint-core.mjs': bundled.contents['fingerprint-core.mjs'],
    'challenge-browser.mjs': bundled.contents['challenge-browser.mjs'],
    'data/unified_bank.json': bankBytes,
    'data/shared_detector.bin': detectorBytes,
    LICENSE: bundled.contents.LICENSE,
  };
  return { root: bundled.root, metadata: freezeTree(metadata), contents, row };
}

async function loadAssets(version, db) {
  const resolved = await resolveVersionId(version, db);
  if (resolved === BUNDLED_VERSION) {
    const bundled = await loadBundledAssets();
    return { ...bundled, version: BUNDLED_VERSION };
  }
  return { ...(await loadStoredVersion(resolved, db === undefined ? defaultPool() : db)), version: resolved };
}

async function loadCore() {
  if (!corePromise) corePromise = (async () => {
    const { root } = await loadBundledAssets();
    if (!globalThis.crypto) globalThis.crypto = webcrypto;
    const fingerprint = await import(pathToFileURL(path.join(root, 'fingerprint-core.mjs')).href);
    const challenge = await import(pathToFileURL(path.join(root, 'challenge-browser.mjs')).href);
    return Object.freeze({
      analyzeGlobalOutputs: fingerprint.analyzeGlobalOutputs,
      generateChallenges: challenge.generateChallenges,
      parseNumbers: fingerprint.parseNumbers,
      parseBankJson: fingerprint.parseBankJson,
      attachDetector: fingerprint.attachDetector,
    });
  })().catch(error => { corePromise = undefined; throw error; });
  return corePromise;
}

async function loadBank(version = BUNDLED_VERSION, db) {
  const resolved = await resolveVersionId(version, db);
  if (!bankCache.has(resolved)) {
    const promise = (async () => {
      const assets = await loadAssets(resolved, db);
      const fingerprint = await loadFingerprintModule();
      const bank = freezeTree(fingerprint.attachDetector(
        fingerprint.parseBankJson(assets.contents['data/unified_bank.json'].toString('utf8')),
        assets.contents['data/shared_detector.bin']
      ));
      return Object.freeze({ bank, metadata: assets.metadata, version: resolved });
    })().catch(error => { bankCache.delete(resolved); throw error; });
    bankCache.set(resolved, promise);
  }
  return bankCache.get(resolved);
}

async function loadBankData(version = BUNDLED_VERSION, db) {
  const assets = await loadAssets(version, db);
  return Object.freeze({
    version: assets.version,
    bankText: assets.contents['data/unified_bank.json'].toString('utf8'),
    detectorBytes: Buffer.from(assets.contents['data/shared_detector.bin']),
    metadata: assets.metadata,
  });
}

async function loadActiveBank(db) {
  const version = await getActiveVersion(db);
  try {
    return await loadBank(version, db);
  } catch (error) {
    if (version === BUNDLED_VERSION) throw error;
    const fallback = await loadBank(BUNDLED_VERSION);
    return Object.freeze({ ...fallback, fallbackFrom: version, fallbackError: error.message });
  }
}

async function validateBankCompatibility(bank, detectorBytes) {
  const fingerprint = await loadFingerprintModule();
  const parsed = fingerprint.parseBankJson(JSON.stringify(bank));
  if (!(detectorBytes instanceof Uint8Array) || detectorBytes.byteLength < 8 || detectorBytes.byteLength > MAX_DETECTOR_BYTES) {
    throw new Error('无效检测器大小');
  }
  fingerprint.attachDetector(parsed, detectorBytes);
  return true;
}

async function listBankVersions(db) {
  const pool = db === undefined ? defaultPool() : db;
  if (!pool) return [];
  try {
    const result = await pool.query(`SELECT version, built_at, source, source_meta, bank_hash, detector_hash,
      algorithm_version, candidate_count, is_active, status, created_at, activated_at
      FROM model_trace_banks ORDER BY is_active DESC, COALESCE(activated_at, created_at) DESC, created_at DESC`);
    return result.rows;
  } catch (error) {
    if (error?.code === '42P01') return [];
    throw error;
  }
}

const ASSET_TYPES = {
  'fingerprint-core.mjs': 'text/javascript; charset=utf-8',
  'challenge-browser.mjs': 'text/javascript; charset=utf-8',
  'data/unified_bank.json': 'application/json; charset=utf-8',
  'data/shared_detector.bin': 'application/octet-stream',
  'metadata.json': 'application/json; charset=utf-8',
  LICENSE: 'text/plain; charset=utf-8',
};

async function loadAsset(version, file, db) {
  if (!Object.prototype.hasOwnProperty.call(ASSET_TYPES, file)) return null;
  const resolved = await resolveVersionId(version, db);
  if (resolved === BUNDLED_VERSION) {
    const bundled = await loadBundledAssets();
    const bytes = file === 'metadata.json'
      ? await readBounded(path.join(bundled.root, 'metadata.json'), MAX_METADATA_BYTES)
      : bundled.contents[file];
    if (!bytes) return null;
    return { version: BUNDLED_VERSION, contentType: ASSET_TYPES[file], bytes: Buffer.from(bytes) };
  }
  const stored = await loadStoredVersion(resolved, db === undefined ? defaultPool() : db);
  let bytes;
  if (file === 'metadata.json') bytes = Buffer.from(JSON.stringify(stored.metadata), 'utf8');
  else bytes = stored.contents[file];
  if (!bytes) return null;
  return { version: resolved, contentType: ASSET_TYPES[file], bytes: Buffer.from(bytes) };
}

function invalidateBankCache(version) {
  if (version == null) bankCache.clear();
  else bankCache.delete(version);
}

module.exports = {
  SOURCE_COMMIT,
  ALGORITHM_VERSION,
  BUNDLED_VERSION,
  FILES,
  MAX_DETECTOR_BYTES,
  MAX_BANK_BYTES,
  loadCore,
  loadBank,
  loadBankData,
  loadActiveBank,
  loadAssets,
  loadAsset,
  loadBundledMetadata,
  resolveVersionId,
  getActiveVersion,
  listBankVersions,
  validateBankCompatibility,
  invalidateBankCache,
  sha256,
};
