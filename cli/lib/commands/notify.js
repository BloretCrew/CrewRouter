'use strict';

const { createContext, ensureAuthenticated } = require('../context');
const { printJson, success } = require('../output');
const { bold, dim, green, red, yellow, table, formatTime } = require('../format');
const { readAll } = require('../input');
const { detectHooks } = require('../hooks/adapters');
const { spoolStats } = require('../hooks/spool');
const { EVENT_TYPES: CANONICAL_EVENTS, serverHarnessId, mapHookEvent } = require('../hooks/events');
const { hooksCommand } = require('./hooks');

const HARNESS_LABELS = Object.freeze({
  claude_code: 'Claude Code',
  codex: 'Codex',
  grok: 'Grok',
  opencode: 'OpenCode',
  qwen_code: 'Qwen Code',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
  deepseek_harness: 'DeepSeek Harness',
});

const EVENT_LABELS = Object.freeze({
  session_start: '会话开始',
  session_end: '会话结束',
  prompt_submit: '用户提问',
  tool_use: '工具调用',
  tool_use_failure: '工具失败',
  permission_denied: '权限拒绝',
  notification: '客户端通知',
  response_stop: '回复完成',
  response_stop_failure: '回复中断',
  subagent_start: '子代理开始',
  subagent_stop: '子代理结束',
  pre_compact: '即将压缩',
  post_compact: '压缩完成',
});

const DEFAULT_EVENT_TYPES = Object.freeze([...CANONICAL_EVENTS]);
const P1_HARNESSES = Object.freeze(['claude_code', 'codex', 'qwen_code', 'grok', 'opencode']);

const HELP_TEXT = `用法：
  cr notify status [--json]        查看 Bark、事件推送、本地 Hook 与最近上报
  cr notify bark [选项]            修改 Bark 推送与通知偏好
  cr notify events [选项]          修改事件推送开关与订阅范围
  cr notify test [--json]          发送 Bark 测试通知
  cr notify list [--limit N] [--json]
  cr notify clear --yes            清空站内通知
  cr notify hooks status|install|uninstall|flush ...

Bark 选项：
  --enabled | --disabled           开启/关闭 Bark（也可用 --enable / --disable）
  --key KEY | --key-stdin          设置 Server Key（推荐 stdin）
  --clear-key                      清除已保存的 Server Key（需同时关闭 Bark）
  --endpoint URL                   设置 Bark 服务地址
  --quota on|off                   额度不足通知
  --errors on|off                  请求异常通知

事件选项：
  --enabled | --disabled           事件推送总开关
  --digest on|off                  合并推送：安静窗口后合并成一条摘要（含待处理/错误明细与工具调用次数）
  --harnesses LIST|all             客户端，如 claude-code,codex；all 表示全部
  --event-types LIST|all           事件类型；all 表示全部
  --json                           输出 JSON

cr settings 与 cr notify 等价。`;

function parseError(message) {
  return Object.assign(new Error(message), { code: 'PARSE_ERROR' });
}

function enabledFlag(args) {
  const on = args.enabled === true || args.enable === true;
  const off = args.disabled === true || args.disable === true;
  if (on && off) throw parseError('不能同时指定 --enabled 和 --disabled');
  return on ? true : off ? false : undefined;
}

function hasAnyFlag(args, names) {
  return names.some(name => args[name] !== undefined && args[name] !== false);
}

function parseSwitch(value, current, label) {
  if (value === undefined) return current;
  if (value === true) return true;
  if (value === false) return false;
  const text = String(value).trim().toLowerCase();
  if (['on', 'true', '1', 'yes', 'enable', 'enabled'].includes(text)) return true;
  if (['off', 'false', '0', 'no', 'disable', 'disabled'].includes(text)) return false;
  throw parseError(`${label} 需要 on 或 off（收到：${value}）`);
}

function splitList(value) {
  if (value === undefined) return undefined;
  if (value === true || value === false) throw parseError('列表参数需要值，例如 --harnesses claude-code,codex');
  const parts = String(value).split(/[,\s]+/).map(item => item.trim()).filter(Boolean);
  if (!parts.length || parts.some(item => item === '*' || item.toLowerCase() === 'all')) return [];
  return [...new Set(parts)];
}

