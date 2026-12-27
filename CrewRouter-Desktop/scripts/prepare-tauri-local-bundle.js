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

  // Absolute paths for cross-runner robustness; Tauri resource maps accept absolute source paths.
  const override = {
    bundle: {
      externalBin: ['binaries/node'],
      resources: {
        [stagedServer]: 'server',
        [pgNative]: 'postgres',
      },
    },
  };
  fs.writeFileSync(path.join(tauriDir, 'tauri.local.conf.json'), `${JSON.stringify(override, null, 2)}\n`);
  console.log(JSON.stringify({ triple, pgPackage, stagedServer, sidecar: `binaries/node-${triple}` }));
}

if (require.main === module) {
  main();
}

module.exports = { platformAndArchForTriple };
