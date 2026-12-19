'use strict';

const {
  listProviders, pingProvider, toggleProvider, listModels, testModel,
  listApiKeys, createApiKey, toggleApiKey, renameApiKey, deleteApiKey, getApiKeyConfig,
} = require('../lib/api');
const { formatBigNumber, formatCost, formatTime } = require('../lib/format');
const { text, enabledLabel } = require('./pages-common');
const { kpiCard } = require('./graphics');
const { buildUsageScript } = require('./client-usage-script');
const fs = require('node:fs/promises');
const path = require('node:path');
function clientConfigLib() {
  if (!globalThis.CrewRouterClientConfig) require(path.join(__dirname, '../../public/js/client-config.js'));
  if (!globalThis.CrewRouterClientConfig || typeof globalThis.CrewRouterClientConfig.generate !== 'function') throw new Error('客户端配置模块不可用');
  return globalThis.CrewRouterClientConfig;
}
const CLIENT_CONFIG_TOOLS = [
  ['claude', 'Claude Code'], ['claude_desktop', 'Claude Desktop'], ['codex', 'Codex'], ['opencode', 'OpenCode'],
  ['grok', 'Grok Build'], ['qwen_code', 'Qwen Code'], ['hermes', 'Hermes'], ['openclaw', 'OpenClaw'],
  ['gemini_cli', 'Gemini CLI'], ['agy', 'Antigravity CLI (agy)'], ['pi', 'Pi'], ['kimi_code', 'Kimi Code'],
  ['qoder_cli', 'Qoder CLI'], ['zcode', 'ZCode'], ['cursor', 'Cursor'], ['unify_chat_provider', 'Unify Chat Provider'], ['deepseek', 'DeepSeek Harness'],
];
const display = (...values) => values.map(value => String(value || '').trim()).filter(Boolean).join(' · ');
const API_FORMATS = [
  { value: 'openai', label: 'OpenAI 兼容格式' }, { value: 'anthropic', label: 'Anthropic Messages 格式' },
  { value: 'responses', label: 'OpenAI Responses 格式' }, { value: 'gemini', label: 'Gemini 格式' },
];
const apiFormatLabel = value => API_FORMATS.find(item => item.value === String(value || '').toLowerCase())?.label || '未指定格式';

const PROVIDER_FORMAT_OPTIONS = API_FORMATS.map(item => [item.value, item.label]);
const PROVIDER_QUOTA_MODES = [
  ['script', '自定义脚本'], ['opencode_go', 'OpenCode Go'], ['codex_wham', 'Codex WHAM'], ['grok_billing', 'Grok Billing'],
  ['ark_inference', '火山 Ark 推理'], ['ark_afp', '火山 Ark AFP'], ['commandcode', 'CommandCode'], ['newapi', 'New API'],
  ['deepseek', 'DeepSeek'], ['openrouter', 'OpenRouter'], ['moonshot', 'Moonshot'], ['siliconflow', 'SiliconFlow'],
  ['cursor', 'Cursor'], ['cpa', 'CPA'],
];

function providerDetail(provider) {
  const item = provider || {};
  const format = ({ openai: 'OpenAI 兼容格式', anthropic: 'Anthropic Messages 格式', responses: 'Responses 格式', gemini: 'Gemini 格式' })[item.format] || item.format || '未指定';
  const keyCount = item.api_key_count ?? (Array.isArray(item.api_keys) ? item.api_keys.length : (item.has_api_key ? 1 : 0));
  return [
    `名称：${item.name || '未命名'}`, `状态：${item.enabled === false ? '已停用' : '已启用'}`, `接口格式：${format}`,
    `Base URL：${item.base_url || '未设置'}`, item.grp && `分组：${item.grp}`, item.models_url && `模型列表地址：${item.models_url}`,
    item.model_count !== undefined && `已配置模型：${item.model_count} 个`,
    item.has_api_key !== undefined && `API Key：${item.has_api_key ? `已配置（${keyCount} 个，不显示密钥）` : '未配置'}`,
    `密钥模式：${item.key_mode === 'script' ? `脚本刷新（每 ${item.key_refresh_interval || 3600} 秒）` : '固定密钥'}${item.api_key_select_mode === 'weight' ? ' · 多 Key 按权重选择' : ''}`,
    `额度查询：${item.quota_enabled ? `已启用（${item.quota_mode || 'script'}${item.quota_schedule_enabled ? ` · 每 ${item.quota_schedule_interval || 3600} 秒自动查询` : ' · 手动查询'}）` : '未启用'}`,
    item.quota_last_checked_at && `最近额度查询：${formatTime(item.quota_last_checked_at)}${item.quota_last_ok === false ? '（失败）' : ''}`,
    item.proxy_enabled ? `代理：${item.proxy_mode === 'single' ? `单代理 ${item.proxy_url || '未填写'}` : '代理池'}${item.proxy_use_system ? ' · 允许系统代理' : ''}` : '',
    Array.isArray(item.tags) && item.tags.length && `标签：${item.tags.map(tag => tag.name).join('、')}`,
    Array.isArray(item.endpoints) && item.endpoints.length ? `附加接口：${item.endpoints.map(endpoint => `${endpoint.label || endpoint.url}（${endpoint.format || format}，${endpoint.enabled === false ? '已停用' : '已启用'}）`).join('\n  ')}` : '',
    item.notes && `备注：${item.notes}`, item.id && `内部编号：${item.id}`,
  ].filter(Boolean).join('\n');
}

function adminProviderPayload(detail, overrides = {}) {
  const p = detail || {};
  const arkParams = p.ark_usage_params;
  return {
    id: p.id,
    name: overrides.name ?? p.name ?? '',
    base_url: overrides.base_url ?? p.base_url ?? '',
    format: overrides.format ?? p.format ?? 'openai',
    enabled: overrides.enabled ?? (p.enabled !== false),
    grp: overrides.grp ?? p.grp ?? '',
    models_url: overrides.models_url ?? p.models_url ?? '',
    quota_enabled: overrides.quota_enabled ?? (p.quota_enabled === true),
    quota_mode: overrides.quota_mode ?? p.quota_mode ?? 'script',
    notes: overrides.notes ?? p.notes ?? '',
    key_mode: overrides.key_mode ?? p.key_mode ?? 'fixed',
    key_script: overrides.key_script ?? p.key_script ?? '',
    key_refresh_interval: Number(overrides.key_refresh_interval ?? p.key_refresh_interval ?? 3600) || 3600,
    api_key_select_mode: overrides.api_key_select_mode ?? p.api_key_select_mode ?? 'order',
    proxy_enabled: overrides.proxy_enabled ?? (p.proxy_enabled === true),
    proxy_mode: overrides.proxy_mode ?? p.proxy_mode ?? 'pool',
    proxy_url: overrides.proxy_url ?? p.proxy_url ?? '',
    proxy_use_system: overrides.proxy_use_system ?? (p.proxy_use_system === true),
    content_type_mode: p.content_type_mode || 'hardcoded',
    forward_headers: p.forward_headers !== false,
    test_user_agent: overrides.test_user_agent ?? p.test_user_agent ?? '',
    quota_schedule_enabled: overrides.quota_schedule_enabled ?? (p.quota_schedule_enabled === true),
    quota_schedule_interval: Number(overrides.quota_schedule_interval ?? p.quota_schedule_interval ?? 3600) || 3600,
    ark_region: p.ark_region || 'cn-north-1',
    ark_service: p.ark_service || 'ark',
    ark_usage_action: p.ark_usage_action || (p.quota_mode === 'ark_afp' ? 'GetAFPUsage' : 'GetInferenceUsage'),
    ark_usage_params: typeof arkParams === 'string' ? arkParams : JSON.stringify(arkParams || {}),
    ...(p.cpa_management_url !== undefined || overrides.cpa_management_url !== undefined
      ? { cpa_management_url: overrides.cpa_management_url ?? p.cpa_management_url ?? '' } : {}),
    ...(overrides.cpa_management_key ? { cpa_management_key: overrides.cpa_management_key } : {}),
    ...(overrides.quota_script !== undefined ? { quota_script: overrides.quota_script } : {}),
    ...(overrides.api_keys !== undefined ? { api_keys: overrides.api_keys } : {}),
    ...(overrides.api_key !== undefined ? { api_key: overrides.api_key } : {}),
  };
}

async function syncProviderModels(ctx, runtime, provider) {
  const providerId = provider.id;
  const fetched = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(providerId)}/fetch-models`);
  const models = arrayOrEmpty(fetched.models);
  if (!models.length) {
    if (!await ctx.confirm('上游没有模型', `${provider.name || providerId}\n上游未返回任何模型。是否将本地全部模型停用？`)) return;
    await runtime.client.post(`/api/admin/providers/${encodeURIComponent(providerId)}/sync-models`, { enabledModelIds: [] });
    ctx.notify('本地模型已全部停用。');
    await ctx.refresh();
    return;
  }
  const existingById = fetched.existingById || {};
  const upstreamIds = new Set(models.map(model => model.id));
  const enabled = new Set();
  let newCount = 0;
  let disabledLocal = 0;
  for (const model of models) {
    const existing = existingById[model.id];
    if (!existing) { enabled.add(model.id); newCount++; }
    else if (existing.enabled) enabled.add(model.id);
    else disabledLocal++;
  }
  const stale = arrayOrEmpty(fetched.existingModels).filter(model => model.enabled && !upstreamIds.has(model.id));
  for (const model of stale) enabled.add(model.id);
  const choice = await ctx.choose('同步上游模型', [
    { label: '同步并保留已下架模型', value: 'keep' },
    { label: '同步并停用已下架模型', value: 'stale' },
    { label: '取消', value: 'cancel' },
  ], { description: `上游 ${models.length} 个模型 · 新增 ${newCount} · 本地已停用 ${disabledLocal} · 上游已下架但本地仍启用 ${stale.length}` });
  if (!choice || choice === 'cancel') return;
  const selected = choice === 'stale' ? [...enabled].filter(id => upstreamIds.has(id)) : [...enabled];
  const result = await runtime.client.post(`/api/admin/providers/${encodeURIComponent(providerId)}/sync-models`, { enabledModelIds: selected });
  await ctx.show('模型同步完成', `新增 ${result.added || 0} 个 · 启用 ${result.enabled || 0} 个 · 停用 ${result.disabled || 0} 个。`);
  await ctx.refresh();
}

async function batchSyncProviders(runtime, providers, options) {
  const successes = [];
  const failures = [];
  let added = 0, enabled = 0, disabled = 0;
  for (const provider of providers) {
    try {
      const fetched = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(provider.id)}/fetch-models`);
      const models = arrayOrEmpty(fetched.models);
      const existingById = fetched.existingById || {};
      const upstreamIds = new Set(models.map(model => model.id));
      const enabledIds = new Set();
      for (const model of models) {
        const existing = existingById[model.id];
        if (existing?.enabled) enabledIds.add(model.id);
        else if (!existing && options.enableNew !== false) enabledIds.add(model.id);
      }
      if (!options.disableStale) for (const model of arrayOrEmpty(fetched.existingModels)) if (model.enabled && !upstreamIds.has(model.id)) enabledIds.add(model.id);
      const result = models.length || options.disableStale
        ? await runtime.client.post(`/api/admin/providers/${encodeURIComponent(provider.id)}/sync-models`, { enabledModelIds: [...enabledIds] })
        : { added: 0, enabled: 0, disabled: 0 };
      added += Number(result.added || 0);
      enabled += Number(result.enabled || 0);
      disabled += Number(result.disabled || 0);
      const parts = [result.added ? `新增 ${result.added}` : '', result.enabled ? `启用 ${result.enabled}` : '', result.disabled ? `停用 ${result.disabled}` : ''].filter(Boolean);
      successes.push(`${provider.name || provider.id}：${parts.join(' · ') || '无变化'}（上游 ${models.length} 个）`);
    } catch (error) {
      failures.push(`${provider.name || provider.id}：${error.message || '同步失败'}`);
    }
  }
  return { successes, failures, added, enabled, disabled };
}

async function importProviderOAuth(ctx, runtime, provider) {
  const kind = await ctx.choose('导入 OAuth 凭据', [
    { label: 'Codex auth.json（通常位于 ~/.codex/auth.json）', value: 'codex' },
    { label: 'SuperGrok auth.json（通常位于 ~/.grok/auth.json）', value: 'grok' },
  ], { description: 'Token 会保存到当前供应商，请勿上传给第三方。' });
  if (!kind) return;
  const values = await ctx.form(kind === 'grok' ? '导入 SuperGrok OAuth' : '导入 Codex OAuth', [
    { name: 'config', label: '粘贴 auth.json 内容（JSON）', value: '' },
  ], { description: `${provider.name || provider.id}\n导入后会启用额度查询并切换到 ${kind === 'grok' ? 'grok_billing' : 'codex_wham'} 模式。` });
  if (!values || !String(values.config || '').trim()) return;
  let config;
  try { config = JSON.parse(String(values.config)); } catch (error) { await ctx.show('JSON 格式错误', error.message); return; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) { await ctx.show('配置格式无效', 'auth.json 内容必须是 JSON 对象。'); return; }
  if (!await ctx.confirm(kind === 'grok' ? '导入 SuperGrok OAuth' : '导入 Codex OAuth', `${provider.name || provider.id}\n将使用导入的 Token 覆盖当前供应商的 OAuth 凭据。`)) return;
  await runtime.client.post(kind === 'grok' ? '/api/admin/import-grok' : '/api/admin/import-codex', { providerId: provider.id, config });
  ctx.notify(`${kind === 'grok' ? 'SuperGrok' : 'Codex'} OAuth 已绑定到当前供应商。`);
  await ctx.refresh();
}

