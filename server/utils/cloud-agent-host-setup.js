'use strict';

// 云端 Agent Worker 宿主配置/探测/镜像构建/重建任务的底层实现。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const Logger = require('../logger');
const {
  validateCloudAgentHostConfig,
  loadCloudAgentHostConfig,
  findBloraBinaryCandidates,
} = require('./cloud-agent-host-config');

const JOB_LIMIT = 20;
const JOB_LOG_LIMIT = 200;
const jobs = new Map();

function pushLog(job, line) {
  const text = Logger.redactSecrets(String(line || '').replace(/\r/g, '')).slice(0, 2000);
  if (!text.trim()) return;
  job.logs.push(text);
  if (job.logs.length > JOB_LOG_LIMIT) job.logs.splice(0, job.logs.length - JOB_LOG_LIMIT);
}

function createJob(type, userId = null) {
  const id = crypto.randomUUID();
  const job = {
    id,
    type,
    userId,
    status: 'running',
    steps: [],
    logs: [],
    error: '',
    result: null,
    startedAt: new Date().toISOString(),
    finishedAt: '',
  };
  jobs.set(id, job);
  while (jobs.size > JOB_LIMIT) {
    const oldest = [...jobs.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0];
    if (!oldest) break;
    jobs.delete(oldest.id);
  }
  return job;
}

function getHostSetupJob(id) {
  const job = jobs.get(String(id || ''));
  if (!job) return null;
  return { ...job, steps: job.steps.slice(), logs: job.logs.slice() };
}

