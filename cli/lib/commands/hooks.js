'use strict';

const { createContext } = require('../context');
const { printJson, success } = require('../output');
const { bold, green, yellow, dim, table } = require('../format');
const { detectHooks, installHooks, uninstallHooks } = require('../hooks/adapters');
const { flushSpool, clientSender } = require('../hooks/reporter');
const { spoolStats } = require('../hooks/spool');
const { runRetryWorker, scheduleRetryWorker } = require('../hooks/retry');

function resolveDryRun(args) {
  if (args['dry-run'] === true) return true;
  if (args.yes === true) return false;
  return true;
}

function profileOf(context) {
  return context?.profileName || 'hooks';
}

async function hooksCommand(args = {}, { json = false } = {}) {
  const sub = args._[1] || 'status';
  const context = createContext(args);
  const profileName = profileOf(context);

  if (sub === 'status' || sub === 'list') {
    const items = detectHooks();
    const spool = spoolStats();
    const data = { items, spool };
    if (json) { printJson(success(profileName, data)); return 0; }
    console.log(bold('Harness Hook 状态'));
    console.log(table(items.map(item => ({
      id: item.id,
      name: item.name,
      detected: item.detected ? '已检测' : '未检测',
      configured: item.managed ? '已接入' : '未接入',
      events: String(item.events.length),
      config: item.config_path,
    })), [
      { label: 'ID', key: 'id', width: 12 },
      { label: '客户端', key: 'name', width: 14 },
      { label: '状态', key: 'detected', width: 10 },
      { label: 'Hook', key: 'configured', width: 10 },
      { label: '事件', key: 'events', width: 6 },
      { label: '配置文件', key: 'config', width: 40 },
    ]));
    console.log(dim(`待上报 spool：${spool.count} 条 / ${spool.bytes} 字节（${spool.dir}）`));
    return 0;
  }

  if (sub === 'install') {
    const id = args._[2];
    if (!id) throw Object.assign(new Error(`请指定 Harness ID：cr hooks install <${detectHooks().map(item => item.id).join('|')}>`), { code: 'PARSE_ERROR' });
    const dryRun = resolveDryRun(args);
    const result = installHooks(id, { dryRun });
    if (json) { printJson(success(profileName, result)); return 0; }
    if (dryRun) {
      console.log(yellow(`dry-run：将为 ${result.name} 写入 ${result.config_path}（变更：${result.changed ? '是' : '否'}）。加 --yes 才会写入。`));
    } else if (result.wrote) {
      console.log(green(`已为 ${result.name} 安装 CrewRouter Hook：${result.config_path}`));
      if (result.backup) console.log(dim(`已备份原文件：${result.backup}`));
    } else {
      console.log(dim(`${result.name} 的 Hook 已是最新，无需写入。`));
    }
    if (result.id === 'codex') {
      console.log(yellow('Codex 0.174+ 默认只运行已审核的 Hook：首次安装后请在 Codex 执行 /hooks 审核并信任，或在单次运行加 --dangerously-bypass-hook-trust。'));
      if (result.state_written === false) console.log(yellow('Codex Hook 状态文件未能写入，事件仍会上报，但状态检测不可用。'));
    }
    return 0;
  }

  if (sub === 'uninstall' || sub === 'remove') {
    const id = args._[2];
    if (!id) throw Object.assign(new Error('请指定 Harness ID：cr hooks uninstall <ID>'), { code: 'PARSE_ERROR' });
    const dryRun = resolveDryRun(args);
    const result = uninstallHooks(id, { dryRun });
    if (json) { printJson(success(profileName, result)); return 0; }
    if (dryRun) {
      console.log(yellow(`dry-run：将从 ${result.name} 移除 ${result.removed_entries} 个 CrewRouter Hook 条目。加 --yes 才会写入。`));
    } else if (result.wrote) {
      console.log(green(`已从 ${result.name} 移除 CrewRouter Hook${result.deleted ? '（删除托管文件）' : ''}。`));
    } else {
      console.log(dim(`${result.name} 没有需要移除的 CrewRouter Hook。`));
    }
    return 0;
  }

  if (sub === 'flush') {
    if (args.background === true) {
      const result = await runRetryWorker({ send: clientSender(context) });
      return result.ok ? 0 : 1;
    }
    const result = await flushSpool({ send: clientSender(context) });
    if (json) { printJson(success(profileName, result)); return result.failed > 0 ? 1 : 0; }
    if (result.sent > 0) console.log(green(`已补发 ${result.sent} 条 hook 事件。`));
    if (result.failed > 0) console.log(yellow(`补发失败：${result.error || '未知错误'}（剩余 ${result.count} 条）`));
    else if (result.sent === 0) console.log(dim('没有待补发的 hook 事件。'));
    if (result.failed > 0) scheduleRetryWorker(context);
    return result.failed > 0 ? 1 : 0;
  }

  throw Object.assign(new Error(`未知 hooks 子命令：${sub}（支持 status / install / uninstall / flush）`), { code: 'PARSE_ERROR' });
}

module.exports = { hooksCommand, resolveDryRun };