async function readKey(args) {
  if (args.key !== undefined && args['key-stdin'] === true) {
    throw parseError('不能同时使用 --key 和 --key-stdin');
  }
  if (args['key-stdin'] === true) {
    const text = (await readAll()).replace(/\r?\n$/, '');
    if (!text.trim()) throw parseError('stdin 中没有 Bark Server Key');
    return text.trim();
  }
  if (args.key !== undefined) {
    if (typeof args.key !== 'string') throw parseError('--key 需要一个值，或改用 --key-stdin');
    return args.key.trim();
  }
  return undefined;
}

function keyState(settings) {
  return settings && settings.barkServerKey ? '已配置（不回显）' : '未配置';
}

function serverView(settings) {
  return {
    barkEnabled: settings.barkEnabled === true,
    barkServerKeyConfigured: Boolean(settings.barkServerKey),
    barkEndpoint: settings.barkEndpoint || 'https://api.day.app',
    notifyQuota: settings.notifyQuota !== false,
    notifyErrors: settings.notifyErrors !== false,
  };
}

async function fetchNotificationSettings(client) {
  return client.get('/api/user/notification-settings');
}

async function fetchHookRules(client) {
  return client.get('/api/user/hook-notify-rules');
}

function normalizeHarnesses(values, available) {
  if (values === undefined) return undefined;
  if (!values.length) return [];
  const supported = new Set((Array.isArray(available) && available.length ? available : Object.keys(HARNESS_LABELS))
    .map(value => serverHarnessId(value) || value));
  const normalized = [];
  const invalid = [];
  for (const value of values) {
    const id = serverHarnessId(value) || String(value).trim().toLowerCase().replace(/-/g, '_');
    if (!supported.has(id)) invalid.push(value);
    else normalized.push(id);
  }
  if (invalid.length) {
    throw parseError(`不支持的 Harness：${invalid.join('、')}（支持：${[...supported].join(' / ')}）`);
  }
  return [...new Set(normalized)];
}

function normalizeEventTypes(values, available) {
  if (values === undefined) return undefined;
  if (!values.length) return [];
  const supported = new Set((available && available.length ? available : DEFAULT_EVENT_TYPES)
    .filter(value => value && value !== '*'));
  const normalized = [];
  const invalid = [];
  for (const value of values) {
    const canonical = mapHookEvent({}, String(value).trim());
    if (!canonical || !supported.has(canonical)) invalid.push(value);
    else normalized.push(canonical);
  }
  if (invalid.length) {
    throw parseError(`不支持的事件类型：${invalid.join('、')}（支持：${[...supported].join(' / ')}）`);
  }
  return [...new Set(normalized)];
}

function harnessText(ids) {
  if (!ids || !ids.length || ids.includes('*')) return '全部客户端';
  return ids.map(id => HARNESS_LABELS[id] || id).join('、');
}

function eventText(ids) {
  if (!ids || !ids.length || ids.includes('*')) return '全部事件';
  return ids.map(id => EVENT_LABELS[id] || id).join('、');
}

function printNotificationLines(settings) {
  console.log(`Bark 推送：${settings.barkEnabled ? '已开启' : '已关闭'} · 密钥${keyState(settings)} · ${settings.barkEndpoint || 'https://api.day.app'}`);
  console.log(`通知偏好：额度不足${settings.notifyQuota === false ? '关闭' : '开启'} · 请求异常${settings.notifyErrors === false ? '关闭' : '开启'}`);
}

function digestView(rules) {
  const digest = rules && rules.digest ? rules.digest : {};
  return {
    enabled: digest.enabled !== false,
    windowSeconds: Number(digest.windowSeconds) > 0 ? Number(digest.windowSeconds) : 60,
  };
}

