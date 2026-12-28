'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const tauriConfPath = path.join(root, 'src-tauri', 'tauri.conf.json');

test('beta product and kernel versions agree', () => {
  assert.equal(manifest.version, '27.0.0-beta.6');
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
});

test('Desktop uses Tauri v2 with native PostgreSQL resources instead of Electron packaging', () => {
  assert.equal(manifest.devDependencies.electron, undefined);
  assert.equal(manifest.devDependencies['electron-builder'], undefined);
  assert.ok(manifest.devDependencies['@tauri-apps/cli']);
  assert.ok(manifest.dependencies['embedded-postgres'], 'native embedded-postgres binaries remain the Local database source');
  assert.equal(manifest.build, undefined, 'electron-builder manifest must be removed');
  assert.doesNotMatch(JSON.stringify(manifest.scripts), /electron-builder|electron \.|ELECTRON_RUN_AS_NODE/);
  for (const script of ['start', 'pack:linux', 'pack:win', 'pack:mac']) {
    assert.ok(manifest.scripts[script], `missing script ${script}`);
  }
  assert.ok(fs.existsSync(path.join(root, 'src-tauri', 'crates', 'local-runtime', 'Cargo.toml')));
  assert.ok(fs.existsSync(path.join(root, 'src-tauri', 'crates', 'client-config', 'Cargo.toml')));

  if (!fs.existsSync(tauriConfPath)) return; // parallel build setup before Tauri files land
  const conf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
  assert.equal(conf.productName, 'CrewRouter Desktop');
  assert.equal(conf.version, manifest.version);
  assert.equal(conf.identifier, 'com.crewrouter.desktop');
  for (const icon of conf.bundle.icon) {
    assert.equal(fs.existsSync(path.join(root, 'src-tauri', icon)), true, `Tauri icon missing: ${icon}`);
  }
});

test('client configuration moves to native Rust crate with tests', () => {
  const cargo = fs.readFileSync(path.join(root, 'src-tauri', 'crates', 'client-config', 'Cargo.toml'), 'utf8');
  assert.match(cargo, /name = "crewrouter-client-config"/);
  assert.doesNotMatch(manifest.scripts.start, /node src\/main\.js/);
});

test('sidecar preparation script places a target-suffixed Node binary executable', () => {
  const dir = path.join(root, 'src-tauri', 'binaries');
  const triple = 'x86_64-pc-windows-msvc';
  const out = path.join(dir, `node-${triple}.exe`);
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'prepare-tauri-sidecar.js'), '--target', triple, '--node', process.execPath], { stdio: 'pipe' });
    assert.equal(fs.existsSync(out), true);
    assert.ok(fs.statSync(out).size > 1_000_000, 'sidecar binary must be a real binary');
  } finally {
    fs.rmSync(out, { force: true });
  }
});

test('local bundle generator refuses to run without staged server', () => {
  const stagingServer = path.join(root, 'staging', 'server', 'server.js');
  if (fs.existsSync(stagingServer)) return;
  assert.throws(() => execFileSync(process.execPath, [path.join(root, 'scripts', 'prepare-tauri-local-bundle.js')], { stdio: 'pipe' }));
});

test('Tauri local bundle maps every CI target triple to the matching embedded-postgres package', () => {
  const { platformAndArchForTriple } = require('../scripts/prepare-tauri-local-bundle');
  assert.deepEqual(platformAndArchForTriple('aarch64-apple-darwin'), { platformKey: 'darwin', archKey: 'arm64' });
  assert.deepEqual(platformAndArchForTriple('x86_64-apple-darwin'), { platformKey: 'darwin', archKey: 'x64' });
  assert.deepEqual(platformAndArchForTriple('x86_64-pc-windows-msvc'), { platformKey: 'windows', archKey: 'x64' });
  assert.deepEqual(platformAndArchForTriple('x86_64-unknown-linux-gnu'), { platformKey: 'linux', archKey: 'x64' });
  assert.deepEqual(platformAndArchForTriple('aarch64-unknown-linux-gnu'), { platformKey: 'linux', archKey: 'arm64' });
});

test('tauri.conf.json bundle category is a valid Tauri application category', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const valid = ['Business','DeveloperTool','Education','Entertainment','Finance','Game','GraphicsAndDesign','Productivity','SocialNetworking','Utility'];
  assert.ok(valid.includes(conf.bundle.category), `invalid category: ${conf.bundle.category}`);
});

test('prepare-tauri-local-bundle prunes PL extensions with system interpreter deps', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { pruneUnusedExtensions } = require('../scripts/prepare-tauri-local-bundle');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-pg-prune-'));
  try {
    const ext = path.join(tmp, 'lib', 'postgresql');
    fs.mkdirSync(ext, { recursive: true });
    for (const name of ['plperl.so', 'plpython3.so', 'bool_plperl.so', 'pltcl.so', 'pgcrypto.so', 'uuid-ossp.so']) {
      fs.writeFileSync(path.join(ext, name), 'not-an-elf');
    }
    const removed = pruneUnusedExtensions(tmp);
    assert.equal(removed.length, 4);
    assert.deepEqual(fs.readdirSync(ext).sort(), ['pgcrypto.so', 'uuid-ossp.so']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tauri native auto-update module, bridge methods and local-server isolation are wired', () => {
  const rustUpdate = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'update.rs'), 'utf8');
  assert.match(rustUpdate, /api\.github\.com/);
  assert.match(rustUpdate, /SHA256/);
  assert.match(rustUpdate, /pub async fn check/);
  assert.match(rustUpdate, /pub async fn install/);
  assert.doesNotMatch(rustUpdate, /electron-updater/);

  const ipcRs = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'ipc.rs'), 'utf8');
  for (const ch of ['desktop:get-update-state', 'desktop:set-update-config', 'desktop:check-update', 'desktop:install-update']) {
    assert.ok(ipcRs.includes(`"${ch}"`), `ipc.rs ALLOW missing ${ch}`);
  }
  const bridge = fs.readFileSync(path.join(root, 'src-tauri', 'src', 'bridge_init.js'), 'utf8');
  for (const method of ['getUpdateState', 'setUpdateConfig', 'checkUpdate', 'installUpdate']) {
    assert.ok(bridge.includes(`${method}: function`), `bridge_init.js missing ${method}`);
  }
  const localCfg = fs.readFileSync(path.join(root, 'src-tauri', 'crates', 'local-runtime', 'src', 'config.rs'), 'utf8');
  assert.ok(localCfg.includes('"CR_DISABLE_AUTO_UPDATE".into(), "1".into()'), 'embedded server must have auto-update disabled');
  assert.equal(manifest.dependencies['electron-updater'], undefined, 'Electron updater must not return to Tauri build');
});