function sshArgs(host, command, { strict = false, timeout = 10 } = {}) {
  return [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${timeout}`,
    '-o', `StrictHostKeyChecking=${strict ? 'yes' : 'accept-new'}`,
    host,
    command,
  ];
}

function runLocal(command, args, options = {}) {
  const { timeout = 60_000, maxBuffer = 1024 * 1024 } = options;
  return new Promise((resolve) => {
    const child = execFile(command, args, { timeout, maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        resolve({ ok: false, stdout: String(stdout || ''), stderr: String(stderr || error.message || ''), code: error.code, error: String(stderr || error.message || '').trim().slice(0, 500) });
        return;
      }
      resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || ''), code: 0, error: '' });
    });
    try { child.stdin.end(); } catch (_) {}
  });
}

function runLocalWithStdin(command, args, stdin, options = {}) {
  const { timeout = 60_000, maxBuffer = 1024 * 1024 } = options;
  return new Promise((resolve) => {
    const child = execFile(command, args, { timeout, maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        resolve({ ok: false, stdout: String(stdout || ''), stderr: String(stderr || error.message || ''), code: error.code, error: String(stderr || error.message || '').trim().slice(0, 500) });
        return;
      }
      resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || ''), code: 0, error: '' });
    });
    child.stdin.end(stdin || '');
  });
}

function runStreaming(command, args, { onLine, stdin, timeout = 10 * 60_000, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      try { child.kill('SIGKILL'); } catch (_) {}
      finish({ ok: false, error: '命令执行超时' });
    }, timeout);
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const handleChunk = (chunk) => {
      const text = String(chunk || '');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) onLine?.(line);
      }
    };
    child.stdout.on('data', handleChunk);
    child.stderr.on('data', (chunk) => {
      const text = String(chunk || '');
      stderr = (stderr + text).slice(-4000);
      handleChunk(chunk);
    });
    child.on('error', (error) => finish({ ok: false, error: error.message }));
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: stderr.trim().slice(-400) || `退出码 ${code}` });
    });
    if (stdin !== undefined) child.stdin.end(stdin); else child.stdin.end();
  });
}

function knownHostsPath() {
  return path.join(os.homedir(), '.ssh', 'known_hosts');
}

function hostTarget(host) {
  const raw = String(host || '').trim();
  const at = raw.lastIndexOf('@');
  return at >= 0 ? raw.slice(at + 1) : raw;
}

async function scanHostKeys(host) {
  const target = hostTarget(host);
  if (!target || target.startsWith('-')) return { ok: false, error: '主机名无效', keys: [] };
  const result = await runLocal('ssh-keyscan', ['-T', '10', '-t', 'ed25519,ecdsa,rsa', target], { timeout: 20_000 });
  if (!result.ok) return { ok: false, error: result.error || result.stderr || 'ssh-keyscan 失败', keys: [] };
  const lines = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (!lines.length) return { ok: false, error: '未获取到主机公钥', keys: [] };
  // 逐行计算指纹，确保展示的指纹与对应的公钥严格配对。
  const keys = [];
  for (const line of lines) {
    const temp = path.join(os.tmpdir(), `cr-hostkey-${crypto.randomUUID()}`);
    try {
      fs.writeFileSync(temp, line + '\n', { mode: 0o600 });
      const listed = await runLocal('ssh-keygen', ['-lf', temp], { timeout: 10_000 });
      if (!listed.ok) continue;
      const summary = listed.stdout.trim().split(/\r?\n/)[0] || '';
      if (!summary) continue;
      keys.push({
        fingerprint: (summary.match(/SHA256:[A-Za-z0-9+/=]+/) || [])[0] || summary,
        type: (summary.match(/\s(\S+)\s*$/) || [])[1] || '',
        summary,
        publicKey: line,
      });
    } finally {
      try { fs.unlinkSync(temp); } catch (_) {}
    }
  }
  if (!keys.length) return { ok: false, error: '无法计算主机密钥指纹', keys: [] };
  return { ok: true, keys, rawLines: lines };
}

async function trustHostKey(host, expectedFingerprint = '') {
  const scanned = await scanHostKeys(host);
  if (!scanned.ok) return { ok: false, error: scanned.error };
  if (expectedFingerprint && !scanned.keys.some(key => key.fingerprint === expectedFingerprint)) {
    return { ok: false, error: '主机返回的公钥与确认的指纹不一致，已取消信任' };
  }
  // 只把与已确认指纹匹配的公钥写入 known_hosts。
  const selected = expectedFingerprint
    ? scanned.keys.filter(key => key.fingerprint === expectedFingerprint)
    : scanned.keys;
  const rawLines = selected.map(key => key.publicKey).filter(Boolean);
  const keys = selected.map(({ publicKey, ...rest }) => rest);
  if (!rawLines.length) return { ok: false, error: '没有可写入的主机公钥' };
  const target = knownHostsPath();
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  await runLocal('ssh-keygen', ['-R', hostTarget(host), '-f', target], { timeout: 10_000 });
  fs.appendFileSync(target, rawLines.join('\n') + '\n', { mode: 0o600 });
  try { fs.chmodSync(target, 0o600); } catch (_) {}
  return { ok: true, keys };
}

function parseProbeOutput(stdout) {
  const values = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (/^[a-z_]+$/.test(key)) values[key] = line.slice(idx + 1).trim();
  }
  const uid = Number(values.uid);
  const rootless = values.rootless_podman === 'true' || (Number.isFinite(uid) && uid !== 0 && values.podman ? true : false);
  return {
    hostname: values.hostname || '',
    prettyName: values.os || '',
    uid: Number.isFinite(uid) ? uid : null,
    user: values.user || '',
    podmanVersion: values.podman || '',
    podmanAvailable: !!values.podman,
    rootlessPodman: values.rootless_podman === 'true',
    rootless: !!rootless,
    rootDirExists: values.root_dir_exists === '1',
    rootDirWritable: values.root_dir_writable === '1',
    fstype: values.fstype || '',
    quotaSupported: values.quota_supported === '1',
    xfsQuotaAvailable: !!values.xfs_quota,
    imageExists: values.image_exists === '1',
    workerCount: Number(values.worker_count) || 0,
  };
}

async function probeHost(input = {}) {
  const validation = validateCloudAgentHostConfig({
    host: input.host,
    rootDir: input.rootDir || '/tmp/cr-cloud-agent-probe',
    image: input.image || 'cr-cloud-agent:local',
    rootless: input.rootless === true,
    bloraBinPath: input.bloraBinPath || '',
  });
  if (!validation.ok) return { ok: false, error: validation.error, hostKeyRequired: false };
  const host = validation.value.host;
  const rootDir = input.rootDir ? validation.value.rootDir : '';
  const image = validation.value.image;
  const qRoot = rootDir ? `'${rootDir.replace(/'/g, "'\\''")}'` : "'/tmp/cr-cloud-agent-probe'";
  const probeCommand = [
    'set +e',
    'echo "hostname=$(hostname 2>/dev/null)"',
    'echo "os=$(. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME")"',
    'echo "uid=$(id -u 2>/dev/null)"',
    'echo "user=$(id -un 2>/dev/null)"',
    `echo "podman=$(podman --version 2>/dev/null)"`,
    'echo "rootless_podman=$(podman info --format \'{{.Host.Security.Rootless}}\' 2>/dev/null)"',
    `root_dir=${qRoot}`,
    'if [ -d "$root_dir" ]; then echo "root_dir_exists=1"; else echo "root_dir_exists=0"; fi',
    'if [ -d "$root_dir" ]; then [ -w "$root_dir" ] && echo "root_dir_writable=1" || echo "root_dir_writable=0"; else parent=$(dirname "$root_dir"); [ -d "$parent" ] && [ -w "$parent" ] && echo "root_dir_writable=1" || echo "root_dir_writable=0"; fi',
    'fstype=$(findmnt -no FSTYPE -T "$root_dir" 2>/dev/null || findmnt -no FSTYPE -T "$(dirname "$root_dir")" 2>/dev/null || true)',
    'echo "fstype=$fstype"',
    'opts=$(findmnt -no OPTIONS -T "$root_dir" 2>/dev/null || findmnt -no OPTIONS -T "$(dirname "$root_dir")" 2>/dev/null || true)',
    'echo "xfs_quota=$(command -v xfs_quota 2>/dev/null)"',
    'if [ "$(id -u 2>/dev/null)" = "0" ] && [ "$fstype" = "xfs" ] && printf "%s" "$opts" | grep -Eq \'(^|,)(prjquota|pquota)(,|$)\' && command -v xfs_quota >/dev/null 2>&1; then echo "quota_supported=1"; else echo "quota_supported=0"; fi',
    `echo "image_exists=$(podman image exists '${String(image).replace(/'/g, "'\\''")}' >/dev/null 2>&1 && echo 1 || echo 0)"`,
    'echo "worker_count=$(podman ps -a --filter name=cr-cloud-agent- --format "{{.Names}}" 2>/dev/null | wc -l | tr -d " ")"',
  ].join('\n');
  const ssh = await runLocal('ssh', sshArgs(host, probeCommand, { strict: true, timeout: 10 }), { timeout: 25_000 });
  if (!ssh.ok) {
    const text = `${ssh.stderr || ''}\n${ssh.error || ''}`;
    const keyIssue = /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Offending/i.test(text);
    if (keyIssue) {
      const scanned = await scanHostKeys(host);
      return {
        ok: false,
        error: 'SSH 主机密钥尚未信任或已变更，请确认指纹后重试',
        hostKeyRequired: true,
        keys: scanned.ok ? scanned.keys.map(({ publicKey, ...rest }) => rest) : [],
        scanError: scanned.ok ? '' : scanned.error,
      };
    }
    return { ok: false, error: ssh.error || ssh.stderr || 'SSH 连接失败', hostKeyRequired: false };
  }
  const info = parseProbeOutput(ssh.stdout);
  const rootless = info.rootlessPodman || (info.uid !== null && info.uid !== 0);
  return {
    ok: true,
    ...info,
    rootless,
    hostKeyRequired: false,
    config: { ...validation.value, rootless },
    bloraBins: findBloraBinaryCandidates(input.bloraBinPath || ''),
  };
}