function printEventLines(rules) {
  const selection = rules && rules.selection ? rules.selection : {};
  const digest = digestView(rules);
  console.log(`事件推送：${rules && rules.pushEnabled === true ? '已开启' : '已关闭'}`);
  console.log(`合并推送：${digest.enabled ? `已开启（安静 ${digest.windowSeconds} 秒）` : '已关闭'}`);
  console.log(`客户端：${harnessText(selection.harnesses)}`);
  console.log(`事件：${eventText(selection.eventTypes)}`);
}

function liveByHarness(live) {
  const map = {};
  const sources = live && Array.isArray(live.sources) ? live.sources : [];
  for (const source of sources) {
    if (source && source.harness) map[source.harness] = source;
  }
  return map;
}

function lastReportText(source) {
  if (!source || !source.last_event_at) return '近 24 小时无上报';
  return `最近上报 ${formatTime(source.last_event_at)} · ${Number(source.total_events) || 0} 条`;
}

async function statusCommand(args, { json = false } = {}) {
  const context = createContext(args);
  const profileName = context.profileName;
  const local = { hooks: detectHooks(), spool: spoolStats() };
  let settings = null;
  let rules = null;
  let live = null;
  let authError = null;
  try {
    await ensureAuthenticated(context);
    [settings, rules] = await Promise.all([
      fetchNotificationSettings(context.client),
      fetchHookRules(context.client),
    ]);
    try {
      live = await context.client.get('/api/client-events/live', { query: { window: 86400 } });
    } catch (_) { /* live status is optional */ }
  } catch (error) {
    if (error.statusCode === 401 || error.statusCode === 403 || error.code === 'auth_required') authError = error.message;
    else throw error;
  }

  const data = {
    authenticated: !authError,
    authError: authError || null,
    notifications: settings ? serverView(settings) : null,
    events: rules ? {
      pushEnabled: rules.pushEnabled === true,
      digest: digestView(rules),
      harnesses: (rules.selection && rules.selection.harnesses) || [],
      eventTypes: (rules.selection && rules.selection.eventTypes) || [],
      available: rules.available || null,
    } : null,
    hooks: local.hooks.map(item => ({
      id: item.id,
      name: item.name,
      server_harness: item.server_harness,
      detected: item.detected,
      managed: item.managed,
      command_matches: item.command_matches,
      last_event_at: item.last_event_at || null,
      last_event: item.last_event || null,
      events: item.events,
      config_path: item.config_path,
    })),
    spool: local.spool,
    live: live ? { window: live.window, sources: live.sources || [] } : null,
  };

  if (json) { printJson(success(profileName, data)); return authError ? 3 : 0; }

  console.log(bold(`通知与客户端事件 · ${profileName}`));
  if (authError) {
    console.log(red(`服务器设置不可用：${authError}`));
  } else {
    printNotificationLines(settings || {});
    printEventLines(rules || {});
  }

  const managed = local.hooks.filter(item => item.managed).length;
  console.log(`Harness Hook：${managed}/${local.hooks.length} 已接入 · 待上报 ${local.spool.count} 条（${local.spool.bytes} 字节）`);
  if (local.hooks.length) {
    console.log(table(local.hooks.map(item => ({
      id: item.id,
      name: item.name,
      state: item.managed ? '已接入' : item.detected ? '未接入' : '未检测',
      config: item.config_path,
    })), [
      { label: 'ID', key: 'id', width: 12 },
      { label: '客户端', key: 'name', width: 14 },
      { label: 'Hook', key: 'state', width: 8 },
      { label: '配置文件', key: 'config', width: 44 },
    ]));
  }
  if (live) {
    const byHarness = liveByHarness(live);
    const rows = P1_HARNESSES.map(id => ({ id, name: HARNESS_LABELS[id] || id, report: lastReportText(byHarness[id]) }));
    console.log(bold('最近上报（24 小时）'));
    console.log(table(rows, [
      { label: '客户端', key: 'name', width: 14 },
      { label: '状态', key: 'report', width: 40 },
    ]));
  }
  if (local.spool.count > 0) console.log(dim('补发离线事件：cr notify hooks flush'));
  const codex = local.hooks.find(item => item.id === 'codex');
  if (codex && codex.managed && !codex.last_event_at) {
    console.log(yellow('Codex 尚未收到事件：请在 Codex 执行 /hooks 审核并信任，或在单次运行加 --dangerously-bypass-hook-trust。'));
  }
  return authError ? 3 : 0;
}

