'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const axios = require('axios');
const fzstd = require('fzstd');
const Logger = require('../logger');
const { validateUrl } = require('./url-validator');
const { createPinnedHttpAgents } = require('./pinned-http-agents');
const { extractTarGzSafe } = require('./tar-safe');
const {
  ALGORITHM_VERSION,
  BUNDLED_VERSION,
  MAX_DETECTOR_BYTES,
  loadBundledMetadata,
  validateBankCompatibility,
  invalidateBankCache,
  listBankVersions,
  getActiveVersion,
  loadActiveBank,
  sha256,
} = require('./model-trace-core');

const SETTINGS_KEY = 'model_trace_bank_sync';
const STATUS_KEY = 'model_trace_bank_sync_status';
const NPM_PACKAGE = 'lmfpd-data';
const DEFAULT_REGISTRY_URL = `https://registry.npmjs.org/${NPM_PACKAGE}/latest`;
const ALLOWED_HOSTS = new Set(['registry.npmjs.org', 'cdn.jsdelivr.net', 'cdn.jsdmirror.com']);
const DEFAULT_INTERVAL_MINUTES = 5;
const MIN_INTERVAL_MINUTES = 1;
const MAX_INTERVAL_MINUTES = 1440;
const KEEP_VERSIONS = 5;
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 64;
const MAX_BUNDLE_BYTES = 1024 * 1024;
const MAX_CHUNKS = 32;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_MODELS = 512;
const MAX_LOCK_BACKOFF_MS = 60 * 60 * 1000;

function errorWithStatus(message, status = 400, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function normalizeIntervalMinutes(value, { fallback = DEFAULT_INTERVAL_MINUTES } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < MIN_INTERVAL_MINUTES || number > MAX_INTERVAL_MINUTES) {
    throw errorWithStatus(`指纹库更新间隔必须是 ${MIN_INTERVAL_MINUTES}–${MAX_INTERVAL_MINUTES} 分钟`, 400, 'invalid_interval');
  }
  return number;
}

function parseSemver(value) {
  const text = String(value || '').trim().replace(/^v/i, '');
  const match = text.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some(part => !part)) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease };
}

function comparePrerelease(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    if (a[i] === b[i]) continue;
    const an = /^\d+$/.test(a[i]);
    const bn = /^\d+$/.test(b[i]);
    if (an && bn) return Number(a[i]) < Number(b[i]) ? -1 : 1;
    if (an !== bn) return an ? -1 : 1;
    return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
    if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
    if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
    return comparePrerelease(pa.prerelease, pb.prerelease);
  }
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

function assertAllowedSourceUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch (_) {
    throw errorWithStatus('指纹库数据源地址无效', 400, 'invalid_source_url');
  }
  if (url.protocol !== 'https:') throw errorWithStatus('指纹库数据源必须使用 HTTPS', 400, 'invalid_source_url');
  if (url.username || url.password) throw errorWithStatus('指纹库数据源不允许包含凭据', 400, 'invalid_source_url');
  const host = url.hostname.replace(/\.$/, '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) throw errorWithStatus('指纹库数据源不在允许的官方域名内', 400, 'invalid_source_url');
  return url;
}

async function validateSourceUrl(value) {
  const url = assertAllowedSourceUrl(value);
  const checked = await validateUrl(url.toString(), { allowPrivate: false });
  if (!checked.ok) throw errorWithStatus(`指纹库数据源安全校验失败: ${checked.error || '不允许的地址'}`, 400, 'invalid_source_url');
  return checked;
}

function verifyIntegrity(bytes, integrity) {
  const entries = String(integrity || '').trim().split(/\s+/).filter(Boolean);
  const sha512Entry = entries.find(entry => entry.startsWith('sha512-'));
  if (!sha512Entry) throw errorWithStatus('上游数据包缺少 sha512 完整性校验值', 502, 'invalid_integrity');
  const expected = sha512Entry.slice('sha512-'.length);
  const actual = crypto.createHash('sha512').update(bytes).digest('base64');
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw errorWithStatus('上游数据包完整性校验失败', 502, 'integrity_mismatch');
  }
}

