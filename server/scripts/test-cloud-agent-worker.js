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

console.log('Cloud agent worker contract: isolation flags, pairing, scoped credentials and secret handling verified.');
