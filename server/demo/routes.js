const express = require('express');
const router = express.Router();
const data = require('./data');
const { sendUsageLogsCsv } = require('../utils/usage-logs-export');

// ========== 用户路由 ==========

// 模型列表
router.get('/models', (req, res) => {
  res.json(data.myTeamModels());
});

// API 密钥
router.get('/api-keys', (req, res) => {
  const models = data.myTeamModels();
  const modelById = new Map(models.map(model => [String(model.id), model]));
  const withModelIcon = (item, modelId = item?.model_id || item?.id) => ({
    ...item,
    series_icon_url: modelById.get(String(modelId))?.series_icon_url || item?.series_icon_url || ''
  });
  const keys = data.apiKeys().map(key => ({
    ...key,
    current_model_series_icon_url: key.current_model_id
      ? (modelById.get(String(key.current_model_id))?.series_icon_url || key.current_model_series_icon_url || '')
      : '',
    model_queue: Array.isArray(key.model_queue) ? key.model_queue.map(item => withModelIcon(item)) : key.model_queue,
    harness_models: Array.isArray(key.harness_models) ? key.harness_models.map(item => withModelIcon(item)) : key.harness_models,
    request_model_bindings: Array.isArray(key.request_model_bindings)
      ? key.request_model_bindings.map(item => withModelIcon(item))
      : key.request_model_bindings
  }));
  res.json(keys);
});

// 创建 API 密钥（演示模式返回成功）
router.post('/api-keys', (req, res) => {
  res.json({ success: true, id: 999, key_prefix: 'sk-demo-new', key_value: 'sk-demo-new-xxxxxxxxxxxx' });
});

// 删除 API 密钥
router.delete('/api-keys/:id', (req, res) => {
  res.json({ success: true });
});

// 更新 API 密钥
router.put('/api-keys/:id', (req, res) => {
  res.json({ success: true });
});

// API 密钥用量
router.get('/api-keys/:id/usage', (req, res) => {
  const id = String(req.params.id);
  res.json(data.usageLogs(1, 50).logs.filter(log => String(log.api_key_id) === id));
});

// API 密钥模型绑定（有序队列）
router.get('/api-keys/:id/models', (req, res) => {
  const key = data.apiKeys().find(k => String(k.id) === String(req.params.id));
  const queueIds = Array.isArray(key?.model_queue) && key.model_queue.length
    ? key.model_queue.map(m => String(m.model_id || m.id || m))
    : (key?.current_model_id ? [String(key.current_model_id)] : []);
  const queueSet = new Set(queueIds);
  const models = data.myTeamModels().map(m => ({
    ...m,
    assigned: queueSet.has(String(m.id)),
    sort_order: queueIds.indexOf(String(m.id))
  }));
  const queue = queueIds.map((id, idx) => {
    const found = data.myTeamModels().find(m => String(m.id) === id);
    return {
      model_id: id,
      id,
      name: found?.name || id,
      series_icon_url: found?.series_icon_url || '',
      sort_order: idx
    };
  });
  res.json({ models, queue });
});

// 更新 API 密钥模型绑定（兼容 modelId / modelIds）
router.put('/api-keys/:id/models', (req, res) => {
  const key = data.apiKeys().find(k => String(k.id) === String(req.params.id));
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  let ordered = [];
  if (Array.isArray(req.body?.modelIds)) {
    ordered = req.body.modelIds.map(String).filter(Boolean);
  } else if (req.body?.modelId) {
    ordered = [String(req.body.modelId)];
  }
  const models = data.myTeamModels();
  const currentModel = models.find(model => String(model.id) === String(ordered[0] || ''));
  key.current_model_id = ordered[0] || null;
  key.current_model_name = currentModel?.name || ordered[0] || null;
  key.current_model_series_icon_url = currentModel?.series_icon_url || '';
  key.model_queue = ordered.map((id, idx) => {
    const model = models.find(item => String(item.id) === id);
    return {
      model_id: id,
      name: model?.name || id,
      series_icon_url: model?.series_icon_url || '',
      sort_order: idx
    };
  });
  res.json({
    success: true,
    modelIds: ordered,
    current_model_id: ordered[0] || null,
    current_model_series_icon_url: key.current_model_series_icon_url,
  });
});

// 请求模型名映射（演示模式：内存读写，结构与生产接口一致）
const { HARNESS_SOURCES, isHarnessSource, sourceLabel } = require('../utils/request-source');
const { normalizeRequestModelBindings } = require('../utils/request-model-bindings');

function demoBindingModels() {
  return data.myTeamModels()
    .filter(model => model.id !== 'fusion')
    .map(model => ({
      id: model.id,
      name: model.name,
      alias: model.alias || null,
      upstream_model_id: model.upstream_model_id || null,
      series_icon_url: model.series_icon_url || '',
    }));
}

function demoRequestModelBindings(key) {
  if (!Array.isArray(key.request_model_bindings)) key.request_model_bindings = [];
  return key.request_model_bindings;
}

router.get('/api-keys/:id/request-model-bindings', (req, res) => {
  const key = data.apiKeys().find(k => String(k.id) === String(req.params.id));
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  res.json({
    bindings: demoRequestModelBindings(key).map(binding => {
      const model = data.myTeamModels().find(item => item.id === binding.model_id);
      return {
        request_model_name: binding.request_model_name,
        requestModelName: binding.request_model_name,
        harness: binding.harness || null,
        model_id: binding.model_id,
        modelId: binding.model_id,
        name: model?.name || binding.model_id,
        provider_name: model?.provider_name || '',
        providerName: model?.provider_name || '',
        series_icon_url: model?.series_icon_url || '',
        created_at: binding.created_at || null,
        createdAt: binding.created_at || null,
        last_used_at: binding.last_used_at || null,
        lastUsedAt: binding.last_used_at || null,
      };
    }),
    models: demoBindingModels(),
    available_harnesses: HARNESS_SOURCES.map(harness => ({ id: harness, label: sourceLabel(harness) }))
  });
});

