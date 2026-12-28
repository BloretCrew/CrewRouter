#!/usr/bin/env node
'use strict';

// Prepares Local-mode Tauri bundle inputs: verifies the staged server and native
// PostgreSQL binaries, prepares the Node sidecar, and writes the gitignored
// tauri.local.conf.json override that points at them.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const tauriDir = path.join(root, 'src-tauri');

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function rustcHostTriple() {
  const match = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host:\s*(\S+)/m);
  if (!match) throw new Error('Unable to determine rustc host triple');
  return match[1];
}

function platformAndArchForTriple(triple) {
  const value = String(triple);
  const archPart = value.split('-')[0];
  const platformKey = value.includes('windows') ? 'windows' : (value.includes('apple') || value.includes('darwin')) ? 'darwin' : 'linux';
  const archKey = archPart === 'x86_64' ? 'x64' : archPart === 'aarch64' ? 'arm64' : archPart;
  return { platformKey, archKey };
}

function pruneUnusedExtensions(nativeDir) {
  const extDir = path.join(nativeDir, 'lib', 'postgresql');
  if (!fs.existsSync(extDir)) return [];
  const removed = [];
  for (const entry of fs.readdirSync(extDir)) {
    // PL/Perl and PL/Python pull system libperl/libpython versions that linuxdeploy cannot resolve.
    if (/plperl|plpython|pltcl/i.test(entry)) {
      fs.rmSync(path.join(extDir, entry), { force: true });
      removed.push(entry);
    }
  }
  return removed;
}

function verifyLinuxSharedLibs(nativeDir) {
  const missing = {};
  const env = { ...process.env, LD_LIBRARY_PATH: path.join(nativeDir, 'lib') };
  for (const dir of ['bin', 'lib']) {
    const rootDir = path.join(nativeDir, dir);
    if (!fs.existsSync(rootDir)) continue;
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.isFile()) continue;
        const fd = fs.openSync(full, 'r');
        const magic = Buffer.alloc(4);
        fs.readSync(fd, magic, 0, 4, 0);
        fs.closeSync(fd);
        if (magic.toString('latin1') !== '\x7fELF') continue;
        const out = execFileSync('ldd', [full], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
        const notFound = out.split('\n').filter((l) => l.includes('not found')).map((l) => l.trim().split(' ')[0]);
        if (notFound.length) missing[path.relative(nativeDir, full)] = notFound;
      }
    };
    walk(rootDir);
  }
  if (Object.keys(missing).length) {
    throw new Error(`PostgreSQL native libraries have unresolved dependencies: ${JSON.stringify(missing)}`);
  }
}

function main() {
  const triple = argValue('--target') || process.env.TAURI_ENV_TARGET || rustcHostTriple();
  const { platformKey, archKey } = platformAndArchForTriple(triple);
  const pgPackage = `@embedded-postgres/${platformKey}-${archKey}`;

  execFileSync(process.execPath, [path.join(__dirname, 'prepare-tauri-sidecar.js'), '--target', triple], { stdio: 'inherit' });

  const pgNative = path.join(root, 'node_modules', pgPackage, 'native');
  const pgPackageDir = path.dirname(pgNative);
  const hydrateScript = path.join(pgPackageDir, 'scripts', 'hydrate-symlinks.js');
  if (fs.existsSync(hydrateScript) && fs.existsSync(path.join(pgNative, 'pg-symlinks.json'))) {
    execFileSync(process.execPath, [hydrateScript], { cwd: pgPackageDir, stdio: 'inherit' });
  }
  const postgresExe = path.join(pgNative, 'bin', platformKey === 'windows' ? 'postgres.exe' : 'postgres');
  if (!fs.existsSync(postgresExe)) throw new Error(`Native PostgreSQL binary missing for ${platformKey}-${archKey}: ${postgresExe} (install ${pgPackage} on the target runner)`);
  const stagedServer = path.join(root, 'staging', 'server');
  if (!fs.existsSync(path.join(stagedServer, 'server.js'))) throw new Error(`Staged server missing at ${stagedServer}; run npm run stage:server first`);

  // Stage a pruned copy so AppImage linuxdeploy does not scan optional PL extensions with
  // unresolved system libperl/libpython dependencies, without mutating node_modules.
  const pgBundleDir = path.join(tauriDir, 'resources', 'postgres');
  fs.rmSync(pgBundleDir, { recursive: true, force: true });
  fs.cpSync(pgNative, pgBundleDir, { recursive: true, verbatimSymlinks: true });
  const removed = pruneUnusedExtensions(pgBundleDir);
  if (platformKey === 'linux') verifyLinuxSharedLibs(pgBundleDir);

  // Absolute paths for cross-runner robustness; Tauri resource maps accept absolute source paths.
  const override = {
    bundle: {
      externalBin: ['binaries/node'],
      resources: {
        [stagedServer]: 'server',
        [pgBundleDir]: 'postgres',
      },
    },
  };
  fs.writeFileSync(path.join(tauriDir, 'tauri.local.conf.json'), `${JSON.stringify(override, null, 2)}\n`);
  console.log(JSON.stringify({ triple, pgPackage, stagedServer, pgBundleDir, prunedExtensions: removed, sidecar: `binaries/node-${triple}` }));
}

if (require.main === module) {
  main();
}

module.exports = { platformAndArchForTriple, pruneUnusedExtensions };