function decompressZstd(bytes, maxOutputLength = MAX_DETECTOR_BYTES) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw errorWithStatus('zstd 分片为空', 502, 'invalid_zstd');
  if (bytes.byteLength > MAX_CHUNK_BYTES) throw errorWithStatus('zstd 分片超过大小限制', 502, 'chunk_too_large');
  let output;
  if (typeof zlib.zstdDecompressSync === 'function') {
    try {
      output = zlib.zstdDecompressSync(bytes, { maxOutputLength });
    } catch (error) {
      if (error?.code === 'ERR_BUFFER_TOO_LARGE') throw errorWithStatus('zstd 解压输出超过大小限制', 502, 'zstd_too_large');
      throw errorWithStatus(`zstd 解压失败: ${error.message}`, 502, 'zstd_failed');
    }
  } else {
    const chunks = [];
    let total = 0;
    const stream = new fzstd.Decompress((chunk) => {
      total += chunk.byteLength;
      if (total > maxOutputLength) throw errorWithStatus('zstd 解压输出超过大小限制', 502, 'zstd_too_large');
      chunks.push(Buffer.from(chunk));
    });
    try {
      stream.push(bytes, true);
    } catch (error) {
      if (error.status) throw error;
      throw errorWithStatus(`zstd 解压失败: ${error.message}`, 502, 'zstd_failed');
    }
    output = Buffer.concat(chunks);
  }
  if (!output || output.byteLength === 0) throw errorWithStatus('zstd 解压结果为空', 502, 'zstd_empty');
  if (output.byteLength > maxOutputLength) throw errorWithStatus('zstd 解压输出超过大小限制', 502, 'zstd_too_large');
  return Buffer.from(output);
}

function validateBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) throw errorWithStatus('上游指纹库 bundle 格式无效', 502, 'invalid_bundle');
  if (bundle.schema !== 'lmfpd-data-v1') throw errorWithStatus(`不支持的指纹库 schema: ${bundle.schema || '缺失'}`, 502, 'unsupported_schema');
  if (bundle.detector_schema !== 'shared-detector-v2') throw errorWithStatus(`不支持的检测器 schema: ${bundle.detector_schema || '缺失'}`, 502, 'unsupported_detector_schema');
  if (typeof bundle.built_at !== 'string' || !Number.isFinite(Date.parse(bundle.built_at))) throw errorWithStatus('上游指纹库 built_at 无效', 502, 'invalid_bundle');
  if (!Array.isArray(bundle.models) || !bundle.models.length || bundle.models.length > MAX_MODELS) throw errorWithStatus('上游指纹库候选数量无效', 502, 'invalid_bundle');
  const ids = new Set();
  for (const model of bundle.models) {
    if (!model || typeof model !== 'object' || typeof model.id !== 'string' || !model.id || model.id.length > 256
        || ids.has(model.id) || typeof model.display_name !== 'string' || model.display_name.length > 256
        || typeof model.family !== 'string' || !Number.isSafeInteger(model.response_count) || model.response_count < 1) {
      throw errorWithStatus('上游指纹库候选条目无效', 502, 'invalid_bundle');
    }
    ids.add(model.id);
  }
  const detector = bundle.files && bundle.files['shared_detector.bin'];
  if (!detector || typeof detector !== 'object' || !Array.isArray(detector.parts) || !detector.parts.length || detector.parts.length > MAX_CHUNKS
      || detector.parts.some(part => typeof part !== 'string' || !/^[A-Za-z0-9._-]+\.zst$/.test(part))
      || !/^[a-f0-9]{64}$/.test(detector.sha256 || '')) {
    throw errorWithStatus('上游指纹库检测器清单无效', 502, 'invalid_bundle');
  }
  return bundle;
}

function buildBank(bundle) {
  const bank = {
    schema: 'crewrouter-lm-detector-bank-v1',
    built_at: bundle.built_at,
    models: bundle.models.map(({ id, display_name, family, family_name, response_count }) => ({
      id, display_name, family, family_name, response_count,
    })),
  };
  const bankText = JSON.stringify(bank, null, 2) + '\n';
  return { bank, bankText };
}