router.put('/api-keys/:id/request-model-bindings', (req, res) => {
  const key = data.apiKeys().find(k => String(k.id) === String(req.params.id));
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  const parsed = normalizeRequestModelBindings(req.body?.bindings, { isHarnessSource, harnessSources: HARNESS_SOURCES });
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const models = data.myTeamModels();
  for (const binding of parsed.bindings) {
    if (!models.some(model => model.id === binding.modelId)) {
      return res.status(400).json({ error: `模型不存在: ${binding.modelId}` });
    }
  }
  const existing = new Map(demoRequestModelBindings(key).map(binding => [
    `${binding.harness || ''}:${String(binding.request_model_name || '').toLowerCase()}`,
    binding,
  ]));
  key.request_model_bindings = parsed.bindings.map(binding => {
    const previous = existing.get(`${binding.harness || ''}:${binding.requestModelName}`);
    return {
      request_model_name: binding.requestModelName,
      harness: binding.harness,
      model_id: binding.modelId,
      created_at: previous?.created_at || new Date().toISOString(),
      last_used_at: previous?.last_used_at || null,
    };
  });
  res.json({
    success: true,
    bindings: key.request_model_bindings.map(binding => {
      const model = models.find(item => item.id === binding.model_id);
      return {
        request_model_name: binding.request_model_name,
        requestModelName: binding.request_model_name,
        harness: binding.harness,
        model_id: binding.model_id,
        modelId: binding.model_id,
        name: model?.name || binding.model_id,
        provider_name: model?.provider_name || '',
        providerName: model?.provider_name || '',
        series_icon_url: model?.series_icon_url || '',
        created_at: binding.created_at,
        createdAt: binding.created_at,
        last_used_at: binding.last_used_at,
        lastUsedAt: binding.last_used_at,
      };
    }),
  });
});

// 模型库路由参数（演示设置仅保存在内存中）
const { routeParameterOptions, parseRouteParameters } = require('../utils/route-parameters');
const demoRouteParameters = new Map();

router.get('/api-keys/:id/route-parameters', (req, res) => {
  const key = data.apiKeys().find(item => String(item.id) === req.params.id);
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  const models = new Map(data.myTeamModels().map(model => [model.id, model]));
  const boundIds = new Set([
    key.current_model_id,
    ...(key.model_queue || []).map(item => item.model_id),
    ...(key.harness_models || []).map(item => item.model_id),
    ...demoRequestModelBindings(key).map(item => item.model_id),
  ]);
  const saved = demoRouteParameters.get(key.id);
  return res.json({ models: [...boundIds].map(id => models.get(id)).filter(Boolean).map(model => ({
    id: model.id, name: model.name, provider_name: model.provider_name,
    series_icon_url: model.series_icon_url || '',
    options: routeParameterOptions(model.upstream_model_id || model.id, model.provider === 'anthropic' ? 'anthropic' : 'openai'),
    settings: saved?.get(model.id) || {},
  })) });
});

router.put('/api-keys/:id/route-parameters', (req, res) => {
  const key = data.apiKeys().find(item => String(item.id) === req.params.id);
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  const model = data.myTeamModels().find(item => item.id === req.body?.modelId);
  if (!model) return res.status(404).json({ error: '模型不存在' });
  const options = routeParameterOptions(model.upstream_model_id || model.id, model.provider === 'anthropic' ? 'anthropic' : 'openai');
  const settings = parseRouteParameters(req.body.settings, options);
  if (!settings) return res.status(400).json({ error: '模型不支持所选的路由参数' });
  if (!demoRouteParameters.has(key.id)) demoRouteParameters.set(key.id, new Map());
  demoRouteParameters.get(key.id).set(model.id, settings);
  return res.json({ success: true, settings, series_icon_url: model.series_icon_url || '' });
});

// Fusion 配置
router.get('/api-keys/:id/fusion-config', (req, res) => {
  res.json({ enabled: false, panels: [] });
});

router.put('/api-keys/:id/fusion-config', (req, res) => {
  res.json({ success: true });
});

// 签名核心延迟加载：单独加载演示数据/路由时不初始化生产连接池。
function demoSignatureInput(body, { key = false, partial = false } = {}) {
  const { validateSignatureEnabled, validateSignatureTriState, validateSignatureTemplate } = require('../utils/api-signature');
  const result = {};
  for (const field of ['enabled', 'template']) {
    const names = [field, `signature_${field}`, `${key ? 'key' : 'api'}_signature_${field}`]
      .filter(name => Object.prototype.hasOwnProperty.call(body || {}, name));
    if (!names.length && partial) continue;
    if (!names.length || names.some(name => body[name] === undefined)) {
      throw Object.assign(new Error(`完整 PUT 必须提供 ${field}`), { status: 400, code: 'missing_signature_field' });
    }
    const validate = field === 'template' ? validateSignatureTemplate : key ? validateSignatureTriState : validateSignatureEnabled;
    const values = names.map(name => validate(body[name]));
    if (values.some(value => value !== values[0])) {
      throw Object.assign(new Error(`签名字段 ${field} 的新旧值冲突`), { status: 400, code: 'conflicting_signature_fields' });
    }
    result[field] = values[0];
  }
  return result;
}

function demoSignatureResponse(key) {
  const { resolveSignatureConfig } = require('../utils/api-signature');
  const config = resolveSignatureConfig({ key, user: data.settings() });
  return {
    enabled: config.keyEnabled, template: config.keyTemplate,
    key_signature_enabled: config.keyEnabled, key_signature_template: config.keyTemplate,
    user_signature_enabled: config.userEnabled, user_signature_template: config.userTemplate,
    inherited: { enabled: config.userEnabled, template: config.userTemplate },
    effective: { enabled: config.enabled, template: config.template, source: config.source }
  };
}

router.get('/api-keys/:id/signature', (req, res) => {
  const key = data.apiKeys().find(k => String(k.id) === String(req.params.id));
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  res.json(demoSignatureResponse(key));
});

router.put('/api-keys/:id/signature', (req, res) => {
  const key = data.apiKeys().find(k => String(k.id) === String(req.params.id));
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  try {
    const settings = demoSignatureInput(req.body, { key: true });
    key.signature_enabled = settings.enabled;
    key.signature_template = settings.template || null;
    res.json({ success: true, ...demoSignatureResponse(key) });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message, code: error.code });
  }
});

router.get('/signature', (req, res) => {
  const { DEFAULT_TEMPLATE, SIGNATURE_VARIABLES, normalizeSignatureTemplate } = require('../utils/api-signature');
  const settings = data.settings();
  res.json({
    enabled: settings.api_signature_enabled === true,
    template: normalizeSignatureTemplate(settings.api_signature_template),
    ...settings,
    defaults: { template: DEFAULT_TEMPLATE, variables: SIGNATURE_VARIABLES }
  });
});

router.put('/signature', (req, res) => {
  try {
    const settings = demoSignatureInput(req.body);
    data.updateSignatureSettings(settings);
    res.json({ success: true, ...settings, ...data.settings() });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message, code: error.code });
  }
});

// 启用/禁用
router.put('/api-keys/:id/enabled', (req, res) => {
  res.json({ success: true });
});