async function editProviderQuotaScript(ctx, runtime, provider) {
  const detail = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(provider.id)}`);
  const mode = detail.quota_mode || 'script';
  let script = String(detail.quota_script || '');
  if (mode !== 'cpa' && !script) {
    try { script = String((await runtime.client.get(`/api/admin/providers/${encodeURIComponent(provider.id)}/default-quota-script`)).script || ''); }
    catch (error) { await ctx.show('读取默认脚本失败', error.message || '未知错误'); return; }
  }
  if (mode === 'cpa') {
    if (!script) script = '{"plugin_id":"","auth_index":""}';
    if (detail.cpa_management_url && await ctx.confirm('加载 CPA 账号', `${provider.name || provider.id}\n使用已保存的 CPA 管理地址加载账号列表，以便选择 auth_index？\n${detail.cpa_management_url}`)) {
      try {
        const data = await runtime.client.post('/api/admin/providers/cpa/accounts', { id: provider.id, cpa_management_url: detail.cpa_management_url });
        const accounts = arrayOrEmpty(data.accounts);
        if (!accounts.length) await ctx.show('CPA 账户', 'CPA 中暂无已登录账号。');
        else {
          const authIndex = await ctx.choose('选择 CPA 账号', accounts.map(account => ({ label: [account.provider, account.label, account.auth_index, account.disabled ? '已禁用' : ''].filter(Boolean).join(' · '), value: account.auth_index, disabled: account.disabled === true })));
          if (authIndex) {
            let pluginId = '';
            try { pluginId = String(JSON.parse(script).plugin_id || ''); } catch (_) { pluginId = ''; }
            script = JSON.stringify({ plugin_id: pluginId, auth_index: authIndex }, null, 2);
          }
        }
      } catch (error) { await ctx.show('加载 CPA 账号失败', error.message || '未知错误'); }
    }
  }
  const values = await ctx.form(mode === 'cpa' ? 'CPA 额度配置' : '额度查询脚本', [
    { name: 'script', label: mode === 'cpa' ? 'CPA 配置 JSON（plugin_id 可空，auth_index 必填）' : '脚本 JSON（清空保存可恢复默认脚本）', value: script },
  ], { description: mode === 'cpa' ? 'CPA 模式需提供 auth_index；plugin_id 留空时按账号类型自动查询。' : '脚本必须包含 request 与 extractor 字段；清空后会按供应商配置生成默认脚本。' });
  if (!values) return;
  const nextScript = String(values.script || '').trim();
  if (mode === 'cpa') {
    let parsed;
    try { parsed = JSON.parse(nextScript); } catch (error) { await ctx.show('CPA 配置无效', error.message); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.auth_index !== 'string' || !parsed.auth_index.trim()) {
      await ctx.show('CPA 配置无效', 'auth_index 必须为非空字符串；plugin_id 可省略或为空字符串。');
      return;
    }
  } else if (nextScript) {
    let parsed;
    try { parsed = JSON.parse(nextScript); } catch (error) { await ctx.show('脚本格式错误', error.message); return; }
    if (!parsed || typeof parsed !== 'object' || !parsed.request || !parsed.extractor) { await ctx.show('脚本格式无效', '脚本必须包含 request 和 extractor 字段。'); return; }
  }
  if (!await ctx.confirm('保存额度配置', `${provider.name || provider.id}\n${nextScript ? (mode === 'cpa' ? '保存 CPA 账号配置。' : '保存自定义额度查询脚本。') : '清空脚本，恢复默认脚本。'}`)) return;
  await runtime.client.post(`/api/admin/providers/${encodeURIComponent(provider.id)}/quota-script`, { script: nextScript });
  ctx.notify(nextScript ? '额度配置已保存。' : '额度脚本已清空，将使用默认脚本。');
  await ctx.refresh();
}

function describeQuota(quota) {
  if (!quota) return '无额度数据';
  return [
    quota.kind === 'balance' ? `余额 ${quota.remaining ?? '—'}${quota.currency ? ` ${quota.currency}` : ''}` : `已用 ${quota.used_percent != null ? `${quota.used_percent}%` : '—'}`,
    quota.total != null && `总额 ${quota.total}`,
    quota.used != null && `已用 ${quota.used}`,
    quota.remaining != null && `剩余 ${quota.remaining}`,
    quota.resets_at && `重置 ${formatTime(quota.resets_at)}`,
  ].filter(Boolean).join(' · ');
}

function providersPage(runtime) {
  return {
    id: 'providers',
    label: '供应商',
    description: '管理员可管理供应商信息、密钥、额度、代理与模型同步，并筛选目录、检测连通性。',
    async load() {
      const search = runtime.providerSearch || '';
      const scope = runtime.providerScope || '';
      const enabledFilter = runtime.providerEnabled || '';
      const keyMode = runtime.providerKeyMode || '';
      const page = runtime.providerPage || 1;
      const data = await listProviders(runtime.client, { search, scope, status: enabledFilter, keyMode, tagId: runtime.providerTagId || '', page, limit: 50 });
      const stats = data.stats || {};
      const providerTags = data.scope === 'admin'
        ? (await runtime.client.get('/api/admin/provider-tags').then(value => Array.isArray(value) ? value : [], () => []))
        : [];
      const totalPages = Math.max(1, Math.ceil(Number(data.total || data.items.length) / 50));
      const query = String(search).toLowerCase();
      const visibleItems = data.items.filter(item => !query || data.scope === 'admin' || [item.name, item.id, item.base_url, item.format].some(value => String(value || '').toLowerCase().includes(query)));
      const selectedProviders = new Set(runtime.providerSelectedIds || []);
      const providerSelectionNames = runtime.providerSelectionNames || {};
      const rows = visibleItems.map(item => ({
        label: `${selectedProviders.has(String(item.id)) ? '✓ ' : ''}${item.name || item.id} · ${apiFormatLabel(item.format)} · ${enabledLabel(item.enabled)}${item.has_api_key === true ? ' · API Key 已配置' : ''}`,
        detail: `${item.id}${item.base_url ? ` · ${item.base_url}` : ''}${Array.isArray(item.tags) && item.tags.length ? ` · 标签 ${item.tags.map(tag => tag.name).join('/')}` : ''}`,
        run: async ctx => {
          const actions = [
            ...(data.scope === 'admin' ? [{ label: selectedProviders.has(String(item.id)) ? '取消批量同步选择' : '加入批量同步选择', value: 'select' }] : []),
            { label: '查看详情', value: 'detail' },
            ...(data.scope === 'admin' ? [
              { label: '编辑基本信息', value: 'edit' },
              { label: '密钥与刷新设置', value: 'keys' },
              { label: '管理密钥列表', value: 'manage-keys' },
              { label: '额度设置', value: 'quota' },
              { label: '额度脚本与 CPA 账号', value: 'quota-script' },
              { label: '导入 Codex / SuperGrok OAuth', value: 'import-oauth' },
              { label: '代理设置', value: 'proxy' },
              { label: '同步上游模型', value: 'sync' },
              { label: '清理失效模型', value: 'cleanup' },
              ...(item.key_mode === 'script' ? [{ label: '立即刷新密钥', value: 'refresh-key' }] : []),
              { label: '查询额度', value: 'check-quota' },
              { label: item.quota_enabled ? '停用额度查询' : '启用额度查询', value: 'toggle-quota' },
              { label: '设置供应商标签', value: 'tags' },
            ] : []),
            { label: '检测连通性', value: 'ping' },
            ...(data.scope === 'admin' ? [
              { label: item.enabled === false ? '启用供应商' : '停用供应商', value: 'toggle' },
              { label: '删除供应商（含模型）', value: 'delete' },
            ] : []),
          ];
          const choice = await ctx.choose('供应商操作', actions, { description: `${item.name || item.id}\n${item.base_url || ''}`.trim() });
          if (choice === 'select') {
            const id = String(item.id);
            if (selectedProviders.has(id)) { selectedProviders.delete(id); delete providerSelectionNames[id]; }
            else { selectedProviders.add(id); providerSelectionNames[id] = item.name || item.id; }
            runtime.providerSelectedIds = [...selectedProviders];
            runtime.providerSelectionNames = providerSelectionNames;
            ctx.notify(selectedProviders.has(id) ? `已加入批量同步：${item.name || item.id}` : `已移出批量同步：${item.name || item.id}`);
            await ctx.refresh();
            return;
          }
          if (choice === 'detail') {
            const detail = data.scope === 'admin'
              ? await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}`).catch(() => item)
              : item;
            await ctx.show(`供应商 · ${item.name || item.id}`, providerDetail({ ...item, ...detail }));
          } else if (choice === 'edit') {
            const detail = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}`);
            const values = await ctx.form('编辑供应商基本信息', [
              { name: 'name', label: '名称', value: detail.name || '' },
              { name: 'base_url', label: 'Base URL', value: detail.base_url || '' },
              { name: 'format', label: '接口格式', value: detail.format || 'openai', options: PROVIDER_FORMAT_OPTIONS },
              { name: 'enabled', label: '启用', type: 'boolean', value: detail.enabled !== false },
              { name: 'grp', label: '分组', value: detail.grp || '' },
              { name: 'models_url', label: '模型列表地址', value: detail.models_url || '' },
              { name: 'test_user_agent', label: '测试 User-Agent', value: detail.test_user_agent || '' },
              { name: 'notes', label: '备注', value: detail.notes || '' },
            ], { description: `内部编号：${detail.id}\n密钥、额度、代理等其他配置保持不变。` });
            if (!values) return;
            if (!String(values.name || '').trim() || !String(values.base_url || '').trim()) { await ctx.show('供应商信息不完整', '名称和 Base URL 为必填项。'); return; }
            if (!await ctx.confirm('保存供应商', `${values.name}\n${values.base_url}\n${apiFormatLabel(values.format)} · ${values.enabled ? '启用' : '停用'}`)) return;
            await runtime.client.post('/api/admin/providers', adminProviderPayload(detail, values));
            ctx.notify('供应商已保存。'); await ctx.refresh();
          } else if (choice === 'keys') {
            const detail = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}`);
            const keyCount = Array.isArray(detail.api_keys) ? detail.api_keys.length : (detail.has_api_key ? 1 : 0);
            const values = await ctx.form('密钥与刷新设置', [
              { name: 'key_mode', label: '密钥模式', value: detail.key_mode || 'fixed', options: [['fixed', '固定密钥'], ['script', '脚本自动刷新']] },
              { name: 'api_key_select_mode', label: '多 Key 选择方式', value: detail.api_key_select_mode || 'order', options: [['order', '按顺序'], ['weight', '按权重']] },
              { name: 'key_refresh_interval', label: '脚本刷新间隔（秒）', value: String(detail.key_refresh_interval || 3600) },
              { name: 'api_keys', label: '完整密钥列表（逗号分隔，留空保留）', secret: true },
              { name: 'key_script', label: '密钥刷新脚本（留空保留）', secret: true },
            ], { description: `当前 ${keyCount} 个密钥（不显示明文）。脚本模式需填写能返回新密钥的脚本。` });
            if (!values) return;
            const overrides = {
              key_mode: values.key_mode,
              api_key_select_mode: values.api_key_select_mode,
              key_refresh_interval: Number(values.key_refresh_interval) || 3600,
            };
            const script = String(values.key_script || '').trim();
            if (script) overrides.key_script = script;
            if (values.key_mode === 'script' && !script && !String(detail.key_script || '').trim()) { await ctx.show('密钥脚本为空', '脚本刷新模式需要填写密钥刷新脚本。'); return; }
            const keysText = String(values.api_keys || '').trim();
            if (keysText) overrides.api_keys = keysText.split(/[\n,]+/).map(value => value.trim()).filter(Boolean).map(key => ({ key, weight: 1 }));
            if (!await ctx.confirm('保存密钥设置', `${values.key_mode === 'script' ? '脚本刷新' : '固定密钥'} · ${values.api_key_select_mode === 'weight' ? '按权重选择' : '按顺序选择'}\n脚本刷新间隔：${overrides.key_refresh_interval} 秒\n${keysText ? '将用新列表替换全部密钥。' : '密钥列表保持不变。'}`)) return;
            await runtime.client.post('/api/admin/providers', adminProviderPayload(detail, overrides));
            ctx.notify('密钥设置已保存。'); await ctx.refresh();
          } else if (choice === 'manage-keys') {
            const detail = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}`);
            const maskKey = value => { const raw = String(value || ''); return raw.length <= 8 ? '••••' : `${raw.slice(0, 4)}…${raw.slice(-4)}`; };
            const keys = arrayOrEmpty(detail.api_keys).map((entry, index) => ({
              key: entry.key || entry.api_key || '',
              weight: Number(entry.weight) || 1,
              enabled: entry.enabled !== false,
              label: entry.label || `Key ${index + 1}`,
            })).filter(entry => entry.key);
            for (;;) {
              const selected = await ctx.choose(`密钥列表 · ${item.name || item.id}`, [
                ...keys.map((entry, index) => ({ label: `${entry.enabled ? '☑' : '☐'} ${entry.label} · ${maskKey(entry.key)} · 权重 ${entry.weight}`, value: `key:${index}` })),
                { label: '添加密钥', value: 'add' },
                { label: `保存密钥列表（${keys.length} 个）`, value: 'save' },
                { label: '取消', value: 'cancel' },
              ], { description: '选择密钥可切换启用、调整权重或删除；保存时提交完整密钥列表。密钥只在本次会话内显示掩码。' });
              if (!selected || selected === 'cancel') return;
              if (selected === 'add') {
                const value = String(await ctx.ask('新密钥') || '').trim();
                if (!value) continue;
                if (keys.some(entry => entry.key === value)) { await ctx.show('密钥已存在', '列表中已有相同密钥。'); continue; }
                const weightText = await ctx.ask('权重（正整数，默认 1）', { defaultValue: '1' });
                if (weightText === null) continue;
                keys.push({ key: value, weight: Math.max(1, Number(weightText) || 1), enabled: true, label: `Key ${keys.length + 1}` });
                continue;
              }
              if (selected === 'save') {
                if (!keys.length) { await ctx.show('密钥列表为空', '至少保留一个密钥；如需清空请在网页端操作。'); continue; }
                if (!await ctx.confirm('保存密钥列表', keys.map((entry, index) => `${index + 1}. ${entry.label} · ${maskKey(entry.key)} · 权重 ${entry.weight} · ${entry.enabled ? '启用' : '停用'}`).join('\n'))) continue;
                await runtime.client.post('/api/admin/providers', adminProviderPayload(detail, { api_keys: keys.map(entry => ({ key: entry.key, weight: entry.weight, enabled: entry.enabled, label: entry.label })) }));
                ctx.notify('密钥列表已保存。');
                await ctx.refresh();
                return;
              }
              const index = Number(String(selected).slice(4));
              const entry = keys[index];
              if (!entry) continue;
              const action = await ctx.choose(`密钥 · ${entry.label}`, [
                { label: entry.enabled ? '停用该密钥' : '启用该密钥', value: 'toggle' },
                { label: '调整权重', value: 'weight' },
                { label: '删除该密钥', value: 'remove' },
                { label: '返回', value: 'back' },
              ], { description: `${entry.label} · ${maskKey(entry.key)} · 权重 ${entry.weight} · ${entry.enabled ? '启用' : '停用'}` });
              if (action === 'toggle') entry.enabled = !entry.enabled;
              else if (action === 'weight') {
                const weightText = await ctx.ask('权重（正整数）', { defaultValue: String(entry.weight) });
                if (weightText !== null && Number(weightText) > 0) entry.weight = Math.max(1, Number(weightText));
              } else if (action === 'remove') {
                if (!await ctx.confirm('删除密钥', `从列表中删除「${entry.label}」？保存后生效。`)) continue;
                keys.splice(index, 1);
              }
            }
          } else if (choice === 'quota') {
            const detail = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}`);
            const values = await ctx.form('额度查询设置', [
              { name: 'quota_enabled', label: '启用额度查询', type: 'boolean', value: detail.quota_enabled === true },
              { name: 'quota_mode', label: '额度来源', value: detail.quota_mode || 'script', options: PROVIDER_QUOTA_MODES },
              { name: 'quota_schedule_enabled', label: '定时自动查询', type: 'boolean', value: detail.quota_schedule_enabled === true },
              { name: 'quota_schedule_interval', label: '自动查询间隔（秒）', value: String(detail.quota_schedule_interval || 3600) },
              { name: 'quota_script', label: '额度脚本 / CPA 配置（留空保留）', value: '' },
              { name: 'cpa_management_url', label: 'CPA 管理地址（仅 cpa 模式）', value: detail.cpa_management_url || '' },
              { name: 'cpa_management_key', label: 'CPA 管理密钥（仅首次配置）', secret: true },
            ], { description: '自定义脚本需包含 request 与 extractor 字段；CPA 模式需填写管理地址。' });
            if (!values) return;
            if (values.quota_mode === 'cpa' && !String(values.cpa_management_url || '').trim()) { await ctx.show('缺少 CPA 管理地址', 'CPA 模式需要填写有效的 HTTP(S) 管理地址。'); return; }
            const overrides = {
              quota_enabled: values.quota_enabled,
              quota_mode: values.quota_mode,
              quota_schedule_enabled: values.quota_schedule_enabled,
              quota_schedule_interval: Number(values.quota_schedule_interval) || 3600,
              cpa_management_url: String(values.cpa_management_url || '').trim(),
            };
            const script = String(values.quota_script || '').trim();
            if (values.quota_mode === 'cpa' && script) overrides.quota_script = script;
            if (String(values.cpa_management_key || '').trim()) overrides.cpa_management_key = String(values.cpa_management_key).trim();
            if (!await ctx.confirm('保存额度设置', `${values.quota_enabled ? '启用' : '停用'}额度查询 · 来源 ${values.quota_mode}${values.quota_schedule_enabled ? ` · 每 ${overrides.quota_schedule_interval} 秒自动查询` : ' · 仅手动查询'}`)) return;
            await runtime.client.post('/api/admin/providers', adminProviderPayload(detail, overrides));
            if (script && values.quota_mode !== 'cpa') await runtime.client.post(`/api/admin/providers/${encodeURIComponent(item.id)}/quota-script`, { script });
            ctx.notify('额度设置已保存。'); await ctx.refresh();
          } else if (choice === 'quota-script') {
            await editProviderQuotaScript(ctx, runtime, item);
          } else if (choice === 'import-oauth') {
            await importProviderOAuth(ctx, runtime, item);
          } else if (choice === 'proxy') {
            const detail = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}`);
            const values = await ctx.form('代理设置', [
              { name: 'proxy_enabled', label: '启用代理', type: 'boolean', value: detail.proxy_enabled === true },
              { name: 'proxy_mode', label: '代理模式', value: detail.proxy_mode || 'pool', options: [['pool', '代理池'], ['single', '单代理']] },
              { name: 'proxy_url', label: '单代理地址', value: detail.proxy_url || '' },
              { name: 'proxy_use_system', label: '允许系统代理', type: 'boolean', value: detail.proxy_use_system === true },
            ], { description: '代理池明细请在控制台供应商表单中维护；此处调整开关与单代理。' });
            if (!values) return;
            if (values.proxy_enabled && values.proxy_mode === 'single' && !String(values.proxy_url || '').trim()) { await ctx.show('缺少代理地址', '单代理模式需要填写代理地址。'); return; }
            if (!await ctx.confirm('保存代理设置', `${values.proxy_enabled ? '启用代理' : '停用代理'} · ${values.proxy_mode === 'single' ? `单代理 ${values.proxy_url || '未填写'}` : '代理池'}${values.proxy_use_system ? ' · 允许系统代理' : ''}`)) return;
            await runtime.client.post(`/api/admin/providers/${encodeURIComponent(item.id)}/proxy-pool`, { proxy_enabled: values.proxy_enabled, proxy_mode: values.proxy_mode, proxy_url: values.proxy_url, proxy_use_system: values.proxy_use_system });
            ctx.notify('代理设置已保存。'); await ctx.refresh();
          } else if (choice === 'sync') {
            await syncProviderModels(ctx, runtime, item);
          } else if (choice === 'cleanup') {
            if (!await ctx.confirm('清理失效模型', `${item.name || item.id}\n将先拉取上游模型列表，仅删除上游已不存在的本地模型；拉取失败时会取消。`)) return;
            const result = await runtime.client.post(`/api/admin/providers/${encodeURIComponent(item.id)}/cleanup-stale-models`, {});
            await ctx.show('清理完成', result.message || `已删除 ${result.deleted || 0} 个失效模型（上游 ${result.upstreamCount ?? '—'} 个）。`);
            await ctx.refresh();
          } else if (choice === 'refresh-key') {
            if (!await ctx.confirm('立即刷新密钥', `${item.name || item.id}\n将执行密钥刷新脚本并替换当前密钥。`)) return;
            const result = await runtime.client.post(`/api/admin/providers/${encodeURIComponent(item.id)}/refresh-key`, {});
            await ctx.show('密钥刷新完成', result.expiresAt ? `新密钥已生效，过期时间：${formatTime(result.expiresAt)}` : '密钥已刷新。');
            await ctx.refresh();
          } else if (choice === 'check-quota') {
            ctx.notify('正在查询额度…');
            const result = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}/check-quota`);
            const keys = arrayOrEmpty(result.keys);
            const lines = [
              result.aggregated && `汇总：${describeQuota(result.aggregated)}`,
              ...keys.slice(0, 10).map((entry, index) => `Key ${entry.index ?? index + 1}${entry.label ? `（${entry.label}）` : ''}：${entry.ok ? describeQuota(entry.quota) : `失败 · ${entry.error || '未知错误'}`}`),
              !result.aggregated && !keys.length && `结果：${describeQuota(result.quota)}`,
              result.keyCount != null && `共 ${result.keyCount} 个 Key`,
              result.history && result.history.recorded === false && '注意：额度历史写入失败。',
            ].filter(Boolean);
            await ctx.show('供应商额度', lines.join('\n') || '未返回额度数据。');
          } else if (choice === 'toggle-quota') {
            const enabled = item.quota_enabled !== true;
            if (!await ctx.confirm(enabled ? '启用额度查询' : '停用额度查询', `${item.name || item.id}\n${enabled ? '将按当前额度来源定期查询额度。' : '停用后不再自动查询额度。'}`)) return;
            await runtime.client.post(`/api/admin/providers/${encodeURIComponent(item.id)}/toggle-quota`, { enabled });
            ctx.notify(`额度查询已${enabled ? '启用' : '停用'}。`); await ctx.refresh();
          } else if (choice === 'delete') {
            if (!await ctx.confirm('删除供应商', `删除「${item.name || item.id}」将同时删除其全部模型（${item.model_count || 0} 个），并清理 Team 绑定与 Key 模型绑定。此操作不可撤销。`)) return;
            const result = await runtime.client.delete(`/api/admin/providers/${encodeURIComponent(item.id)}`);
            ctx.notify(`供应商已删除${result && result.deletedModels ? `，清理 ${result.deletedModels} 个模型` : ''}。`);
            await ctx.refresh();
          } else if (choice === 'tags') {
            const allTags = providerTags.length ? providerTags : (await runtime.client.get('/api/admin/provider-tags').then(value => Array.isArray(value) ? value : [], () => []));
            if (!allTags.length) { await ctx.show('暂无供应商标签', '请先在「供应商标签管理」页创建标签。'); return; }
            const provider = await runtime.client.get(`/api/admin/providers/${encodeURIComponent(item.id)}`);
            const current = new Set((arrayOrEmpty(provider.tags)).map(tag => String(tag.id)));
            for (;;) {
              const selected = await ctx.choose(`设置标签 · ${item.name || item.id}`, [
                ...allTags.map(tag => ({ label: `${current.has(String(tag.id)) ? '☑ ' : '☐ '}${tag.name}（#${tag.id}）`, value: String(tag.id) })),
                { label: `保存标签（已选 ${current.size} 个）`, value: '__save__' },
                { label: '取消', value: '__cancel__' },
              ], { description: '选择标签即切换勾选；保存时以完整列表替换现有标签。' });
              if (selected === null || selected === '__cancel__') return;
              if (selected === '__save__') {
                const next = [...current].map(Number);
                if (!await ctx.confirm('保存供应商标签', `${item.name || item.id}\n标签：${next.length ? next.map(id => allTags.find(tag => String(tag.id) === String(id))?.name || `#${id}`).join('、') : '无'}`)) continue;
                await runtime.client.put(`/api/admin/providers/${encodeURIComponent(item.id)}/tags`, { tagIds: next });
                ctx.notify('供应商标签已更新。'); await ctx.refresh(); return;
              }
              if (current.has(selected)) current.delete(selected); else current.add(selected);
            }
          } else if (choice === 'ping') {
            ctx.notify('正在检测连通性…');
            const result = await pingProvider(runtime.client, item.id);
            await ctx.show('连通性检测', result && result.ok
              ? `成功 · 响应时间 ${result.latency_ms !== null && result.latency_ms !== undefined ? `${result.latency_ms} 毫秒` : '未知'}${result.note ? `\n${result.note}` : ''}`
              : `失败：${result && result.error ? result.error : '未知错误'}`);
          } else if (choice === 'toggle') {
            const enabled = item.enabled === false;
            if (!await ctx.confirm(enabled ? '启用供应商' : '停用供应商', `${item.name || item.id}\n停用后相关模型可能不可用。`)) return;
            await toggleProvider(runtime.client, item.id, enabled);
            ctx.notify(`供应商已${enabled ? '启用' : '停用'}。`);
            await ctx.refresh();
          }
        },
      }));
      return {
        sections: [{
          title: '供应商',
          actionLayout: 'chips',
          description: `${data.scope === 'admin' ? '管理员视图，包含全局与用户供应商。' : '当前账号可见的供应商。'} · 第 ${page}/${totalPages} 页 · ${visibleItems.length}/${data.total} 项${query ? ` · 搜索 ${query}` : ''}`,
          cards: data.scope === 'admin' ? [
            kpiCard({ label: '总数', value: text(stats.total, data.total), detail: '全部供应商', borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '启用', value: text(stats.enabledCount), detail: '当前启用', borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '全局', value: text(stats.globalCount), detail: '管理员创建', borderFg: 'rose', valueFg: 'rose' }),
            kpiCard({ label: '用户', value: text(stats.userCount), detail: '用户创建', borderFg: 'amber', valueFg: 'amber' }),
          ] : [kpiCard({ label: '可见', value: data.total, detail: '当前账号', borderFg: 'sage', valueFg: 'sage' })],
          rows: rows.length ? rows : [{ label: '暂无供应商。' }],
        }],
        actions: [
          { label: '搜索供应商', run: async ctx => { runtime.providerSearch = String(await ctx.ask('供应商名称、ID 或地址', { defaultValue: runtime.providerSearch || '' }) || '').trim(); await ctx.refresh(); } },
          ...(data.scope === 'admin' ? [
            { label: '新建供应商', run: async ctx => {
              const values = await ctx.form('新建供应商', [
                { name: 'name', label: '名称' }, { name: 'base_url', label: 'Base URL' },
                { name: 'format', label: '接口格式', value: 'openai', options: PROVIDER_FORMAT_OPTIONS },
                { name: 'api_key', label: 'API Key（可空）', secret: true },
                { name: 'grp', label: '分组' }, { name: 'models_url', label: '模型列表地址' },
                { name: 'enabled', label: '启用', type: 'boolean', value: true },
                { name: 'quota_enabled', label: '启用额度查询', type: 'boolean', value: false },
                { name: 'notes', label: '备注' },
              ], { description: '创建后可立即拉取并同步上游模型。' });
              if (!values) return;
              if (!String(values.name || '').trim() || !String(values.base_url || '').trim()) { await ctx.show('供应商信息不完整', '名称和 Base URL 为必填项。'); return; }
              if (!await ctx.confirm('创建供应商', `${values.name}\n${values.base_url}\n${apiFormatLabel(values.format)} · ${values.enabled ? '启用' : '停用'}${values.quota_enabled ? ' · 启用额度查询' : ''}`)) return;
              const result = await runtime.client.post('/api/admin/providers', {
                name: String(values.name).trim(), base_url: String(values.base_url).trim(), format: values.format,
                enabled: values.enabled, grp: values.grp, models_url: values.models_url, notes: values.notes,
                quota_enabled: values.quota_enabled,
                ...(String(values.api_key || '').trim() ? { api_key: String(values.api_key).trim() } : {}),
              });
              ctx.notify('供应商已创建。');
              if (result && result.id && await ctx.confirm('同步上游模型', '是否立即拉取并同步该供应商的上游模型？')) await syncProviderModels(ctx, runtime, { id: result.id, name: values.name });
              else await ctx.refresh();
            } },
            { label: '快速解析添加', run: async ctx => {
              const textValue = await ctx.ask('粘贴供应商信息（名称、Base URL、API Key）');
              if (!String(textValue || '').trim()) return;
              if (!await ctx.confirm('快速解析添加', '服务端将解析粘贴内容并创建系统供应商。继续？')) return;
              const result = await runtime.client.post('/api/admin/providers/quick-add', { text: String(textValue).trim() });
              ctx.notify(`供应商已创建${result && result.name ? `：${result.name}` : ''}。`);
              await ctx.refresh();
            } },
            { label: '选择本页供应商', run: async ctx => {
              const ids = [...selectedProviders];
              for (const item of visibleItems) if (!ids.includes(String(item.id))) ids.push(String(item.id));
              runtime.providerSelectedIds = ids;
              runtime.providerSelectionNames = { ...providerSelectionNames, ...Object.fromEntries(visibleItems.map(item => [String(item.id), item.name || item.id])) };
              ctx.notify(`已选择本页 ${visibleItems.length} 个供应商。`);
              await ctx.refresh();
            } },
            ...(selectedProviders.size ? [{ label: `清空批量选择（${selectedProviders.size}）`, run: async ctx => { runtime.providerSelectedIds = []; runtime.providerSelectionNames = {}; ctx.notify('已清空供应商批量选择。'); await ctx.refresh(); } }] : []),
            { label: `批量同步模型${selectedProviders.size ? `（已选 ${selectedProviders.size}）` : ''}`, run: async ctx => {
              const scopeChoice = await ctx.choose('批量同步范围', [
                { label: `当前页（${visibleItems.length} 个）`, value: 'page' },
                ...(selectedProviders.size ? [{ label: `已选供应商（${selectedProviders.size} 个）`, value: 'selected' }] : []),
              ], { description: '将依次从上游拉取模型列表并同步到本地；同步期间请勿关闭 TUI。' });
              if (!scopeChoice) return;
              const providers = scopeChoice === 'selected'
                ? [...selectedProviders].map(id => ({ id, name: providerSelectionNames[id] || id }))
                : visibleItems.map(item => ({ id: item.id, name: item.name || item.id }));
              if (!providers.length) { await ctx.show('没有可同步的供应商', '当前范围为空。'); return; }
              const values = await ctx.form('批量同步选项', [
                { name: 'enableNew', label: '上游新增模型默认启用', type: 'boolean', value: true },
                { name: 'disableStale', label: '上游已下架的模型自动停用（默认保留）', type: 'boolean', value: false },
              ], { description: `将同步 ${providers.length} 个供应商。` });
              if (!values) return;
              if (!await ctx.confirm('批量同步上游模型', `${providers.length} 个供应商\n新增模型：${values.enableNew ? '默认启用' : '保持停用'}\n上游已下架：${values.disableStale ? '自动停用' : '保留现有状态'}`)) return;
              ctx.notify(`正在同步 ${providers.length} 个供应商…`);
              const result = await batchSyncProviders(runtime, providers, { enableNew: values.enableNew === true, disableStale: values.disableStale === true });
              const lines = [
                `成功 ${result.successes.length} 个 · 失败 ${result.failures.length} 个 · 新增模型 ${result.added} · 启用 ${result.enabled} · 停用 ${result.disabled}`,
                ...result.successes.slice(0, 12),
                ...(result.successes.length > 12 ? [`…另有 ${result.successes.length - 12} 个供应商同步成功`] : []),
                ...(result.failures.length ? ['失败：', ...result.failures.slice(0, 10), ...(result.failures.length > 10 ? [`…另有 ${result.failures.length - 10} 个失败`] : [])] : []),
              ];
              await ctx.show('批量同步完成', lines.join('\n'));
              runtime.providerSelectedIds = [];
              runtime.providerSelectionNames = {};
              runtime.providerPage = 1;
              await ctx.refresh();
            } },
            { label: '导入 OpenCode / Claude 配置', run: async ctx => {
              const values = await ctx.form('导入供应商配置', [
                { name: 'providerName', label: '供应商名称' },
                { name: 'providerId', label: '供应商 ID（可选，留空自动生成）' },
                { name: 'config', label: '粘贴配置 JSON（OpenCode auth.json 或 Claude Code settings.json）' },
              ], { description: '支持 Claude Code 的 { env: { ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN } } 与 OpenCode auth.json 的 { "供应商": { "key": "..." } } 格式。' });
              if (!values) return;
              const providerName = String(values.providerName || '').trim();
              if (!providerName) { await ctx.show('供应商名称无效', '供应商名称不能为空。'); return; }
              let config;
              try { config = JSON.parse(String(values.config || '').trim()); } catch (error) { await ctx.show('JSON 格式错误', error.message); return; }
              if (!config || typeof config !== 'object' || Array.isArray(config)) { await ctx.show('配置格式无效', '配置内容必须是 JSON 对象。'); return; }
              const isClaude = config.env && typeof config.env === 'object' && (config.env.ANTHROPIC_BASE_URL || config.env.ANTHROPIC_AUTH_TOKEN);
              const isOpenCode = Object.values(config).some(entry => entry && entry.key);
              if (!isClaude && !isOpenCode) { await ctx.show('未识别的配置格式', '未找到 Claude Code env 配置或 OpenCode 供应商 Key。'); return; }
              if (!await ctx.confirm('导入供应商配置', `${providerName}\n格式：${isClaude ? 'Claude Code 配置' : 'OpenCode auth.json'}\n${isClaude ? `Base URL：${config.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}` : `供应商数量：${Object.values(config).filter(entry => entry && entry.key).length}`}`)) return;
              const body = { providerName, config };
              if (String(values.providerId || '').trim()) body.providerId = String(values.providerId).trim();
              const result = await runtime.client.post('/api/admin/import-opencode', body);
              const imported = result.imported || {};
              await ctx.show('配置导入完成', `新增供应商：${imported.created || 0} 个 · 更新：${imported.updated || 0} 个 · 模型：${imported.models || 0} 个。`);
              await ctx.refresh();
            } },
            { label: '密钥刷新状态', run: async ctx => {
              const statuses = arrayOrEmpty(await runtime.client.get('/api/admin/providers/refresh-status'));
              await ctx.show('密钥刷新状态', statuses.length ? statuses.map(status => `${status.providerName || status.providerId}：${status.lastError ? `失败 · ${status.lastError}` : `过期 ${status.expiresAt ? formatTime(status.expiresAt) : '未知'}${status.isExpired ? '（已过期）' : ''}`} · 每 ${status.refreshInterval || 3600} 秒`).join('\n') : '暂无脚本模式的启用供应商。');
            } },
            { label: '清理全部失效模型', run: async ctx => {
              if (!await ctx.confirm('清理全部失效模型', '将逐个拉取所有供应商的上游模型列表，删除上游已不存在的本地模型；拉取失败的供应商会被跳过。')) return;
              ctx.notify('正在清理失效模型…');
              const result = await runtime.client.post('/api/admin/providers/cleanup-stale-models', {});
              const skipped = arrayOrEmpty(result.details).filter(detail => detail.ok === false);
              await ctx.show('清理完成', `供应商 ${result.providerCount || 0} 个 · 成功 ${result.successProviders || 0} · 跳过 ${result.skippedProviders || 0} · 删除模型 ${result.deleted || 0} 个${skipped.length ? `\n跳过：${skipped.slice(0, 5).map(detail => detail.provider_name || detail.provider_id).join('、')}` : ''}`);
              await ctx.refresh();
            } },
            { label: '供应商标签管理', run: async ctx => ctx.navigate('provider-tags') },
            { label: '导出供应商 CSV', run: async ctx => {
              const all = []; let exportPage = 1;
              while (true) {
                const data = await runtime.client.get('/api/admin/providers', { query: { page: exportPage, limit: 200, q: search, status: enabledFilter, scope, key_mode: keyMode, tag_id: runtime.providerTagId || '' } });
                const pageItems = Array.isArray(data) ? data : arrayOrEmpty(data && data.items);
                all.push(...pageItems);
                const total = Number(data && data.total != null ? data.total : all.length);
                if (pageItems.length < 200 || all.length >= total) break;
                exportPage++;
              }
              if (!all.length) { await ctx.show('暂无供应商数据', '当前筛选没有可导出的供应商。'); return; }
              const headers = ['名称', 'Base URL', '格式', '密钥模式', '备注', '分组', '模型同步地址', '额度查询', '代理', '状态', '创建者', '创建时间'];
              const rows = all.map(provider => {
                const scriptKey = (provider.key_mode || 'fixed') === 'script';
                const keyCount = Number(provider.api_key_count || 0);
                const keyDisplay = scriptKey ? '脚本刷新' : keyCount > 1 ? `已配置 ${keyCount} 个${provider.api_key_select_mode === 'weight' ? ' · 权重' : ' · 顺序'}` : (provider.has_api_key || keyCount > 0 ? '已配置' : '未配置');
                const proxy = !provider.proxy_enabled ? '关闭' : (provider.proxy_mode || 'pool') === 'single' ? (provider.proxy_use_system ? '系统代理' : provider.proxy_url ? '单代理' : '未配置') : '代理池';
                return [provider.name || '', provider.base_url || '', provider.format || 'openai', keyDisplay, provider.notes || '', provider.grp || '', provider.models_url || '', provider.quota_enabled ? '启用' : '关闭', proxy, provider.enabled ? '启用' : '禁用', provider.username || (provider.created_by ? '用户' : '系统'), provider.created_at ? formatTime(provider.created_at) : ''];
              });
              const csv = [headers, ...rows].map(row => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
              const destination = String(await ctx.ask('CSV 文件保存路径', { defaultValue: path.join(process.cwd(), `providers-${new Date().toISOString().slice(0, 10)}.csv`) }) || '').trim();
              if (!destination) return;
              if (!path.isAbsolute(destination)) { await ctx.show('导出失败', '请填写绝对路径。'); return; }
              const absolutePath = path.resolve(destination);
              if (await fs.access(absolutePath).then(() => true).catch(() => false)) {
                if (!await ctx.confirm('覆盖已有文件', `${absolutePath} 已存在，是否覆盖？`)) return;
              }
              await fs.writeFile(absolutePath, `﻿${csv}`, { encoding: 'utf8', flag: 'w', mode: 0o600 });
              await fs.chmod(absolutePath, 0o600);
              ctx.notify(`已导出 ${all.length} 个供应商：${absolutePath}`);
            } },
            ...[['', '全部供应商'], ['global', '全局供应商'], ['user', '用户供应商']].map(([value, label]) => ({ label, run: async ctx => { runtime.providerScope = value; await ctx.refresh(); } })),
            ...[['', '全部状态'], ['enabled', '仅启用'], ['disabled', '仅停用']].map(([value, label]) => ({ label, run: async ctx => { runtime.providerEnabled = value; await ctx.refresh(); } })),
            ...[['', '全部密钥模式'], ['fixed', '固定密钥'], ['script', '脚本密钥']].map(([value, label]) => ({ label, run: async ctx => { runtime.providerKeyMode = value; await ctx.refresh(); } })),
            ...(Array.isArray(providerTags) ? providerTags.map(tag => ({ label: `${String(tag.id) === String(runtime.providerTagId) ? '● ' : '○ '}标签：${tag.name}`, run: async ctx => { runtime.providerTagId = String(tag.id) === String(runtime.providerTagId) ? '' : String(tag.id); runtime.providerPage = 1; await ctx.refresh(); } })) : []),
            { label: '上一页', disabled: page <= 1, run: async ctx => { runtime.providerPage = Math.max(1, page - 1); await ctx.refresh(); } },
            { label: '下一页', disabled: page >= totalPages, run: async ctx => { runtime.providerPage = Math.min(totalPages, page + 1); await ctx.refresh(); } },
          ] : []),
          { label: '清除筛选', run: async ctx => { runtime.providerSearch = ''; runtime.providerScope = ''; runtime.providerEnabled = ''; runtime.providerKeyMode = ''; runtime.providerTagId = ''; runtime.providerPage = 1; await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ],
      };
    },
  };
}

