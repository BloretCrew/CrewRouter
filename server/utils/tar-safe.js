'use strict';

/**
 * 安全解压 .tar.gz 更新包
 *
 * 仅接受普通文件与目录；拒绝路径穿越、绝对路径、反斜杠路径、symlink、hardlink
 * 及特殊设备文件；限制条目数量与解压字节数，并校验落盘后的文件树。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const tar = require('tar-stream');

const DEFAULT_LIMITS = {
  maxEntryBytes: 512 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxEntries: 20000,
  maxNameLength: 1024,
};

/**
 * 规范化并校验 tar 条目相对路径；非法时抛出异常。
 */
function normalizeTarEntryName(rawName, { isDirectory = false } = {}) {
  const original = String(rawName || '');
  if (!original || original.length > DEFAULT_LIMITS.maxNameLength || original.includes('\0')) {
    throw new Error(`tar 条目名称无效: ${JSON.stringify(original.slice(0, 80))}`);
  }
  if (original.includes('\\')) {
    throw new Error(`tar 条目包含反斜杠路径分隔符: ${original}`);
  }
  let name = original;
  while (name.startsWith('./')) name = name.slice(2);
  if (!name || name.startsWith('/')) {
    throw new Error(`tar 条目包含绝对路径: ${original}`);
  }
  const rawParts = name.split('/');
  const parts = [];
  for (const part of rawParts) {
    if (part === '') continue;
    if (part === '.' || part === '..') {
      throw new Error(`tar 条目包含非法路径段: ${original}`);
    }
    parts.push(part);
  }
  if (!parts.length) {
    throw new Error(`tar 条目路径为空: ${original}`);
  }
  return parts.join('/');
}

function assertInsideRoot(rootDir, target) {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(target);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`tar 条目路径越界: ${target}`);
  }
  return resolved;
}

function assertRealDirChain(rootDir, targetDir) {
  const root = path.resolve(rootDir);
  let current = path.resolve(targetDir);
  while (current.startsWith(`${root}${path.sep}`)) {
    const st = fs.lstatSync(current);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`解压目录链包含非普通目录: ${current}`);
    }
    current = path.dirname(current);
  }
}

function inspectTree(rootDir, expectedEntries, limits) {
  const rootStat = fs.lstatSync(rootDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('解压目标必须是普通目录');
  }
  let totalBytes = 0;
  const actualFiles = new Map();
  const walk = (dir, relDir = '') => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) {
        throw new Error(`解压结果包含链接或特殊文件: ${rel}`);
      }
      if (st.isDirectory()) {
        fs.chmodSync(full, 0o755);
        walk(full, rel);
      } else {
        if (st.nlink > 1) throw new Error(`解压结果包含硬链接: ${rel}`);
        totalBytes += st.size;
        if (totalBytes > limits.maxTotalBytes) throw new Error('解压后总大小超过限制');
        fs.chmodSync(full, 0o644);
        actualFiles.set(rel, st.size);
      }
    }
  };
  walk(rootDir);
  for (const [rel, size] of expectedEntries) {
    if (!actualFiles.has(rel)) throw new Error(`tar 文件未能完整落盘: ${rel}`);
    if (actualFiles.get(rel) !== size) throw new Error(`解压文件大小不一致: ${rel}`);
  }
  if (actualFiles.size !== expectedEntries.size) {
    throw new Error('tar 落盘文件数量与清单不一致');
  }
}

/**
 * 将 .tar.gz 安全解压到 destDir（destDir 必须不存在或为空普通目录）。
 * 失败时清理 destDir。
 */
async function extractTarGzSafe(tarGzPath, destDir, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  fs.mkdirSync(path.dirname(destDir), { recursive: true, mode: 0o700 });
  let createdDest = false;
  try {
    const st = fs.lstatSync(destDir);
    if (!st.isDirectory() || st.isSymbolicLink() || fs.readdirSync(destDir).length !== 0) {
      throw new Error('解压目标必须是空的普通目录');
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    fs.mkdirSync(destDir, { recursive: false, mode: 0o700 });
    createdDest = true;
  }

  const input = fs.createReadStream(tarGzPath);
  const gunzip = zlib.createGunzip();
  const extract = tar.extract();
  const seen = new Set();
  const expectedFiles = new Map();
  let entryCount = 0;
  let totalBytes = 0;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { extract.destroy(err); } catch (_) {}
        try { gunzip.destroy(err); } catch (_) {}
        try { input.destroy(err); } catch (_) {}
        reject(err);
      };
      input.once('error', fail);
      gunzip.once('error', fail);
      extract.once('error', fail);

      extract.on('entry', (header, stream, next) => {
        const handle = async () => {
          const isDir = header.type === 'directory';
          if (header.type !== 'file' && !isDir) {
            throw new Error(`tar 包含不允许的条目类型 ${header.type}: ${header.name}`);
          }
          const relPath = normalizeTarEntryName(header.name, { isDirectory: isDir });
          entryCount++;
          if (entryCount > limits.maxEntries) throw new Error('tar 条目数量超过限制');
          if (seen.has(relPath)) throw new Error(`tar 包含重复路径: ${relPath}`);
          seen.add(relPath);

          const target = assertInsideRoot(destDir, path.join(destDir, ...relPath.split('/')));
          if (isDir) {
            fs.mkdirSync(target, { recursive: true, mode: 0o755 });
            assertRealDirChain(destDir, target);
            stream.resume();
            await new Promise((res, rej) => {
              stream.once('end', res);
              stream.once('error', rej);
            });
            return;
          }

          const size = Number(header.size);
          if (!Number.isSafeInteger(size) || size < 0) throw new Error(`tar 条目大小无效: ${relPath}`);
          if (size > limits.maxEntryBytes) throw new Error(`tar 单文件超过大小限制: ${relPath}`);
          totalBytes += size;
          if (totalBytes > limits.maxTotalBytes) throw new Error('tar 解压总大小超过限制');

          const parent = path.dirname(target);
          fs.mkdirSync(parent, { recursive: true, mode: 0o755 });
          assertRealDirChain(destDir, parent);

          const out = fs.createWriteStream(target, { flags: 'wx', mode: 0o644 });
          await pipeline(stream, out);
          const written = fs.statSync(target).size;
          if (written !== size) throw new Error(`tar 条目写入字节数不符: ${relPath}`);
          expectedFiles.set(relPath, size);
        };

        handle().then(() => {
          if (!settled) next();
        }, fail);
      });

      extract.once('finish', () => {
        if (settled) return;
        settled = true;
        resolve();
      });

      input.pipe(gunzip).pipe(extract);
    });

    inspectTree(destDir, expectedFiles, limits);
    return destDir;
  } catch (err) {
    try {
      if (createdDest || fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
    } catch (_) {
      /* 清理失败不覆盖原始错误 */
    }
    throw err;
  }
}

module.exports = { extractTarGzSafe, normalizeTarEntryName };