// 吞图
router.put('/api-keys/:id/swallow-images', (req, res) => {
  res.json({ success: true, swallow_images: !!req.body?.swallow_images });
});

router.put('/api-keys/:id/crewrouter-commands', (req, res) => {
  res.json({ success: true, crewrouter_commands: !!req.body?.crewrouter_commands });
});

// 调度配置
router.get('/api-keys/:id/schedule', (req, res) => {
  res.json({ schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null });
});

router.put('/api-keys/:id/schedule', (req, res) => {
  res.json({ success: true });
});

// Key 配置
// 演示：返回和真实接口同样结构的 Claude 配置（main 上演示接口缺 env，额度脚本 / 客户端配置会报错）
router.get('/api-keys/:id/config', (req, res) => {
  const key = data.apiKeys().find(k => String(k.id) === String(req.params.id));
  if (!key) return res.status(404).json({ error: '密钥不存在' });
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  const modelName = 'claude-fable-5';
  res.json({
    env: {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: key.key_value,
      ANTHROPIC_MODEL: modelName,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: modelName,
      ANTHROPIC_DEFAULT_SONNET_MODEL: modelName,
      ANTHROPIC_DEFAULT_OPUS_MODEL: modelName
    },
    model: modelName,
    effortLevel: 'high'
  });
});

// 使用统计
router.get('/usage', (req, res) => {
  res.json(data.usageLogs(1, 50).logs);
});

// 项目工作与消息结构统计
router.get('/project-stats', (req, res) => res.json(data.projectStats()));
router.get('/message-stats', (req, res) => res.json(data.messageStats()));

// 延迟与吞吐统计
router.get('/stats/latency', (req, res) => {
  res.json(data.latencyStats(req.query));
});

// 详细统计（区分管理后台和用户控制台）
router.get('/stats', (req, res) => {
  if (req.baseUrl === '/api/admin') {
    res.json(data.adminStats());
  } else {
    res.json(data.stats(req.query));
  }
});

// 统计筛选选项
router.get('/stats/filters', (req, res) => {
  res.json(data.statsFilters());
});

// demo 接口缺路由：多维分析（返回结构与 server/utils/multi-dimension-stats.js 一致，示例数据）
router.get('/stats/multi-dimension', (req, res) => {
  const ALLOWED = ['project', 'source', 'model', 'provider', 'key', 'user', 'team'];
  const raw = req.query.dimensions === undefined ? 'model' : String(req.query.dimensions);
  const dimensions = raw.split(',').map(d => d.trim());
  if (!dimensions.length || new Set(dimensions).size !== dimensions.length || dimensions.some(d => !ALLOWED.includes(d))) return res.status(400).json({ error: '无效的分析维度' });
  const metric = req.query.metric === undefined ? 'requests' : req.query.metric;
  if (!['requests', 'tokens', 'cost'].includes(metric)) return res.status(400).json({ error: '无效的统计指标' });
  const stats = data.stats(req.query);
  const total = stats.summary || {};
  const share = (list, key) => { const sum = list.reduce((a, r) => a + (Number(r[key]) || 0), 0) || 1; return list.map(r => (Number(r[key]) || 0) / sum); };
  const fromRows = (list, value, name) => { const w = share(list, 'requests'); return list.map((r, i) => ({ value: r[value], name: r[name], w: w[i] })).filter(o => o.w > 0); };
  const options = {
    model: fromRows(stats.byModel || [], 'model_id', 'model_name'),
    source: fromRows((stats.bySource || []).filter(r => r.requests > 0), 'request_source', 'request_source'),
    key: fromRows(stats.byApiKey || [], 'key_id', 'key_name'),
    provider: [{ value: 'openai', name: 'OpenAI', w: 0.5 }, { value: 'anthropic', name: 'Anthropic', w: 0.35 }, { value: 'deepseek', name: 'DeepSeek', w: 0.15 }],
    project: [{ value: '/workspace/crewrouter', name: '/workspace/crewrouter', w: 0.52 }, { value: '/workspace/plugin-lab', name: '/workspace/plugin-lab', w: 0.31 }, { value: '__unknown__', name: '未识别项目', w: 0.17 }],
    user: [{ value: 1, name: 'Demo User', w: 1 }],
    team: [{ value: 1, name: 'Demo Team', w: 1 }],
  };
  let combos = [{ labels: [], values: [], w: 1 }];
  dimensions.forEach(d => { combos = combos.flatMap(c => options[d].map(o => ({ labels: [...c.labels, o.name], values: [...c.values, o.value], w: c.w * o.w }))); });
  const rows = combos.map(c => ({
    labels: c.labels, values: c.values,
    requests: Math.round((total.total_requests || 0) * c.w),
    tokens: Math.round((total.total_tokens || 0) * c.w),
    cost: parseFloat(((total.total_cost || 0) * c.w).toFixed(6)),
  })).filter(r => r.requests > 0).sort((a, b) => b[metric] - a[metric]).slice(0, 30);
  res.json({ dimensions, metric, rows });
});

router.get('/stats/multi/filters', (req, res) => {
  const filters = data.statsFilters();
  res.json({ users: data.adminUsers().map(u => ({ id: u.id, name: u.username })), teams: data.adminTeams().map(t => ({ id: t.id, name: t.name })), groups: data.adminGroups().map(g => ({ id: g.id, name: g.name })), models: filters.models.map(m => ({ id: m.model_id, name: m.name })), providers: filters.providers.map(p => ({ id: p.provider_id, name: p.name })), sources: ['codex', 'claude_code', 'opencode', 'qwen_code'].map(id => ({ id, name: id })), projects: [{ id: '/workspace/crewrouter', name: '/workspace/crewrouter' }, { id: '/workspace/plugin-lab', name: '/workspace/plugin-lab' }] });
});

router.get('/stats/multi', (req, res) => {
  const stats = data.adminStats();
  res.json({ summary: { requests: 12400, tokens: 5250000, cost: 18.64 }, rows: stats.byModel.map(item => ({ ...item, request_source: 'codex', workspace_path: '/workspace/crewrouter', user_name: 'Demo User', team_name: 'Demo Team', group_name: '标准组' })) });
});

// 余额
router.get('/balance', (req, res) => {
  res.json(data.balance());
});

// 兑换码余额
router.get('/code-balances', (req, res) => {
  res.json(data.codeBalances());
});

// 产品
router.get('/products', (req, res) => {
  res.json(data.products());
});

// 头像上传（演示模式返回成功）
router.post('/avatar', (req, res) => {
  res.json({ success: true, avatar: null });
});

