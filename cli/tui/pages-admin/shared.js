'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { text } = require('../pages-common');
const { barSpans, sparklineSpans, kpiCard, verticalBarChartRows, stackedBarSpans } = require('../graphics');
const { formatBigNumber, formatCost, formatTime } = require('../../lib/format');
function asRows(items, label, detail = () => '') {
  return items.map(item => ({
    label: label(item),
    detail: detail(item),
    run: async ctx => ctx.show('详情', JSON.stringify(item, null, 2)),
  }));
}

function collectionPage({ id, label, description, path, pick, map, actions = [] }) {
  return {
    id, label, description,
    async load(api) {
      const payload = await api(path);
      const items = pick(payload);
      return {
        sections: [{
          title: label,
          description: `${items.length} 项 · 选择条目查看详情。`,
          rows: items.length ? asRows(items, map.label, map.detail) : [{ label: `暂无${label}数据。` }],
        }],
        actions: [{ label: '刷新', run: ctx => ctx.refresh() }, ...actions],
      };
    },
  };
}

const array = value => Array.isArray(value) ? value : [];
const modelMultiplierValue = value => {
  const raw = value === null || value === undefined || value === '' ? 1 : Number(value);
  const number = Number.isFinite(raw) && raw >= 0 ? raw : 1;
  return number === 0 ? '无限制' : `×${number.toFixed(2)}`;
};
const modelMultiplierLabel = value => `计费倍率 ${modelMultiplierValue(value)}`;
const clientSourceLabel = value => ({ claude_code: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', grok: 'Grok', qwen_code: 'Qwen Code', hermes: 'Hermes', openclaw: 'OpenClaw', deepseek_harness: 'DeepSeek Harness', unknown: '未知客户端' })[String(value || '').toLowerCase()] || value || '未知客户端';
const itemsOf = payload => Array.isArray(payload) ? payload : array(payload && (payload.items || payload.records || payload.data));
const display = (...values) => values.map(value => String(value || '').trim()).filter(Boolean).join(' · ');

async function editOAuthClient(ctx, api, client, scopeOptions) {
  const currentScopes = new Set(array(client?.scopes).length ? array(client.scopes) : ['gateway:invoke']);
  const scopes = array(scopeOptions);
  while (true) {
    const selected = await ctx.choose('选择 OAuth 权限', [
      ...scopes.map(item => ({ label: `${currentScopes.has(item.scope) ? '☑' : '☐'} ${item.scope} · ${item.description || ''}`, value: item.scope })),
      { label: `完成选择（${currentScopes.size} 项）`, value: '__done__' },
    ], { description: '至少选择一个可分配权限。' });
    if (selected === null) return;
    if (selected === '__done__') break;
    if (currentScopes.has(selected)) currentScopes.delete(selected); else currentScopes.add(selected);
  }
  if (!currentScopes.size) { await ctx.show('权限无效', '至少选择一个 OAuth 权限。'); return; }
  const formFields = [
    { name: 'name', label: '应用名称', value: client?.name || '' },
    ...(!client ? [{ name: 'clientId', label: '客户端 ID（留空自动生成）', value: '' }] : []),
    { name: 'type', label: '客户端类型', value: client?.type || 'public', options: [{ value: 'public', label: '公共客户端（原生应用 / CLI / SPA，无密钥，强制 PKCE）' }, { value: 'confidential', label: '机密客户端（服务端应用，需要密钥）' }] },
    { name: 'redirects', label: '回调地址（每行一个）', value: array(client?.redirect_uris).join('\n') },
    { name: 'allowLoopbackAnyPath', label: '允许任意回环路径', type: 'boolean', value: client?.allow_loopback_any_path === true },
    { name: 'logo_uri', label: '应用图标路径（/icons/ 或 /assets/ 下，可空）', value: client?.logo_uri || '' },
    { name: 'description', label: '说明', value: client?.description || '' },
    { name: 'enabled', label: '启用该应用', type: 'boolean', value: client ? client.enabled === true : true },
    ...(client ? [{ name: 'rotateSecret', label: '同时轮换客户端密钥', type: 'boolean', value: false }] : []),
  ];
  const values = await ctx.form(client ? `编辑 OAuth 应用 · ${client.name}` : '新建 OAuth 应用', formFields, { description: 'HTTPS 回调地址需精确匹配；回环地址忽略端口；自定义 scheme 仅限公共客户端。' });
  if (!values) return;
  const name = String(values.name || '').trim();
  const redirectUris = String(values.redirects || '').split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  if (!name || (!redirectUris.length && values.allowLoopbackAnyPath !== true)) { await ctx.show('应用信息无效', '名称不能为空；至少填写一个回调地址，或明确启用任意回环路径。'); return; }
  const payload = { name, type: values.type, redirectUris, allowLoopbackAnyPath: values.allowLoopbackAnyPath === true, scopes: [...currentScopes], logo_uri: String(values.logo_uri || '').trim(), description: String(values.description || '').trim(), enabled: values.enabled === true, rotateSecret: values.rotateSecret === true };
  if (!client && String(values.clientId || '').trim()) payload.clientId = String(values.clientId).trim();
  if (!await ctx.confirm(client ? '保存 OAuth 应用' : '创建 OAuth 应用', `${name}\n类型：${payload.type === 'confidential' ? '机密客户端' : '公共客户端'}\n权限：${payload.scopes.join('、')}\n回调：${redirectUris.length} 个${payload.allowLoopbackAnyPath ? ' · 允许任意回环路径' : ''}\n图标：${payload.logo_uri || '默认图标'}${payload.rotateSecret ? '\n同时轮换密钥，旧密钥及令牌会失效。' : ''}`)) return;
  const path = client ? `/api/admin/oauth-clients/${encodeURIComponent(client.client_id)}` : '/api/admin/oauth-clients';
  const result = await api(path, { method: client ? 'PUT' : 'POST', body: payload });
  if (result.client_secret) await ctx.show('客户端密钥（仅显示一次）', `${result.warning || '请立即安全保存此密钥。'}\n\n${result.client_secret}`);
  if (result.revokedTokens) await ctx.show('已撤销授权令牌', `有 ${result.revokedTokens} 个旧令牌已立即失效。`);
  ctx.notify(client ? 'OAuth 应用已更新。' : 'OAuth 应用已创建。');
  await ctx.refresh();
}

async function runRetentionTask(api, ctx, kind, dryRun) {
  const label = kind === 'compress' ? '压缩' : '清除';
  if (!dryRun && !await ctx.confirm(`立即执行数据${label}`, '此操作将启动后台任务；清除会删除符合阈值的旧数据，且不可撤销。确认启动？')) return;
  const started = await api(`/api/admin/retention/run-${kind}`, { method: 'POST', body: { dry_run: dryRun } });
  if (!started?.taskId) { await ctx.show('任务未启动', '服务端未返回任务编号。'); return; }
  const initialStatus = started.status === 'queued' ? '排队中' : started.status || '已启动';
  await ctx.show(dryRun ? `数据${label}预览已启动` : `数据${label}任务已启动`, `任务编号：${started.taskId}\n状态：${initialStatus}\n${dryRun ? '这是 dry-run 预览，不会修改或删除数据。' : '任务将在后台执行；同一实例不允许同时运行多个保留任务。'}`);
  const resultLabels = { compressed: '已压缩', deleted: '已清除', purged: '已删除', scanned: '已检查', skipped: '已跳过', tables: '涉及表数', rows: '记录数', bytes: '字节数', dryRun: '预览模式' };
  for (let attempt = 0; attempt < 600; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    let task;
    try { task = await api(`/api/admin/retention/tasks/${encodeURIComponent(started.taskId)}`); }
    catch (error) {
      const retry = await ctx.confirm('获取任务状态失败', `任务 ${started.taskId} 仍可能在后台执行。\n${error.message || '无法连接任务状态接口'}\n是否继续尝试读取同一任务状态？不会重新启动任务。`);
      if (retry) { attempt--; continue; }
      await ctx.show('已停止轮询', `任务编号：${started.taskId}\n后台任务状态未知；可稍后使用此任务编号重新检查，切勿重复启动可能删除数据的任务。`); return;
    }
    if (task.status === 'completed') {
      const result = task.result || {};
      const details = Object.entries(result).map(([key, value]) => `${resultLabels[key] || key.replace(/_/g, ' ')}：${typeof value === 'boolean' ? value ? '是' : '否' : typeof value === 'object' ? JSON.stringify(value) : value}`).join('\n');
      await ctx.show(dryRun ? `数据${label}预览完成（dry-run）` : `数据${label}任务完成`, `任务编号：${started.taskId}${dryRun ? '\n预览模式：未修改或删除数据' : ''}${details ? `\n${details}` : '\n任务已完成。'}`); return;
    }
    if (task.status === 'failed') { await ctx.show(`数据${label}任务失败`, `任务编号：${started.taskId}\n${task.error?.message || task.error?.code || '未知错误'}`); return; }
  }
  await ctx.show('任务仍在执行', `任务编号：${started.taskId}\n超过 10 分钟未完成；可稍后刷新状态。`);
}


module.exports = { fs, path, text, barSpans, sparklineSpans, kpiCard, verticalBarChartRows, stackedBarSpans, formatBigNumber, formatCost, formatTime, asRows, collectionPage, array, modelMultiplierLabel, modelMultiplierValue, clientSourceLabel, itemsOf, display, editOAuthClient, runRetentionTask };