async function barkCommand(args, { json = false } = {}) {
  const context = createContext(args);
  await ensureAuthenticated(context);
  const flags = [
    'enabled', 'enable', 'disabled', 'disable', 'key', 'key-stdin',
    'clear-key', 'endpoint', 'quota', 'errors',
  ];
  if (!hasAnyFlag(args, flags)) {
    throw parseError('请至少指定一项 Bark 设置，例如 --enabled --key-stdin、--endpoint URL、--quota off');
  }
  const current = await fetchNotificationSettings(context.client);
  const enabled = enabledFlag(args);
  let key = await readKey(args);
  if (args['clear-key'] === true) {
    if (key !== undefined) throw parseError('--clear-key 不能与 --key / --key-stdin 同时使用');
    key = '';
  }
  if (enabled === true && key === '' && !current.barkServerKey) {
    throw parseError('启用 Bark 需要 Server Key；请使用 --key KEY 或 --key-stdin');
  }
  if (enabled === true && key === undefined && !current.barkServerKey) {
    throw parseError('启用 Bark 需要 Server Key；请使用 --key KEY 或 --key-stdin');
  }
  const nextEnabled = enabled === undefined ? current.barkEnabled === true : enabled;
  if (nextEnabled && args['clear-key'] === true) {
    throw parseError('清除 Server Key 前请先关闭 Bark：同时指定 --disabled');
  }
  const next = {
    barkEnabled: nextEnabled,
    barkServerKey: key === undefined ? (current.barkServerKey || '') : key,
    barkEndpoint: args.endpoint === undefined ? current.barkEndpoint : args.endpoint,
    notifyQuota: parseSwitch(args.quota, current.notifyQuota !== false, '--quota'),
    notifyErrors: parseSwitch(args.errors, current.notifyErrors !== false, '--errors'),
  };
  if (typeof next.barkEndpoint !== 'string' || !next.barkEndpoint.trim()) {
    throw parseError('--endpoint 需要一个 HTTP/HTTPS 地址');
  }
  const sent = {
    barkEnabled: next.barkEnabled,
    barkServerKey: next.barkServerKey,
    barkEndpoint: next.barkEndpoint.trim(),
    notifyQuota: next.notifyQuota,
    notifyErrors: next.notifyErrors,
  };
  await context.client.put('/api/user/notification-settings', sent);
  const view = serverView(sent);
  if (json) { printJson(success(context.profileName, { notifications: view })); return 0; }
  console.log(green('Bark 通知设置已更新。'));
  printNotificationLines(sent);
  return 0;
}

async function eventsCommand(args, { json = false } = {}) {
  const context = createContext(args);
  await ensureAuthenticated(context);
  const flags = ['enabled', 'enable', 'disabled', 'disable', 'digest', 'harnesses', 'event-types'];
  if (!hasAnyFlag(args, flags)) {
    throw parseError('请至少指定一项事件推送设置，例如 --enabled、--digest off、--harnesses claude-code、--event-types response_stop');
  }
  const current = await fetchHookRules(context.client);
  const available = current.available || {};
  const harnesses = normalizeHarnesses(splitList(args.harnesses), available.harnesses);
  const eventTypes = normalizeEventTypes(splitList(args['event-types']), available.eventTypes);
  const enabled = enabledFlag(args);
  const digest = parseSwitch(args.digest, digestView(current).enabled, '--digest');
  if (enabled !== undefined) {
    await context.client.put('/api/user/hook-notify-rules/push-enabled', { enabled });
  }
  if (digest !== digestView(current).enabled) {
    await context.client.put('/api/user/hook-notify-rules/digest', { enabled: digest });
  }
  let selection = current.selection || { harnesses: [], eventTypes: [] };
  if (harnesses !== undefined || eventTypes !== undefined) {
    selection = {
      harnesses: harnesses === undefined ? (selection.harnesses || []) : harnesses,
      eventTypes: eventTypes === undefined ? (selection.eventTypes || []) : eventTypes,
    };
    await context.client.put('/api/user/hook-notify-rules/selection', selection);
  }
  const nextDigest = digestView(current);
  const data = {
    pushEnabled: enabled === undefined ? current.pushEnabled === true : enabled,
    digest: { enabled: digest === undefined ? nextDigest.enabled : digest, windowSeconds: nextDigest.windowSeconds },
    harnesses: selection.harnesses || [],
    eventTypes: selection.eventTypes || [],
  };
  if (json) { printJson(success(context.profileName, { events: data })); return 0; }
  console.log(green('事件推送设置已更新。'));
  console.log(`事件推送：${data.pushEnabled ? '已开启' : '已关闭'}`);
  console.log(`合并推送：${data.digest.enabled ? `已开启（安静 ${data.digest.windowSeconds} 秒）` : '已关闭'}`);
  console.log(`客户端：${harnessText(data.harnesses)}`);
  console.log(`事件：${eventText(data.eventTypes)}`);
  return 0;
}