// 旧用户设置保持部分更新语义，验证完毕后再一次保存。
router.put('/settings', (req, res) => {
  try {
    const body = req.body || {};
    const legacy = Object.fromEntries(['api_signature_enabled', 'api_signature_template']
      .filter(name => Object.prototype.hasOwnProperty.call(body, name)).map(name => [name, body[name]]));
    const update = demoSignatureInput(legacy, { partial: true });
    if (Object.keys(update).length) {
      const current = data.settings();
      data.updateSignatureSettings({ enabled: current.api_signature_enabled, template: current.api_signature_template, ...update });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message, code: error.code });
  }
});

// 兑换码
router.post('/redeem', (req, res) => {
  res.json({ success: false, error: '演示模式下无法兑换' });
});

// 文档内容
router.get('/docs-content', (req, res) => {
  res.json(data.docsContent());
});

// 模型库
// demo 下同时挂载在 /api/user 与 /api/admin，管理端模型库需要独立的供应商/模型目录契约
const demoAdminModelState = {
  systemEnabled: null,
  teamGrants: new Map(),
};

function getDemoSystemEnabled() {
  if (!demoAdminModelState.systemEnabled) {
    demoAdminModelState.systemEnabled = new Map(data.adminModels().map(m => [m.id, m.enabled !== false]));
  }
  return demoAdminModelState.systemEnabled;
}

function getDemoTeamGrants(teamId) {
  const tid = String(teamId || '1');
  if (!demoAdminModelState.teamGrants.has(tid)) {
    demoAdminModelState.teamGrants.set(tid, new Set(data.adminModels().filter(m => m.enabled !== false).map(m => m.id)));
  }
  return demoAdminModelState.teamGrants.get(tid);
}

function buildDemoAdminLibrary(query) {
  const view = query.view === 'models' || query.mode === 'models' ? 'models' : 'providers';
  const teamId = query.teamId ? String(query.teamId) : '';
  const sysMap = getDemoSystemEnabled();
  const teamGrants = teamId ? getDemoTeamGrants(teamId) : null;
  const providerEnabled = p => p.enabled !== false;
  const allModels = data.adminModels().map(m => {
    const p = data.adminProviders().find(pr => pr.id === m.provider);
    const provider_enabled = p ? providerEnabled(p) : true;
    const system_enabled = sysMap.get(m.id) ?? (m.enabled !== false);
    const team_enabled = teamGrants ? teamGrants.has(m.id) : null;
    const pass = !/haiku/i.test(m.id);
    return {
      ...m,
      model_id: m.id,
      provider_id: m.provider,
      enabled: system_enabled,
      system_enabled,
      provider_enabled,
      team_enabled,
      test_ok: pass ? true : false,
      test_status: pass ? 'ok' : 'failed',
      test_latency_ms: pass ? (120 + (m.id.length * 37) % 380) : null,
      test_tokens_per_second: pass ? Number((35 + (m.id.length * 7) % 45) + 0.5) : null,
      tags: [],
    };
  });
  const q = String(query.q || '').trim().toLowerCase();
  const filteredModels = allModels.filter(m => {
    if (query.provider && m.provider !== query.provider && m.provider_id !== query.provider) return false;
    if (query.series && m.series !== query.series) return false;
    if (q && !`${m.name} ${m.alias || ''} ${m.provider_name} ${m.id}`.toLowerCase().includes(q)) return false;
    if (query.systemEnabled && String(m.system_enabled) !== query.systemEnabled) return false;
    if (teamId && query.teamEnabled && String(m.team_enabled) !== query.teamEnabled) return false;
    if (query.test === 'pass' && !m.test_ok) return false;
    if (query.test === 'fail' && m.test_ok !== false) return false;
    if (query.test === 'untested' && m.test_ok != null) return false;
    if (query.free === 'true' && !(Number(m.input_price_per_1k_tokens || 0) === 0 && Number(m.output_price_per_1k_tokens || 0) === 0)) return false;
    return true;
  });

  const page = Math.max(1, Number(query.page || 1));
  const limit = Math.max(1, Number(query.limit || (view === 'models' ? 24 : 20)));
  const sort = query.sort || 'name';
  const sortModels = list => [...list].sort((a, b) => {
    if (sort === 'price_asc') return Number(a.input_price_per_1k_tokens || 0) - Number(b.input_price_per_1k_tokens || 0);
    if (sort === 'price_desc') return Number(b.input_price_per_1k_tokens || 0) - Number(a.input_price_per_1k_tokens || 0);
    if (sort === 'test_latency') return Number(b.test_latency_ms || 999999) - Number(a.test_latency_ms || 999999);
    if (sort === 'newest') return String(b.created_at || '').localeCompare(String(a.created_at || ''));
    return sort === 'name_desc'
      ? String(b.name).localeCompare(String(a.name))
      : String(a.name).localeCompare(String(b.name));
  });

  const ps = data.adminProviders().map(p => {
    const pm = filteredModels.filter(m => m.provider_id === p.id);
    return {
      ...p,
      provider_id: p.id,
      provider_name: p.name,
      provider_enabled: providerEnabled(p),
      model_count: pm.length,
      system_enabled_count: pm.filter(m => m.system_enabled).length,
      team_enabled_count: teamId ? pm.filter(m => m.team_enabled).length : 0,
      tags: [],
    };
  }).filter(p => {
    if (query.provider && p.id !== query.provider && p.provider_name !== query.provider) return false;
    if (q && !pmHasProviderMatch(p, allModels, filteredModels, q)) return false;
    return p.model_count > 0 || (query.provider && (p.id === query.provider || p.provider_name === query.provider));
  });

  const stats = {
    provider_count: view === 'providers' ? ps.length : new Set(filteredModels.map(m => m.provider_id)).size,
    model_count: filteredModels.length,
    system_enabled_count: filteredModels.filter(m => m.system_enabled).length,
    team_enabled_count: teamId ? filteredModels.filter(m => m.team_enabled).length : null,
    available_count: filteredModels.filter(m => m.system_enabled && m.provider_enabled && (!teamId || m.team_enabled)).length,
  };
  const seriesNames = [...new Set(allModels.map(m => m.series).filter(Boolean))].sort();
  const base = {
    view,
    team_id: teamId ? Number(teamId) || teamId : null,
    gateways: [],
    stats,
    provider_options: ps.map(p => ({ provider_id: p.id, id: p.id, provider_name: p.name, name: p.name })),
    series_options: seriesNames.map(name => ({ value: name, name, label: name, series: name })),
  };
  if (view === 'models') {
    const sorted = sortModels(filteredModels);
    const items = sorted.slice((page - 1) * limit, page * limit);
    return { ...base, items, total: sorted.length, page, limit };
  }
  const sortedP = [...ps].sort((a, b) => sort === 'name_desc' ? String(b.name).localeCompare(String(a.name)) : String(a.name).localeCompare(String(b.name)));
  const items = sortedP.slice((page - 1) * limit, page * limit);
  return { ...base, items, providers: sortedP, total: sortedP.length, page, limit };
}