function personalModelDetail(model) {
  const item = model || {};
  const price = value => `${value == null ? '—' : value} 人民币/千Token`;
  return [
    `显示名称：${item.alias || item.name || '未命名'}`, `上游模型ID：${item.upstream_model_id || item.name || item.id || '—'}`,
    `所属供应商：${item.provider_name || item.provider || '未知'}`, `模型系列：${item.series || '无'}`,
    `状态：${item.enabled === false ? '已停用' : '已启用'}`, `计费倍率：${modelMultiplierValue(item.model_multiplier)}`,
    `回复内容倍率：×${Number(item.completion_multiplier || 1).toFixed(2)}`,
    `输入价格：${price(item.input_price_per_1k_tokens)}`, `输出价格：${price(item.output_price_per_1k_tokens)}`,
    `缓存输出价格：${price(item.cached_output_price_per_1k_tokens)}`,
    `参考输入价格：${price(item.reference_input_price_per_1k_tokens)}`, `参考输出价格：${price(item.reference_output_price_per_1k_tokens)}`,
    `每分钟最大请求数：${item.rate_limit_rpm || 0}`, `每分钟最大 Token 数：${item.rate_limit_tpm || 0}`,
    item.thinking_model_id && `思考模式模型：${item.thinking_model_id}`, item.non_thinking_model_id && `普通模式模型：${item.non_thinking_model_id}`,
    item.description && `模型说明：${item.description}`,
  ].filter(Boolean).join('\n');
}

