#!/usr/bin/env node
'use strict';

// Prepares a standalone Node binary sidecar for Tauri bundle.externalBin.
// For cross-arch packaging (e.g. x64 DMG on an arm64 macOS runner), downloads the
// matching official Node distribution and verifies its SHA-256 against SHASUMS256.txt.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const binaryDir = path.join(root, 'src-tauri', 'binaries');
const cacheDir = path.join(root, '.cache', 'node-sidecar');
const DEFAULT_NODE_VERSION = '22.14.0';

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function rustcHostTriple() {
  const output = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  const match = output.match(/^host:\s*(\S+)/m);
  if (!match) throw new Error('Unable to determine rustc host triple');
  return match[1];
}

function nodeTargetForTriple(triple) {
  const parts = triple.split('-');
  const archPart = parts[0];
  const isWindows = triple.includes('windows');
  const isMac = triple.includes('apple-darwin');
  const platform = isWindows ? 'win' : isMac ? 'darwin' : 'linux';
  const archMap = { x86_64: 'x64', aarch64: 'arm64', i686: 'x86' };
  const arch = archMap[archPart];
  if (!arch) throw new Error(`Unsupported sidecar target triple: ${triple}`);
  return { platform, arch, ext: platform === 'win' ? 'exe' : '', archive: platform === 'win' ? 'zip' : 'tar.gz' };
}

function hostRustPlatformArch() {
  return { platform: process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'darwin' : 'linux', arch: process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch };
}

async function downloadBuffer(url, timeoutMs = 90_000) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

async function fetchOfficialNodeBinary(version, target) {
  const key = `node-v${version}-${target.platform}-${target.arch}`;
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheBinary = path.join(cacheDir, key, `node${target.ext ? '.exe' : ''}`);
  if (fs.existsSync(cacheBinary)) return cacheBinary;

  const fileName = `node-v${version}-${target.platform}-${target.arch}.${target.archive}`;
  const bases = process.env.CREWROUTER_NODE_DIST_BASE
    ? [process.env.CREWROUTER_NODE_DIST_BASE.replace(/\/$/, '')]
    : [`https://nodejs.org/dist/v${version}`, `https://npmmirror.com/mirrors/node/v${version}`];
  let lastError = null;
  for (const base of bases) {
    try {
      const sums = (await downloadBuffer(`${base}/SHASUMS256.txt`, 30_000)).toString('utf8');
      const line = sums.split(/\r?\n/).find((row) => row.trim().endsWith(fileName));
      if (!line) throw new Error(`SHASUMS256.txt has no entry for ${fileName}`);
      const expected = line.trim().split(/\s+/)[0].toLowerCase();
      const archiveBuffer = await downloadBuffer(`${base}/${fileName}`, 90_000);
      const actual = crypto.createHash('sha256').update(archiveBuffer).digest('hex');
      if (actual !== expected) throw new Error(`SHA-256 mismatch for ${fileName}`);
      return extractCachedBinary(archiveBuffer, fileName, target, version, cacheBinary);
    } catch (error) {
      lastError = error;
      console.warn(`Node sidecar source ${base} failed: ${error.message}`);
    }
  }
  throw lastError || new Error(`Unable to download ${fileName}`);
}

function extractCachedBinary(archiveBuffer, fileName, target, version, cacheBinary) {

  const tempDir = fs.mkdtempSync(path.join(cacheDir, 'extract-'));
  try {
    const archivePath = path.join(tempDir, fileName);
    fs.writeFileSync(archivePath, archiveBuffer, { mode: 0o600 });
    execFileSync('tar', ['-xf', archivePath, '-C', tempDir], { stdio: 'inherit' });
    const extracted = path.join(tempDir, `node-v${version}-${target.platform}-${target.arch}`, 'bin', `node${target.ext}`);
    if (!fs.existsSync(extracted)) throw new Error(`Extracted Node binary missing from ${fileName}`);
    fs.mkdirSync(path.dirname(cacheBinary), { recursive: true });
    fs.copyFileSync(extracted, cacheBinary);
    fs.chmodSync(cacheBinary, 0o755);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  return cacheBinary;
}

async function main() {
  const triple = argValue('--target') || process.env.TAURI_ENV_TARGET || rustcHostTriple();
  const target = nodeTargetForTriple(triple);
  const explicitBinary = argValue('--node') || process.env.CREWROUTER_NODE_BINARY || '';
  let source;
  if (explicitBinary) {
    source = path.resolve(explicitBinary);
    if (!fs.existsSync(source)) throw new Error(`Node binary not found: ${source}`);
  } else {
    const host = hostRustPlatformArch();
    if (host.platform === target.platform && host.arch === target.arch && !process.env.CREWROUTER_FORCE_NODE_DOWNLOAD) {
      source = process.execPath;
    } else {
      const version = process.env.CREWROUTER_NODE_VERSION || DEFAULT_NODE_VERSION;
      source = await fetchOfficialNodeBinary(version, target);
    }
  }
  fs.mkdirSync(binaryDir, { recursive: true });
  const suffix = target.ext ? `.${target.ext}` : '';
  const destination = path.join(binaryDir, `node-${triple}${suffix}`);
  fs.copyFileSync(source, destination);
  fs.chmodSync(destination, 0o755);
  console.log(`Prepared Tauri Node sidecar: ${path.relative(root, destination)} (from ${source})`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
