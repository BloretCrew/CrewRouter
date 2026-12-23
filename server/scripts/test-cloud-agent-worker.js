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
// detached 运行时 stdin 会关闭，daemon 收到 EOF 会退出，容器随即停止。
assert.match(entrypoint, /mkfifo/, 'entrypoint must keep stdin open for detached runs');
assert.match(entrypoint, /sleep infinity > "\$fifo"/, 'entrypoint must hold the fifo write end open');
assert.match(entrypoint, /< "\$fifo"/, 'daemon must read stdin from the fifo');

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

assert.match(runner, /--uidmap "0:\$\{UID_BASE\}:65536"/, 'run-worker.sh must isolate the container UID range');
assert.match(runner, /--gidmap "0:\$\{UID_BASE\}:65536"/, 'run-worker.sh must isolate the container GID range');
assert.match(runner, /--env BLORA_NETWORK=1/, 'run-worker.sh must enable network tools explicitly');
assert.match(runner, /chmod 700/, 'run-worker.sh must lock down host directories');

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
// 回填授权状态：旧脚本会保留上一次的选项，导致保存时把授权改回去。
assert.match(
  read('public/js/admin/users.js'),
  /enabledSelect\.value = enabled \? 'true' : 'false'/,
  'edit-user handler must restore the saved cloud-agent entitlement'
);
assert.match(read('public/pages/admin.html'), /admin\/users\.js\?v=cloud-agent-1/, 'admin user script must be versioned');
assert.match(read('public/pages/admin.html'), /admin\/core\.js\?v=[^"]+/, 'admin core script must be versioned');

// 一键开通：保存授权即自动创建专属 Worker，停用即回收。
const workerSource = read('server/utils/cloud-agent-workers.js');
assert.match(workerSource, /provisionCloudWorker/, 'worker provisioning entry must exist');
assert.match(workerSource, /teardownCloudWorker/, 'worker teardown entry must exist');
assert.match(workerSource, /containerName\(userId\)/, 'each user must get an isolated worker container');
assert.match(workerSource, /CREATE TABLE IF NOT EXISTS agent_cloud_workers/, 'worker state must be persisted');
assert.doesNotMatch(workerSource, /console\.log\([^)]*apiKey\.raw/, 'worker module must not log the api key');
assert.doesNotMatch(workerSource, /console\.log\([^)]*connector\.token/, 'worker module must not log the connector token');
assert.match(adminUsersSource, /cloud-agent\/provision/, 'admin API must expose manual provisioning');
assert.match(adminUsersSource, /cloud-agent\/teardown/, 'admin API must expose manual teardown');
assert.match(adminUsersSource, /provisionCloudWorker\(Number\(userId\)/, 'saving the entitlement must provision the worker');
assert.match(adminUsersSource, /teardownCloudWorker\(Number\(userId\)/, 'revoking the entitlement must tear the worker down');
assert.match(read('public/pages/admin.html'), /id="editUserCloudAgentStatus"/, 'edit-user modal must show worker status');
assert.match(read('public/pages/admin.html'), /id="editUserCloudAgentProvision"/, 'edit-user modal must expose manual provisioning');
assert.match(read('public/pages/admin.html'), /id="editUserCloudAgentTeardown"/, 'edit-user modal must expose manual teardown');

const terminalRoutes = read('server/routes/connector-terminal.js');
assert.match(terminalRoutes, /action !== 'open' && !await authorized\(req\.session, userId\)/, 'terminal lease operations must revalidate scoped sudo');
assert.match(terminalRoutes, /lease\?.browser === req\.sessionID[\s\S]*lease\.finish\('authorization_expired'\)/, 'expired authorization must close the matching terminal lease');
assert.ok(terminalRoutes.includes("router.get(`${path}/:terminalId/events`, ...auth, handle('events'))"), 'terminal event streams must run the authorization guard');
assert.ok(read('public/js/blora-step-up.js').includes("/api/security/sudo?scope=${encodeURIComponent(scope)}"), 'sudo status must use the requested scope');
assert.match(read('public/pages/admin.html'), /logs-00-error-logs\.js\?v=[^"]+/, 'admin error handlers must be loaded');
assert.ok(read('public/pages/admin.html').includes('errorSourceAgentBtn'), 'admin must expose the agent report source');
assert.ok(read('public/pages/admin.html').includes('errorSourceAgentPane'), 'admin must expose the agent report pane');
assert.match(read('public/pages/admin.html'), /errorSourceApiPane[\s\S]*errorSourceAgentPane[\s\S]*adminAuditLogsPage/, 'API and Agent report panes must both belong to the error logs page');
assert.match(read('public/js/admin/logs-00-error-logs.js'), /async loadAgentErrorReports/);
assert.match(read('server/routes/admin/usage-logs.js'), /agent-error-reports/);

// podman run 的参数必须同属一条命令：拆开会被 && 切成多条命令而缺少镜像。
const {
  buildStartCommand,
  permissionRules,
  secretCleanupCommand,
  workerHostUid,
} = require('../utils/cloud-agent-workers');
const startCommand = buildStartCommand('/var/lib/cr-cloud-agent/users/u7', 'cr-cloud-agent-u7', 7);
assert.ok(startCommand.includes('podman run -d --name cr-cloud-agent-u7'), 'run command must start with podman run');
assert.match(startCommand, /--restart=always/, 'worker container must restart after host reboot');
assert.match(startCommand, /--name cr-cloud-agent-u7 --restart=always/, 'worker container must apply the restart policy');
assert.ok(startCommand.endsWith('cr-cloud-agent:local'), 'run command must end with the worker image');
assert.doesNotMatch(startCommand, /&&[^-]*--tmpfs/, 'podman flags must not be split into separate commands');
assert.match(startCommand, /mkdir -p .* && chown -R .* && chmod 700 .* && podman run -d/, 'only the steps may be joined with &&');
assert.match(startCommand, /--read-only/, 'worker container must stay read-only');
assert.match(startCommand, /--cap-drop=ALL/, 'worker container must drop capabilities');
assert.match(startCommand, /--security-opt no-new-privileges/, 'worker container must disable privilege escalation');
assert.match(startCommand, /--memory=768m/, 'worker container must be memory limited');
// 每个 Worker 映射到独立宿主 UID 区间，避免共享宿主 1000。
assert.equal(workerHostUid(7), 1508328, 'worker 7 must map to its dedicated host uid');
assert.match(startCommand, /--uidmap 0:1507328:65536/, 'worker container must map its own uid range');
assert.match(startCommand, /--gidmap 0:1507328:65536/, 'worker container must map its own gid range');
assert.match(startCommand, /chown -R 1508328:1508328/, 'worker volumes must be owned by the mapped host uid');
assert.match(startCommand, /chmod 700 /, 'worker host directories must be owner-only');
assert.match(startCommand, /--env BLORA_NETWORK=1/, 'worker must explicitly enable network tools');

// 模式必须真正落地：light 写入拒绝规则，sandbox 清空规则。
const lightRules = JSON.parse(permissionRules('light'));
const sandboxRules = JSON.parse(permissionRules('sandbox'));
assert.equal(lightRules.version, 1);
assert.equal(sandboxRules.version, 1);
assert.ok(sandboxRules.rules.length === 0, 'sandbox mode must not restrict tools');
for (const denied of ['shell', 'write_file', 'apply_patch', 'execute_code', 'read_file', 'mcp_*']) {
  assert.ok(
    lightRules.rules.some(rule => rule.effect === 'deny' && rule.target.kind === 'tool' && rule.target.pattern === denied),
    `light mode must deny ${denied}`
  );
}
for (const allowed of ['web_search', 'web_fetch', 'update_plan', 'ask_user']) {
  assert.ok(
    !lightRules.rules.some(rule => rule.target.pattern === allowed),
    `light mode must keep ${allowed}`
  );
}
assert.match(workerSource, /permissions\.json/, 'mode rules must be written to Blora user permissions');
assert.match(workerSource, /xfs_quota/, 'workspace quota must be enforced with XFS project quota');
assert.match(workerSource, /project -s -p/, 'workspace quota must mark the workspace tree');
assert.match(workerSource, /bhard=/, 'workspace quota must set a hard limit');
const cleanupCommand = secretCleanupCommand('/var/lib/cr-cloud-agent/users/u7');
assert.ok(cleanupCommand.includes("'/var/lib/cr-cloud-agent/users/u7/home/.config/blora/connector.json'"), 'cleanup must remove connector secret');
assert.ok(cleanupCommand.includes("'/var/lib/cr-cloud-agent/users/u7/home/.config/blora/crewrouter.json'"), 'cleanup must remove provider secret');
assert.ok(cleanupCommand.includes("'/var/lib/cr-cloud-agent/users/u7/home/permissions.json'"), 'cleanup must remove mode rules');
const teardownBlock = workerSource.slice(workerSource.indexOf('async function teardownCloudWorker'));
assert.match(teardownBlock, /secretCleanupCommand\(root\)/, 'teardown must delete remote secret files');
const cleanupBlock = workerSource.slice(workerSource.indexOf('async function cleanupFailedWorker'), workerSource.indexOf('async function teardownCloudWorker'));
assert.match(cleanupBlock, /secretCleanupCommand\(root\)/, 'failed provisioning cleanup must delete remote secret files');
assert.match(adminUsersSource, /workerConfigChanged/, 'mode or quota changes must reprovision the worker');
assert.match(adminUsersSource, /cloud_agent_quota_unsupported/, 'rootless hosts must reject non-zero workspace quota before updating');
assert.match(workerSource, /let disrupted = false/, 'provisioning must track whether old worker was stopped');
assert.match(workerSource, /if \(disrupted\) await cleanupFailedWorker/, 'quota preflight failures must not stop the existing worker');
assert.match(workerSource, /ensureWorkerAutostart/, 'provisioning must enable the podman restart service');
assert.match(workerSource, /enable --now podman-restart\.service/, 'host autostart service must be enabled on provisioning');
assert.match(workerSource, /rootless Podman，不支持 XFS 项目配额/, 'rootless quota rejection message must be clear');

// rootless 宿主（非 root SSH 用户）使用 keep-id 映射，不做任意宿主 chown。
process.env.CR_CLOUD_AGENT_ROOTLESS = '1';
const rootlessCommand = buildStartCommand('/home/detrital/cr-cloud-agent/users/u7', 'cr-cloud-agent-u7', 7);
delete process.env.CR_CLOUD_AGENT_ROOTLESS;
assert.match(rootlessCommand, /--userns=keep-id/, 'rootless worker must map the host user into the container');
assert.doesNotMatch(rootlessCommand, /--uidmap|--gidmap/, 'rootless worker must not use arbitrary host uid maps');
assert.doesNotMatch(rootlessCommand, /chown -R/, 'rootless worker cannot chown to another host uid');
assert.match(rootlessCommand, /chmod 700 .* && podman run -d/, 'rootless worker must still lock down directories');
assert.match(read('server/utils/cloud-agent-host-config.js'), /CR_CLOUD_AGENT_ROOTLESS/, 'rootless host mode must be configurable');
assert.match(workerSource, /currentCloudAgentHostConfig\(\)/, 'worker must resolve host config from settings with env fallback');

// OOM 自愈：巡检器能识别僵尸/停止的容器并自动拉起，并修复被 OOM 杀掉的
// podman-restart.service。
assert.match(workerSource, /OOMPolicy=continue/, 'provisioning must keep podman-restart alive across OOM');
assert.match(workerSource, /reset-failed podman-restart\.service/, 'provisioning must clear failed restart service state');
assert.match(workerSource, /reconcileCloudWorkers/, 'worker state must be reconciled periodically');
assert.match(workerSource, /startCloudWorkerReconciler/, 'service startup must launch the reconciler');
const {
  parseWorkerStates,
  reconcileCloudWorkers,
} = require('../utils/cloud-agent-workers');
const parsedStates = parseWorkerStates([
  'worker|cr-cloud-agent-u1|running|123|1',
  'worker|cr-cloud-agent-u3|running|456|0',
  'worker|cr-cloud-agent-u6|exited|0|0',
  'worker|cr-cloud-agent-u8|missing|0|0',
  'service|podman-restart|failed',
].join('\n'));
assert.equal(parsedStates.workers.get('cr-cloud-agent-u1').alive, true);
assert.equal(parsedStates.workers.get('cr-cloud-agent-u3').alive, false);
assert.equal(parsedStates.workers.get('cr-cloud-agent-u6').state, 'exited');
assert.equal(parsedStates.restartService, 'failed');
assert.equal(typeof reconcileCloudWorkers, 'function', 'reconciler must be exported');
assert.match(read('server/index.js'), /startCloudWorkerReconciler/, 'server startup must start the reconciler');
assert.match(read('server/index.js'), /stopCloudWorkerReconciler/, 'server shutdown must stop the reconciler');

console.log('Cloud agent worker contract: isolation flags, pairing, scoped credentials and secret handling verified.');