async function verifyWorkerRuntime(input = {}) {
  const validation = validateCloudAgentHostConfig({
    host: input.host,
    rootDir: input.rootDir,
    image: input.image,
    rootless: input.rootless === true,
    bloraBinPath: input.bloraBinPath || '',
  });
  if (!validation.ok) return { ok: false, error: validation.error };
  const { host, image, rootless } = validation.value;
  const command = [
    'set -eu',
    'tmp=$(mktemp -d /tmp/cr-cloud-agent-verify.XXXXXX)',
    'trap \'rm -rf "$tmp"\' EXIT',
    rootless
      ? 'chmod 700 "$tmp"; userns="--userns=keep-id"; owner=""'
      : `chown 1508328:1508328 "$tmp"; userns="--uidmap 0:1507328:65536 --gidmap 0:1507328:65536"; owner=""`,
    `podman run --rm --entrypoint /bin/sh --user 1000:1000 $userns --read-only --tmpfs /tmp:rw,size=32m --volume "$tmp":/workspace:rw,Z '${String(image).replace(/'/g, "'\\''")}' -c 'id && echo probe > /workspace/probe.txt && cat /workspace/probe.txt'`,
  ].join('\n');
  const result = await runLocal('ssh', sshArgs(host, command, { timeout: 10 }), { timeout: 60_000 });
  if (!result.ok) return { ok: false, error: result.error || result.stderr || '验证容器运行失败' };
  return { ok: true, output: result.stdout.trim() };
}

