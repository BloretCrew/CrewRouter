'use strict';

const { printJson } = require('../output');
const { bold, dim, green, yellow } = require('../format');
const updater = require('../update');

const UPDATE_HELP = `CrewRouter CLI 自动更新

用法：
  cr update                         检查并按渠道安装 CLI 新版本（不可自动安装时给出手动命令）
  cr update --check                 只检查 GitHub Releases 最新版本，不安装
  cr update --channel <stable|beta> 指定更新渠道（默认 beta，含预发布版）
  cr update --check --json          以 JSON 输出检查结果
  cr update --help                  显示本帮助

环境变量：
  CR_DISABLE_AUTO_UPDATE=1          关闭后台自动更新
  CR_CLI_AUTO_UPDATE=0              关闭后台自动更新
  CR_UPDATE_CHANNEL=stable|beta     默认更新渠道`;

function printUpdateHelp() {
  console.log(UPDATE_HELP);
}

async function runCheckLatest(options) {
  try {
    return await updater.checkLatest(options);
  } catch (error) {
    // GitHub API 403/429 must not be reported as CLI login permission exit code 3.
    throw Object.assign(new Error(error && error.message ? error.message : String(error)), { code: 'UPDATE_CHECK_FAILED' });
  }
}

function formatManualHint(version, htmlUrl) {
  const lines = [
    `手动升级命令：npm install -g @bloret-crew/crewrouter@${version}`,
  ];
  if (htmlUrl) lines.push(`Release 页面：${htmlUrl}`);
  return lines.join('\n');
}

async function updateCommand(args = {}, { json = args.json === true } = {}) {
  if (args.help) {
    printUpdateHelp();
    return 0;
  }
  if (args.channel !== undefined && args.channel !== 'stable' && args.channel !== 'beta') {
    throw Object.assign(new Error(`无效更新渠道：${args.channel === true ? '(缺少参数)' : args.channel}（仅支持 stable 或 beta）`), { code: 'PARSE_ERROR' });
  }

  const channel = args.channel || process.env.CR_UPDATE_CHANNEL || 'beta';
  const currentVersion = updater.getCurrentVersion();

  if (args.check) {
    const result = await runCheckLatest({ force: Boolean(args.force), channel });
    const latest = result.latest;
    const hasUpdate = Boolean(latest && updater.compareSemver(currentVersion, latest.version) < 0);
    const auto = updater.canAutoInstall();
    const payload = {
      currentVersion,
      latestVersion: latest ? latest.version : null,
      channel: result.channel || channel,
      hasUpdate,
      canAutoInstall: Boolean(auto.ok),
      reason: auto.ok ? '' : auto.reason,
      htmlUrl: latest ? latest.htmlUrl : '',
      cached: Boolean(result.cached),
      checked: true,
    };
    if (json) {
      printJson(payload);
      return 0;
    }
    console.log(bold('CrewRouter CLI 更新检查'));
    console.log(`当前版本：${payload.currentVersion}`);
    console.log(`最新版本：${payload.latestVersion || '无可用版本'}`);
    console.log(`更新渠道：${payload.channel}`);
    console.log(`检查结果：${hasUpdate ? yellow(`发现新版本 ${payload.latestVersion}`) : green('当前渠道已是最新')}`);
    console.log(`自动安装：${payload.canAutoInstall ? green('支持') : `${dim('不支持')}${payload.reason ? `（${payload.reason}）` : ''}`}`);
    console.log(`缓存状态：${payload.cached ? '使用缓存' : '实时请求 GitHub'}`);
    if (payload.htmlUrl) console.log(`Release 页面：${payload.htmlUrl}`);
    return 0;
  }

  const result = await runCheckLatest({ force: true, channel });
  const latest = result.latest;
  if (!latest) {
    const message = `更新渠道 ${channel} 暂无可用版本。`;
    if (json) printJson({ ok: false, currentVersion, latestVersion: null, channel, updated: false, message });
    else console.log(message);
    return 0;
  }

  const hasUpdate = updater.compareSemver(currentVersion, latest.version) < 0;
  if (!hasUpdate) {
    const message = `当前已是最新版本（当前 ${currentVersion}，最新 ${latest.version}）。`;
    if (json) printJson({ ok: true, currentVersion, latestVersion: latest.version, channel: result.channel, hasUpdate: false, updated: false, message });
    else console.log(message);
    return 0;
  }

  const auto = updater.canAutoInstall();
  if (!auto.ok) {
    const manual = formatManualHint(latest.version, latest.htmlUrl);
    if (json) {
      printJson({
        ok: true, currentVersion, latestVersion: latest.version, channel: result.channel,
        hasUpdate: true, updated: false, canAutoInstall: false, reason: auto.reason, htmlUrl: latest.htmlUrl,
        manualCommand: `npm install -g @bloret-crew/crewrouter@${latest.version}`,
      });
    } else {
      console.log(`发现新版本 ${latest.version}（当前 ${currentVersion}），但当前环境不支持自动安装：${auto.reason}`);
      console.log(manual);
    }
    return 0;
  }

  if (!json) console.log(`正在安装 CLI ${latest.version}（当前 ${currentVersion}）...`);
  else process.stderr.write(`正在安装 CLI ${latest.version}...\n`);
  const installed = await updater.installCliVersion(latest.version, { currentVersion });
  if (!installed.ok) {
    const message = `CLI 更新到 ${latest.version} 失败：${installed.error}`;
    if (json) printJson({ ok: false, currentVersion, latestVersion: latest.version, updated: false, error: installed.error });
    else process.stderr.write(`${message}\n${formatManualHint(latest.version, latest.htmlUrl)}\n`);
    return 1;
  }

  const message = `CLI 已更新到 ${latest.version}，请重新运行 cr 使新版本生效。`;
  if (json) printJson({ ok: true, currentVersion, latestVersion: latest.version, updated: true, version: installed.version, message });
  else console.log(green(message));
  return 0;
}

module.exports = { updateCommand, UPDATE_HELP, printUpdateHelp };