function myUpstreamPage(runtime) {
  const updateLabels = { enabled: '启用状态', input_price_per_1k_tokens: '输入价格（人民币/1,000 Token）', output_price_per_1k_tokens: '输出价格（人民币/1,000 Token）', cached_output_price_per_1k_tokens: '缓存输出价格（人民币/1,000 Token）', series: '模型系列', description: '模型说明', alias: '显示名称/别名' };
  const modelMultiplierValue = value => {
    const raw = value === null || value === undefined || value === '' ? 1 : Number(value);
    const number = Number.isFinite(raw) && raw >= 0 ? raw : 1;
    return number === 0 ? '无限制' : `×${number.toFixed(2)}`;
  };
  const modelMultiplierLabel = value => `计费倍率 ${modelMultiplierValue(value)}`;
  const describeUpdates = updates => Object.entries(updates).map(([name, value]) => `${updateLabels[name] || name}：${name === 'enabled' ? (value ? '启用' : '停用') : value}`).join('\n');
  return {
    id: 'my-upstream', label: '我的上游', description: '管理自有供应商及其模型。',
    tabs: [{ id: 'providers', label: '供应商' }, { id: 'models', label: '模型' }],
    onTabChange() { runtime.myUpstreamProviderSearch = ''; runtime.myUpstreamModelSearch = ''; runtime.myUpstreamSelectedModels = []; },
    async load() {
      const [providersResult, modelsResult] = await Promise.allSettled([
        runtime.client.get('/api/user/my-providers'), runtime.client.get('/api/user/my-team-models'),
      ]);
      const providers = providersResult.status === 'fulfilled' ? (Array.isArray(providersResult.value) ? providersResult.value : []) : [];
      const models = modelsResult.status === 'fulfilled' ? (Array.isArray(modelsResult.value) ? modelsResult.value : []) : [];
      const providerQuery = String(runtime.myUpstreamProviderSearch || '').toLowerCase();
      const modelQuery = String(runtime.myUpstreamModelSearch || '').toLowerCase();
      const providerStatus = runtime.myUpstreamProviderStatus || 'all';
      const visibleProviders = providers.filter(item => (!providerQuery || [item.name, item.id, item.base_url, item.format].some(value => String(value || '').toLowerCase().includes(providerQuery))) && (providerStatus === 'all' || (providerStatus === 'enabled') === (item.enabled !== false)));
      const visibleModels = models.filter(item => !modelQuery || [item.alias, item.name, item.id, item.upstream_model_id, item.provider_name, item.series].some(value => String(value || '').toLowerCase().includes(modelQuery)));
      const selectModels = async ctx => {
        const available = new Map(visibleModels.map(item => [String(item.id), item]));
        const selected = new Set((runtime.myUpstreamSelectedModels || []).filter(id => available.has(String(id))).map(String));
        let search = '';
        while (true) {
          const matching = search ? visibleModels.filter(item => [item.alias, item.name, item.id, item.upstream_model_id, item.provider_name, item.series].some(value => String(value || '').toLowerCase().includes(search))) : visibleModels;
          const options = [
            ...matching.map(item => ({ label: `${selected.has(String(item.id)) ? '☑' : '☐'} ${item.alias || item.name || item.id} · ${item.provider_name || item.provider || '未知供应商'}`, value: String(item.id) })),
            { label: search ? `🔍 搜索：${search}（修改）` : '🔍 搜索模型', value: '__search__' },
            { label: `全选当前筛选的 ${matching.length} 个模型`, value: '__all__' }, { label: '清空选择', value: '__clear__' }, { label: `完成选择（${selected.size} 个）`, value: '__done__' },
          ];
          const value = await ctx.choose('选择我的模型', options, { description: '重复选择模型可取消勾选；按“完成选择”继续批量操作。' });
          if (value === null) return [];
          if (value === '__done__') break;
          if (value === '__search__') { const text = await ctx.ask('搜索模型名称、ID、供应商或系列', { defaultValue: search }); if (text !== null) search = String(text).trim().toLowerCase(); continue; }
          if (value === '__all__') { matching.forEach(item => selected.add(String(item.id))); continue; }
          if (value === '__clear__') { selected.clear(); continue; }
          if (selected.has(value)) selected.delete(value); else selected.add(value);
        }
        runtime.myUpstreamSelectedModels = [...selected];
        return [...selected];
      };
      const manageProviderEndpoints = async (ctx, provider) => {
        let endpoints = (Array.isArray(provider.endpoints) ? provider.endpoints : []).map(endpoint => ({ url: String(endpoint.url || '').trim(), format: String(endpoint.format || 'openai'), label: String(endpoint.label || ''), enabled: endpoint.enabled !== false }));
        while (true) {
          const options = [
            ...endpoints.flatMap((endpoint, index) => [
              { label: `${endpoint.enabled ? '已启用' : '已停用'} · ${endpoint.label || `附加接口 ${index + 1}`} · ${endpoint.url} · ${apiFormatLabel(endpoint.format)}`, value: `edit:${index}` },
              { label: `${endpoint.enabled ? '停用' : '启用'} ${endpoint.label || `附加接口 ${index + 1}`}`, value: `toggle:${index}` },
              { label: `删除 ${endpoint.label || `附加接口 ${index + 1}`}`, value: `delete:${index}` },
            ]),
            { label: '新增附加接口', value: 'add' }, ...(endpoints.length ? [{ label: '删除所有附加接口', value: 'clear' }] : []), { label: '完成修改并继续保存', value: 'done' },
          ];
          const action = await ctx.choose(`备用接口 · ${provider.name}`, options, { description: '主接口地址和当前 API Key 不变；备用接口会在请求失败时按顺序尝试。最多可添加 16 个接口。' });
          if (action === null) return;
          if (action === 'done') break;
          if (action === 'clear') { if (await ctx.confirm('删除全部备用接口', `移除 ${endpoints.length} 个备用接口？主接口 Base URL 保留。`)) endpoints = []; continue; }
          if (action.startsWith('toggle:')) {
            const index = Number(action.slice(7));
            if (endpoints[index]) endpoints[index] = { ...endpoints[index], enabled: endpoints[index].enabled === false };
            continue;
          }
          if (action.startsWith('delete:')) {
            const index = Number(action.slice(7));
            const endpoint = endpoints[index];
            if (endpoint && await ctx.confirm('删除备用接口', `确定删除「${endpoint.label || endpoint.url}」？主接口不变。`)) endpoints.splice(index, 1);
            continue;
          }
          const editing = action.startsWith('edit:');
          if (!editing && endpoints.length >= 16) { await ctx.show('已达到接口数量上限', '每个供应商最多可配置 16 个附加接口。'); continue; }
          const index = editing ? Number(action.slice(5)) : -1;
          const current = index >= 0 ? endpoints[index] : { url: '', format: provider.format || 'openai', label: '', enabled: true };
          const values = await ctx.form(editing ? `编辑备用接口 ${current.label || index + 1}` : '新增备用接口', [
            { name: 'url', label: '接口地址（http://或https://）', value: current.url },
            { name: 'format', label: 'API 格式', value: current.format, options: API_FORMATS },
            { name: 'label', label: '接口名称（可空）', value: current.label },
            { name: 'enabled', label: '启用此接口', type: 'boolean', value: current.enabled },
          ]);
          if (!values) continue;
          const url = String(values.url || '').trim().replace(/\/+$/, '');
          if (!/^https?:\/\//i.test(url) || url.length > 500 || /[\x00-\x1f\x7f]/.test(url)) { await ctx.show('接口地址无效', '请输入不超过 500 字的 HTTP 或 HTTPS 地址。'); continue; }
          const format = String(values.format || '').trim().toLowerCase();
          if (!API_FORMATS.some(option => option.value === format)) { await ctx.show('接口格式无效', '请选择 OpenAI 兼容、Anthropic Messages、OpenAI Responses 或 Gemini 格式。'); continue; }
          const duplicateKey = `${url.toLowerCase()}\0${format}`;
          const duplicate = (url.toLowerCase() === String(provider.base_url || '').trim().replace(/\/+$/, '').toLowerCase() && format === String(provider.format || 'openai').toLowerCase()) || endpoints.some((endpoint, endpointIndex) => endpointIndex !== index && `${endpoint.url.toLowerCase().replace(/\/+$/, '')}\0${String(endpoint.format).toLowerCase()}` === duplicateKey);
          if (duplicate) { await ctx.show('接口已重复', '附加接口不得与主接口或其他附加接口使用相同地址和格式。'); continue; }
          const next = { url, format, label: String(values.label || '').trim().slice(0, 50), enabled: values.enabled !== false };
          if (editing) endpoints[index] = next; else endpoints.push(next);
        }
        if (!await ctx.confirm('保存备用接口配置', `${provider.name}\n主接口不变：${provider.base_url || '未设置'}\n${endpoints.length ? endpoints.map((endpoint, index) => `${index + 1}. ${endpoint.label || '未命名接口'} · ${endpoint.url} · ${apiFormatLabel(endpoint.format)} · ${endpoint.enabled ? '启用' : '停用'}`).join('\n') : '不使用备用接口'}\n该列表会完整替换当前备用接口。`)) return;
        await runtime.client.put(`/api/user/providers/${encodeURIComponent(provider.id)}`, { endpoints });
        ctx.notify('备用接口配置已保存。'); await ctx.refresh();
      };
      const manageProviderModels = async (ctx, provider) => {
        const modelItems = await runtime.client.get(`/api/user/providers/${encodeURIComponent(provider.id)}/models`);
        const selected = new Set();
        let search = '';
        while (true) {
          const matching = search ? modelItems.filter(model => [model.alias, model.name, model.id, model.series].some(value => String(value || '').toLowerCase().includes(search))) : modelItems;
          const options = [
            ...matching.map(model => ({ label: `${selected.has(String(model.id)) ? '☑' : '☐'} ${model.alias || model.name || model.id} · ${model.series || '无系列'} · ${model.enabled === false ? '已停用' : '已启用'}`, value: String(model.id) })),
            { label: search ? `🔍 搜索：${search}（修改）` : '🔍 搜索模型', value: '__search__' },
            { label: `全选 ${matching.length} 个模型`, value: '__all__' }, { label: '清空选择', value: '__clear__' }, { label: `完成选择（${selected.size} 个）`, value: '__done__' },
          ];
          const value = await ctx.choose(`管理模型 · ${provider.name}`, options, { description: `${modelItems.length} 个供应商模型；支持搜索、批量启停、调价和删除。` });
          if (value === null) return;
          if (value === '__done__') break;
          if (value === '__search__') { const text = await ctx.ask('搜索模型名称、别名或系列', { defaultValue: search }); if (text !== null) search = String(text).trim().toLowerCase(); continue; }
          if (value === '__all__') { matching.forEach(model => selected.add(String(model.id))); continue; }
          if (value === '__clear__') { selected.clear(); continue; }
          if (selected.has(value)) selected.delete(value); else selected.add(value);
        }
        const modelIds = [...selected];
        if (!modelIds.length) return;
        const action = await ctx.choose('批量管理供应商模型', [{ label: '批量启用', value: 'enable' }, { label: '批量停用', value: 'disable' }, { label: '批量更新字段/价格', value: 'edit' }, { label: '批量删除', value: 'delete' }], { description: `${provider.name} · 已选择 ${modelIds.length} 个模型` });
        if (!action) return;
        if (action === 'delete') {
          if (!await ctx.confirm('删除供应商模型', `删除 ${modelIds.length} 个模型？关联团队和 API Key 模型授权也会被清除，且不可恢复。`)) return;
          const result = await runtime.client.post(`/api/user/providers/${encodeURIComponent(provider.id)}/models/batch-delete`, { modelIds });
          ctx.notify(`已删除 ${result.deleted || 0} 个供应商模型。`); await ctx.refresh(); return;
        }
        const updates = {};
        if (action === 'enable' || action === 'disable') updates.enabled = action === 'enable';
        else {
          const fieldOptions = [
            { label: '启用状态', value: 'enabled' }, { label: '输入价格（人民币/1,000 Token）', value: 'input_price_per_1k_tokens' }, { label: '输出价格（人民币/1,000 Token）', value: 'output_price_per_1k_tokens' },
            { label: '缓存输出价格（人民币/1,000 Token）', value: 'cached_output_price_per_1k_tokens' }, { label: '系列', value: 'series' }, { label: '说明', value: 'description' }, { label: '显示名称/别名', value: 'alias' }, { label: '完成字段选择', value: '__done__' },
          ];
          while (true) {
            const field = await ctx.choose('选择供应商模型更新字段', fieldOptions, { description: '可添加多个字段；未选择字段保持不变。' });
            if (!field || field === '__done__') break;
            if (field === 'enabled') { const value = await ctx.choose('设置模型状态', [{ label: '启用', value: true }, { label: '停用', value: false }]); if (value !== null) updates.enabled = value; continue; }
            const labels = { input_price_per_1k_tokens: '输入价格（人民币/1,000 Token）', output_price_per_1k_tokens: '输出价格（人民币/1,000 Token）', cached_output_price_per_1k_tokens: '缓存输出价格（人民币/1,000 Token）', series: '系列名称', description: '模型说明', alias: '显示名称/别名' };
            const value = await ctx.ask(labels[field], { description: field.endsWith('_price_per_1k_tokens') ? '请输入大于或等于 0 的数字。' : '留空会清除此字段。' });
            if (value === null) continue;
            if (field.endsWith('_price_per_1k_tokens')) { if (!String(value).trim() || !Number.isFinite(Number(value)) || Number(value) < 0) { await ctx.show('价格无效', '请输入大于或等于 0 的数字。'); continue; } updates[field] = Number(value); }
            else updates[field] = String(value);
          }
          if (!Object.keys(updates).length) return;
        }
        if (!await ctx.confirm('更新供应商模型', `${provider.name}\n${modelIds.length} 个模型\n${describeUpdates(updates)}\n价格变更会影响计费。`)) return;
        const result = await runtime.client.post(`/api/user/providers/${encodeURIComponent(provider.id)}/models/batch-update`, { modelIds, updates });
        ctx.notify(`已更新 ${result.updated || 0} 个供应商模型。`); await ctx.refresh();
      };
      const addPersonalModel = async ctx => {
        const [providersResult, modelsResult] = await Promise.allSettled([
          runtime.client.get('/api/user/providers'), runtime.client.get('/api/user/models'),
        ]);
        const providers = providersResult.status === 'fulfilled' ? (Array.isArray(providersResult.value) ? providersResult.value : []) : [];
        const models = modelsResult.status === 'fulfilled' ? (Array.isArray(modelsResult.value) ? modelsResult.value : []) : [];
        if (!providers.length) { await ctx.show('无法添加模型', '当前账号没有可用的自有供应商。请先在“供应商”页签添加供应商。'); return; }
        const modelOptions = [{ label: '不指定（使用此模型本身）', value: '' }, ...models.map(model => ({ label: `${model.alias || model.name || model.id} · ${model.provider_name || model.provider}`, value: String(model.id) }))];
        const values = await ctx.form('添加个人模型', [
          { name: 'upstream_model_id', label: '上游模型 ID（必填）', value: '' }, { name: 'alias', label: '模型显示名称（可空）', value: '' },
          { name: 'provider', label: '所属供应商', value: providers[0].id, options: providers.map(provider => ({ label: provider.name, value: String(provider.id) })) },
          { name: 'series', label: '模型系列（可空）', value: '' }, { name: 'enabled', label: '启用此模型', type: 'boolean', value: true },
          { name: 'input_price_per_1k_tokens', label: '输入价格（人民币/千 Token）', value: '0.01' },
          { name: 'output_price_per_1k_tokens', label: '输出价格（人民币/千 Token）', value: '0.01' },
          { name: 'cached_output_price_per_1k_tokens', label: '缓存输出价格（人民币/千 Token）', value: '0' },
          { name: 'reference_input_price_per_1k_tokens', label: '参考输入价格（人民币/千 Token）', value: '0' },
          { name: 'reference_output_price_per_1k_tokens', label: '参考输出价格（人民币/千 Token）', value: '0' },
          { name: 'description', label: '模型说明（可空）', value: '' },
          { name: 'thinking_model_id', label: '思考模式模型（可选）', value: '', options: modelOptions },
          { name: 'non_thinking_model_id', label: '普通模式模型（可选）', value: '', options: modelOptions },
          { name: 'rate_limit_rpm', label: '每分钟最大请求数（不限制填 0）', value: '0' },
          { name: 'rate_limit_tpm', label: '每分钟最大 Token 数（不限制填 0）', value: '0' },
        ]);
        if (!values) return;
        if (!String(values.upstream_model_id || '').trim()) { await ctx.show('缺少上游模型 ID', '请填写供应商提供的模型 ID。'); return; }
        const numberFields = ['input_price_per_1k_tokens', 'output_price_per_1k_tokens', 'cached_output_price_per_1k_tokens', 'reference_input_price_per_1k_tokens', 'reference_output_price_per_1k_tokens', 'rate_limit_rpm', 'rate_limit_tpm'];
        const body = { ...values };
        for (const key of numberFields) {
          const value = Number(values[key]);
          if (!Number.isFinite(value) || value < 0) { await ctx.show('数字格式无效', '价格和速率上限必须为大于或等于 0 的数字。'); return; }
          body[key] = value;
        }
        body.provider = String(values.provider || '');
        const provider = providers.find(item => String(item.id) === body.provider);
        if (!provider) { await ctx.show('供应商无效', '请选择当前账号可用的自有供应商。'); return; }
        body.upstream_model_id = String(values.upstream_model_id).trim();
        const priceSummary = `${body.input_price_per_1k_tokens} 输入 / ${body.output_price_per_1k_tokens} 输出 · 网页表单单位为人民币/千 Token`;
        if (!await ctx.confirm('确认添加模型', `名称：${values.alias || body.upstream_model_id}\n供应商：${provider.name}\n上游模型 ID：${body.upstream_model_id}\n状态：${body.enabled ? '启用' : '停用'}\n价格：${priceSummary}\n创建后模型会加入个人团队，可供你的 Key 选择。`)) return;
        const result = await runtime.client.post('/api/user/models', body);
        ctx.notify(`模型已添加${result.model_id ? `：${result.model_id}` : ''}。`); await ctx.refresh();
      };
      const batchAction = async ctx => {
        const modelIds = await selectModels(ctx);
        if (!modelIds.length) return;
        const action = await ctx.choose('批量管理个人模型', [{ label: '全部启用', value: 'enable' }, { label: '全部停用', value: 'disable' }, { label: '批量编辑字段', value: 'edit' }, { label: '批量删除', value: 'delete' }], { description: `已选择 ${modelIds.length} 个模型` });
        if (!action) return;
        if (action === 'enable' || action === 'disable') {
          const enabled = action === 'enable';
          if (!await ctx.confirm(enabled ? '批量启用模型' : '批量停用模型', `将${enabled ? '启用' : '停用'} ${modelIds.length} 个我的模型。`)) return;
          const result = await runtime.client.post('/api/user/my-team-models/batch-update', { modelIds, updates: { enabled } });
          ctx.notify(`已更新 ${result.updated || 0} 个模型。`); await ctx.refresh(); return;
        }
        if (action === 'delete') {
          if (!await ctx.confirm('批量删除个人模型', `删除 ${modelIds.length} 个模型？关联团队和 API Key 模型授权也会清除，且不可恢复。`)) return;
          const result = await runtime.client.post('/api/user/my-team-models/batch-delete', { modelIds });
          ctx.notify(`已删除 ${result.deleted || 0} 个模型。`); await ctx.refresh(); return;
        }
        const fieldOptions = [
          { label: '设置启用状态', value: 'enabled' }, { label: '设置系列', value: 'series' }, { label: '设置说明', value: 'description' },
          { label: '设置显示名称/别名', value: 'alias' }, { label: '设置输入价格（人民币/千Token）', value: 'input_price_per_1k_tokens' }, { label: '设置输出价格（人民币/千Token）', value: 'output_price_per_1k_tokens' },
          { label: '完成字段选择', value: '__done__' },
        ];
        const updates = {};
        while (true) {
          const field = await ctx.choose('选择要批量修改的字段', fieldOptions, { description: '可连续选择多个字段；未选择的字段保持不变。' });
          if (!field || field === '__done__') break;
          if (field === 'enabled') {
            const enabled = await ctx.choose('模型启用状态', [{ label: '启用', value: true }, { label: '停用', value: false }]);
            if (enabled !== null) updates.enabled = enabled;
          } else {
            const labels = { series: '系列名称', description: '模型说明', alias: '显示名称/别名', input_price_per_1k_tokens: '输入价格（人民币/1,000 Token）', output_price_per_1k_tokens: '输出价格（人民币/1,000 Token）' };
            const value = await ctx.ask(labels[field], { description: '留空将清空此字段（价格除外）。' });
            if (value === null) continue;
            if (field.endsWith('_price_per_1k_tokens')) {
              if (!String(value).trim() || !Number.isFinite(Number(value)) || Number(value) < 0) { await ctx.show('价格无效', '请输入大于或等于 0 的数字。'); continue; }
              updates[field] = Number(value);
            } else updates[field] = String(value);
          }
        }
        if (!Object.keys(updates).length) return;
        if (!await ctx.confirm('批量更新个人模型', `更新 ${modelIds.length} 个模型：\n${describeUpdates(updates)}\n价格修改会影响计费。`)) return;
        const result = await runtime.client.post('/api/user/my-team-models/batch-update', { modelIds, updates });
        ctx.notify(`已更新 ${result.updated || 0} 个模型。`); await ctx.refresh();
      };
      return {
        sections: [
          { title: '供应商', tab: 'providers', toolbar: true, actionLayout: 'chips', toolbarLabel: '搜索、筛选与操作', tableMinWidth: 74, columns: [
            { key: 'name', label: '名称', ratio: 0.16 }, { key: 'base_url', label: 'Base URL', ratio: 0.24 }, { key: 'format', label: '格式', ratio: 0.12 },
            { key: 'status', label: '状态', ratio: 0.1 }, { key: 'ping', label: '延迟', ratio: 0.1 }, { key: 'model_count', label: '模型数', ratio: 0.1 }, { key: 'actions', label: '操作', ratio: 0.18 },
          ], description: `${visibleProviders.length}/${providers.length} 个供应商 · 状态：${providerStatus === 'all' ? '全部' : providerStatus === 'enabled' ? '已启用' : '已禁用'}${providerQuery ? ` · 搜索 ${providerQuery}` : ''}`, cardColumns: 4, fixedCardColumns: true, cards: [
            kpiCard({ label: '我的供应商', value: `${providers.length} 个`, borderFg: 'rose', valueFg: 'rose' }),
            kpiCard({ label: '已启用', value: `${providers.filter(item => item.enabled !== false).length} 个`, borderFg: 'sage', valueFg: 'sage' }),
            kpiCard({ label: '已配置模型', value: `${providers.reduce((sum, item) => sum + Number(item.model_count || 0), 0)} 个`, borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '连通性已测', value: `${providers.filter(item => Object.hasOwn(runtime.myUpstreamPing || {}, String(item.id))).length}/${providers.length}`, borderFg: 'amber', valueFg: 'amber' }),
          ], rows: visibleProviders.length ? visibleProviders.map(item => ({ label: item.name || item.id, cells: { name: item.name || item.id, base_url: item.base_url || '—', format: ({ openai: 'OpenAI 兼容', anthropic: 'Anthropic', responses: 'Responses', gemini: 'Gemini' })[item.format] || item.format || '未指定', status: item.enabled === false ? '已禁用' : '已启用', ping: runtime.myUpstreamPing?.[String(item.id)]?.ok ? `${runtime.myUpstreamPing[String(item.id)].latency_ms ?? '—'} 毫秒` : '未检测', model_count: `${item.model_count || 0} 个`, actions: 'Enter 管理' }, detail: display(item.id, item.notes), run: async ctx => { const choice = await ctx.choose(`供应商 · ${item.name || item.id}`, [{ label: '查看详情', value: 'detail' }, { label: '管理供应商模型', value: 'models' }, { label: '管理附加接口', value: 'endpoints' }, { label: '编辑供应商', value: 'edit' }, { label: '同步模型', value: 'sync' }, { label: '检测连通性', value: 'ping' }, { label: '删除供应商', value: 'delete' }], { description: item.base_url || '' }); if (choice === 'detail') await ctx.show(`供应商 · ${item.name || item.id}`, providerDetail(item)); if (choice === 'models') await manageProviderModels(ctx, item); if (choice === 'endpoints') await manageProviderEndpoints(ctx, item); if (choice === 'edit') { const values = await ctx.form('编辑我的上游供应商', [
            { name: 'name', label: '供应商名称', value: item.name || '' }, { name: 'base_url', label: 'Base URL', value: item.base_url || '' },
            { name: 'format', label: 'API 格式', value: item.format || 'openai', options: API_FORMATS },
            { name: 'notes', label: '备注', value: item.notes || '' }, { name: 'enabled', label: '启用', type: 'boolean', value: item.enabled !== false },
            { name: 'models_url', label: '模型列表 URL（可空）', value: item.models_url || '' }, { name: 'test_user_agent', label: '测试 User-Agent（可空）', value: item.test_user_agent || '' },
            { name: 'forward_headers', label: '转发请求头', type: 'boolean', value: item.forward_headers !== false }, { name: 'api_key', label: 'API Key（留空保持现有）', secret: true },
          ]); if (!values) return; if (!String(values.name || '').trim() || !String(values.base_url || '').trim()) { await ctx.show('供应商信息不完整', '供应商名称和 Base URL 为必填项。'); return; } if (!await ctx.confirm('保存上游供应商', `${values.name}\n${values.base_url}\n${values.enabled ? '启用' : '停用'} · ${apiFormatLabel(values.format)}\nAPI Key 留空表示保留现有密钥。`)) return; const body = { name: values.name, base_url: values.base_url, format: values.format, notes: values.notes, enabled: values.enabled, models_url: values.models_url, test_user_agent: values.test_user_agent, forward_headers: values.forward_headers, ...(values.api_key ? { api_key: values.api_key } : {}) }; await runtime.client.put(`/api/user/providers/${encodeURIComponent(item.id)}`, body); ctx.notify('供应商已更新。'); await ctx.refresh(); } if (choice === 'sync') { if (!await ctx.confirm('同步供应商模型', `${item.name || item.id}\n从上游获取模型并导入你的团队（最多 100 个新模型）。`)) return; const result = await runtime.client.post(`/api/user/providers/${encodeURIComponent(item.id)}/refresh-models`, {}); await ctx.show('模型同步完成', `新导入 ${result.added || 0} 个模型；上游返回 ${result.total || 0} 个模型。`); await ctx.refresh(); } if (choice === 'delete') { if (!await ctx.confirm('删除我的上游供应商', `删除「${item.name || item.id}」及其全部 ${item.model_count || 0} 个模型？此操作不可撤销。`)) return; await runtime.client.delete(`/api/user/providers/${encodeURIComponent(item.id)}`); ctx.notify('供应商及关联模型已删除。'); await ctx.refresh(); } if (choice === 'ping') { const result = await pingProvider(runtime.client, item.id); runtime.myUpstreamPing = { ...(runtime.myUpstreamPing || {}), [String(item.id)]: result }; await ctx.show('连通性检测', result?.ok ? `连接成功 · 响应时间 ${result.latency_ms ?? '—'} 毫秒${result.note ? `\n${result.note}` : ''}` : `连接失败 · ${result?.error || '未知错误'}`); } } })) : [{ label: providersResult.status === 'rejected' ? providersResult.reason.message : '暂无我的上游供应商。' }] },
          { title: '我的模型', tab: 'models', toolbar: true, actionLayout: 'chips', tableMinWidth: 120, columns: [
            { key: 'name', label: '模型名称', ratio: 0.17 }, { key: 'upstream_id', label: '上游模型 ID', ratio: 0.16 }, { key: 'provider', label: '供应商', ratio: 0.13 },
            { key: 'series', label: '系列', ratio: 0.08 }, { key: 'multiplier', label: '倍率', ratio: 0.08 }, { key: 'status', label: '状态', ratio: 0.08 }, { key: 'description', label: '说明', ratio: 0.15 }, { key: 'actions', label: '操作', ratio: 0.15 },
          ], description: `${visibleModels.length}/${models.length} 个模型${modelQuery ? ` · 搜索 ${modelQuery}` : ''}`, rows: visibleModels.length ? visibleModels.map(item => ({
            label: item.alias || item.name || item.id,
            cells: { name: item.alias || item.name || item.id, upstream_id: item.upstream_model_id || item.name || item.id, provider: item.provider_name || item.provider || '—', series: item.series || '—', multiplier: modelMultiplierValue(item.model_multiplier), status: item.enabled === false ? '已停用' : '已启用', description: item.description || '—', actions: '编辑 / 删除' },
            detail: item.description,
            run: async ctx => {
            const choice = await ctx.choose(`模型 · ${item.alias || item.name || item.id}`, [{ label: '查看详情', value: 'detail' }, { label: '编辑模型', value: 'edit' }, { label: '发布到默认 Team', value: 'publish' }, { label: '删除模型', value: 'delete' }]);
            if (choice === 'detail') await ctx.show(`模型详情 · ${item.alias || item.name || item.id}`, personalModelDetail(item));
            if (choice === 'edit') {
              const values = await ctx.form('编辑个人模型', [
                { name: 'upstream_model_id', label: '上游模型 ID', value: item.upstream_model_id || item.name || item.id },
                { name: 'alias', label: '显示名称/别名', value: item.alias || '' }, { name: 'description', label: '说明', value: item.description || '' },
                { name: 'series', label: '系列', value: item.series || '' }, { name: 'enabled', label: '启用模型', type: 'boolean', value: item.enabled !== false },
                { name: 'input_price_per_1k_tokens', label: '输入价格（人民币/1,000 Token）', value: String(item.input_price_per_1k_tokens || 0) },
                { name: 'output_price_per_1k_tokens', label: '输出价格（人民币/1,000 Token）', value: String(item.output_price_per_1k_tokens || 0) },
                { name: 'cached_output_price_per_1k_tokens', label: '缓存输出价格（人民币/1,000 Token）', value: String(item.cached_output_price_per_1k_tokens || 0) },
                { name: 'reference_input_price_per_1k_tokens', label: '参考输入价格（人民币/1,000 Token）', value: String(item.reference_input_price_per_1k_tokens || 0) },
                { name: 'reference_output_price_per_1k_tokens', label: '参考输出价格（人民币/1,000 Token）', value: String(item.reference_output_price_per_1k_tokens || 0) },
                { name: 'rate_limit_rpm', label: '每分钟最大请求数（不限制填 0）', value: String(item.rate_limit_rpm || 0) }, { name: 'rate_limit_tpm', label: '每分钟最大 Token 数（不限制填 0）', value: String(item.rate_limit_tpm || 0) },
                { name: 'model_multiplier', label: '计费倍率', value: String(item.model_multiplier ?? 1) }, { name: 'completion_multiplier', label: '补全倍率', value: String(item.completion_multiplier ?? 1) },
                { name: 'thinking_model_id', label: '思考模式模型 ID（可空）', value: item.thinking_model_id || '' }, { name: 'non_thinking_model_id', label: '普通模式模型 ID（可空）', value: item.non_thinking_model_id || '' },
              ]);
              if (!values) return;
              const numeric = ['input_price_per_1k_tokens', 'output_price_per_1k_tokens', 'cached_output_price_per_1k_tokens', 'reference_input_price_per_1k_tokens', 'reference_output_price_per_1k_tokens', 'rate_limit_rpm', 'rate_limit_tpm', 'model_multiplier', 'completion_multiplier'];
              const body = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, numeric.includes(name) ? (Number(value) || 0) : value]));
              const rateLabels = ['输入价格', '输出价格', '缓存输出价格', '参考输入价格', '参考输出价格'];
              const rates = numeric.slice(0, 5).map((name, index) => `${rateLabels[index]}：${body[name]} 人民币/1,000 个 Token`).join('\n');
              if (!await ctx.confirm('保存个人模型更改', `${item.alias || item.name || item.id}\n${body.enabled ? '启用' : '停用'} · 系列 ${body.series || '无'} · ${modelMultiplierLabel(body.model_multiplier)}\n${rates}\n停用或改价可能影响 API Key 用户及计费。`)) return;
              await runtime.client.put(`/api/user/models/${encodeURIComponent(item.id)}`, body);
              ctx.notify('个人模型已更新。'); await ctx.refresh();
            }
            if (choice === 'publish') {
              if (!await ctx.confirm('发布模型到默认 Team', `发布「${item.alias || item.name || item.id}」后，模型会进入默认 Team，你将失去对此模型的管理权限。确定发布？`)) return;
              await runtime.client.post(`/api/user/models/${encodeURIComponent(item.id)}/publish`, {});
              ctx.notify('模型已发布到默认 Team。');
              await ctx.refresh();
            }
            if (choice === 'delete') {
              if (!await ctx.confirm('删除个人模型', `确定删除「${item.alias || item.name || item.id}」？删除会同步清除关联团队和 API Key 模型授权，且不可恢复。`)) return;
              await runtime.client.delete(`/api/user/models/${encodeURIComponent(item.id)}`);
              ctx.notify('个人模型已删除。'); await ctx.refresh();
            }
          } })) : [{ label: modelsResult.status === 'rejected' ? modelsResult.reason.message : '暂无我的模型。' }] },
        ],
        actions: [
          { label: '搜索我的供应商', toolbar: true, tab: 'providers', run: async ctx => { runtime.myUpstreamProviderSearch = String(await ctx.ask('供应商名称、ID 或地址', { defaultValue: runtime.myUpstreamProviderSearch || '' }) || '').trim(); await ctx.refresh(); } },
          { label: '筛选供应商状态', toolbar: true, tab: 'providers', run: async ctx => { const value = await ctx.choose('供应商状态', [{ label: '全部状态', value: 'all' }, { label: '仅已启用', value: 'enabled' }, { label: '仅已禁用', value: 'disabled' }]); if (value !== null) { runtime.myUpstreamProviderStatus = value; await ctx.refresh(); } } },
          { label: '添加供应商', toolbar: true, tab: 'providers', run: async ctx => { let directory = []; try { directory = await runtime.client.get('/api/user/providers/lookup-index'); } catch (_) {} const selected = await ctx.choose('选择供应商类型', [{ label: '手动填写自定义供应商', value: '__custom__' }, ...directory.map(item => ({ label: `${item.name} · ${item.base_url}`, value: item.id }))]); if (selected === null) return; const preset = directory.find(item => item.id === selected); const values = await ctx.form(preset ? `添加供应商 · ${preset.name}` : '添加自定义供应商', [
            { name: 'name', label: '供应商名称', value: preset?.name || '' }, { name: 'base_url', label: 'Base URL', value: preset?.base_url || '' },
            { name: 'format', label: 'API 格式', value: String(selected).includes('anthropic') ? 'anthropic' : 'openai', options: API_FORMATS },
            { name: 'api_key', label: 'API Key（可选）', secret: true }, { name: 'models_url', label: '模型列表 URL（可选）' }, { name: 'notes', label: '备注（可选）' },
          ]); if (!values) return; if (!String(values.name || '').trim() || !String(values.base_url || '').trim()) { await ctx.show('供应商信息不完整', '名称和 Base URL 为必填项。'); return; } if (!await ctx.confirm('添加上游供应商', `名称：${values.name}\n地址：${values.base_url}\n接口格式：${apiFormatLabel(values.format)}\n服务器可能会自动导入最多 50 个模型。`)) return; const body = { name: values.name, base_url: values.base_url, format: values.format, ...(values.api_key ? { api_key: values.api_key } : {}), ...(values.models_url ? { models_url: values.models_url } : {}), ...(values.notes ? { notes: values.notes } : {}) }; const result = await runtime.client.post('/api/user/providers', body); ctx.notify(`供应商已添加${result.provider_id ? `：${result.provider_id}` : ''}。`); await ctx.refresh(); } },
          { label: '检测本页供应商', toolbar: true, tab: 'providers', run: async ctx => { const targets = visibleProviders.filter(item => item.enabled !== false); if (!targets.length) { await ctx.show('供应商连通性检测', '当前筛选中没有已启用的供应商。'); return; } const results = await Promise.allSettled(targets.map(item => pingProvider(runtime.client, item.id))); const current = { ...(runtime.myUpstreamPing || {}) }; results.forEach((result, index) => { current[String(targets[index].id)] = result.status === 'fulfilled' ? result.value : { ok: false, error: result.reason?.message || '检测失败' }; }); runtime.myUpstreamPing = current; await ctx.show('供应商连通性结果', targets.map(item => { const result = current[String(item.id)]; return `${item.name} · ${result?.ok ? `连接成功 · 响应时间 ${result.latency_ms ?? '—'} 毫秒` : `连接失败 ${result?.error || '未知错误'}`}`; }).join('\n')); await ctx.refresh(); } },
          { label: '批量管理供应商', toolbar: true, tab: 'providers', run: async ctx => { const selectedIds = new Set(); while (true) { const choices = await ctx.choose('选择我的上游供应商', [...visibleProviders.map(item => ({ label: `${selectedIds.has(String(item.id)) ? '☑' : '☐'} ${item.name} · ${item.model_count || 0} 个模型`, value: String(item.id) })), { label: `全选当前筛选的 ${visibleProviders.length} 个`, value: '__all__' }, { label: '清空选择', value: '__clear__' }, { label: `完成选择（${selectedIds.size} 个）`, value: '__done__' }]); if (choices === null) return; if (choices === '__done__') break; if (choices === '__all__') visibleProviders.forEach(item => selectedIds.add(String(item.id))); else if (choices === '__clear__') selectedIds.clear(); else if (selectedIds.has(choices)) selectedIds.delete(choices); else selectedIds.add(choices); } const targets = visibleProviders.filter(item => selectedIds.has(String(item.id))); if (!targets.length) return; const operation = await ctx.choose('批量供应商操作', [{ label: '批量同步模型', value: 'sync' }, { label: '批量删除供应商', value: 'delete' }], { description: `已选择 ${targets.length} 个供应商` }); if (!operation) return; if (operation === 'sync') { if (!await ctx.confirm('批量同步模型', `从 ${targets.length} 个上游获取模型并导入你的团队。`)) return; let succeeded = 0; for (const item of targets) { try { await runtime.client.post(`/api/user/providers/${encodeURIComponent(item.id)}/refresh-models`, {}); succeeded++; } catch (_) {} } ctx.notify(`模型同步完成：${succeeded}/${targets.length} 个供应商成功。`); await ctx.refresh(); } else { if (!await ctx.confirm('批量删除供应商', `删除 ${targets.length} 个供应商及其所有关联模型？此操作不可撤销。`)) return; let succeeded = 0; for (const item of targets) { try { await runtime.client.delete(`/api/user/providers/${encodeURIComponent(item.id)}`); succeeded++; } catch (_) {} } ctx.notify(`删除完成：${succeeded}/${targets.length} 个供应商。`); await ctx.refresh(); } } },
          { label: '添加模型', toolbar: true, tab: 'models', run: addPersonalModel },
          { label: '搜索我的模型', toolbar: true, tab: 'models', run: async ctx => { runtime.myUpstreamModelSearch = String(await ctx.ask('模型名称、ID、上游 ID、供应商或系列', { defaultValue: runtime.myUpstreamModelSearch || '' }) || '').trim(); await ctx.refresh(); } },
          { label: '批量管理个人模型', toolbar: true, tab: 'models', run: batchAction },
          { label: '清除模型搜索', toolbar: true, tab: 'models', run: async ctx => { runtime.myUpstreamModelSearch = ''; await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ],
      };
    },
  };
}

