'use strict';

/**
 * GitHub Releases 版本源客户端
 *
 * 通过 GitHub REST API 查询 Releases，支持 stable / beta 渠道筛选、完整 semver
 * 预发布比较、ETag 条件请求与磁盘缓存降级。不依赖 gh CLI 或官方中转站。
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const Logger = require('../logger');
const { validateUrl } = require('./url-validator');
const { createPinnedHttpAgents } = require('./pinned-http-agents');

const DEFAULT_GITHUB_REPO = 'BloretCrew/CrewRouter';
const GITHUB_API_ORIGIN = 'https://api.github.com';
const MAX_RELEASES_BODY_BYTES = 5 * 1024 * 1024;
const MAX_RELEASE_NOTES_CHARS = 16000;
const MAX_ASSETS_PER_RELEASE = 200;

function normalizeSemverString(value) {
  return String(value || '').trim().replace(/^v/i, '');
}

/**
 * 解析完整 semver（含预发布与 build 元数据）。非标准 semver 返回 null。
 */
function parseSemver(value) {
  const text = normalizeSemverString(value);
  const m = text.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  const prerelease = m[4] ? m[4].split('.') : [];
  if (prerelease.some(part => part === '')) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

function comparePrerelease(a, b) {
  // 正式版高于同 x.y.z 的预发布版
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const ai = a[i];
    const bi = b[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

/**
 * 比较两个版本：a<b 返回 -1，相等返回 0，a>b 返回 1。
 */
function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
    if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
    if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
    return comparePrerelease(pa.prerelease, pb.prerelease);
  }
  const sa = normalizeSemverString(a);
  const sb = normalizeSemverString(b);
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

function normalizeAssets(rawAssets) {
  if (!Array.isArray(rawAssets)) return [];
  return rawAssets.slice(0, MAX_ASSETS_PER_RELEASE).map(a => ({
    id: a.id ?? null,
    name: String(a.name || ''),
    size: Number(a.size) || 0,
    url: String(a.url || ''),
    browserDownloadUrl: String(a.browserDownloadUrl || a.browser_download_url || ''),
  })).filter(a => a.name);
}

function normalizeRelease(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tagName = String(raw.tagName || raw.tag_name || '').trim();
  if (!tagName) return null;
  return {
    version: normalizeSemverString(tagName),
    tagName,
    name: String(raw.name || tagName),
    draft: Boolean(raw.draft),
    prerelease: Boolean(raw.prerelease),
    htmlUrl: String(raw.htmlUrl || raw.html_url || ''),
    body: String(raw.body || '').slice(0, MAX_RELEASE_NOTES_CHARS),
    publishedAt: raw.publishedAt || raw.published_at || '',
    assets: normalizeAssets(raw.assets),
  };
}

function normalizeChannel(channel) {
  return channel === 'stable' ? 'stable' : 'beta';
}

/**
 * 从 Releases 列表中按渠道选出 semver 最高的非 draft Release。
 * - stable：排除 prerelease 与 draft
 * - beta：包含 prerelease（也包含正式版），排除 draft
 * 输入可为 GitHub 原始对象或 normalizeRelease 后的对象。
 */
function selectRelease(releases, options = {}) {
  const channel = normalizeChannel(options.channel);
  if (!Array.isArray(releases)) return null;
  const candidates = [];
  for (const raw of releases) {
    const r = normalizeRelease(raw);
    if (!r || r.draft) continue;
    if (channel === 'stable' && r.prerelease) continue;
    if (!parseSemver(r.version)) continue;
    candidates.push(r);
  }
  candidates.sort((a, b) => compareSemver(b.version, a.version) || String(b.tagName).localeCompare(String(a.tagName)));
  return candidates[0] || null;
}

/**
 * 解析 sha256sum 输出文本（支持 "*file" 二进制标记与 "./file" 路径）。
 */
function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const name = m[2].trim();
    map.set(name, m[1].toLowerCase());
    const base = path.posix.basename(name.replace(/^\.\//, ''));
    if (!map.has(base)) map.set(base, m[1].toLowerCase());
  }
  return map;
}

function getGitHubRepo(env = process.env) {
  const repo = String(env.CR_UPDATE_GITHUB_REPO || DEFAULT_GITHUB_REPO).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`无效的 GitHub 仓库配置（应为 owner/repo）: ${repo}`);
  }
  return repo;
}

function getGitHubToken(env = process.env) {
  const token = env.CR_UPDATE_GITHUB_TOKEN || env.GITHUB_TOKEN || '';
  return String(token || '').trim();
}

function getGitHubApiBase(env = process.env) {
  const raw = String(env.CR_UPDATE_GITHUB_API_URL || GITHUB_API_ORIGIN).trim().replace(/\/+$/, '');
  let u;
  try { u = new URL(raw); } catch { throw new Error(`无效的 GitHub API 地址: ${raw}`); }
  const isLoopbackHttp = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  if ((u.protocol !== 'https:' && !isLoopbackHttp) || u.username || u.password) {
    throw new Error('GitHub API 地址必须为 HTTPS（仅本机 loopback 测试地址允许 http）');
  }
  return u.toString().replace(/\/$/, '');
}

function isLoopbackUrl(urlString) {
  try {
    const u = new URL(urlString);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  } catch {
    return false;
  }
}

