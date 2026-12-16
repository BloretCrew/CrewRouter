// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const targetDir = join(root, 'target');
const targets = {
  x64: { target: 'x86_64-unknown-linux-gnu', machine: 62 },
  arm64: { target: 'aarch64-unknown-linux-gnu', machine: 183 },
};
const binary = 'blora-agent-worker';
const outputDir = (arch) => join(root, 'sdks/node/worker', `linux-${arch}`);

function verifyRelease(path, arch) {
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o111) !== 0o111) throw new Error(`Missing executable: ${path}`);
  const elf = readFileSync(path);
  if (elf.length < 64 || elf.subarray(0, 6).toString('hex') !== '7f454c460201'
      || elf.readUInt16LE(18) !== targets[arch].machine) {
    throw new Error(`Expected a 64-bit Linux ${arch} ELF: ${path}`);
  }
  const entrySize = elf.readUInt16LE(54);
  const count = elf.readUInt16LE(56);
  const offset = Number(elf.readBigUInt64LE(32));
  if (entrySize !== 56 || count === 0 || offset + count * entrySize > elf.length) {
    throw new Error(`Invalid ELF program headers: ${path}`);
  }
  for (let i = 0; i < count; i++) {
    const entry = offset + i * entrySize;
    const type = elf.readUInt32LE(entry);
    if (type === 3) throw new Error(`Worker requires a dynamic interpreter: ${path}`);
    if (type !== 2) continue;
    const start = Number(elf.readBigUInt64LE(entry + 8));
    const end = start + Number(elf.readBigUInt64LE(entry + 32));
    if (end > elf.length || (end - start) % 16 !== 0) throw new Error(`Invalid ELF dynamic segment: ${path}`);
    for (let tag = start; tag < end; tag += 16) {
      if (elf.readBigInt64LE(tag) === 1n) throw new Error(`Worker requires a shared library: ${path}`);
    }
  }
}

function smoke(path) {
  const frames = [
    { type: 'start', protocol: 1, model: 'smoke', prompt: 'hello', maxTurns: 1 },
    { type: 'model_result', id: 1, text: 'ok' },
  ];
  const result = spawnSync(path, [], {
    cwd: '/', env: {}, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    input: frames.map(frame => JSON.stringify(frame) + '\n').join(''),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Worker sandbox smoke failed: ${result.stderr.trim() || result.status || result.signal}`);
  const output = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  if (output[0]?.type !== 'ready' || output[0].protocol !== 1 || output.at(-1)?.type !== 'done' || output.at(-1).text !== 'ok') {
    throw new Error('Worker sandbox smoke returned an unexpected response');
  }
}

function build(debug) {
  const arch = process.arch;
  if (process.platform !== 'linux' || !Object.hasOwn(targets, arch)) {
    throw new Error('Build the worker on a native Linux x64 or arm64 runner');
  }
  const args = ['build', '--locked', '--package', binary, '--target-dir', targetDir];
  const env = { ...process.env };
  let buildDir = targetDir;
  if (!debug) {
    const { target } = targets[arch];
    args.push('--release', '--target', target);
    env.CARGO_ENCODED_RUSTFLAGS = '-C\x1ftarget-feature=+crt-static';
    env.CARGO_PROFILE_RELEASE_STRIP = 'symbols';
    buildDir = join(buildDir, target);
  }
  const result = spawnSync('cargo', args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Cargo build failed (${result.status ?? result.signal})`);
  const dest = join(outputDir(arch), binary);
  const temp = `${dest}.tmp-${process.pid}`;
  mkdirSync(outputDir(arch), { recursive: true });
  try {
    copyFileSync(join(buildDir, debug ? 'debug' : 'release', binary), temp);
    chmodSync(temp, 0o755);
    if (!debug) verifyRelease(temp, arch);
    smoke(temp);
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { force: true });
  }
  console.log(`Staged ${dest}${debug ? ' (development build, not for publishing)' : ''}`);
}

try {
  const options = process.argv.slice(2);
  if (options.length === 0) build(false);
  else if (options.length === 1 && options[0] === '--debug') build(true);
  else if (options.length === 1 && options[0] === '--check') {
    for (const arch of Object.keys(targets)) verifyRelease(join(outputDir(arch), binary), arch);
  } else throw new Error('Usage: node scripts/build-worker.js [--debug|--check]');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