function providerTagsPage(runtime) {
  return {
    id: 'provider-tags', label: '供应商标签', description: '管理供应商目录筛选标签。',
    async load(api) {
      const tags = await api('/api/admin/provider-tags');
      return { sections: [{ title: '供应商标签', actionLayout: 'chips', rows: tags.length ? tags.map(tag => ({ label: `${tag.name} · #${tag.id}`, detail: `颜色 ${tag.color || '默认'} · 顺序 ${tag.sort_order || 0}`, run: async ctx => {
        const choice = await ctx.choose(`标签 · ${tag.name}`, [{ label: '编辑名称/颜色', value: 'edit' }, { label: '删除标签', value: 'delete' }]);
        if (choice === 'edit') {
          const values = await ctx.form('编辑供应商标签', [{ name: 'name', label: '名称', value: tag.name }, { name: 'color', label: '颜色', value: tag.color || '#3b82f6' }]);
          if (!values || !await ctx.confirm('保存供应商标签', `${tag.name} → ${values.name}`)) return;
          await api(`/api/admin/provider-tags/${tag.id}`, { method: 'PUT', body: values }); ctx.notify('标签已更新。'); await ctx.refresh();
        }
        if (choice === 'delete') {
          if (!await ctx.confirm('删除供应商标签', `删除「${tag.name}」？相关供应商标签关联会被级联删除。`)) return;
          await api(`/api/admin/provider-tags/${tag.id}`, { method: 'DELETE' }); ctx.notify('标签已删除。'); await ctx.refresh();
        }
      } })) : [{ label: '暂无标签。' }] }], actions: [
        { label: '新建标签', run: async ctx => { const values = await ctx.form('新建供应商标签', [{ name: 'name', label: '名称' }, { name: 'color', label: '颜色', value: '#3b82f6' }]); if (!values || !String(values.name || '').trim()) return; await api('/api/admin/provider-tags', { method: 'POST', body: values }); ctx.notify('标签已创建。'); await ctx.refresh(); } },
        { label: '返回供应商', run: ctx => ctx.navigate('providers') },
        { label: '刷新', run: ctx => ctx.refresh() },
      ] };
    },
  };
}