async function defaultRequestJson(urlString, { headers = {}, timeoutMs = 12000, maxBytes = MAX_RELEASES_BODY_BYTES } = {}) {
  const loopback = isLoopbackUrl(urlString);
  const check = await validateUrl(urlString, { allowPrivate: loopback });
  if (!check.ok || (check.url.protocol !== 'https:' && !loopback) || check.url.username || check.url.password) {
    throw new Error(`版本接口 URL 安全校验失败: ${check.error || '必须使用无凭据的公网 HTTPS 地址'}`);
  }
  const agents = createPinnedHttpAgents(check);
  try {
    const resp = await axios.get(check.url.toString(), {
      timeout: timeoutMs,
      maxRedirects: 0,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      proxy: false,
      responseType: 'text',
      httpAgent: agents.httpAgent,
      httpsAgent: agents.httpsAgent,
      headers,
      validateStatus: s => (s >= 200 && s < 300) || s === 304,
    });
    let parsed = null;
    if (resp.status !== 304) {
      try {
        parsed = typeof resp.data === 'string' ? JSON.parse(resp.data) : resp.data;
      } catch {
        throw new Error('GitHub Releases 接口返回了非 JSON 内容');
      }
    }
    return {
      status: resp.status,
      etag: resp.headers?.etag || null,
      data: parsed,
    };
  } finally {
    agents.destroy();
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * 创建 GitHub Releases 客户端（带内存/磁盘缓存与 ETag 降级）。
 * requestImpl 可注入用于测试，签名为 (url, { headers, timeoutMs, maxBytes }) => { status, etag, data }。
 */
function createGitHubReleaseClient(options = {}) {
  const requestImpl = options.requestImpl || defaultRequestJson;
  const cacheFile = options.cacheFile || null;
  const repo = options.repo || null;
  let memCache = null;

  function loadDiskCache() {
    if (memCache) return memCache;
    if (cacheFile) {
      try {
        const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (raw && Array.isArray(raw.releases)) {
          memCache = {
            etag: raw.etag || null,
            checkedAt: Number(raw.checkedAt) || 0,
            releases: raw.releases.map(normalizeRelease).filter(Boolean),
          };
          return memCache;
        }
      } catch {
        /* 无缓存或损坏时忽略 */
      }
    }
    memCache = { etag: null, checkedAt: 0, releases: null };
    return memCache;
  }

  function saveCache() {
    if (!cacheFile || !memCache) return;
    try {
      writeJsonAtomic(cacheFile, {
        etag: memCache.etag,
        checkedAt: memCache.checkedAt,
        releases: memCache.releases,
      });
    } catch (err) {
      Logger.warn(`[update] 写入 GitHub Release 缓存失败: ${err.message}`);
    }
  }

  async function listReleases({ force = true, maxAgeMs = 0 } = {}) {
    const cache = loadDiskCache();
    const now = Date.now();
    if (!force && cache.releases && cache.checkedAt && now - cache.checkedAt < maxAgeMs) {
      return { releases: cache.releases, fromCache: true, checkedAt: cache.checkedAt };
    }

    const targetRepo = repo || getGitHubRepo();
    const apiBase = options.apiBaseUrl || (cacheFile ? process.env.CR_UPDATE_GITHUB_API_URL : null) || GITHUB_API_ORIGIN;
    const base = options.apiBaseUrl ? String(options.apiBaseUrl).replace(/\/+$/, '') : getGitHubApiBase({ CR_UPDATE_GITHUB_API_URL: apiBase });
    const url = `${base}/repos/${targetRepo}/releases?per_page=50`;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': options.userAgent || 'CrewRouter-Updater',
    };
    const token = options.token !== undefined ? options.token : getGitHubToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cache.etag) headers['If-None-Match'] = cache.etag;

    try {
      const resp = await requestImpl(url, { headers, timeoutMs: 12000, maxBytes: MAX_RELEASES_BODY_BYTES });
      if (resp.status === 304 && cache.releases) {
        cache.checkedAt = now;
        saveCache();
        return { releases: cache.releases, fromCache: true, notModified: true, checkedAt: cache.checkedAt };
      }
      if (resp.status < 200 || resp.status >= 300) {
        const err = new Error(`GitHub Releases 接口返回 HTTP ${resp.status}`);
        err.statusCode = resp.status === 403 || resp.status === 429 ? 429 : 502;
        throw err;
      }
      if (!Array.isArray(resp.data)) {
        throw new Error('GitHub Releases 接口响应不是数组');
      }
      cache.releases = resp.data.map(normalizeRelease).filter(Boolean);
      cache.etag = resp.etag || resp.headers?.etag || null;
      cache.checkedAt = now;
      saveCache();
      return { releases: cache.releases, fromCache: false, checkedAt: cache.checkedAt };
    } catch (err) {
      if (cache.releases) {
        Logger.warn(`[update] GitHub Releases 请求失败，使用缓存结果降级: ${err.message}`);
        return {
          releases: cache.releases,
          fromCache: true,
          stale: true,
          error: err.message,
          checkedAt: cache.checkedAt,
        };
      }
      throw err;
    }
  }

  return { listReleases, repo: () => repo || getGitHubRepo() };
}

module.exports = {
  DEFAULT_GITHUB_REPO,
  GITHUB_API_ORIGIN,
  parseSemver,
  compareSemver,
  normalizeRelease,
  normalizeChannel,
  selectRelease,
  parseSha256Sums,
  getGitHubRepo,
  getGitHubToken,
  getGitHubApiBase,
  createGitHubReleaseClient,
};
