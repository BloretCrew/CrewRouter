'use strict';

const path = require('node:path');
const { DEFAULT_PORT, normalizePort, localProfile, ensureLocalProfile } = require('../lib/config');
const { defaultDeployDir, detectDocker } = require('../lib/docker');
const { deployService } = require('../lib/commands/deploy');
const { runRemoteSetup, randomPassword } = require('../lib/setup');
const { loginPassword } = require('../lib/auth');
const { persistClientSession } = require('../lib/context');

async function runTuiDeployWizard(ctx, runtime, { setTarget } = {}) {
  const docker = detectDocker();
  if (!docker.installed || !docker.daemonRunning || !docker.composeCmd) {
    await ctx.show('Docker 环境未就绪', [
      docker.error || '未检测到可用的 Docker / Docker Compose。',
      '',
      '如果是全新 Linux 服务器，可直接退出 TUI 后执行一行安装命令：',
      'curl -fsSL https://raw.githubusercontent.com/BloretCrew/CrewRouter/main/scripts/install.sh | bash',
    ].join('\n'));
    return null;
  }

  const values = await ctx.form('一键部署 CrewRouter 服务器 (Docker)', [
    { name: 'port', label: '服务端口', value: String(runtime.configPort || DEFAULT_PORT) },
    { name: 'domain', label: '绑定域名（可选，留空用 IP）', value: '' },
    { name: 'dir', label: '部署目录', value: defaultDeployDir() },
  ], {
    description: '将自动生成 .env、PostgreSQL 数据库容器与 Compose 配置，无需手动配置数据库。',
    submitLabel: '开始部署',
  });
  if (!values) return null;

  const port = normalizePort(values.port, DEFAULT_PORT);
  const domain = String(values.domain || '').trim();
  const dir = path.resolve(String(values.dir || defaultDeployDir()).trim());

  try {
    const result = await deployService({
      dir,
      port,
      domain,
      stdio: 'pipe',
      onProgress: ({ message }) => ctx.notify(message),
    });
    const profile = localProfile({ port: result.port, host: '127.0.0.1' });
    if (typeof setTarget === 'function') {
      setTarget(runtime, { name: 'local', profile, baseUrl: result.localUrl });
    }
    ensureLocalProfile({ host: '127.0.0.1', port: result.port, makeCurrent: true });
    runtime.health = result.health;
    await ctx.show('服务器部署成功', [
      `访问地址：${result.publicUrl}`,
      `本机地址：${result.localUrl}`,
      `部署目录：${result.deployDir}`,
      '',
      `提示：如需外网访问，请放行服务器防火墙/安全组端口 ${result.domain ? '80, 443' : result.port}。`,
    ].join('\n'));
    return result.health;
  } catch (error) {
    await ctx.show('部署失败', error.message || String(error));
    return null;
  }
}

async function runTuiSetupWizard(ctx, runtime) {
  const edition = await ctx.choose('选择实例版本', [
    { label: '团队版 (team) — 支持团队成员、策略与多账号协作（推荐）', value: 'team' },
    { label: '个人版 (personal) — 单人自用网关与用量统计', value: 'personal' },
  ], { description: '实例版本在初始化后不可修改。' });
  if (!edition) return false;

  const values = await ctx.form('创建管理员账号', [
    { name: 'username', label: '管理员用户名', value: 'admin' },
    { name: 'email', label: '管理员邮箱', value: 'admin@crewrouter.local' },
    { name: 'password', label: '管理员密码（至少 6 位，留空自动生成）', value: '', secret: true },
  ], {
    description: `将在 ${runtime.client.baseUrl} 完成初始化并自动登录。`,
    submitLabel: '完成初始化',
  });
  if (!values) return false;

  const username = String(values.username || '').trim() || 'admin';
  const email = String(values.email || '').trim() || 'admin@crewrouter.local';
  let password = String(values.password || '');
  let generated = false;
  if (!password) {
    password = randomPassword(14);
    generated = true;
  } else if (password.length < 6) {
    await ctx.show('输入有误', '管理员密码至少需要 6 位。');
    return false;
  }

  try {
    ctx.notify('正在初始化 CrewRouter 实例…');
    await runRemoteSetup(runtime.client, {
      edition,
      mode: 'passport',
      username,
      email,
      password,
    });
    const loginRes = await loginPassword(runtime.client, { username, password });
    if (!loginRes.twoFactorRequired) {
      persistClientSession(runtime.context, runtime.client);
      runtime.user = { username, isAdmin: true };
    }
    if (generated) {
      await ctx.show('初始化完成（请保存密码）', [
        `管理员账号：${username}`,
        `自动生成密码：${password}`,
        '',
        '已完成自动登录。',
      ].join('\n'));
    } else {
      ctx.notify(`初始化完成，已登录为 ${username}`);
    }
    return true;
  } catch (error) {
    await ctx.show('初始化失败', error.message || String(error));
    return false;
  }
}

module.exports = {
  runTuiDeployWizard,
  runTuiSetupWizard,
};
