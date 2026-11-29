'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('node:crypto');
const { validateUrl } = require('../utils/url-validator');
const proxyPool = require('../proxy-pool');
const { extractZipSafe, findZipManifest, zipPayloadDir } = require('../plugins/zip');

const MAX_STORE_PLUGIN_ZIP_BYTES = 25 * 1024 * 1024;
const MANIFEST_CACHE_TTL_MS = 10 * 60 * 1000;
const MANIFEST_FAILURE_CACHE_TTL_MS = 60 * 1000;
const MAX_PARALLEL_MANIFEST_DOWNLOADS = 2;
const manifestCache = new Map();
const manifestInflight = new Map();
let activeManifestDownloads = 0;

function createPackageInfo({ getPlugin, normalizeSha256, storeError }) {
// 下载插件 zip（临时）并解析 plugin.json，带 TTL 缓存；只读不落 store 表
async function fetchPluginManifest(plugin) {
  if (!plugin || !plugin.download || !String(plugin.download).startsWith('https://')) return null;
  if (plugin.status !== 'approved') return null;
  const key = `${plugin.id}|${plugin.version}|${plugin.download}`;
  const hit = manifestCache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.payload;
  if (hit) manifestCache.delete(key);
  if (manifestInflight.has(key)) return manifestInflight.get(key);
  if (activeManifestDownloads >= MAX_PARALLEL_MANIFEST_DOWNLOADS) return null;

  activeManifestDownloads++;
  const task = (async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-store-mf-'));
    const zipPath = path.join(tmpDir, 'plugin.zip');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    try {
      const check = await validateUrl(String(plugin.download), { allowPrivate: false });
      if (!check.ok || check.url.protocol !== 'https:' || check.url.username || check.url.password) return null;
      const res = await proxyPool.pinnedFetchValidated(check, { signal: ac.signal, redirect: 'manual' });
      if (!res || !res.ok || !res.body) return null;
      const contentLength = Number(res.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > MAX_STORE_PLUGIN_ZIP_BYTES) {
        await res.body.cancel().catch(() => {});
        return null;
      }
      const reader = res.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_STORE_PLUGIN_ZIP_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
      const archive = Buffer.concat(chunks, size);
      const expectedSha256 = normalizeSha256(plugin.sha256);
      if (!expectedSha256 || crypto.createHash('sha256').update(archive).digest('hex') !== expectedSha256) return null;
      fs.writeFileSync(zipPath, archive, { mode: 0o600 });
      const extractDir = path.join(tmpDir, 'extract');
      await extractZipSafe(zipPath, extractDir);
      const manifest = findZipManifest(extractDir);
      if (!manifest || manifest.id !== plugin.id) return null;
      const payloadDir = zipPayloadDir(extractDir, plugin.id);
      if (!payloadDir) return null;
      return { ...manifest, _hasBackendCode: fs.existsSync(path.join(payloadDir, 'main.js')) };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  })();
  manifestInflight.set(key, task);
  try {
    const manifest = await task;
    const ttl = manifest ? MANIFEST_CACHE_TTL_MS : MANIFEST_FAILURE_CACHE_TTL_MS;
    manifestCache.set(key, { at: Date.now(), ttl, payload: manifest });
    while (manifestCache.size > 256) manifestCache.delete(manifestCache.keys().next().value);
    return manifest;
  } finally {
    activeManifestDownloads--;
    if (manifestInflight.get(key) === task) manifestInflight.delete(key);
  }
}

/** 上架插件的包信息（含行为清单），供实例确认框与商店详情展示；非上架返回 null */
async function getPluginPackageInfo(id) {
  const plugin = await getPlugin(id);
  if (!plugin || plugin.status !== 'approved') return null;
  const manifest = await fetchPluginManifest(plugin);
  const behavior = {};
  if (manifest) {
    const approvedPermissions = [...new Set(plugin.permissions || [])].sort();
    const manifestPermissions = [...new Set(manifest.permissions || [])].sort();
    if (JSON.stringify(approvedPermissions) !== JSON.stringify(manifestPermissions)) {
      throw storeError('插件包权限与商店审核权限不一致，拒绝提供安装信息', 'VALIDATION');
    }
    behavior.pages = Array.isArray(manifest.pages) ? manifest.pages : [];
    behavior.slots = Array.isArray(manifest.slots) ? manifest.slots : [];
    behavior.routes = Array.isArray(manifest.routes) ? manifest.routes : [];
    behavior.cron = Array.isArray(manifest.cron) ? manifest.cron : [];
    behavior.themes = Array.isArray(manifest.themes) ? manifest.themes : [];
    behavior.hooks = manifest.hooks && typeof manifest.hooks === 'object' ? manifest.hooks : {};
  }
  return {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    author: plugin.author || '',
    authorUsername: plugin.authorUsername || '',
    description: plugin.description || '',
    longDescription: plugin.longDescription || '',
    permissions: plugin.permissions || [],
    tags: plugin.tags || [],
    screenshots: plugin.screenshots || [],
    download: plugin.download,
    sha256: plugin.sha256 || '',
    signature: plugin.signature || '',
    signatureKeyId: plugin.signatureKeyId || '',
    signatureAlgorithm: plugin.signatureAlgorithm || '',
    hasBackendCode: !!manifest && !!manifest._hasBackendCode,
    executionMode: manifest?.executionMode || 'trusted-in-process',
    taskHandlers: manifest?.taskHandlers || [],
    behavior,
  };
}


  return getPluginPackageInfo;
}

module.exports = { createPackageInfo };