function pmHasProviderMatch(p, allModels, filteredModels, q) {
  if (String(p.name).toLowerCase().includes(q)) return filteredModels.some(m => m.provider_id === p.id) || true;
  return filteredModels.some(m => m.provider_id === p.id);
}

router.get('/model-library', (req, res) => {
  if (req.baseUrl === '/api/admin') return res.json(buildDemoAdminLibrary(req.query));
  const library = data.modelLibrary();
  res.json({
    ...library,
    available_series: library.available_series || [],
    total_models: library.total_models || 0
  });
});

router.post('/models/batch-update', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const enabled = req.body?.enabled !== false;
  const sysMap = getDemoSystemEnabled();
  ids.forEach(id => sysMap.set(String(id), enabled));
  res.json({ success: true, updated: ids.length, cleared_keys: 0 });
});

router.put('/teams/:teamId/models/:modelId', (req, res) => {
  const grants = getDemoTeamGrants(req.params.teamId);
  if (req.body?.enabled !== false) grants.add(String(req.params.modelId));
  else grants.delete(String(req.params.modelId));
  res.json({ success: true, enabled: req.body?.enabled !== false });
});

router.post('/teams/:teamId/models/batch', (req, res) => {
  const grants = getDemoTeamGrants(req.params.teamId);
  const ids = Array.isArray(req.body?.modelIds) ? req.body.modelIds : [];
  ids.forEach(id => req.body?.enabled !== false ? grants.add(String(id)) : grants.delete(String(id)));
  res.json({ success: true, updated: ids.length, cleared_keys: 0 });
});