function deriveVersionId(bundle, detectorHash) {
  return `lmfpd-${sha256(Buffer.from(`${bundle.built_at}\n${detectorHash}`, 'utf8')).slice(0, 16)}`;
}

function buildStoredMetadata({ bundle, bankText, detectorBytes, bundledMetadata, npmVersion, registryUrl }) {
  const bankHash = sha256(Buffer.from(bankText, 'utf8'));
  const detectorHash = sha256(detectorBytes);
  const algorithmFiles = ['fingerprint-core.mjs', 'challenge-browser.mjs', 'LICENSE'];
  const files = {};
  for (const file of algorithmFiles) {
    const info = bundledMetadata.files[file];
    files[file] = { sha256: info.sha256, bytes: info.bytes };
  }
  files['data/unified_bank.json'] = { sha256: bankHash, bytes: Buffer.byteLength(bankText, 'utf8') };
  files['data/shared_detector.bin'] = { sha256: detectorHash, bytes: detectorBytes.byteLength };
  return {
    metadata: {
      schema: 'crewrouter-modeltrace-metadata-v1',
      source_repository: bundledMetadata.source_repository || 'https://github.com/Ikaleio/lm-detector',
      source_commit: '',
      source: `npm:${NPM_PACKAGE}@${npmVersion}`,
      algorithm_version: bundledMetadata.algorithm_version || ALGORITHM_VERSION,
      bank_hash: bankHash,
      detector_hash: detectorHash,
      built_at: bundle.built_at,
      candidate_count: bundle.models.length,
      license: bundledMetadata.license || 'MIT',
      files,
      adaptations: bundledMetadata.adaptations || [],
    },
    bankHash,
    detectorHash,
  };
}

async function readBoundedFile(file, maximum) {
  const stat = await fsp.stat(file);
  if (!stat.isFile() || stat.size > maximum) throw errorWithStatus(`文件超过大小限制: ${path.basename(file)}`, 502, 'file_too_large');
  return fsp.readFile(file);
}

