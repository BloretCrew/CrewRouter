'use strict';

const { createContext } = require('../context');
const { detectHarnesses, installHarness, uninstallHarness } = require('../harness');
const { printJson, success } = require('../output');
const { bold, dim, green, yellow, table } = require('../format');

async function harnessCommand(args, { json = false } = {}) {
  const context = createContext(args);
  const sub = args._[1] || 'status';
  const serverUrl = args.url || context.profile?.baseUrl || 'http://127.0.0.1:20003';
  const apiKey = args['api-key'] || context.client?.apiKey || undefined;

  if (sub === 'status' || sub === 'list') {
    const items = detectHarnesses();
    if (json) {
      printJson(success(context.profileName, { serverUrl, items }));
      return 0;
    }
    console.log(bold(`本地 Harness 探测（当前目标：${serverUrl}/mcp）`));
    const rows = items.map((item) => ({
      id: item.id,
      name: item.name,
      detected: item.installed ? '已安装' : '未检测到',
      mcp: item.mcpConfigured ? `已接入 (${item.mcpUrl})` : '未接入',
      config: item.configPath,
    }));
    console.log(table(rows, [
      { label: 'ID', key: 'id', width: 12 },
      { label: '客户端', key: 'name', width: 14 },
      { label: '状态', key: 'detected', width: 10 },
      { label: 'MCP', key: 'mcp', width: 32 },
      { label: '配置文件', key: 'config', width: 36 },
    ]));
    return 0;
  }

  if (sub === 'install') {
    const id = args._[2];
    if (!id) throw Object.assign(new Error('请指定 Harness ID：cr harness install <claude-code|cursor|codex|opencode|gemini-cli>'), { code: 'PARSE_ERROR' });
    const mode = args.gateway ? 'mcp-and-gateway' : 'mcp-only';
    const result = installHarness(id, { serverUrl, apiKey, mode, dryRun: args['dry-run'] === true });
    if (json) {
      printJson(success(context.profileName, result));
      return 0;
    }
    console.log(green(`已为 ${result.name} 写入 CrewRouter MCP 配置：${result.mcpUrl}`));
    if (result.files?.length) console.log(dim(`配置文件：${result.files.join(', ')}`));
    if (result.backups?.length) console.log(dim(`已备份原文件：${result.backups.join(', ')}`));
    return 0;
  }

  if (sub === 'uninstall' || sub === 'remove') {
    const id = args._[2];
    if (!id) throw Object.assign(new Error('请指定 Harness ID：cr harness uninstall <ID>'), { code: 'PARSE_ERROR' });
    const result = uninstallHarness(id);
    if (json) {
      printJson(success(context.profileName, result));
      return 0;
    }
    if (result.changed) console.log(green(`已从 ${result.name} 移除 CrewRouter MCP 配置。`));
    else console.log(yellow(`${result.name} 未配置 CrewRouter MCP，无需移除。`));
    return 0;
  }

  throw Object.assign(new Error(`未知 harness 子命令：${sub}（支持 status / install / uninstall）`), { code: 'PARSE_ERROR' });
}

module.exports = { harnessCommand };