function modelsPage(runtime) {
  if (runtime.modelSearch === undefined) runtime.modelSearch = '';
  if (runtime.modelPage === undefined) runtime.modelPage = 1;
  return {
    id: 'models',
    label: '模型',
    description: '浏览模型、测试连通性并切换当前模型。',
    async load() {
      const data = await listModels(runtime.client, { search: runtime.modelSearch, page: runtime.modelPage, limit: 100 });
      const rows = data.items.map(item => ({
        label: `${item.name || item.alias || item.id} · ${item.provider_name || item.provider || '未知供应商'} · ${enabledLabel(item.enabled)}`,
        detail: `${item.id} · 输入 ${Number(item.input_price_per_1k_tokens || item.input_price || 0).toFixed(4)} 人民币/千Token · 输出 ${Number(item.output_price_per_1k_tokens || item.output_price || 0).toFixed(4)} 人民币/千Token`,
        run: async ctx => {
          const actions = [
            { label: '查看详情', value: 'detail' },
            { label: '测试模型', value: 'test' },
            { label: '设为当前模型', value: 'current' },
          ];
          const choice = await ctx.choose('模型操作', actions, { description: `${item.name || item.id}\n${item.provider_name || item.provider || ''}`.trim() });
          if (choice === 'detail') await ctx.show(`模型 · ${item.name || item.id}`, JSON.stringify(item, null, 2));
          else if (choice === 'test') {
            ctx.notify('正在测试模型…');
            const result = await testModel(runtime.client, item.id);
            await ctx.show('模型测试', result && result.ok ? `通过 · 响应时间 ${result.latency_ms || 0} 毫秒` : `失败：${result && result.error ? result.error : '未知错误'}`);
          } else if (choice === 'current') {
            if (!await ctx.confirm('设为当前模型', `将当前 API Key 的默认模型切换为 ${item.name || item.id}。`)) return;
            await runtime.client.put('/api/user/current-model', { modelId: item.id });
            ctx.notify('当前模型已更新。');
            await ctx.refresh();
          }
        },
      }));
      return {
        sections: [{
          title: '模型',
          actionLayout: 'chips',
          description: `来源：${data.scope === 'admin' ? '管理员全量' : '当前团队可见'}${runtime.modelSearch ? ` · 搜索：${runtime.modelSearch}` : ''} · 第 ${data.page || runtime.modelPage} 页`,
          cards: [
            kpiCard({ label: '总数', value: data.total, detail: '匹配结果', borderFg: 'rose', valueFg: 'rose' }),
            kpiCard({ label: '显示', value: rows.length, detail: '本页', borderFg: 'line', valueFg: 'fg' }),
            ...(data.stats ? [kpiCard({ label: '启用', value: text(data.stats.enabledCount), detail: '管理员统计', borderFg: 'sage', valueFg: 'sage' })] : []),
          ],
          rows: rows.length ? rows : [{ label: '暂无模型。' }],
        }],
        actions: [
          { label: '搜索模型', run: async ctx => { const value = await ctx.ask('模型搜索关键词', { description: '按 ID、名称、供应商或上游模型筛选。' }); if (value !== null) { runtime.modelSearch = String(value).trim(); runtime.modelPage = 1; await ctx.refresh(); } } },
          { label: '清除搜索', run: async ctx => { runtime.modelSearch = ''; runtime.modelPage = 1; await ctx.refresh(); } },
          { label: '上一页', run: async ctx => { runtime.modelPage = Math.max(1, runtime.modelPage - 1); await ctx.refresh(); } },
          { label: '下一页', run: async ctx => { runtime.modelPage += 1; await ctx.refresh(); } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ],
      };
    },
  };
}

async function loadPermissionCatalog(runtime) {
  const catalog = await runtime.client.get('/js/api-key-permissions.json?v=1');
  if (!catalog || !Array.isArray(catalog.groups)) throw new Error('服务器未提供 API Key 权限目录');
  return {
    groups: catalog.groups.filter(group => group && Array.isArray(group.permissions)).map(group => ({
      id: group.id, name: group.name || group.id, description: group.description || '',
      permissions: group.permissions.filter(permission => permission && permission.id).map(permission => ({ ...permission, adminOnly: permission.adminOnly === true })),
    })),
    defaultPermissions: catalog.groups.filter(group => group.id === 'gateway').flatMap(group => arrayOrEmpty(group.permissions).map(permission => permission.id)),
  };
}

function arrayOrEmpty(value) { return Array.isArray(value) ? value : []; }

async function chooseApiKeyPermissions(ctx, catalog, currentPermissions = []) {
  const all = catalog.groups.flatMap(group => group.permissions.map(permission => ({ ...permission, groupName: group.name })));
  const enabled = new Set(currentPermissions);
  for (;;) {
    const options = [
      ...catalog.groups.map(group => ({ label: `分类：${group.name}（${group.permissions.filter(permission => enabled.has(permission.id)).length}/${group.permissions.length} 已选）`, value: `group:${group.id}` })),
      { label: `查看已选权限（${enabled.size}）`, value: '__selected__' },
      { label: '完成权限选择', value: '__done__' },
    ];
    const selected = await ctx.choose('API Key 权限目录', options, { description: '按网页权限目录分类，选择分类后逐项切换；新建 Key 默认启用模型网关权限。' });
    if (!selected || selected === '__done__') break;
    if (selected === '__selected__') {
      const chosen = all.filter(permission => enabled.has(permission.id));
      await ctx.show('已选权限', chosen.length ? chosen.map(permission => `${permission.groupName} · ${permission.name}（${permission.id}）`).join('\n') : '当前没有显式授权项。');
      continue;
    }
    const group = catalog.groups.find(item => selected === `group:${item.id}`);
    if (!group) continue;
    for (;;) {
      const permissionChoices = group.permissions.map(permission => ({
        label: `${enabled.has(permission.id) ? '✓' : '○'} ${permission.name}${permission.adminOnly ? ' · 仅管理员' : ''}`,
        value: permission.id,
      }));
      permissionChoices.push({ label: '返回权限分类', value: '__back__' });
      const permissionId = await ctx.choose(`权限分类 · ${group.name}`, permissionChoices, { description: group.description || '选择权限项以切换授权状态；操作只修改本地待保存选择。' });
      if (!permissionId || permissionId === '__back__') break;
      if (enabled.has(permissionId)) enabled.delete(permissionId); else enabled.add(permissionId);
    }
  }
  return [...enabled];
}

function keysPage(runtime) {
  return {
    id: 'keys',
    label: 'API Key',
    description: '管理 API Key；原始 Key 仅发起者可查看明文。',
    async load() {
      const [keysResult, authorizationsResult, tagsResult] = await Promise.allSettled([
        listApiKeys(runtime.client), runtime.client.get('/oauth/authorizations'), runtime.client.get('/api/user/key-tags'),
      ]);
      if (keysResult.status === 'rejected') throw keysResult.reason;
      const allKeys = keysResult.value;
      const tags = tagsResult.status === 'fulfilled' ? (Array.isArray(tagsResult.value) ? tagsResult.value : []) : [];
      const activeTag = runtime.apiKeyTagFilter || '';
      const keySearch = String(runtime.apiKeySearch || '').trim().toLowerCase();
      const searchTerms = keySearch.split(/\s+/).filter(Boolean);
      const keys = allKeys.filter(key => {
        const matchTag = !activeTag || (Array.isArray(key.tags) && key.tags.some(tag => String(tag.id) === String(activeTag)));
        const permissions = Array.isArray(key.permissions) ? key.permissions : key.permissions && typeof key.permissions === 'object' ? Object.keys(key.permissions).filter(permission => key.permissions[permission]) : [];
        const modelNames = Array.isArray(key.model_queue) ? key.model_queue.flatMap(model => [model.name, model.model_name, model.model_id]) : [];
        const statusText = key.enabled === false ? '已禁用 停用' : '有效 启用';
        const searchIndex = [key.name, key.key_prefix, key.key_value, key.custom_model_name, key.current_model_name, key.current_model_id,
          key.owner?.username, key.owner?.email, key.provider_name, key.key_group, key.is_co_key ? 'co-key cokey' : '', statusText,
          ...permissions, ...modelNames, ...(key.tags || []).map(tag => tag.name), ...(key.members || []).flatMap(member => [member.username, member.email])]
          .map(value => String(value || '').toLowerCase()).join(' ');
        const matchSearch = !searchTerms.length || searchTerms.every(term => searchIndex.includes(term));
        return matchTag && matchSearch;
      });
      const authorizations = authorizationsResult.status === 'fulfilled' && Array.isArray(authorizationsResult.value?.authorizations) ? authorizationsResult.value.authorizations : [];
      const rows = keys.map(key => {
        const expired = key.expires_at && new Date(key.expires_at).getTime() <= Date.now();
        const daysLeft = key.expires_at ? Math.ceil((new Date(key.expires_at).getTime() - Date.now()) / 86400000) : null;
        const status = key.enabled === false ? '已停用' : expired ? '已过期' : daysLeft !== null && daysLeft <= 7 ? `${Math.max(daysLeft, 0)} 天后过期` : '有效';
        const permissionCount = Array.isArray(key.permissions) ? key.permissions.length : key.permissions && typeof key.permissions === 'object' ? Object.values(key.permissions).filter(Boolean).length : 0;
        const signatureState = key.signature_enabled == null ? `签名继承（${key.api_signature_enabled ? '开' : '关'}）` : `签名${key.signature_enabled ? '开' : '关'}`;
        const badges = [
          key.key_type === 'co_key' || key.is_co_key ? 'Co-Key' : '', key.is_system ? '系统 Key' : '',
          `权限 ${permissionCount}`, signatureState, key.swallow_images ? '吞图' : '', key.quota_warning_enabled ? '额度预警' : '',
          key.crewrouter_commands ? '允许指令' : '', key.schedule_enabled ? '定时启停' : '',
        ].filter(Boolean);
        const groupName = String(key.key_group || '').trim();
        const membership = [key.is_co_key ? `由 ${key.owner?.username || '其他用户'} 发起` : '', key.member_count ? `Co-Key · ${key.member_count} 位成员` : ''].filter(Boolean).join(' · ');
        const statusFg = key.enabled === false || expired ? 'danger' : daysLeft !== null && daysLeft <= 7 ? 'amber' : 'sage';
        const hasModel = Boolean(key.current_model_name || key.current_model_id);
        const maskedKey = key.key_prefix ? `${key.key_prefix}••••` : (key.is_owner === false ? '仅创建者可查看' : '未返回密钥前缀');
        const modelDisplay = key.current_model_name || key.current_model_id || '未绑定模型';
        const queueLen = Array.isArray(key.model_queue) ? key.model_queue.length : 0;
        const expiresDisplay = key.expires_at ? formatTime(key.expires_at) : '永不过期';
        const actionHint = key.is_owner === true && !key.is_system ? 'Enter 管理' : key.is_owner === false && key.is_co_key ? 'Enter 查看 / 退出' : 'Enter 查看';
        const keyTagsText = Array.isArray(key.tags) && key.tags.length ? key.tags.map(tag => tag.name).join('、') : '';
        const runKeyActions = async ctx => {
          const actions = [
            { label: '查看详情', value: 'detail' },
            { label: `模型队列（${arrayOrEmpty(key.model_queue).length} 个）`, value: 'models' },
            { label: '用量详情', value: 'usage' },
            ...(key.is_owner === true ? [{ label: '设置标签', value: 'tags' }, { label: '设置分组', value: 'group' }, { label: `管理共同成员（${Array.isArray(key.members) ? key.members.length : 0}）`, value: 'members' }, { label: '管理 API Key 权限', value: 'permissions' }] : []),
            ...(key.is_owner === true ? [{ label: '显示完整 Key（明文）', value: 'reveal' }, { label: '生成客户端配置（包含 Key 明文）', value: 'config' }, { label: '生成额度脚本（cc-switch，包含 Key 明文）', value: 'usage-script' }] : []),
            ...(!key.is_system ? [{ label: '设置定时启停', value: 'schedule' }, { label: 'Fusion 配置', value: 'fusion' }, { label: 'API Key 附加选项', value: 'options' }, { label: 'API Key 签名设置', value: 'signature' }] : []),
            ...(key.is_owner === false ? (key.is_co_key ? [{ label: '退出 Co-Key', value: 'leave' }] : []) : key.is_system ? [] : [
              { label: key.enabled === false ? '启用 Key' : '停用 Key', value: 'toggle' },
              { label: '重命名', value: 'rename' },
              { label: '删除 Key', value: 'delete' },
            ]),
          ];
          const choice = await ctx.choose('API Key 操作', actions, { description: key.name || key.key_prefix || `Key ${key.id}` });
          if (choice === 'detail') {
            const permissions = key.permissions;
            const permissionSummary = Array.isArray(permissions) ? permissions.join('、') : permissions && typeof permissions === 'object' ? Object.entries(permissions).filter(([, enabled]) => enabled === true).map(([name]) => name).join('、') : '';
            const memberList = Array.isArray(key.members) ? key.members : [];
            await ctx.show(`API Key 详情 · ${key.name || key.id}`, [
              `名称：${key.name || '未命名'}`, `分组：${groupName || '未分组'}`, `Key 掩码：${key.key_prefix ? `${key.key_prefix}••••` : key.is_owner === false ? '仅创建者可查看' : '未返回前缀'}`,
              `状态：${status}${key.is_system ? ' · 系统 Key' : ''}`, `身份：${key.is_owner === false ? `共同成员访问 · 发起者 ${key.owner?.username || '未知'}` : `Key 发起者${key.member_count ? ` · ${key.member_count} 位共同成员` : ''}`}`,
              `当前模型：${key.current_model_name || key.current_model_id || '未绑定模型'}`, `权限范围：${permissionSummary || '使用默认权限'}（${permissionCount} 项）`,
              `签名状态：${signatureState}`, `附加选项：${[key.swallow_images ? '吞图' : '', key.quota_warning_enabled ? '额度预警' : '', key.crewrouter_commands ? '允许指令' : ''].filter(Boolean).join('、') || '无'}`,
              `定时启停：${key.schedule_enabled ? `${key.schedule_on_time || '未设置开机时间'} – ${key.schedule_off_time || '未设置关机时间'}${key.schedule_timezone ? ` · ${key.schedule_timezone}` : ''}` : '关闭'}`, `系统 Key：${key.is_system ? '是' : '否'}`,
              `调用次数：${Number(key.total_requests || 0).toLocaleString()} 次`, `Token 消耗：${formatBigNumber(key.total_tokens)} Token`, `积分消耗：${formatCost(key.total_cost)} 积分`,
              `创建时间：${formatTime(key.created_at)}`, `最后使用：${formatTime(key.last_used_at)}`, `有效期：${key.expires_at ? formatTime(key.expires_at) : '永不过期'}`,
              `标签：${Array.isArray(key.tags) && key.tags.length ? key.tags.map(tag => tag.name).join('、') : '无'}`,
              key.is_owner === true && `共同成员：${memberList.length ? memberList.map(member => `${member.username || '未知'}（${member.email || '无邮箱'}）`).join('、') : '无'}`,
            ].filter(Boolean).join('\n'));
          }
          else if (choice === 'usage') {
            const usage = arrayOrEmpty(await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/usage`));
            if (!usage.length) { await ctx.show(`密钥用量详情 · ${key.name || key.id}`, '暂无使用记录。'); return; }
            const byDate = new Map();
            for (const item of usage) {
              const date = String(item.date || '未知日期');
              if (!byDate.has(date)) byDate.set(date, { requests: 0, tokens: 0, cost: 0, models: new Map() });
              const entry = byDate.get(date);
              const requests = Number.parseInt(item.requests, 10) || 0;
              entry.requests += requests;
              entry.tokens += Number.parseInt(item.tokens, 10) || 0;
              entry.cost += Number.parseFloat(item.cost) || 0;
              const model = item.model_name || '（已删除）';
              entry.models.set(model, (entry.models.get(model) || 0) + requests);
            }
            const lines = [...byDate.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]))).map(([date, entry]) => [
              date,
              `${entry.requests.toLocaleString()} 次请求`,
              `${formatBigNumber(entry.tokens)} Token`,
              `${formatCost(entry.cost)} 积分`,
              [...entry.models.entries()].map(([model, count]) => `${model} (${count})`).join('、') || '无模型记录',
            ].join(' · '));
            await ctx.show(`密钥用量详情 · ${key.name || key.id}`, lines.join('\n'));
          }
          else if (choice === 'models') {
            let payload;
            try { payload = await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/models`); }
            catch (error) { await ctx.show('模型队列读取失败', error.message || '无法读取此 API Key 的模型队列。'); return; }
            const available = arrayOrEmpty(payload && payload.models);
            const queueNames = new Map(arrayOrEmpty(payload && payload.queue).map(item => [String(item.model_id || item.id), item.name || item.model_id || item.id]));
            const availableById = new Map(available.map(model => [String(model.id), model]));
            const modelLabel = id => availableById.get(String(id))?.name || queueNames.get(String(id)) || String(id);
            let queue = arrayOrEmpty(payload && payload.queue).map(item => String(item.model_id || item.id)).filter(Boolean);
            for (;;) {
              const queueSummary = queue.length ? queue.map((id, index) => `${index + 1}. ${modelLabel(id)}`).join(' · ') : '队列为空';
              const action = await ctx.choose(`模型队列 · ${key.name || key.key_prefix}`, [
                { label: `查看当前队列（${queue.length} 个）`, value: 'list' },
                { label: '添加模型到队列', value: 'add' },
                ...(queue.length ? [{ label: '移除队列中的模型', value: 'remove' }, { label: '上移模型（提高优先级）', value: 'up' }, { label: '下移模型（降低优先级）', value: 'down' }, { label: '清空队列', value: 'clear' }] : []),
                { label: '保存队列', value: 'save' },
                { label: '取消', value: 'cancel' },
              ], { description: `${queueSummary}${queue.length ? '\n请求失败时会按此顺序回退。' : ''}` });
              if (!action || action === 'cancel') return;
              if (action === 'list') { await ctx.show('当前模型队列', queue.length ? queue.map((id, index) => `${index + 1}. ${modelLabel(id)}`).join('\n') : '队列为空；请求将使用默认绑定模型。'); continue; }
              if (action === 'add') {
                if (queue.length >= 10) { await ctx.show('队列已满', '模型队列最多 10 个模型。'); continue; }
                const candidates = available.filter(model => !queue.includes(String(model.id)));
                if (!candidates.length) { await ctx.show('没有可选模型', '当前团队可用的模型都已在队列中。'); continue; }
                const picked = await ctx.choose('选择要添加的模型', candidates.map((model, index) => ({ label: `${model.provider ? `[${model.provider}] ` : ''}${model.name || model.id}`, value: index })));
                if (picked === null) continue;
                queue.push(String(candidates[picked].id));
                continue;
              }
              if (action === 'remove') {
                const picked = await ctx.choose('选择要移除的模型', queue.map((id, index) => ({ label: `${index + 1}. ${modelLabel(id)}`, value: id })));
                if (picked === null) continue;
                queue = queue.filter(id => id !== String(picked));
                continue;
              }
              if (action === 'clear') {
                if (!await ctx.confirm('清空模型队列', `${key.name || key.key_prefix}\n清空后需保存才会生效，请求将回退到默认模型。`)) continue;
                queue = [];
                continue;
              }
              if (action === 'up' || action === 'down') {
                const picked = await ctx.choose(action === 'up' ? '选择要上移的模型' : '选择要下移的模型', queue.map((id, index) => ({ label: `${index + 1}. ${modelLabel(id)}`, value: index })));
                if (picked === null) continue;
                const target = action === 'up' ? picked - 1 : picked + 1;
                if (target < 0 || target >= queue.length) { await ctx.show('无法移动', action === 'up' ? '该模型已在队列最前。' : '该模型已在队列最后。'); continue; }
                [queue[picked], queue[target]] = [queue[target], queue[picked]];
                continue;
              }
              if (action === 'save') {
                if (!await ctx.confirm('保存模型队列', `${key.name || key.key_prefix}\n${queue.length ? queue.map((id, index) => `${index + 1}. ${modelLabel(id)}`).join('\n') : '空队列（回退到默认模型）'}\n\n保存后立即生效。`)) continue;
                await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}/models`, { modelIds: queue });
                ctx.notify('模型队列已保存。'); await ctx.refresh(); return;
              }
            }
          }
          else if (choice === 'group') {
            if (key.is_owner !== true) return;
            const answer = await ctx.ask('API Key 分组名称（留空表示未分组）', { defaultValue: key.key_group || '', description: '分组仅影响此账号查看 Key 时的归类，不改变权限。' });
            if (answer === null || answer === undefined) return;
            const group = String(answer).trim();
            if ([...group].length > 100) { await ctx.show('分组名称过长', '分组名称最多 100 个字符。'); return; }
            if (!await ctx.confirm('保存 API Key 分组', `${key.name || key.key_prefix}\n分组：${group || '未分组'}`)) return;
            await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}/group`, { group });
            ctx.notify('API Key 分组已保存。'); await ctx.refresh();
          }
          else if (choice === 'leave') {
            if (key.is_owner !== false || !key.is_co_key) return;
            if (!await ctx.confirm('退出 Co-Key', `退出「${key.name || key.key_prefix}」后将立即失去此 Key 的访问权限。`)) return;
            await runtime.client.delete(`/api/user/api-keys/${encodeURIComponent(key.id)}/members/me`);
            ctx.notify('已退出 Co-Key。');
            await ctx.refresh();
          }
          else if (choice === 'permissions') {
            if (key.is_owner !== true) { await ctx.show('权限不可修改', '只有 API Key 发起者可以修改权限。'); return; }
            let catalog;
            try { catalog = await loadPermissionCatalog(runtime); }
            catch (error) { await ctx.show('权限目录不可用', `无法加载服务器提供的权限目录：${error.message}`); return; }
            const permissions = await chooseApiKeyPermissions(ctx, catalog, Array.isArray(key.permissions) ? key.permissions : []);
            if (!await ctx.confirm('保存 API Key 权限', `${key.name || key.key_prefix}\n显式授权 ${permissions.length} 项；关闭全部权限后，此 Key 将无法调用任何接口。`)) return;
            await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}`, { permissions });
            ctx.notify('API Key 权限已保存。'); await ctx.refresh();
          } else if (choice === 'options') {
            const quotaResult = await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/quota-warning`).then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }));
            const current = {
              quota_warning_enabled: quotaResult.status === 'fulfilled' ? quotaResult.value.quota_warning_enabled === true : key.quota_warning_enabled === true,
              swallow_images: key.swallow_images === true, crewrouter_commands: key.crewrouter_commands === true,
            };
            const fields = [
              { name: 'quota_warning_enabled', label: '额度预警', type: 'boolean', value: current.quota_warning_enabled },
              { name: 'swallow_images', label: '吞图（不向上游转发图片）', type: 'boolean', value: current.swallow_images },
              { name: 'crewrouter_commands', label: '允许 @CrewRouter 指令', type: 'boolean', value: current.crewrouter_commands },
            ];
            const values = await ctx.form('API Key 附加选项', fields, { description: '修改只影响此 API Key。' });
            if (!values) return;
            const changed = fields.filter(field => values[field.name] !== current[field.name]);
            if (!changed.length) { await ctx.show('API Key 选项', '选项未发生变化。'); return; }
            if (!await ctx.confirm('保存 API Key 选项', `${changed.map(field => `${field.label}：${values[field.name] ? '开启' : '关闭'}`).join('\n')}\n以上选项将立即影响此 Key 的请求处理。`)) return;
            const endpoints = { quota_warning_enabled: 'quota-warning', swallow_images: 'swallow-images', crewrouter_commands: 'crewrouter-commands' };
            for (const field of changed) await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}/${endpoints[field.name]}`, { [field.name]: values[field.name] });
            ctx.notify('API Key 选项已更新。'); await ctx.refresh();
          } else if (choice === 'signature') {
            let signature;
            try { signature = await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/signature`); }
            catch (error) { await ctx.show('签名配置读取失败', error.message || '无法读取此 API Key 的签名配置。'); return; }
            if (!signature.inherited || !signature.effective) { await ctx.show('签名配置异常', '服务器未返回完整的签名继承配置，为防止覆盖现有设置，未开放保存。'); return; }
            const modeValue = signature.enabled == null ? 'inherit' : signature.enabled ? 'enable' : 'disable';
            const mode = await ctx.choose('签名模式', [
              { label: `继承用户默认${signature.user_signature_enabled ? '（当前默认开启）' : '（当前默认关闭）'}`, value: 'inherit' },
              { label: '强制启用', value: 'enable' }, { label: '强制禁用', value: 'disable' },
            ], { description: '启用状态和模板分别继承；模板留空表示使用用户默认模板。' });
            if (mode === null) return;
            const template = await ctx.ask('自定义签名模板（留空使用用户模板）', { defaultValue: signature.template || '', description: '最多 2000 个字符；签名可能被追加到转发请求。' });
            if (template === null) return;
            if ([...template].length > 2000) { await ctx.show('签名模板过长', '签名模板最多 2000 个字符。'); return; }
            const enabled = mode === 'inherit' ? null : mode === 'enable';
            if (!await ctx.confirm('保存 API Key 签名设置', `模式：${mode === 'inherit' ? '继承用户默认' : mode === 'enable' ? '强制启用' : '强制禁用'}\n模板：${template.trim() || '使用用户默认模板'}`)) return;
            await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}/signature`, { enabled, template: template.trim() || null });
            ctx.notify('API Key 签名设置已保存。'); await ctx.refresh();
          } else if (choice === 'members') {
            let membersResult = await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/members`);
            for (;;) {
              const members = Array.isArray(membersResult.members) ? membersResult.members : [];
              const memberChoices = [
                { label: '查看成员列表', value: 'list' },
                { label: '添加共同成员', value: 'add' },
                ...(members.length ? [{ label: '移除共同成员', value: 'remove' }] : []),
                { label: '完成', value: 'done' },
              ];
              const memberAction = await ctx.choose(`共同成员 · ${key.name || key.key_prefix}`, memberChoices, { description: members.length ? `${members.length} 位成员：${members.map(member => member.username).join('、')}` : '目前没有共同成员。只有 Key 发起者可以添加或移除成员。' });
              if (!memberAction || memberAction === 'done') break;
              if (memberAction === 'list') {
                await ctx.show('共同成员列表', members.length ? members.map((member, index) => `${index + 1}. ${member.username || '未知用户'} · ${member.email || '无邮箱'} · ${formatTime(member.created_at)}`).join('\n') : '暂无共同成员。');
              } else if (memberAction === 'add') {
                const identity = String(await ctx.ask('完整用户名或邮箱') || '').trim();
                if (!identity || !await ctx.confirm('添加共同成员', `${key.name || key.key_prefix}\n成员：${identity}\n该成员将能查看并使用此 Key。`)) continue;
                await runtime.client.post(`/api/user/api-keys/${encodeURIComponent(key.id)}/members`, { identity });
                ctx.notify('共同成员已添加。');
                membersResult = await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/members`);
                await ctx.refresh();
              } else if (memberAction === 'remove') {
                const selected = await ctx.choose('选择要移除的共同成员', members.map(member => ({ label: `${member.username || '未知用户'} · ${member.email || '无邮箱'}`, value: member.id })));
                if (selected === null) continue;
                const target = members.find(member => String(member.id) === String(selected));
                if (!target || !await ctx.confirm('移除共同成员', `移除 ${target.username || target.id} 后，其对该 API Key 的访问将立即失效。`)) continue;
                await runtime.client.delete(`/api/user/api-keys/${encodeURIComponent(key.id)}/members/${encodeURIComponent(selected)}`);
                ctx.notify('共同成员已移除。');
                membersResult = await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/members`);
                await ctx.refresh();
              }
            }
          }
          else if (choice === 'tags') {
            const current = new Set((key.tags || []).map(tag => Number(tag.id)));
            const value = await ctx.ask('标签 ID（逗号分隔；清空表示移除所有标签）', { defaultValue: [...current].join(','), description: tags.map(tag => `${tag.id}: ${tag.name}`).join(' · ') || '暂无标签，可从页面操作创建。' });
            if (value === null) return;
            const tagIds = String(value).split(',').map(item => item.trim()).filter(Boolean).map(Number).filter(id => Number.isInteger(id) && id > 0);
            if (!await ctx.confirm('保存 API Key 标签', `${key.name || key.key_prefix}\n标签 ID：${tagIds.join(', ') || '无'}`)) return;
            await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}/tags`, { tagIds });
            ctx.notify('API Key 标签已更新。'); await ctx.refresh();
          }
          else if (choice === 'reveal') {
            if (key.is_owner !== true) { await ctx.show('Key 不可查看', '只有 API Key 发起者可读取密钥明文。'); return; }
            if (!await ctx.confirm('显示完整 API Key', `${key.name || key.key_prefix}\n即将显示完整密钥明文；请确认屏幕未共享、周围无人。`)) return;
            const config = await getApiKeyConfig(runtime.client, key.id);
            const value = config && config.env && config.env.ANTHROPIC_AUTH_TOKEN;
            await ctx.show('完整 API Key', [
              `名称：${key.name || '未命名'}`,
              `完整密钥：${value || '服务器未返回明文'}`,
              '请勿分享或写入公共配置；如已泄露，请停用并新建 Key。',
            ].join('\n'));
          } else if (choice === 'config') {
            if (key.is_owner !== true) { await ctx.show('配置不可查看', '只有 API Key 发起者可读取包含密钥明文的配置。'); return; }
            let lib;
            try { lib = clientConfigLib(); }
            catch (error) { await ctx.show('客户端配置不可用', error.message); return; }
            const tool = await ctx.choose('生成客户端配置', CLIENT_CONFIG_TOOLS.map(([value, label]) => ({ label, value })), { description: '配置包含 Key 明文，请在可信终端查看并妥善保管。' });
            if (tool === null) return;
            const toolLabel = CLIENT_CONFIG_TOOLS.find(([value]) => value === tool)?.[1] || tool;
            if (!await ctx.confirm(`生成 ${toolLabel} 配置`, `${key.name || key.key_prefix}\n即将读取包含 API Key 明文的连接配置。`)) return;
            const config = await getApiKeyConfig(runtime.client, key.id);
            const env = config && config.env ? config.env : {};
            let generated;
            try { generated = lib.generate(tool, { baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_AUTH_TOKEN, model: lib.defaultModelFor(tool), claudeConfig: config }); }
            catch (error) { await ctx.show('生成配置失败', error.message || '无法生成此客户端的配置。'); return; }
            const lines = [
              `工具：${generated.title || toolLabel}`,
              `目标路径：${generated.path || '无'}`,
              `状态：${generated.supported === false ? `需手动配置${generated.reason ? ` · ${generated.reason}` : ''}` : '可直接写入或粘贴'}`,
              '',
              generated.content || '（无配置内容）',
            ];
            await ctx.show(`${toolLabel} 配置（含密钥）`, lines.join('\n'));
          } else if (choice === 'usage-script') {
            if (key.is_owner !== true) { await ctx.show('脚本不可生成', '只有 API Key 发起者可读取包含密钥明文的脚本。'); return; }
            if (!await ctx.confirm('生成 cc-switch 额度脚本', `${key.name || key.key_prefix}\n将生成包含 API Key 明文的用量查询脚本，请仅在可信终端查看。`)) return;
            const config = await getApiKeyConfig(runtime.client, key.id);
            const baseUrl = config && config.env ? config.env.ANTHROPIC_BASE_URL : '';
            const apiKey = config && config.env ? config.env.ANTHROPIC_AUTH_TOKEN : '';
            if (!baseUrl || !apiKey) { await ctx.show('无法生成脚本', '服务器未返回完整的基础地址或密钥明文。'); return; }
            await ctx.show('cc-switch 用量查询脚本（含密钥）', buildUsageScript(baseUrl, apiKey));
          } else if (choice === 'schedule') {
            let schedule;
            try { schedule = await runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/schedule`); }
            catch (error) { await ctx.show('定时配置读取失败', error.message || '无法读取此 API Key 的定时配置。'); return; }
            const values = await ctx.form('定时启停设置', [
              { name: 'schedule_enabled', label: '启用定时启停', type: 'boolean', value: schedule.schedule_enabled === true },
              { name: 'schedule_on_time', label: '每日启用时间（HH:MM）', value: schedule.schedule_on_time ? String(schedule.schedule_on_time).slice(0, 5) : '09:00' },
              { name: 'schedule_off_time', label: '每日停用时间（HH:MM）', value: schedule.schedule_off_time ? String(schedule.schedule_off_time).slice(0, 5) : '18:00' },
              { name: 'schedule_days', label: '生效日（0-6，0=周日，逗号分隔）', value: (Array.isArray(schedule.schedule_days) && schedule.schedule_days.length ? schedule.schedule_days : [0, 1, 2, 3, 4, 5, 6]).join(',') },
              { name: 'schedule_timezone', label: '时区（IANA）', value: schedule.schedule_timezone || 'Asia/Shanghai' },
            ], { description: '启用后 Key 只在设定时段可用；停用时段请求会被拒绝。' });
            if (!values) return;
            const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
            const onTime = String(values.schedule_on_time || '').trim();
            const offTime = String(values.schedule_off_time || '').trim();
            const days = [...new Set(String(values.schedule_days || '').split(',').map(item => item.trim()).filter(Boolean).map(Number))];
            if (days.some(day => !Number.isInteger(day) || day < 0 || day > 6)) { await ctx.show('生效日无效', '请使用 0-6 的整数，0 表示周日，多个值用逗号分隔。'); return; }
            if (values.schedule_enabled) {
              if (!timePattern.test(onTime) || !timePattern.test(offTime)) { await ctx.show('时间格式无效', '启用和停用时间请使用 HH:MM 24 小时格式，例如 09:00。'); return; }
              if (!days.length) { await ctx.show('未选择生效日', '启用定时启停时至少选择一个生效日。'); return; }
            }
            const body = {
              schedule_enabled: values.schedule_enabled === true,
              schedule_on_time: timePattern.test(onTime) ? onTime : null,
              schedule_off_time: timePattern.test(offTime) ? offTime : null,
              schedule_days: days.length ? days.sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6],
              schedule_timezone: String(values.schedule_timezone || '').trim() || 'Asia/Shanghai',
            };
            if (!await ctx.confirm('保存定时启停', `${key.name || key.key_prefix}\n状态：${body.schedule_enabled ? '启用' : '关闭'}\n时段：${body.schedule_on_time || '未设置'} – ${body.schedule_off_time || '未设置'}\n生效日：${body.schedule_days.join(', ')}\n时区：${body.schedule_timezone}`)) return;
            await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}/schedule`, body);
            ctx.notify('定时启停设置已保存。'); await ctx.refresh();
          } else if (choice === 'fusion') {
            let config;
            let modelsPayload;
            try {
              [config, modelsPayload] = await Promise.all([
                runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/fusion-config`),
                runtime.client.get(`/api/user/api-keys/${encodeURIComponent(key.id)}/models`),
              ]);
            } catch (error) { await ctx.show('Fusion 配置读取失败', error.message || '无法读取 Fusion 配置或可用模型。'); return; }
            const available = arrayOrEmpty(modelsPayload && modelsPayload.models);
            const labelOf = id => available.find(model => String(model.id) === String(id))?.name || String(id);
            const modelChoice = id => ({ label: `${available.find(model => String(model.id) === String(id))?.provider ? `[${available.find(model => String(model.id) === String(id)).provider}] ` : ''}${labelOf(id)}`, value: String(id) });
            const panel = new Set(arrayOrEmpty(config && config.panel_models).map(String));
            let judge = String(config?.judge_model_id || '');
            let outer = String(config?.outer_model_id || '');
            let fusionEnabled = config?.fusion_enabled !== false;
            let synthesisPrompt = config?.fusion_synthesis_prompt_enabled !== false;
            for (;;) {
              const action = await ctx.choose(`Fusion 配置 · ${key.name || key.key_prefix}`, [
                { label: `面板模型：${panel.size} 个`, value: 'panel' },
                { label: `裁判模型：${judge ? labelOf(judge) : '未设置'}`, value: 'judge' },
                { label: `外层模型：${outer ? labelOf(outer) : '未设置'}`, value: 'outer' },
                { label: `Fusion：${fusionEnabled ? '启用' : '禁用'}`, value: 'enabled' },
                { label: `综合提示净化：${synthesisPrompt ? '开启' : '关闭'}`, value: 'synthesis' },
                { label: '保存 Fusion 配置', value: 'save' },
                { label: '取消', value: 'cancel' },
              ], { description: '面板模型最多 10 个；裁判与外层模型可留空。关闭综合提示净化会保留未经净化的面板内容，存在提示注入风险。' });
              if (!action || action === 'cancel') return;
              if (action === 'panel') {
                if (!available.length) { await ctx.show('没有可用模型', '当前团队没有可用于 Fusion 的模型。'); continue; }
                const picked = await ctx.choose('Fusion 面板模型（多选）', [
                  ...available.map(model => ({ label: `${panel.has(String(model.id)) ? '✓' : '○'} ${model.provider ? `[${model.provider}] ` : ''}${model.name || model.id}`, value: String(model.id) })),
                  { label: '完成面板选择', value: '__done__' },
                ], { description: `已选 ${panel.size} 个，最多 10 个。` });
                if (!picked || picked === '__done__') continue;
                if (panel.has(picked)) panel.delete(picked);
                else if (panel.size >= 10) { await ctx.show('面板已满', 'Fusion 面板最多 10 个模型。'); }
                else panel.add(picked);
                continue;
              }
              if (action === 'judge' || action === 'outer') {
                const picked = await ctx.choose(action === 'judge' ? '选择裁判模型' : '选择外层模型', [
                  { label: '不设置', value: '' },
                  ...available.map(modelChoice),
                ], { description: '留空时使用 Key 的默认路由模型。' });
                if (picked === null) continue;
                if (action === 'judge') judge = picked; else outer = picked;
                continue;
              }
              if (action === 'enabled') { fusionEnabled = !fusionEnabled; continue; }
              if (action === 'synthesis') { synthesisPrompt = !synthesisPrompt; continue; }
              if (action === 'save') {
                const body = {
                  panel_models: [...panel],
                  judge_model_id: judge,
                  outer_model_id: outer,
                  fusion_enabled: fusionEnabled,
                  fusion_synthesis_prompt_enabled: synthesisPrompt,
                };
                if (!await ctx.confirm('保存 Fusion 配置', `${key.name || key.key_prefix}\nFusion：${fusionEnabled ? '启用' : '禁用'}\n面板：${body.panel_models.length ? body.panel_models.map(labelOf).join('、') : '无'}\n裁判：${judge ? labelOf(judge) : '未设置'}\n外层：${outer ? labelOf(outer) : '未设置'}\n综合提示净化：${synthesisPrompt ? '开启' : '关闭'}`)) continue;
                await runtime.client.put(`/api/user/api-keys/${encodeURIComponent(key.id)}/fusion-config`, body);
                ctx.notify('Fusion 配置已保存。'); await ctx.refresh(); return;
              }
            }
          } else if (choice === 'toggle') {
            const enabled = key.enabled === false;
            if (!await ctx.confirm(enabled ? '启用 API Key' : '停用 API Key', `${key.name || key.key_prefix}\n停用后使用该 Key 的客户端将无法调用。`)) return;
            await toggleApiKey(runtime.client, key.id, enabled);
            ctx.notify(`API Key 已${enabled ? '启用' : '停用'}。`);
            await ctx.refresh();
          } else if (choice === 'rename') {
            const name = await ctx.ask('新的 Key 名称', { defaultValue: key.name || '' });
            if (!name) return;
            await renameApiKey(runtime.client, key.id, name);
            ctx.notify('API Key 已重命名。');
            await ctx.refresh();
          } else if (choice === 'delete') {
            if (!await ctx.confirm('删除 API Key', `确认删除「${key.name || key.key_prefix}」？此操作不可恢复。`)) return;
            await deleteApiKey(runtime.client, key.id);
            ctx.notify('API Key 已删除。');
            await ctx.refresh();
          }
        };
        return {
        label: key.name || '未命名',
        hideDetail: true,
        cellColors: {
          name: 'fg',
          masked_key: 'dim',
          status: statusFg,
          model: hasModel ? 'rose' : 'mute',
          requests: 'fg',
          tokens: 'fg',
          points: 'amber',
          expires: 'dim',
          actions: 'rose',
        },
        cells: {
          name: key.name || '未命名', masked_key: maskedKey,
          status, model: modelDisplay,
          requests: `${Number(key.total_requests || 0).toLocaleString()} 次`, tokens: `${formatBigNumber(key.total_tokens)} Token`,
          points: `${formatCost(key.total_cost)} 积分`, expires: expiresDisplay,
          actions: actionHint,
        },
        detail: [
          groupName || '未分组', `创建于 ${formatTime(key.created_at)}`, key.last_used_at ? `最近使用 ${formatTime(key.last_used_at)}` : '尚未使用',
          membership, badges.join(' · '), keyTagsText ? `标签：${keyTagsText}` : '',
          queueLen > 1 ? `模型队列 ${queueLen} 个` : '',
        ].filter(Boolean).join(' · '),
        card: {
          label: key.name || '未命名',
          borderFg: key.enabled === false || expired ? 'line' : daysLeft !== null && daysLeft <= 7 ? 'amber' : 'sage',
          titleSpans: [
            { text: key.enabled === false || expired ? '○ ' : '● ', fg: statusFg },
            { text: key.name || '未命名', fg: key.enabled === false ? 'dim' : 'fg', bold: true },
            ...(key.is_system ? [{ text: ' · 系统', fg: 'rose' }] : []),
            ...((key.key_type === 'co_key' || key.is_co_key) ? [{ text: ' · Co-Key', fg: 'amber' }] : []),
            { text: `  ${status}`, fg: statusFg },
          ],
          lines: [
            { spans: [
              { text: key.last_used_at ? `最近 ${formatTime(key.last_used_at)}` : '尚未使用', fg: 'dim' },
              { text: ` · ${Number(key.total_requests || 0).toLocaleString()} 次`, fg: 'fg' },
              { text: ` · ${formatBigNumber(key.total_tokens)} Token`, fg: 'fg' },
              { text: ` · ${formatCost(key.total_cost)} 积分`, fg: 'amber' },
            ] },
            { spans: [
              { text: maskedKey, fg: 'fg' },
              { text: ` · ${expiresDisplay}`, fg: 'dim' },
              ...(keyTagsText ? [{ text: ` · ${keyTagsText}`, fg: 'rose' }] : []),
            ] },
            { spans: [
              { text: `[ ${modelDisplay} ]`, fg: hasModel ? 'rose' : 'mute' },
              ...(queueLen > 1 ? [{ text: ` +${queueLen - 1}`, fg: 'amber' }] : []),
              { text: `  [ ${actionHint} ]`, fg: 'rose' },
            ] },
          ],
          run: runKeyActions,
        },
        run: runKeyActions,
      };
      });
      const ownedUsageKeys = allKeys.filter(key => key.is_owner !== false);
      const hasAiCapability = key => {
        const permissions = Array.isArray(key?.permissions) ? key.permissions : [];
        return ['gateway.chat', 'gateway.messages', 'gateway.responses', 'gateway.gemini'].some(permission => permissions.includes(permission));
      };
      const groupedNormalKeys = new Map();
      const coKeys = [];
      const nonAiKeys = [];
      for (const key of keys) {
        if (!hasAiCapability(key)) nonAiKeys.push(key);
        else if (key.key_type === 'co_key' || key.is_co_key) coKeys.push(key);
        else {
          const group = String(key.key_group || '').trim() || '未分组';
          if (!groupedNormalKeys.has(group)) groupedNormalKeys.set(group, []);
          groupedNormalKeys.get(group).push(key);
        }
      }
      const totalRequests = ownedUsageKeys.reduce((sum, key) => sum + Number(key.total_requests || 0), 0);
      const totalTokens = ownedUsageKeys.reduce((sum, key) => sum + Number(key.total_tokens || 0), 0);
      const totalCost = ownedUsageKeys.reduce((sum, key) => sum + Number(key.total_cost || 0), 0);
      const tagChips = [{ label: `${!activeTag ? '● ' : '○ '}全部标签`, active: !activeTag, run: async ctx => { runtime.apiKeyTagFilter = ''; await ctx.refresh(); } }, ...tags.map(tag => ({ label: `${String(tag.id) === String(activeTag) ? '● ' : '○ '}${tag.name}`, active: String(tag.id) === String(activeTag), run: async ctx => { runtime.apiKeyTagFilter = String(tag.id); await ctx.refresh(); } }))];
      const enabledKeysCount = allKeys.filter(key => key.enabled !== false).length;
      const disabledKeysCount = allKeys.filter(key => key.enabled === false).length;
      const keyGroupSections = [
        ...[...groupedNormalKeys.entries()].map(([name, grouped]) => ({ title: name, keys: grouped, hint: name === '未分组' ? '仅自己管理的密钥' : 'API Key 分组' })),
        ...(coKeys.length ? [{ title: 'Co-Key', keys: coKeys, hint: '已共享给成员，或由其他用户共享给您' }] : []),
        ...(nonAiKeys.length ? [{ title: '无 AI 功能', keys: nonAiKeys, hint: '未开放 AI 接口，可用于其他已授权功能' }] : []),
      ];
      const visibleRows = new Map(rows.map((row, index) => [String(keys[index]?.id), row]));
      const groupedCards = keyGroupSections.flatMap(group => [
        { label: `${group.title} · ${group.keys.length}`, isGroupHeader: true, spans: [{ text: `▸ ${group.title}`, fg: 'dim', bold: true }, { text: `  ${group.keys.length} 个 · ${group.hint}`, fg: 'mute' }], indent: 0 },
        ...group.keys.map(key => visibleRows.get(String(key.id))?.card).filter(Boolean),
      ]);
      const keyEmptyCard = allKeys.length && (keySearch || activeTag)
        ? { label: '没有匹配的密钥', detail: '试试其他关键词，或清除搜索与标签筛选。', borderFg: 'line' }
        : { label: '暂无 API Key', detail: '点击上方「新建 API Key」创建一个密钥。', borderFg: 'line' };
      const keyCards = groupedCards.length ? groupedCards : [keyEmptyCard];
      return {
        sections: [
          { title: '我的 Key 用量概览', cardColumns: 3, fixedCardColumns: true, cards: [
            kpiCard({ label: '调用次数', icon: '◆', value: totalRequests.toLocaleString(), borderFg: 'rose', valueFg: 'rose' }),
            kpiCard({ label: 'Token 消耗', icon: '◈', value: formatBigNumber(totalTokens), borderFg: 'line', valueFg: 'fg' }),
            kpiCard({ label: '成本', icon: '◎', value: `${formatCost(totalCost)} 积分`, borderFg: 'amber', valueFg: 'amber' }),
          ] },
          { title: '标签筛选', rowLayout: 'chips', rows: tagChips },
          {
            title: 'API Key',
            toolbar: true,
            toolbarBeforeCards: true,
            actionLayout: 'chips',
            hideRows: true,
            cardPickTitle: '选择 API Key',
            columns: [
              { key: 'name', label: '名称', ratio: 0.14 }, { key: 'masked_key', label: 'Key 掩码', ratio: 0.14 }, { key: 'status', label: '状态', ratio: 0.08 },
              { key: 'model', label: '当前模型', ratio: 0.15 }, { key: 'requests', label: '请求数', ratio: 0.09 }, { key: 'tokens', label: 'Token 消耗', ratio: 0.1 },
              { key: 'points', label: '积分消耗', ratio: 0.1 }, { key: 'expires', label: '有效期', ratio: 0.1 }, { key: 'actions', label: '操作', ratio: 0.1 },
            ],
            description: `${keys.length}/${allKeys.length} 个（启用 ${enabledKeysCount} · 停用 ${disabledKeysCount}）${activeTag ? ` · ${tags.find(tag => String(tag.id) === String(activeTag))?.name || activeTag}` : ''}${keySearch ? ` · ${keySearch}` : ''}`,
            cards: keyCards,
            rows: rows.length ? rows : [{ label: allKeys.length && (keySearch || activeTag) ? '没有匹配的密钥，请清除搜索或标签筛选。' : '暂无 API Key。' }],
          },
          {
            title: 'OAuth 授权',
            description: authorizations.length ? `${authorizations.length} 个应用或设备具有活跃授权。` : (authorizationsResult.status === 'rejected' ? '当前会话无法读取 OAuth 授权列表。' : '暂无活跃授权。'),
            rows: authorizations.map(auth => {
              const app = auth.client_name || auth.name || auth.client_id || 'OAuth 客户端';
              const fallbackId = String(auth.id || '').replace(/^app:/, '').slice(-6);
              const device = auth.device_label || auth.device_name || (fallbackId ? `设备 #${fallbackId}` : '设备');
              const id = auth.device_id ? ` · ${auth.device_id}` : (auth.device_name && fallbackId ? ` · #${fallbackId}` : '');
              const scopes = Array.isArray(auth.scopes)
                ? auth.scopes
                : String(auth.scopes || auth.scope || '').split(/\s+/).filter(Boolean);
              return {
                label: `${app} · ${device}${id}`,
                detail: `授权时间 ${formatTime(auth.authorized_at || auth.created_at)} · 范围 ${scopes.join(', ') || '默认'}`,
                run: async ctx => {
                  const allDevices = auth.legacy_merged === true || !String(auth.id || '').startsWith('app:');
                  const warning = allDevices ? '该应用的所有访问令牌立即失效。' : '该设备的访问令牌立即失效。';
                  if (!await ctx.confirm('吊销 OAuth 授权', `${app}${allDevices ? '' : ` · ${device}${id}`}\n${warning}`)) return;
                  await runtime.client.post('/oauth/authorizations/revoke', { id: String(auth.id).startsWith('app:') ? auth.id : Number(auth.id) });
                  ctx.notify('OAuth 授权已吊销。');
                  await ctx.refresh();
                },
              };
            }),
          },
        ],
        actions: [
          { label: keySearch ? '清除 Key 搜索' : '搜索 API Key', toolbar: true, run: async ctx => { runtime.apiKeySearch = keySearch ? '' : String(await ctx.ask('搜索 Key 名称、模型、标签或成员', { defaultValue: runtime.apiKeySearch || '' }) || '').trim(); await ctx.refresh(); } },
          { label: '新建/编辑 Key 标签', run: async ctx => { const choice = await ctx.choose('API Key 标签管理', [{ label: '新建标签', value: 'create' }, ...tags.map(tag => ({ label: `编辑 ${tag.name}`, value: `edit:${tag.id}` })), ...tags.map(tag => ({ label: `删除 ${tag.name}`, value: `delete:${tag.id}` }))]); if (!choice) return; if (choice === 'create') { const values = await ctx.form('新建 Key 标签', [{ name: 'name', label: '名称' }, { name: 'color', label: '颜色', value: '#3b82f6' }]); if (!values || !String(values.name || '').trim()) return; await runtime.client.post('/api/user/key-tags', values); ctx.notify('标签已创建。'); await ctx.refresh(); return; } const [action, id] = choice.split(':'); const tag = tags.find(item => String(item.id) === id); if (action === 'edit') { const values = await ctx.form('编辑 Key 标签', [{ name: 'name', label: '名称', value: tag.name }, { name: 'color', label: '颜色', value: tag.color || '#3b82f6' }]); if (!values) return; await runtime.client.put(`/api/user/key-tags/${id}`, values); ctx.notify('标签已更新。'); await ctx.refresh(); } if (action === 'delete') { if (!await ctx.confirm('删除 Key 标签', `删除「${tag.name}」？关联的 Key 标签会一起移除。`)) return; await runtime.client.delete(`/api/user/key-tags/${id}`); ctx.notify('标签已删除。'); runtime.apiKeyTagFilter = ''; await ctx.refresh(); } } },
          { label: '调整 Key 顺序', disabled: allKeys.length < 2, run: async ctx => {
            const picked = await ctx.choose('选择要移动的 API Key', allKeys.map((key, index) => ({ label: `${index + 1}. ${key.name || key.key_prefix || key.id}`, value: key.id })));
            if (picked === null) return;
            const index = allKeys.findIndex(key => String(key.id) === String(picked));
            if (index < 0) return;
            const direction = await ctx.choose(`移动「${allKeys[index].name || allKeys[index].key_prefix || allKeys[index].id}」`, [{ label: '上移', value: 'up' }, { label: '下移', value: 'down' }]);
            if (!direction) return;
            const target = direction === 'up' ? index - 1 : index + 1;
            if (target < 0 || target >= allKeys.length) { await ctx.show('无法移动', direction === 'up' ? '该 Key 已在列表最前。' : '该 Key 已在列表最后。'); return; }
            const ordered = allKeys.map(key => key.id);
            [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
            await runtime.client.put('/api/user/api-keys/reorder', { orderedIds: ordered });
            ctx.notify('API Key 顺序已保存。'); await ctx.refresh();
          } },
          { label: '新建 API Key', toolbar: true, run: async ctx => {
            const values = await ctx.form('新建 API Key', [
              { name: 'name', label: '名称', value: 'CrewRouter CLI' },
              { name: 'expiresIn', label: '有效小时数（留空永久）', value: '' },
              { name: 'customModelName', label: '自定义模型名（可选）', value: '' },
            ], { description: '创建后原始 Key 会显示一次；发起者之后仍可查看明文。默认权限与服务器一致，仅开放模型网关调用。', submitLabel: '继续' });
            if (!values) return;
            let permissions;
            try {
              const catalog = await loadPermissionCatalog(runtime);
              permissions = await chooseApiKeyPermissions(ctx, catalog, catalog.defaultPermissions);
            } catch (error) { await ctx.show('API Key 权限目录不可用', `无法安全读取服务器权限目录，未创建 Key：${error.message}`); return; }
            if (!await ctx.confirm('确认创建 API Key', `名称：${values.name || 'CrewRouter CLI'}\n有效期：${values.expiresIn ? `${values.expiresIn} 小时` : '永久'}\n权限：${permissions.length} 项。原始 Key 会显示一次，请立即保存。`)) return;
            const result = await runtime.client.post('/api/user/api-keys', {
              name: values.name || 'CrewRouter CLI',
              ...(values.expiresIn ? { expiresIn: Number(values.expiresIn) } : {}),
              ...(values.customModelName ? { customModelName: values.customModelName } : {}),
              permissions,
            });
            await ctx.show('API Key 已创建', `${result.name || values.name}\n\n${result.key || result.key_value || '响应未返回原始 Key'}\n\n请立即保存；之后仍可由发起者查看明文。`);
            await ctx.refresh();
          } },
          { label: '刷新', run: ctx => ctx.refresh() },
        ],
      };
    },
  };
}

module.exports = { providersPage, myUpstreamPage, providerTagsPage, modelsPage, keysPage };
