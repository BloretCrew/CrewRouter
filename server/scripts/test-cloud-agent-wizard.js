'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const {
  envCloudAgentHostConfig,
  validateCloudAgentHostConfig,
} = require('../utils/cloud-agent-host-config');
const {
  parseProbeOutput,
  validateBuildInput,
} = require('../utils/cloud-agent-host-setup');

const valid = validateCloudAgentHostConfig({
  host: 'detrital@detrital-cloud',
  rootDir: '/home/detrital/cr-cloud-agent/users/',
  image: 'cr-cloud-agent:queue-4',
  rootless: true,
  bloraBinPath: '/data/Blora-Agent/target/debug/blora',
});
assert.equal(valid.ok, true);
assert.equal(valid.value.rootDir, '/home/detrital/cr-cloud-agent/users');
assert.equal(valid.value.rootless, true);

for (const bad of [
  { host: '' },
  { host: '-oProxyCommand=id' },
  { host: 'detrital@host;id' },
  { host: 'detrital@detrital-cloud', rootDir: 'relative/path' },
  { host: 'detrital@detrital-cloud', rootDir: '/home/../etc' },
  { host: 'detrital@detrital-cloud', image: 'bad image' },
]) {
  const result = validateCloudAgentHostConfig({
    rootDir: '/home/detrital/cr-cloud-agent/users',
    image: 'cr-cloud-agent:queue-4',
    ...bad,
  });
  assert.equal(result.ok, false, `invalid config must be rejected: ${JSON.stringify(bad)}`);
}

const parsed = parseProbeOutput([
  'hostname=detrital-cloud',
  'os=Fedora Linux 45',
  'uid=1000',
  'user=detrital',
  'podman=podman version 6.1.3',
  'rootless_podman=true',
  'root_dir_exists=1',
  'root_dir_writable=1',
  'fstype=xfs',
  'xfs_quota=/usr/bin/xfs_quota',
  'quota_supported=0',
  'image_exists=1',
  'worker_count=5',
].join('\n'));
assert.equal(parsed.hostname, 'detrital-cloud');
assert.equal(parsed.rootless, true);
assert.equal(parsed.podmanAvailable, true);
assert.equal(parsed.quotaSupported, false);
assert.equal(parsed.imageExists, true);
assert.equal(parsed.workerCount, 5);

const rootParsed = parseProbeOutput([
  'uid=0',
  'podman=podman version 5.6.2',
  'rootless_podman=false',
  'fstype=xfs',
  'xfs_quota=/usr/bin/xfs_quota',
  'quota_supported=1',
].join('\n'));
assert.equal(rootParsed.rootless, false);
assert.equal(rootParsed.quotaSupported, true);

assert.equal(validateBuildInput({ host: 'a@b', rootDir: '/home/u/cr', image: 'x' }).ok, false);

// 向导资源与页面接线。
const adminHtml = read('public/pages/admin.html');
assert.match(adminHtml, /id="cloudAgentHostWizardSection"/, 'admin must expose the host wizard section');
assert.match(adminHtml, /id="cloudAgentHostSsh"/, 'admin must expose the SSH host input');
assert.match(adminHtml, /id="cloudAgentHostProbeBtn"/, 'admin must expose the probe action');
assert.match(adminHtml, /id="cloudAgentHostBuildBtn"/, 'admin must expose the image build action');
assert.match(adminHtml, /id="cloudAgentHostReprovisionBtn"/, 'admin must expose the reprovision action');
assert.match(adminHtml, /\/js\/admin\/cloud-agent-host\.js\?v=cloud-agent-wizard-1/, 'wizard script must be versioned');
const routeSource = read('server/routes/admin/cloud-agent-host.js');
for (const endpoint of ['/cloud-agent/host', '/cloud-agent/host/probe', '/cloud-agent/host/trust-key', '/cloud-agent/host/save', '/cloud-agent/host/verify', '/cloud-agent/host/build-image', '/cloud-agent/host/reprovision']) {
  assert.ok(routeSource.includes(endpoint), `admin API must expose ${endpoint}`);
}
assert.match(read('server/routes/admin.js'), /require\('\.\/admin\/cloud-agent-host'\)/, 'cloud agent host routes must be mounted');
assert.match(read('server/utils/cloud-agent-workers.js'), /loadCloudAgentHostConfig/, 'workers must refresh host config from settings');
assert.match(read('server/utils/cloud-agent-host-config.js'), /CR_CLOUD_AGENT_ROOTLESS/, 'env fallback must remain supported');
assert.match(read('server/utils/cloud-agent-host-setup.js'), /StrictHostKeyChecking=\$\{strict \? 'yes' : 'accept-new'\}/, 'probe must verify known hosts');

// 环境变量回退仍可读取当前部署配置。
process.env.CR_CLOUD_AGENT_HOST = 'detrital@detrital-cloud';
process.env.CR_CLOUD_AGENT_ROOT = '/home/detrital/cr-cloud-agent/users';
process.env.CR_CLOUD_AGENT_IMAGE = 'cr-cloud-agent:queue-4';
process.env.CR_CLOUD_AGENT_ROOTLESS = '1';
const envConfig = envCloudAgentHostConfig();
assert.equal(envConfig.host, 'detrital@detrital-cloud');
assert.equal(envConfig.rootDir, '/home/detrital/cr-cloud-agent/users');
assert.equal(envConfig.image, 'cr-cloud-agent:queue-4');
assert.equal(envConfig.rootless, true);

console.log('Cloud agent host wizard contract: validation, probing and admin wiring verified.');

(async () => {
  const hostConfig = require('../utils/cloud-agent-host-config');
  let storedRows = [];
  const fakeDb = {
    async query(sql, params = []) {
      if (/SELECT value FROM settings/.test(sql)) return { rows: storedRows };
      if (/INSERT INTO settings/.test(sql)) {
        storedRows = [{ value: params[1] }];
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  hostConfig.invalidateCloudAgentHostConfigCache();
  await hostConfig.saveCloudAgentHostConfig({
    host: 'detrital@detrital-cloud',
    rootDir: '/home/detrital/cr-cloud-agent/users',
    image: 'cr-cloud-agent:queue-4',
    rootless: true,
    bloraBinPath: '',
  }, { db: fakeDb });
  const loaded = await hostConfig.loadCloudAgentHostConfig({ db: fakeDb, force: true });
  assert.equal(loaded.source, 'settings');
  assert.equal(loaded.host, 'detrital@detrital-cloud');
  assert.equal(loaded.rootless, true);
  delete process.env.CR_CLOUD_AGENT_HOST;
  delete process.env.CR_CLOUD_AGENT_ROOT;
  delete process.env.CR_CLOUD_AGENT_IMAGE;
  delete process.env.CR_CLOUD_AGENT_ROOTLESS;
  assert.equal(require('../utils/cloud-agent-workers').workerHost(), 'detrital@detrital-cloud');
  assert.equal(require('../utils/cloud-agent-workers').workerRoot(3), '/home/detrital/cr-cloud-agent/users/u3');
  hostConfig.invalidateCloudAgentHostConfigCache();
  console.log('Cloud agent host wizard contract: settings storage and worker config resolution verified.');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
