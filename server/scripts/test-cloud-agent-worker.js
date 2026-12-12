'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const containerfile = read('deploy/cloud-agent/Containerfile');
const entrypoint = read('deploy/cloud-agent/entrypoint.sh');
const runner = read('deploy/cloud-agent/run-worker.sh');
const provisioner = read('server/scripts/provision-cloud-worker.js');

assert.match(containerfile, /^FROM registry\.fedoraproject\.org\/fedora:/m, 'worker must use a current Fedora base');
assert.match(containerfile, /USER 1000:1000/, 'worker must not run as root in the container');
assert.match(entrypoint, /api\/connectors\/pair/, 'first start must pair the connector');
assert.match(entrypoint, /connectorId/, 'the worker must persist the connector id');
assert.match(entrypoint, /BLORA_CONNECTOR_CONFIG/, 'the worker must use a dedicated connector config');
assert.match(entrypoint, /daemon start/, 'the worker must run the Blora daemon');

for (const flag of [
  '--read-only',
  '--cap-drop=ALL',
  '--security-opt no-new-privileges',
  '--memory=',
  '--cpus=',
  '--pids-limit=',
]) {
  assert.ok(runner.includes(flag), `run-worker.sh must set ${flag}`);
}
assert.doesNotMatch(runner, /--privileged/, 'worker must never be privileged');
assert.doesNotMatch(runner, /podman\.sock/, 'worker must not mount a container socket');
assert.doesNotMatch(runner, /--volume\s+\/(?:\s|:)/, 'worker must not mount the host root');
assert.match(runner, /--volume "\$WORKER_ROOT\/home:/, 'only the agent home is mounted');
assert.match(runner, /--volume "\$WORKER_ROOT\/workspace:/, 'only the agent workspace is mounted');

assert.match(provisioner, /defaultPermissions\(\)/, 'provisioner must grant scoped gateway permissions');
assert.match(provisioner, /mode: 0o600/, 'provisioner must write secrets with 0600');
assert.match(provisioner, /sha256\(rawKey\)/, 'provisioner must store only the key hash');
assert.match(provisioner, /apiKeyPrefix: rawKey\.slice/, 'provisioner may report only the key prefix');
const summary = provisioner.slice(provisioner.indexOf('console.log('));
assert.doesNotMatch(summary, /api_key/, 'provisioner summary must not contain the raw key');
assert.doesNotMatch(summary, /pairingCode|: code\b/, 'provisioner summary must not contain the pairing code');
assert.match(provisioner, /agent_connector_pairings/, 'provisioner must create a one-time pairing code');

// Admin users endpoint exposes cloud-agent entitlement, and the console user
// payload carries the same flag so the Blora Agent page can gate the entry.
const adminUsersSource = read('server/routes/admin/users.js');
assert.match(adminUsersSource, /u\.cloud_agent_enabled, u\.cloud_agent_mode, u\.cloud_agent_workspace_quota_mb/, 'admin user list must return cloud-agent entitlement');
assert.match(adminUsersSource, /cloudAgentEnabled/, 'admin user update must accept the entitlement');
assert.match(adminUsersSource, /cloudAgentMode 只能是 light 或 sandbox/, 'admin user update must validate the mode');
assert.match(adminUsersSource, /cloudAgentWorkspaceQuotaMb 必须是 0 到 65536 的整数/, 'admin user update must validate the workspace quota');
assert.match(read('server/routes/auth.js'), /cloudAgentEnabled: row\.cloud_agent_enabled === true/, 'console user payload must expose the entitlement');
assert.match(read('public/pages/admin.html'), /id="editUserCloudAgent"/, 'edit-user modal must expose the entitlement');
assert.match(read('public/pages/admin.html'), /id="editUserCloudAgentMode"/, 'edit-user modal must expose the mode');
assert.match(read('public/pages/admin.html'), /id="editUserCloudAgentQuotaMb"/, 'edit-user modal must expose the quota');
assert.match(read('public/js/admin/users.js'), /_setCloudAgentFields/, 'edit-user handler must fill cloud-agent fields');
assert.match(read('public/js/admin/users.js'), /云端 Agent/, 'user list must show the cloud-agent column');

console.log('Cloud agent worker contract: isolation flags, pairing, scoped credentials and secret handling verified.');