async function testCommand(args, { json = false } = {}) {
  const context = createContext(args);
  await ensureAuthenticated(context);
  const result = await context.client.post('/api/user/notification-settings/test', {});
  if (json) { printJson(success(context.profileName, { sent: true, result })); return 0; }
  console.log(green(result && result.message ? result.message : '测试 Bark 通知已发送。'));
  return 0;
}

async function listCommand(args, { json = false } = {}) {
  const context = createContext(args);
  await ensureAuthenticated(context);
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
  const items = await context.client.get('/api/user/notifications', { query: { limit } });
  const rows = Array.isArray(items) ? items : (items && Array.isArray(items.items) ? items.items : []);
  if (json) { printJson(success(context.profileName, { notifications: rows })); return 0; }
  if (!rows.length) { console.log(dim('暂无通知。')); return 0; }
  console.log(bold('我的通知'));
  console.log(table(rows.map(item => ({
    state: item.read_at ? '已读' : '未读',
    title: item.title || '通知',
    body: item.body || '',
    time: formatTime(item.created_at),
  })), [
    { label: '状态', key: 'state', width: 6 },
    { label: '标题', key: 'title', width: 22 },
    { label: '内容', key: 'body', width: 36 },
    { label: '时间', key: 'time', width: 20 },
  ]));
  return 0;
}

async function clearCommand(args, { json = false } = {}) {
  const context = createContext(args);
  await ensureAuthenticated(context);
  if (args.yes !== true) throw parseError('清空站内通知不可恢复；确认后请加 --yes');
  await context.client.delete('/api/user/notifications');
  if (json) { printJson(success(context.profileName, { cleared: true })); return 0; }
  console.log(green('站内通知已清空。'));
  return 0;
}

async function notifyCommand(args = {}, { json = false } = {}) {
  if (args.help === true) { console.log(HELP_TEXT); return 0; }
  const sub = args._[1] || 'status';
  if (sub === 'hooks') {
    return hooksCommand({ ...args, _: args._.slice(1) }, { json });
  }
  if (sub === 'status' || sub === 'show' || sub === 'list-settings') return statusCommand(args, { json });
  if (sub === 'bark' || sub === 'push') return barkCommand(args, { json });
  if (sub === 'events' || sub === 'event') return eventsCommand(args, { json });
  if (sub === 'test') return testCommand(args, { json });
  if (sub === 'list' || sub === 'notifications') return listCommand(args, { json });
  if (sub === 'clear') return clearCommand(args, { json });
  throw parseError(`未知 notify 子命令：${sub}（支持 status / bark / events / test / list / clear / hooks）`);
}

module.exports = {
  notifyCommand,
  statusCommand,
  barkCommand,
  eventsCommand,
  parseSwitch,
  splitList,
  normalizeHarnesses,
  normalizeEventTypes,
  EVENT_LABELS,
  HARNESS_LABELS,
  HELP_TEXT,
};