function validateBuildInput(input = {}) {
  const validation = validateCloudAgentHostConfig({
    host: input.host,
    rootDir: input.rootDir,
    image: input.image,
    rootless: input.rootless === true,
    bloraBinPath: input.bloraBinPath || '',
  });
  if (!validation.ok) return validation;
  const bin = input.bloraBinPath || '';
  if (!bin) return { ok: false, error: '请指定服务端可用的 Blora 二进制路径' };
  let stat;
  try { stat = fs.statSync(bin); } catch (_) { return { ok: false, error: `Blora 二进制不存在：${bin}` }; }
  if (!stat.isFile()) return { ok: false, error: `Blora 二进制不是文件：${bin}` };
  return { ok: true, value: validation.value };
}

function buildImageJob(input = {}, actor = {}) {
  const validation = validateBuildInput(input);
  if (!validation.ok) return { ok: false, error: validation.error };
  const { host, image, bloraBinPath } = validation.value;
  const job = createJob('build-image', actor.id || null);
  const buildDir = `.cr-cloud-agent-build-${job.id.slice(0, 8)}`;
  const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`;
  (async () => {
    const step = (name, state, detail = '') => {
      job.steps.push({ name, state, detail });
      pushLog(job, `[${state}] ${name}${detail ? `：${detail}` : ''}`);
    };
    try {
      step('检查本地 Blora 二进制', 'running', bloraBinPath);
      const stripped = path.join(os.tmpdir(), `cr-blora-build-${job.id}`);
      step('剥离调试符号并准备构建上下文', 'running');
      const cp = await runLocal('cp', [bloraBinPath, stripped], { timeout: 30_000 });
      if (!cp.ok) throw new Error(`复制 Blora 二进制失败：${cp.error}`);
      await runLocal('strip', [stripped], { timeout: 60_000 });
      const size = (() => { try { return fs.statSync(stripped).size; } catch (_) { return 0; } })();
      pushLog(job, `Blora 二进制准备完成（${Math.round(size / 1024 / 1024)} MiB）`);
      step('剥离调试符号并准备构建上下文', 'done');

      step('上传 Worker 构建文件', 'running');
      const mk = await runLocal('ssh', sshArgs(host, `rm -rf "$HOME/${buildDir}" && mkdir -p "$HOME/${buildDir}"`), { timeout: 30_000 });
      if (!mk.ok) throw new Error(`创建远端构建目录失败：${mk.error}`);
      const scpBase = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new'];
      const deployDir = path.resolve(__dirname, '../../deploy/cloud-agent');
      for (const [local, remoteName] of [
        [stripped, 'blora'],
        [path.join(deployDir, 'Containerfile'), 'Containerfile'],
        [path.join(deployDir, 'entrypoint.sh'), 'entrypoint.sh'],
      ]) {
        const uploaded = await runLocal('scp', [...scpBase, local, `${host}:${buildDir}/${remoteName}`], { timeout: 180_000 });
        if (!uploaded.ok) throw new Error(`上传 ${path.basename(local)} 失败：${uploaded.error}`);
      }
      step('上传 Worker 构建文件', 'done');

      step('构建 Worker 镜像', 'running', image);
      const finalImage = validation.value.image;
      const build = await runStreaming('ssh', sshArgs(host, `cd "$HOME/${buildDir}" && podman build -t ${quote(finalImage)} . && cd "$HOME" && rm -rf "$HOME/${buildDir}"`), {
        timeout: 15 * 60_000,
        onLine: line => pushLog(job, line),
      });
      if (!build.ok) throw new Error(`镜像构建失败：${build.error}`);
      step('构建 Worker 镜像', 'done', finalImage);
      step('清理远端构建目录', 'done');
      job.result = { image: finalImage, host };
      job.status = 'done';
    } catch (error) {
      job.error = error.message || String(error);
      job.status = 'failed';
      job.steps.push({ name: '失败', state: 'failed', detail: job.error });
      pushLog(job, `[failed] ${job.error}`);
      Logger.error(`[云端 Worker 向导] 构建镜像失败: ${job.error}`);
      try {
        await runLocal('ssh', sshArgs(host, `rm -rf "$HOME/${buildDir}"`), { timeout: 15_000 });
      } catch (_) {}
    } finally {
      try { fs.unlinkSync(path.join(os.tmpdir(), `cr-blora-build-${job.id}`)); } catch (_) {}
      job.finishedAt = new Date().toISOString();
    }
  })();
  return { ok: true, job: getHostSetupJob(job.id) };
}

function reprovisionJob(input = {}, actor = {}) {
  const job = createJob('reprovision', actor.id || null);
  (async () => {
    try {
      const workers = require('./cloud-agent-workers');
      const { pool } = require('../models/database');
      const requested = Array.isArray(input.userIds)
        ? input.userIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0)
        : null;
      const users = await pool.query(
        `SELECT id, username, cloud_agent_enabled, cloud_agent_mode, cloud_agent_workspace_quota_mb
           FROM users
          WHERE cloud_agent_enabled = TRUE
            AND ($1::int[] IS NULL OR id = ANY($1::int[]))
          ORDER BY id`,
        [requested && requested.length ? requested : null]
      );
      job.steps.push({ name: `准备重建 ${users.rows.length} 个 Worker`, state: 'running' });
      pushLog(job, `共 ${users.rows.length} 个已启用云端 Agent 的用户`);
      const results = [];
      for (const row of users.rows) {
        pushLog(job, `开始重建用户 #${row.id}（${row.username}，mode=${row.cloud_agent_mode || 'light'}，quota=${row.cloud_agent_workspace_quota_mb ?? 512}MB）`);
        const result = await workers.provisionCloudWorker(Number(row.id), {
          mode: row.cloud_agent_mode || 'light',
          quotaMb: row.cloud_agent_workspace_quota_mb ?? 512,
        });
        results.push({ userId: Number(row.id), username: row.username, ok: !!result.ok, error: result.ok ? '' : (result.error || '开通失败') });
        pushLog(job, `用户 #${row.id} -> ${result.ok ? 'ready' : `failed: ${result.error || '开通失败'}`}`);
      }
      job.result = { results, total: results.length, succeeded: results.filter(item => item.ok).length };
      job.steps.push({ name: `重建完成：${job.result.succeeded}/${job.result.total}`, state: job.result.succeeded === job.result.total ? 'done' : 'failed' });
      job.status = job.result.succeeded === job.result.total ? 'done' : 'failed';
      if (job.status === 'failed' && !job.error) job.error = '部分用户重建失败';
    } catch (error) {
      job.error = error.message || String(error);
      job.status = 'failed';
      pushLog(job, `[failed] ${job.error}`);
      Logger.error(`[云端 Worker 向导] 重建 Worker 失败: ${job.error}`);
    } finally {
      job.finishedAt = new Date().toISOString();
    }
  })();
  return { ok: true, job: getHostSetupJob(job.id) };
}

module.exports = {
  scanHostKeys,
  trustHostKey,
  probeHost,
  verifyWorkerRuntime,
  validateBuildInput,
  buildImageJob,
  reprovisionJob,
  getHostSetupJob,
  parseProbeOutput,
  knownHostsPath,
  _jobs: jobs,
};