async function extractPackageFiles(tarballBytes, { tempRoot = os.tmpdir() } = {}) {
  if (!Buffer.isBuffer(tarballBytes) || tarballBytes.length === 0) throw errorWithStatus('上游数据包为空', 502, 'invalid_tarball');
  if (tarballBytes.length > MAX_TARBALL_BYTES) throw errorWithStatus('上游数据包超过大小限制', 502, 'tarball_too_large');
  const root = await fsp.mkdtemp(path.join(tempRoot, 'crewrouter-model-trace-bank-'));
  try {
    const tarballPath = path.join(root, 'package.tgz');
    const extractDir = path.join(root, 'extract');
    await fsp.writeFile(tarballPath, tarballBytes, { mode: 0o600 });
    await extractTarGzSafe(tarballPath, extractDir, {
      maxEntryBytes: MAX_CHUNK_BYTES,
      maxTotalBytes: MAX_UNPACKED_BYTES,
      maxEntries: MAX_ENTRIES,
      maxNameLength: 512,
    });
    const bundlePath = path.join(extractDir, 'package', 'bundle.json');
    const bundleBytes = await readBoundedFile(bundlePath, MAX_BUNDLE_BYTES);
    let bundle;
    try { bundle = JSON.parse(bundleBytes.toString('utf8')); } catch (_) {
      throw errorWithStatus('上游 bundle.json 不是有效 JSON', 502, 'invalid_bundle');
    }
    validateBundle(bundle);
    const chunks = new Map();
    for (const part of bundle.files['shared_detector.bin'].parts) {
      const chunkPath = path.join(extractDir, 'package', 'chunks', part);
      chunks.set(part, await readBoundedFile(chunkPath, MAX_CHUNK_BYTES));
    }
    return { bundle, chunks };
  } finally {
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

async function prepareBankVersion({ manifest, tarballBytes, registryUrl = DEFAULT_REGISTRY_URL, bundledMetadata, validateCompatibility = validateBankCompatibility, tempRoot }) {
  if (!manifest || typeof manifest !== 'object') throw errorWithStatus('上游版本清单无效', 502, 'invalid_manifest');
  if (typeof manifest.version !== 'string' || !parseSemver(manifest.version)) throw errorWithStatus('上游版本号无效', 502, 'invalid_manifest');
  const dist = manifest.dist;
  if (!dist || typeof dist !== 'object' || typeof dist.tarball !== 'string' || typeof dist.integrity !== 'string') {
    throw errorWithStatus('上游版本清单缺少下载信息', 502, 'invalid_manifest');
  }
  assertAllowedSourceUrl(dist.tarball);
  if (Number.isSafeInteger(dist.unpackedSize) && dist.unpackedSize > MAX_UNPACKED_BYTES) {
    throw errorWithStatus('上游数据包解压大小超过限制', 502, 'tarball_too_large');
  }
  verifyIntegrity(tarballBytes, dist.integrity);
  const { bundle, chunks } = await extractPackageFiles(tarballBytes, { tempRoot });
  const detectorInfo = bundle.files['shared_detector.bin'];
  const compressed = Buffer.concat(detectorInfo.parts.map(part => chunks.get(part)));
  const detectorBytes = decompressZstd(compressed, MAX_DETECTOR_BYTES);
  if (detectorBytes.byteLength > MAX_DETECTOR_BYTES) throw errorWithStatus('检测器超过大小限制', 502, 'detector_too_large');
  if (sha256(detectorBytes) !== detectorInfo.sha256) throw errorWithStatus('检测器 SHA-256 不匹配', 502, 'detector_hash_mismatch');
  const { bank, bankText } = buildBank(bundle);
  const { metadata, bankHash, detectorHash } = buildStoredMetadata({ bundle, bankText, detectorBytes, bundledMetadata, npmVersion: manifest.version, registryUrl });
  await validateCompatibility(bank, detectorBytes);
  const version = deriveVersionId(bundle, detectorHash);
  return {
    version,
    npmVersion: manifest.version,
    bundle,
    bank,
    bankText,
    detectorBytes,
    metadata,
    bankHash,
    detectorHash,
    source: `npm:${NPM_PACKAGE}@${manifest.version}`,
    sourceMeta: {
      npm_package: NPM_PACKAGE,
      npm_version: manifest.version,
      registry_url: registryUrl,
      tarball: dist.tarball,
      integrity: dist.integrity,
      built_at: bundle.built_at,
      candidate_count: bundle.models.length,
      detector_schema: bundle.detector_schema,
    },
  };
}

function defaultFetchLatest(registryUrl = DEFAULT_REGISTRY_URL) {
  return async () => {
    const checked = await validateSourceUrl(registryUrl);
    const agents = createPinnedHttpAgents(checked);
    try {
      const response = await axios.get(checked.url.toString(), {
        timeout: 20000,
        maxRedirects: 0,
        responseType: 'json',
        maxContentLength: 2 * 1024 * 1024,
        proxy: false,
        httpAgent: agents.httpAgent,
        httpsAgent: agents.httpsAgent,
        headers: { Accept: 'application/json' },
        validateStatus: () => true,
      });
      if (response.status !== 200) throw errorWithStatus(`上游 registry 返回 HTTP ${response.status}`, 502, 'registry_http_error');
      return response.data;
    } finally { agents.destroy(); }
  };
}

function defaultFetchTarball() {
  return async (urlString) => {
    const checked = await validateSourceUrl(urlString);
    const agents = createPinnedHttpAgents(checked);
    try {
      const response = await axios.get(checked.url.toString(), {
        timeout: 60000,
        maxRedirects: 0,
        responseType: 'arraybuffer',
        maxContentLength: MAX_TARBALL_BYTES,
        proxy: false,
        httpAgent: agents.httpAgent,
        httpsAgent: agents.httpsAgent,
        validateStatus: () => true,
      });
      if (response.status !== 200) throw errorWithStatus(`上游数据包返回 HTTP ${response.status}`, 502, 'tarball_http_error');
      return Buffer.from(response.data);
    } finally { agents.destroy(); }
  };
}

async function readSettingsJson(pool, key, fallback = null) {
  try {
    const result = await pool.query('SELECT value FROM settings WHERE key=$1', [key]);
    let value = result.rows[0]?.value;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch (_) { value = null; }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value : fallback;
  } catch (error) {
    if (error?.code === '42P01') return fallback;
    throw error;
  }
}

async function writeSettingsJson(pool, key, value) {
  await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
    ON CONFLICT (key) DO UPDATE SET value=$2::jsonb, updated_at=CURRENT_TIMESTAMP`, [key, JSON.stringify(value)]);
}

async function readSyncConfig(pool) {
  const stored = await readSettingsJson(pool, SETTINGS_KEY, {});
  const envDisabled = ['0', 'false', 'off', 'no'].includes(String(process.env.CR_MODEL_TRACE_BANK_AUTO_UPDATE || '').trim().toLowerCase());
  let intervalMinutes = DEFAULT_INTERVAL_MINUTES;
  try { intervalMinutes = normalizeIntervalMinutes(stored.intervalMinutes); } catch (_) { intervalMinutes = DEFAULT_INTERVAL_MINUTES; }
  return {
    enabled: envDisabled ? false : stored.enabled !== false,
    intervalMinutes,
    envDisabled,
  };
}

async function writeSyncConfig(pool, input = {}) {
  const current = await readSyncConfig(pool);
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw errorWithStatus('enabled 必须是布尔值', 400, 'invalid_config');
  const intervalMinutes = normalizeIntervalMinutes(input.intervalMinutes === undefined ? current.intervalMinutes : input.intervalMinutes);
  const next = { enabled: input.enabled === undefined ? current.enabled : input.enabled, intervalMinutes };
  await writeSettingsJson(pool, SETTINGS_KEY, next);
  return next;
}

async function readSyncStatus(pool) {
  const stored = await readSettingsJson(pool, STATUS_KEY, {});
  return {
    lastCheckedAt: stored.lastCheckedAt || null,
    lastSuccessAt: stored.lastSuccessAt || null,
    lastError: stored.lastError || null,
    lastFailedAt: stored.lastFailedAt || null,
    lastNpmVersion: stored.lastNpmVersion || null,
    lastBundleBuiltAt: stored.lastBundleBuiltAt || null,
    lastVersion: stored.lastVersion || null,
    lastActivatedAt: stored.lastActivatedAt || null,
  };
}

async function writeSyncStatus(pool, patch) {
  const current = await readSyncStatus(pool);
  const next = { ...current, ...patch };
  await writeSettingsJson(pool, STATUS_KEY, next);
  return next;
}

function isPool(pool) {
  return pool && typeof pool.connect === 'function' && typeof pool.totalCount === 'number';
}

async function acquireSyncLock(pool) {
  if (!isPool(pool)) return { acquired: true, release: async () => {} };
  const client = await pool.connect();
  try {
    const result = await client.query("SELECT pg_try_advisory_lock(hashtext('model_trace_bank_sync')) AS locked");
    if (!result.rows[0]?.locked) {
      client.release();
      return { acquired: false, release: async () => {} };
    }
  } catch (error) {
    client.release();
    throw error;
  }
  return {
    acquired: true,
    release: async () => {
      try { await client.query("SELECT pg_advisory_unlock(hashtext('model_trace_bank_sync'))"); }
      catch (_) { /* 连接关闭时锁自动释放 */ }
      finally { client.release(); }
    },
  };
}

async function findVersionByNpmVersion(pool, npmVersion) {
  const result = await pool.query(`SELECT version, built_at, source, is_active FROM model_trace_banks
    WHERE source_meta->>'npm_version'=$1 ORDER BY created_at DESC LIMIT 1`, [npmVersion]);
  return result.rows[0] || null;
}

async function activateVersionRow(pool, version) {
  const client = isPool(pool) ? await pool.connect() : pool;
  try {
    await client.query('BEGIN');
    if (version !== BUNDLED_VERSION) {
      const exists = (await client.query('SELECT 1 FROM model_trace_banks WHERE version=$1 FOR UPDATE', [version])).rows[0];
      if (!exists) throw errorWithStatus('指纹库版本不存在', 404, 'version_not_found');
    }
    await client.query("UPDATE model_trace_banks SET is_active=FALSE, status=CASE WHEN status='active' THEN 'ready' ELSE status END, updated_at=CURRENT_TIMESTAMP WHERE is_active=TRUE");
    if (version !== BUNDLED_VERSION) {
      await client.query("UPDATE model_trace_banks SET is_active=TRUE, status='active', activated_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE version=$1", [version]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { if (isPool(pool)) client.release(); }
  invalidateBankCache();
}

async function cleanupVersions(pool, { keep = KEEP_VERSIONS } = {}) {
  let protectedVersions = new Set();
  try {
    const result = await pool.query(`SELECT DISTINCT version->>'asset_version' AS version FROM model_trace_jobs
      WHERE status IN ('pending','running') AND version->>'asset_version' IS NOT NULL`);
    protectedVersions = new Set(result.rows.map(row => row.version).filter(Boolean));
  } catch (error) {
    if (error?.code !== '42P01') throw error;
  }
  const rows = (await pool.query(`SELECT version, is_active FROM model_trace_banks
    ORDER BY is_active DESC, COALESCE(activated_at, created_at) DESC, created_at DESC`)).rows;
  const keepSet = new Set(protectedVersions);
  let keptDownloaded = 0;
  for (const row of rows) {
    if (row.is_active) { keepSet.add(row.version); keptDownloaded++; }
  }
  for (const row of rows) {
    if (keepSet.has(row.version)) continue;
    if (keptDownloaded < keep) {
      keepSet.add(row.version);
      keptDownloaded++;
    }
  }
  const removable = rows.map(row => row.version).filter(version => !keepSet.has(version));
  if (removable.length) {
    await pool.query('DELETE FROM model_trace_banks WHERE version = ANY($1::text[])', [removable]);
    removable.forEach(version => invalidateBankCache(version));
  }
  return removable;
}

async function syncOnce(options = {}) {
  const pool = options.pool;
  if (!pool) throw new Error('缺少数据库连接');
  const registryUrl = options.registryUrl || DEFAULT_REGISTRY_URL;
  assertAllowedSourceUrl(registryUrl);
  const fetchLatest = options.fetchLatest || defaultFetchLatest(registryUrl);
  const fetchTarball = options.fetchTarball || defaultFetchTarball();
  const now = options.now || new Date();
  const checkedAt = now.toISOString();
  const lock = options.skipLock ? { acquired: true, release: async () => {} } : await acquireSyncLock(pool);
  if (!lock.acquired) return { ok: true, skipped: 'locked' };
  try {
    let manifest;
    try {
      manifest = await fetchLatest(registryUrl);
      if (manifest?.data) manifest = manifest.data;
    } catch (error) {
      const message = error.message || '检查上游指纹库失败';
      await writeSyncStatus(pool, { lastCheckedAt: checkedAt, lastError: message, lastFailedAt: checkedAt }).catch(() => {});
      return { ok: false, error: message, status: 'check_failed' };
    }
    if (!manifest || typeof manifest !== 'object' || typeof manifest.version !== 'string' || !parseSemver(manifest.version)) {
      const message = '上游版本清单无效';
      await writeSyncStatus(pool, { lastCheckedAt: checkedAt, lastError: message, lastFailedAt: checkedAt }).catch(() => {});
      return { ok: false, error: message, status: 'invalid_manifest' };
    }
    try {
      const existing = await findVersionByNpmVersion(pool, manifest.version);
      if (existing) {
        const status = await writeSyncStatus(pool, {
          lastCheckedAt: checkedAt, lastError: null, lastNpmVersion: manifest.version,
          lastBundleBuiltAt: existing.built_at ? new Date(existing.built_at).toISOString() : null,
          lastVersion: existing.version, lastSuccessAt: checkedAt,
        });
        return { ok: true, updated: false, reason: 'up_to_date', npmVersion: manifest.version, version: existing.version, status };
      }
      if (options.force === false) return { ok: true, updated: false, reason: 'up_to_date', npmVersion: manifest.version };
      const tarball = await fetchTarball(manifest.dist?.tarball);
      const bundledMetadata = options.bundledMetadata || await loadBundledMetadata();
      const prepared = await prepareBankVersion({
        manifest, tarballBytes: tarball, registryUrl, bundledMetadata,
        validateCompatibility: options.validateCompatibility || validateBankCompatibility,
        tempRoot: options.tempRoot,
      });
      await pool.query(`INSERT INTO model_trace_banks
        (version, built_at, source, source_meta, bank_hash, detector_hash, algorithm_version, candidate_count, manifest, bank, bank_text, detector, status, is_active)
        VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,'ready',FALSE)
        ON CONFLICT (version) DO NOTHING`,
      [prepared.version, prepared.bundle.built_at, prepared.source, JSON.stringify(prepared.sourceMeta),
        prepared.bankHash, prepared.detectorHash, prepared.metadata.algorithm_version, prepared.bundle.models.length,
        JSON.stringify(prepared.metadata), JSON.stringify(prepared.bank), prepared.bankText, prepared.detectorBytes]);
      await activateVersionRow(pool, prepared.version);
      const removed = options.cleanup === false ? [] : await cleanupVersions(pool, { keep: options.keepVersions || KEEP_VERSIONS });
      const status = await writeSyncStatus(pool, {
        lastCheckedAt: checkedAt, lastSuccessAt: checkedAt, lastError: null, lastFailedAt: null,
        lastNpmVersion: manifest.version, lastBundleBuiltAt: prepared.bundle.built_at,
        lastVersion: prepared.version, lastActivatedAt: checkedAt,
      });
      Logger.info(`[指纹库同步] 已更新到 ${prepared.version} (${manifest.version}, ${prepared.bundle.models.length} 个候选${removed.length ? `，清理 ${removed.length} 个旧版本` : ''})`);
      return { ok: true, updated: true, npmVersion: manifest.version, version: prepared.version, builtAt: prepared.bundle.built_at,
        candidateCount: prepared.bundle.models.length, removedVersions: removed, status };
    } catch (error) {
      const message = error.message || '同步上游指纹库失败';
      const status = await writeSyncStatus(pool, {
        lastCheckedAt: checkedAt, lastError: message, lastFailedAt: checkedAt,
        lastNpmVersion: manifest.version,
      }).catch(() => null);
      Logger.warn(`[指纹库同步] 同步失败，保留当前版本: ${message}`);
      return { ok: false, error: message, code: error.code || null, status, activeVersion: await getActiveVersion(pool).catch(() => BUNDLED_VERSION) };
    }
  } finally {
    await lock.release();
  }
}

async function getBankStatus(pool, options = {}) {
  const config = await readSyncConfig(pool);
  const status = await readSyncStatus(pool);
  const activeVersion = await getActiveVersion(pool);
  let versions = [];
  try { versions = await listBankVersions(pool); } catch (_) { versions = []; }
  let active;
  try {
    const loaded = await loadActiveBank(pool);
    active = {
      version: loaded.version || activeVersion,
      built_at: loaded.metadata.built_at || loaded.bank.built_at || null,
      source: loaded.metadata.source || (loaded.version === BUNDLED_VERSION ? 'bundled' : 'npm'),
      candidate_count: loaded.bank.models.length,
      bank_hash: loaded.metadata.bank_hash,
      detector_hash: loaded.metadata.detector_hash,
      algorithm_version: loaded.metadata.algorithm_version,
      fallback_from: loaded.fallbackFrom || null,
    };
  } catch (error) {
    active = { version: activeVersion, error: error.message };
  }
  return {
    config,
    status: { ...status, activeVersion },
    active,
    versions: versions.map(row => ({
      version: row.version,
      built_at: row.built_at,
      source: row.source,
      npm_version: row.source_meta?.npm_version || null,
      candidate_count: row.candidate_count,
      bank_hash: row.bank_hash,
      detector_hash: row.detector_hash,
      algorithm_version: row.algorithm_version,
      is_active: row.is_active,
      status: row.status,
      created_at: row.created_at,
      activated_at: row.activated_at,
    })),
    bundled: options.bundled || null,
  };
}

function createBankSyncer(options = {}) {
  const pool = options.pool;
  const logger = options.logger || Logger;
  const envInitialDelay = Number(process.env.CR_MODEL_TRACE_BANK_INITIAL_DELAY_MS);
  const initialDelayMs = options.initialDelayMs === undefined
    ? (Number.isFinite(envInitialDelay) && envInitialDelay >= 0 ? envInitialDelay : 5000)
    : options.initialDelayMs;
  let timer = null;
  let current = null;
  let stopped = false;
  let failures = 0;
  let nextRunAt = null;

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  async function schedule(delayMs) {
    if (stopped) return;
    clearTimer();
    nextRunAt = new Date(Date.now() + delayMs).toISOString();
    timer = setTimeout(() => { void tick(); }, delayMs);
    timer.unref?.();
  }

  async function tick() {
    if (stopped) return;
    clearTimer();
    const run = (async () => {
      let config;
      try { config = await readSyncConfig(pool); }
      catch (error) { logger.warn?.(`[指纹库同步] 读取配置失败: ${error.message}`); config = { enabled: true, intervalMinutes: DEFAULT_INTERVAL_MINUTES }; }
      if (!config.enabled) {
        await schedule(Math.max(60000, config.intervalMinutes * 60000));
        return;
      }
      let result;
      try { result = await syncOnce({ ...options, pool }); }
      catch (error) { result = { ok: false, error: error.message }; }
      if (stopped) return;
      if (result?.skipped === 'locked') {
        await schedule(Math.max(30000, Math.min(config.intervalMinutes * 60000, 60000)));
        return;
      }
      if (result?.ok) {
        failures = 0;
        await schedule(config.intervalMinutes * 60000);
      } else {
        failures++;
        const delay = Math.min(config.intervalMinutes * 60000 * (2 ** Math.min(failures, 6)), MAX_LOCK_BACKOFF_MS);
        await schedule(delay);
      }
    })();
    current = run;
    try { await run; } finally { if (current === run) current = null; }
  }

  return {
    start() {
      if (timer || stopped || current) return;
      void schedule(initialDelayMs);
    },
    async stop() {
      stopped = true;
      clearTimer();
      if (current) await current.catch(() => {});
    },
    async checkNow(extra = {}) {
      if (current) return current;
      current = syncOnce({ ...options, ...extra, pool }).finally(() => { current = null; });
      return current;
    },
    getNextRunAt: () => nextRunAt,
  };
}

let defaultSyncer = null;

function startBankSyncScheduler(options = {}) {
  if (defaultSyncer) return defaultSyncer;
  const { pool } = require('../models/database');
  defaultSyncer = createBankSyncer({ ...options, pool });
  defaultSyncer.start();
  Logger.info('[模型指纹库自动更新] 调度器已启动，默认每 5 分钟检查上游 lmfpd-data 数据包');
  return defaultSyncer;
}

async function stopBankSyncScheduler() {
  const syncer = defaultSyncer;
  defaultSyncer = null;
  if (syncer) await syncer.stop();
}

module.exports = {
  SETTINGS_KEY,
  STATUS_KEY,
  NPM_PACKAGE,
  BUNDLED_VERSION,
  DEFAULT_REGISTRY_URL,
  ALLOWED_HOSTS,
  DEFAULT_INTERVAL_MINUTES,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  KEEP_VERSIONS,
  MAX_TARBALL_BYTES,
  MAX_UNPACKED_BYTES,
  MAX_ENTRIES,
  MAX_BUNDLE_BYTES,
  MAX_CHUNKS,
  MAX_CHUNK_BYTES,
  MAX_DETECTOR_BYTES,
  compareVersions,
  parseSemver,
  assertAllowedSourceUrl,
  validateSourceUrl,
  verifyIntegrity,
  decompressZstd,
  validateBundle,
  buildBank,
  deriveVersionId,
  buildStoredMetadata,
  extractPackageFiles,
  prepareBankVersion,
  readSyncConfig,
  writeSyncConfig,
  readSyncStatus,
  writeSyncStatus,
  acquireSyncLock,
  activateVersionRow,
  cleanupVersions,
  syncOnce,
  getBankStatus,
  createBankSyncer,
  startBankSyncScheduler,
  stopBankSyncScheduler,
};