// 模型库全局搜索（demo）
router.get('/model-library/search', (req, res) => {
  // 演示：和真实接口一样支持 q / provider / series / test / tag / sort（main 上演示接口只认 q，选模型面板的测试筛选和排序看起来没用）
  const q = String(req.query.q || req.query.search || '').trim().toLowerCase();
  const providerFilter = String(req.query.provider || 'all');
  const providerIdFilter = String(req.query.provider_id || '').trim();
  const teamIdFilter = String(req.query.team_id || '').trim();
  const formatFilter = String(req.query.format || 'all').toLowerCase();
  const series = String(req.query.series || 'all');
  const testFilter = String(req.query.test || 'all');
  const tagFilter = String(req.query.tag || 'all');
  const sort = String(req.query.sort || 'default');
  const starredOnly = req.query.starred === '1' || req.query.starred === 'true';
  const freeOnly = req.query.free === '1' || req.query.free === 'true';
  const seen = new Set();
  let models = [];
  for (const team of data.modelLibrary().teams || []) {
    for (const provider of team.providers || []) {
      for (const m of provider.models || []) {
        const key = `${provider.provider_id}:${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        models.push({ ...m, provider_id: provider.provider_id, provider_name: provider.provider_name, provider_format: provider.format || '', provider_tags: provider.tags || [], team_id: team.team_id, team_name: team.team_name });
      }
    }
  }
  if (q) models = models.filter(m => [m.id, m.name, m.alias, m.series, m.description, m.provider_name, m.team_name].some(v => String(v || '').toLowerCase().includes(q)));
  if (providerIdFilter && providerIdFilter !== 'all') models = models.filter(m => String(m.provider_id) === providerIdFilter);
  else if (providerFilter !== 'all') models = models.filter(m => m.provider_name === providerFilter || String(m.provider_id) === providerFilter);
  if (teamIdFilter && teamIdFilter !== 'all') models = models.filter(m => String(m.team_id) === teamIdFilter);
  if (formatFilter && formatFilter !== 'all') models = models.filter(m => String(m.provider_format || '').toLowerCase() === formatFilter);
  if (starredOnly) models = models.filter(m => m.is_starred);
  if (freeOnly) models = models.filter(m => !(m.input_price_per_1k_tokens > 0 || m.output_price_per_1k_tokens > 0));
  if (series !== 'all') models = models.filter(m => m.series === series);
  if (testFilter === 'pass') models = models.filter(m => m.test_ok === true);
  if (testFilter === 'fail') models = models.filter(m => m.test_ok === false);
  if (testFilter === 'untested') models = models.filter(m => m.test_ok !== true && m.test_ok !== false);
  if (tagFilter.startsWith('tag:')) { const id = tagFilter.slice(4); models = models.filter(m => m.provider_tags.some(tg => String(tg.id) === id)); }
  const okFirst = (a, b) => (a.test_ok === true ? 0 : 1) - (b.test_ok === true ? 0 : 1);
  const cmp = {
    name_asc: (a, b) => String(a.name || '').localeCompare(String(b.name || '')),
    name_desc: (a, b) => String(b.name || '').localeCompare(String(a.name || '')),
    price_asc: (a, b) => (a.input_price_per_1k_tokens || 0) - (b.input_price_per_1k_tokens || 0),
    price_desc: (a, b) => (b.input_price_per_1k_tokens || 0) - (a.input_price_per_1k_tokens || 0),
    test_latency_asc: (a, b) => okFirst(a, b) || (a.test_latency_ms ?? Infinity) - (b.test_latency_ms ?? Infinity),
    test_latency_desc: (a, b) => okFirst(a, b) || (b.test_latency_ms ?? -1) - (a.test_latency_ms ?? -1),
    test_tps_desc: (a, b) => okFirst(a, b) || (b.test_tokens_per_second ?? -1) - (a.test_tokens_per_second ?? -1)
  }[sort];
  if (cmp) models = [...models].sort(cmp);
  const page = Math.max(parseInt(req.query.page || '1', 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit || '30', 10) || 30, 1), 100);
  const start = (page - 1) * limit;
  res.json({
    models: models.slice(start, start + limit),
    pagination: { page, limit, total: models.length, total_pages: Math.ceil(models.length / limit) || 1, has_prev: page > 1, has_next: start + limit < models.length }
  });
});

// 供应商标签
router.get('/provider-tags', (req, res) => {
  res.json(data.providerTags());
});

// 供应商额度
router.get('/providers/quota', (req, res) => {
  res.json(data.providersQuota());
});

// 当前模型
router.get('/current-model', (req, res) => {
  res.json(data.currentModel());
});

router.put('/current-model', (req, res) => {
  res.json({ success: true });
});

// 用户供应商
router.get('/my-providers', (req, res) => {
  res.json(data.myProviders());
});

// 管理模型弹窗：只读返回演示供应商下的模型
router.get('/providers/:id/models', (req, res) => {
  const provider = (data.myProviders() || []).find(p => String(p.id) === String(req.params.id));
  res.json(provider ? (provider.models || []) : []);
});

// 用户 Team 模型
router.get('/my-team-models', (req, res) => {
  res.json(data.myTeamModels());
});

// 批量操作
router.post('/my-team-models/batch-delete', (req, res) => {
  res.json({ success: true });
});

router.post('/my-team-models/batch-update', (req, res) => {
  res.json({ success: true });
});

// 排行榜
router.get('/leaderboard', (req, res) => {
  res.json(data.leaderboard());
});

// Key 标签
router.get('/key-tags', (req, res) => {
  res.json(data.keyTags());
});

router.post('/key-tags', (req, res) => {
  res.json({ success: true, id: 999 });
});

router.put('/key-tags/:id', (req, res) => {
  res.json({ success: true });
});

router.delete('/key-tags/:id', (req, res) => {
  res.json({ success: true });
});

router.put('/key-tags/reorder', (req, res) => {
  res.json({ success: true });
});

// 供应商列表（用户级别）
router.get('/providers', (req, res) => {
  res.json(data.adminProviders());
});

// 一键按测试结果写入自定义排序（demo：仅成功响应）
router.put('/model-library/star', (req, res) => {
  const { teamId, providerId, modelId, starred } = req.body || {};
  if (teamId == null || !providerId || !modelId || typeof starred !== 'boolean') {
    return res.status(400).json({ error: '请提供 teamId、providerId、modelId 和 starred' });
  }
  const stars = data.DEMO_STARRED || [];
  res.json({ success: true, teamId, providerId, modelId, starred, count: stars.length });
});

router.put('/model-library/order/by-test', (req, res) => {
  const sort = String((req.body && req.body.sort) || 'test_latency_asc');
  const allowed = new Set(['test_latency_asc', 'test_latency_desc', 'test_tps_desc']);
  if (!allowed.has(sort)) {
    return res.status(400).json({ error: '无效的测试排序方式' });
  }
  res.json({ success: true, sort, teams: 1, providers: 2, models: 8 });
});

// 按需加载供应商下的模型明细（展开供应商时调用）
router.get('/team/:teamId/provider/:providerId/models', (req, res) => {
  const { providerId } = req.params;
  const page = Math.max(parseInt(req.query.page || '1', 10) || 1, 1);
  const requestedLimit = parseInt(req.query.limit || '50', 10) || 50;
  const limit = Math.min(Math.max(requestedLimit, 1), 50);
  const offset = (page - 1) * limit;
  const search = String(req.query.search || '').trim().toLowerCase();
  const series = String(req.query.series || 'all');
  const testFilter = String(req.query.test || 'all');
  const sort = String(req.query.sort || 'default');
  const library = data.modelLibrary();
  for (const team of library.teams || []) {
    for (const provider of team.providers || []) {
      if (String(provider.provider_id) === String(providerId)) {
        let models = provider.models || [];
        if (search) {
          models = models.filter(m =>
            String(m.name || '').toLowerCase().includes(search) ||
            String(m.description || '').toLowerCase().includes(search) ||
            String(m.alias || '').toLowerCase().includes(search) ||
            String(m.series || '').toLowerCase().includes(search)
          );
        }
        if (series !== 'all') models = models.filter(m => m.series === series);
        if (testFilter === 'pass') models = models.filter(m => m.test_ok === true);
        if (testFilter === 'fail') models = models.filter(m => m.test_ok === false);
        if (testFilter === 'untested') models = models.filter(m => m.test_ok !== true && m.test_ok !== false);
        if (sort === 'name_asc') models = [...models].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
        if (sort === 'name_desc') models = [...models].sort((a, b) => String(b.name || '').localeCompare(String(a.name || '')));
        if (sort === 'price_asc') models = [...models].sort((a, b) => (a.input_price_per_1k_tokens || 0) - (b.input_price_per_1k_tokens || 0));
        if (sort === 'price_desc') models = [...models].sort((a, b) => (b.input_price_per_1k_tokens || 0) - (a.input_price_per_1k_tokens || 0));
        const total = models.length;
        const pageModels = models.slice(offset, offset + limit);
        return res.json({
          models: pageModels,
          pagination: {
            page,
            limit,
            total,
            total_pages: Math.ceil(total / limit) || 1,
            has_prev: page > 1,
            has_next: offset + pageModels.length < total
          }
        });
      }
    }
  }
  res.json({
    models: [],
    pagination: { page, limit, total: 0, total_pages: 1, has_prev: false, has_next: false }
  });
});

// 模型测试（演示模式返回成功）
router.post('/models/:id/test', (req, res) => {
  res.json({ success: true, latency_ms: 250, tokens_per_second: 42.5 });
});

router.post('/models/test-batch', (req, res) => {
  res.json({ success: true, results: [] });
});

// Playground 与对话在 demo 中使用固定响应，既可展示历史，也可完成基本交互
router.get('/thinking-capabilities', (req, res) => {
  const capabilities = {};
  for (const model of data.myTeamModels()) {
    capabilities[model.id] = { supportsThinking: /^(deepseek-|claude-|o4)/.test(model.id), supportsThinkingBudget: /^(claude-|o4)/.test(model.id) };
  }
  res.json(capabilities);
});

router.get('/history', (req, res) => {
  const records = data.usageLogs(1, 50).logs.slice(0, 8).map(log => ({ id: log.id, model: log.model_id, promptTokens: log.prompt_tokens, completionTokens: log.completion_tokens, totalTokens: log.tokens_used, cost: log.cost, reasoningContent: '演示思考过程：先拆解问题，再给出清晰答案。', requestParams: { temperature: 0.7, thinking: true }, finishReason: 'stop', response: `这是 Playground 的演示回复 #${log.id}。`, messages: [{ role: 'user', content: `演示问题 #${log.id}` }], createdAt: log.created_at }));
  res.json({ total: records.length, limit: records.length, offset: 0, records });
});

router.get('/history/:id', (req, res) => {
  const log = data.usageLogDetail(parseInt(req.params.id, 10));
  if (!log) return res.status(404).json({ error: '记录不存在' });
  res.json({ id: log.id, model: log.model_id, promptTokens: log.prompt_tokens, completionTokens: log.completion_tokens, totalTokens: log.tokens_used, cost: log.cost, reasoningContent: '演示思考过程：先拆解问题，再给出清晰答案。', requestParams: { temperature: 0.7, thinking: true }, finishReason: 'stop', response: `这是 Playground 的演示回复 #${log.id}。`, messages: [{ role: 'user', content: `演示问题 #${log.id}` }], createdAt: log.created_at });
});

// 演示：模型调用可用率（默认近 24 小时按 15 分钟；days>1 按日）
const DEMO_SLOT_MS = 15 * 60 * 1000;
const DEMO_SLOT_COUNT = 96; // 24h / 15m

function demoUptimeForId(modelId, days = 1) {
  const dayCount = Math.min(Math.max(parseInt(days, 10) || 1, 1), 365);
  const slotMode = dayCount <= 1;
  const slotCount = slotMode ? DEMO_SLOT_COUNT : dayCount;
  const spark = [];
  const daysOut = [];
  let totalSuccess = 0;
  let totalFail = 0;
  const now = new Date();
  const endSlot = Math.floor(now.getTime() / DEMO_SLOT_MS) * DEMO_SLOT_MS;
  for (let i = slotCount - 1; i >= 0; i--) {
    let date;
    if (slotMode) {
      date = new Date(endSlot - i * DEMO_SLOT_MS).toISOString();
    } else {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      d.setUTCDate(d.getUTCDate() - i);
      date = d.toISOString().slice(0, 10);
    }
    let h = 0;
    const seed = String(modelId) + date;
    for (let c = 0; c < seed.length; c++) h = ((h << 5) - h + seed.charCodeAt(c)) | 0;
    const r = Math.abs(h) % 1000;
    let success = 80 + (r % 40);
    let fail = 0;
    let status = 'ok';
    if (r % 97 === 0) {
      fail = 12;
      success = 40;
      status = 'outage';
    } else if (r % 41 === 0) {
      fail = 3;
      success = 100;
      status = 'degraded';
    } else if (r % 23 === 0) {
      success = 0;
      fail = 0;
      status = 'none';
    }
    totalSuccess += success;
    totalFail += fail;
    spark.push(status);
    daysOut.push({ date, status, success, fail });
  }
  const total = totalSuccess + totalFail;
  const uptime_pct = total === 0 ? null : Math.round((totalSuccess / total) * 10000) / 100;
  let label = 'No data';
  if (uptime_pct != null) {
    if (uptime_pct >= 99) label = 'Normal';
    else if (uptime_pct >= 95) label = 'Degraded';
    else label = 'Outage';
  }
  return {
    uptime_pct,
    label,
    total_success: totalSuccess,
    total_fail: totalFail,
    spark,
    days: daysOut,
    model_id: modelId,
    granularity: slotMode ? '15m' : 'day',
    hours: slotMode ? 24 : undefined,
    slots: slotMode ? DEMO_SLOT_COUNT : undefined
  };
}

router.get('/models/uptime', (req, res) => {
  const ids = String(req.query.ids || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .slice(0, 200);
  const days = parseInt(req.query.days, 10) || 1;
  const items = {};
  for (const id of ids) {
    const u = demoUptimeForId(id, days);
    items[id] = {
      uptime_pct: u.uptime_pct,
      label: u.label,
      total_success: u.total_success,
      total_fail: u.total_fail,
      spark: u.spark
    };
  }
  const slotMode = days <= 1;
  res.json({
    days,
    hours: slotMode ? 24 : undefined,
    slots: slotMode ? DEMO_SLOT_COUNT : undefined,
    granularity: slotMode ? '15m' : 'day',
    items
  });
});

router.get('/models/:id/uptime', (req, res) => {
  const days = parseInt(req.query.days, 10) || 1;
  res.json(demoUptimeForId(req.params.id, days));
});

// 全局使用记录
router.get('/usage-logs', (req, res) => res.json(data.usageLogs(parseInt(req.query.page, 10) || 1, parseInt(req.query.limit, 10) || 50)));
// demo 接口缺路由：导出调用记录 CSV（列与真实 /api/user/usage-logs/export 一致，内容为示例数据）
router.get('/usage-logs/export', (_req, res) => {
  const rows = data.usageLogs(1, 50).logs.map(log => ({ ...log, upstream_model_id: log.model_id }));
  sendUsageLogsCsv(res, rows);
});
router.get('/usage-logs/:id', (req, res) => {
  const log = data.usageLogDetail(parseInt(req.params.id, 10));
  if (!log) return res.status(404).json({ error: '记录不存在' });
  res.json({ log });
});
router.get('/error-logs', (req, res) => res.json({ logs: data.usageLogs(1, 12).logs.map((log, i) => ({ ...log, status_code: i % 4 === 0 ? 429 : 500, error_type: i % 4 === 0 ? 'rate_limit' : 'upstream_error', error_message: i % 4 === 0 ? '演示：上游限流，已切换备用 Key' : '演示：上游服务短暂不可用', is_final: i % 4 !== 0 })), total: 12, page: 1, limit: 50, retention_days: 14 }));
router.get('/audit-logs', (req, res) => res.json({ logs: [{ id: 1, action: 'api_key.create', description: '创建了「生产环境 Key」', username: 'Demo User', created_at: new Date(Date.now() - 3600000).toISOString() }, { id: 2, action: 'model.test', description: '测试模型 GPT-4.1 成功', username: 'Demo User', created_at: new Date(Date.now() - 7200000).toISOString() }], total: 2, page: 1, limit: 50 }));

router.post('/usage', (req, res) => {
  res.json({ success: true });
});

// ========== 管理后台路由 ==========

// 用户列表
router.get('/users', (req, res) => {
  res.json(data.adminUsers());
});

// 更新用户
router.put('/users/:id', (req, res) => {
  res.json({ success: true });
});

// 模型列表
router.get('/models', (req, res) => {
  res.json(data.adminModels());
});

// 创建模型
router.post('/models', (req, res) => {
  res.json({ success: true, id: 'new-model' });
});

// 删除模型
router.delete('/models/:id', (req, res) => {
  res.json({ success: true });
});

// 供应商列表
router.get('/providers', (req, res) => {
  res.json(data.adminProviders());
});

// 创建供应商
router.post('/providers', (req, res) => {
  res.json({ success: true, id: 'new-provider' });
});

// 删除供应商
router.delete('/providers/:id', (req, res) => {
  res.json({ success: true });
});

// 统计
router.get('/stats', (req, res) => {
  res.json(req.baseUrl === '/api/admin' ? data.adminStats() : data.stats(req.query));
});

// 设置
router.get('/settings', (req, res) => {
  res.json(data.adminSettings());
});

router.put('/settings', (req, res) => {
  res.json({ success: true });
});

// 自动倍率状态（结构与正式 /api/admin/billing-rates 一致）
router.get('/billing-rates', (req, res) => {
  res.json({
    settings: {
      enabled: false,
      interval_days: 7,
      max_change_percent: 10,
      window_days: 30,
    },
    sources: [],
    quotes: [],
    pending_preview: null,
  });
});

// 飞书登录配置（演示模式）
router.get('/feishu-login', (req, res) => {
  res.json(data.feishuLoginConfig());
});

router.put('/feishu-login', (req, res) => {
  res.json({ success: true, ...data.feishuLoginConfig(), enabled: !!req.body?.enabled });
});

// 团队
router.get('/teams', (req, res) => {
  res.json(data.adminTeams());
});

// 用户组
router.get('/user-groups', (req, res) => {
  res.json(data.adminGroups());
});

router.post('/user-groups', (req, res) => {
  res.json({ success: true, id: 99 });
});

router.put('/user-groups/:id', (req, res) => {
  res.json({ success: true });
});

router.delete('/user-groups/:id', (req, res) => {
  res.json({ success: true });
});

router.put('/user-groups/:id/set-default', (req, res) => {
  res.json({ success: true });
});

// 用户组规则
router.get('/user-groups/:id/rules', (req, res) => {
  res.json(data.adminGroupRules(req.params.id));
});

router.post('/user-groups/:id/rules', (req, res) => {
  res.json({ success: true, id: 99 });
});

router.put('/user-group-rules/:id', (req, res) => {
  res.json({ success: true });
});

router.delete('/user-group-rules/:id', (req, res) => {
  res.json({ success: true });
});

router.post('/user-groups', (req, res) => {
  res.json({ success: true, id: 99 });
});

router.put('/user-groups/:id', (req, res) => {
  res.json({ success: true });
});

router.delete('/user-groups/:id', (req, res) => {
  res.json({ success: true });
});

router.put('/user-groups/:id/set-default', (req, res) => {
  res.json({ success: true });
});

// 用户组规则
router.get('/user-groups/:id/rules', (req, res) => {
  res.json(data.adminGroupRules(req.params.id));
});

router.post('/user-groups/:id/rules', (req, res) => {
  res.json({ success: true, id: 99 });
});

router.put('/user-group-rules/:id', (req, res) => {
  res.json({ success: true });
});

router.delete('/user-group-rules/:id', (req, res) => {
  res.json({ success: true });
});

// 产品
router.get('/products', (req, res) => {
  res.json(data.adminProducts());
});

// 兑换码
router.get('/redemption-codes', (req, res) => {
  res.json(data.adminRedemptionCodes());
});

// 使用日志
router.get('/usage-logs', (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 50;
  res.json(data.usageLogs(page, limit));
});

// 使用日志详情（demo 模式补全大字段）
router.get('/usage-logs/:id', (req, res) => {
  const log = data.usageLogDetail(parseInt(req.params.id, 10));
  if (!log) return res.status(404).json({ error: '记录不存在' });
  res.json({ log });
});

// 管理端弹窗通知：演示数据（必须放在通配 router.all('*') 之前）
// 内存态：启停 / 编辑 / 删除在本次进程内反映到列表，便于手动演示与截图。
const DEMO_ADMIN_POPUP_NOTICES = [
  {
    id: 1,
    title: '欢迎使用 CrewRouter',
    body: '这是演示环境里的第一条弹窗通知。\n它支持多行文本，也会按用户记录已读状态。',
    closeText: '知道了',
    enabled: true,
    seenCount: 128,
    createdAt: new Date(Date.now() - 86400000).toISOString(),
    updatedAt: new Date(Date.now() - 3600000).toISOString(),
  },
  {
    id: 2,
    title: '多弹窗叠放演示',
    body: '存在多条通知时，左侧会出现气泡列表；点击气泡可以切换当前卡片。',
    closeText: '好的',
    enabled: true,
    seenCount: 32,
    createdAt: new Date(Date.now() - 3600000).toISOString(),
    updatedAt: new Date(Date.now() - 1800000).toISOString(),
  },
];
let demoPopupNoticeSeq = 100;
router.get('/popup-notices', (req, res) => res.json({ items: DEMO_ADMIN_POPUP_NOTICES }));
router.post('/popup-notices', (req, res) => {
  const item = {
    id: ++demoPopupNoticeSeq,
    title: String(req.body?.title || '演示弹窗'),
    body: String(req.body?.body || ''),
    closeText: String(req.body?.closeText || '知道了'),
    enabled: req.body?.enabled !== false,
    seenCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  DEMO_ADMIN_POPUP_NOTICES.push(item);
  res.json({ success: true, item });
});
router.put('/popup-notices/:id/enabled', (req, res) => {
  const item = DEMO_ADMIN_POPUP_NOTICES.find(entry => String(entry.id) === String(req.params.id));
  if (!item) return res.status(404).json({ error: '弹窗通知不存在' });
  item.enabled = req.body?.enabled === true;
  item.updatedAt = new Date().toISOString();
  res.json({ success: true, item });
});
router.post('/popup-notices/:id/reset', (req, res) => {
  const item = DEMO_ADMIN_POPUP_NOTICES.find(entry => String(entry.id) === String(req.params.id));
  if (item) item.seenCount = 0;
  res.json({ success: true, cleared: 0 });
});
router.put('/popup-notices/:id', (req, res) => {
  const item = DEMO_ADMIN_POPUP_NOTICES.find(entry => String(entry.id) === String(req.params.id));
  if (!item) return res.status(404).json({ error: '弹窗通知不存在' });
  Object.assign(item, {
    title: String(req.body?.title ?? item.title),
    body: String(req.body?.body ?? item.body),
    closeText: String(req.body?.closeText || '知道了'),
    enabled: req.body?.enabled !== false,
    updatedAt: new Date().toISOString(),
  });
  res.json({ success: true, item });
});
router.delete('/popup-notices/:id', (req, res) => {
  const index = DEMO_ADMIN_POPUP_NOTICES.findIndex(entry => String(entry.id) === String(req.params.id));
  if (index >= 0) DEMO_ADMIN_POPUP_NOTICES.splice(index, 1);
  res.json({ success: true });
});

// 通配：所有未匹配的 GET/POST/PUT/DELETE 返回成功
router.all('*', (req, res) => {
  if (req.method === 'GET') {
    res.json([]);
  } else {
    res.json({ success: true });
  }
});

module.exports = router;
