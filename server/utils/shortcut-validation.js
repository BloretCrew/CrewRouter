'use strict';

// 快捷指令校验与规范化：触发器、动作链、输出配置。
// 服务端保存、预览、Blora Agent 生成草稿都使用同一套规则。

const {
  normalizeMembersInput,
  ROUTINGS,
  slugify,
} = require('./shortcut-route-engine');
const { TEMPLATE_KINDS, TEMPLATE_NAMES } = require('./shortcut-route-templates');
const { normalizeRule } = require('./shortcut-route-rules');

const MAX_ACTIONS = 50;
const MAX_DEPTH = 4;
const MAX_TEMPLATE_LENGTH = 8000;
const MAX_TEXT_FIELD = 4000;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_STEPS = 100;
const MAX_DURATION_MS = 120000;
const MAX_DELAY_MS = 30000;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;

const TRIGGER_TYPES = Object.freeze(['manual', 'schedule', 'webhook', 'gateway', 'virtual_model']);
const TRIGGER_LABELS = Object.freeze({
  manual: '手动运行',
  schedule: '定时触发',
  webhook: 'Webhook / API',
  gateway: '网关请求条件',
  virtual_model: '虚拟模型请求',
});

const ACTION_TYPES = Object.freeze([
  'route', 'generate', 'if', 'set_variable', 'format_text', 'delay',
  'http', 'notify', 'plugin_tool', 'modify_request',
]);
const ACTION_META = Object.freeze({
  route: { label: '路由 / 模型包', description: '把多个模型组合成有序回退队列，支持策略、条件规则、意图分类与模板。', group: 'models' },
  generate: { label: '调用模型生成内容', description: '用指定模型生成文本，结果可交给后续动作或直接输出。', group: 'models' },
  modify_request: { label: '改写当前请求', description: '仅网关/虚拟模型触发可用：改写模型、系统提示词、推理强度等参数。', group: 'models' },
  if: { label: '条件判断', description: '根据变量或上一步输出选择执行 then / else 分支。', group: 'flow' },
  set_variable: { label: '设置变量', description: '把文本、数值或 JSON 保存为变量供后续步骤使用。', group: 'flow' },
  format_text: { label: '格式化文本', description: '用模板拼接变量、输入与上一步输出。', group: 'flow' },
  delay: { label: '延迟', description: '等待一段时间后继续，最长 30 秒。', group: 'flow' },
  http: { label: 'HTTP 请求', description: '向外部地址发送受控请求，结果可作为变量或输出。', group: 'integrations' },
  notify: { label: '发送通知', description: '发送站内通知，可选同时使用 Bark 等通知渠道。', group: 'integrations' },
  plugin_tool: { label: '调用插件工具', description: '调用当前用户可用的插件工具。', group: 'integrations' },
});

const FORMATS = Object.freeze(['auto', 'text', 'json']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const CONDITION_OPS = Object.freeze(['equals', 'not_equals', 'contains', 'not_contains', 'gt', 'gte', 'lt', 'lte', 'exists', 'empty']);
const WEEKDAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function asString(value, max = MAX_TEXT_FIELD) {
  return String(value == null ? '' : value).slice(0, max);
}

function normalizeTime(value, fallback = '00:00') {
  const text = String(value || '').trim();
  if (!TIME_RE.test(text)) return fallback;
  const [h, m] = text.split(':');
  return `${String(Number(h)).padStart(2, '0')}:${m}`;
}

function validTimeZone(zone) {
  const value = String(zone || '').trim();
  if (!value) return '';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return value;
  } catch (_) {
    return '';
  }
}

function normalizeScheduleConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const timezone = validTimeZone(input.timezone) || 'Asia/Shanghai';
  const kind = String(input.type || input.preset || (input.minutes ? 'interval' : (input.days ? 'weekly' : (input.day_of_month ? 'monthly' : 'daily')))).toLowerCase();
  if (kind === 'interval' || kind === 'every_minutes' || kind === 'every_hours') {
    const isHours = kind === 'every_hours';
    const n = Math.floor(Number(isHours ? input.hours : input.minutes));
    const minutes = isHours ? n * 60 : n;
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 7 * 1440) {
      return { error: '定时间隔必须在 1 分钟到 7 天之间' };
    }
    return { config: { type: 'interval', minutes, timezone } };
  }
  if (kind === 'daily' || kind === 'hourly') {
    return { config: { type: 'daily', time: kind === 'hourly' ? '00:00' : normalizeTime(input.time, '09:00'), timezone } };
  }
  if (kind === 'weekly') {
    const days = [...new Set((Array.isArray(input.days) ? input.days : []).map(d => String(d || '').trim().toLowerCase().slice(0, 3)).filter(d => WEEKDAYS.includes(d)))];
    if (!days.length) return { error: '每周触发至少选择一天' };
    return { config: { type: 'weekly', days: WEEKDAYS.filter(d => days.includes(d)), time: normalizeTime(input.time, '09:00'), timezone } };
  }
  if (kind === 'monthly') {
    const day = Math.floor(Number(input.day_of_month || input.day));
    if (!Number.isFinite(day) || day < 1 || day > 31) return { error: '每月触发日期必须在 1-31 之间' };
    return { config: { type: 'monthly', day_of_month: day, time: normalizeTime(input.time, '09:00'), timezone } };
  }
  return { error: '不支持的定时触发类型' };
}

function normalizeGatewayConditions(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const conditions = {};
  if (Array.isArray(input.models)) {
    const models = input.models.map(v => asString(v, 120).trim()).filter(Boolean).slice(0, 20);
    if (models.length) conditions.models = [...new Set(models)];
  }
  if (Array.isArray(input.agents)) {
    const agents = input.agents.map(v => asString(v, 64).trim()).filter(Boolean).slice(0, 20);
    if (agents.length) conditions.agents = [...new Set(agents)];
  }
  const keywords = Array.isArray(input.keywords)
    ? input.keywords.map(v => asString(v, 120).trim()).filter(Boolean).slice(0, 20)
    : (typeof input.keywords === 'string' ? input.keywords.split(/[\n,]/).map(v => v.trim()).filter(Boolean).slice(0, 20) : []);
  if (keywords.length) conditions.keywords = keywords;
  // 复用路由动作的规则条件校验（compact/images/effort/tokens/agents/intent/time）
  const pseudo = { use: '__cond__' };
  for (const field of ['compact', 'images']) if (input[field] === true) pseudo[field] = true;
  for (const field of ['effort', 'tokens', 'intent']) if (input[field] !== undefined && input[field] !== '') pseudo[field] = input[field];
  if (input.time && typeof input.time === 'object') pseudo.time = input.time;
  const hasPseudoCond = pseudo.compact || pseudo.images || pseudo.effort !== undefined || pseudo.tokens !== undefined || pseudo.intent !== undefined || pseudo.time;
  if (hasPseudoCond) {
    const normalized = normalizeRule(pseudo, ['__cond__']);
    if (normalized.error) return { error: normalized.error };
    for (const field of ['compact', 'images', 'effort', 'tokens', 'intent', 'time']) {
      if (normalized.rule[field] !== undefined) conditions[field] = normalized.rule[field];
    }
  }
  const hasCond = conditions.models || conditions.agents || conditions.keywords
    || conditions.compact || conditions.images || conditions.effort || conditions.tokens || conditions.intent || conditions.time;
  if (!hasCond) return { error: '网关条件至少需要一个条件' };
  return { conditions };
}

function normalizeTrigger(raw, { index = 0, draft = false } = {}) {
  if (!raw || typeof raw !== 'object') return { error: '触发器格式无效' };
  const type = String(raw.type || '').trim().toLowerCase();
  if (!TRIGGER_TYPES.includes(type)) return { error: `触发器类型必须是 ${TRIGGER_TYPES.join('/')} 之一` };
  const inputConfig = raw.config && typeof raw.config === 'object' ? raw.config : {};
  let config = {};
  if (type === 'schedule') {
    const res = normalizeScheduleConfig(inputConfig);
    if (res.error) {
      if (!draft) return res;
      config = sanitizeDraftValue(inputConfig) || {};
    } else {
      config = res.config;
    }
  } else if (type === 'gateway') {
    const res = normalizeGatewayConditions(inputConfig.conditions || inputConfig);
    if (res.error) {
      if (!draft) return res;
      config = sanitizeDraftValue(inputConfig) || {};
    } else {
      const priority = Number.isFinite(Number(inputConfig.priority)) ? Math.floor(Number(inputConfig.priority)) : 100;
      const deliveryRaw = String(inputConfig.delivery || 'auto').trim().toLowerCase();
      const delivery = ['auto', 'sidecar'].includes(deliveryRaw) ? deliveryRaw : 'auto';
      const classifier = asString(inputConfig.classifier || '', 100).trim();
      config = { conditions: res.conditions, priority: Math.max(0, Math.min(9999, priority)), delivery, ...(classifier ? { classifier } : {}) };
    }
  } else if (type === 'virtual_model') {
    const deliveryRaw = String(inputConfig.delivery || 'auto').trim().toLowerCase();
    const delivery = ['auto', 'sidecar'].includes(deliveryRaw) ? deliveryRaw : 'auto';
    config = {
      name: asString(inputConfig.name || raw.name || '', 255).trim(),
      description: asString(inputConfig.description || raw.description || '', 2000).trim(),
      icon: asString(inputConfig.icon || raw.icon || '', 64).trim(),
      legacy_group_id: asString(inputConfig.legacy_group_id || '', 100),
      delivery,
    };
  } else if (type === 'manual') {
    config = { note: asString(inputConfig.note || raw.note || '', 500).trim() };
  } else {
    config = {};
  }
  const id = asString(raw.id || '', 100).trim() || `${type}-${index + 1}`;
  return {
    trigger: {
      id,
      type,
      enabled: raw.enabled !== false,
      config,
    },
  };
}

function sanitizeDraftValue(value, depth = 0) {
  if (depth > 6) return null;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return asString(value, MAX_TEMPLATE_LENGTH);
  if (Array.isArray(value)) return value.slice(0, 100).map(v => sanitizeDraftValue(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= 100) break;
      count += 1;
      out[asString(k, 100)] = sanitizeDraftValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

function normalizeActionJsonObject(value, maxBytes = 64 * 1024) {
  if (value == null) return null;
  if (typeof value !== 'object') return null;
  try {
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) > maxBytes) return null;
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function normalizeCondition(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const op = String(input.op || 'equals').trim().toLowerCase();
  if (!CONDITION_OPS.includes(op)) return { error: `条件运算符必须是 ${CONDITION_OPS.join('/')} 之一` };
  const value = input.value === undefined || input.value === null ? '' : input.value;
  const compare = input.compare === undefined || input.compare === null ? '' : input.compare;
  return { condition: { value, op, compare } };
}

function actionError(label, message) {
  return { error: `${label}: ${message}` };
}

function normalizeAction(raw, { index = 0, depth = 0, counter, draft = false } = {}) {
  if (!raw || typeof raw !== 'object') return { error: '动作格式无效' };
  if (depth > MAX_DEPTH) return { error: `动作嵌套超过 ${MAX_DEPTH} 层` };
  const type = String(raw.type || '').trim().toLowerCase();
  if (!ACTION_TYPES.includes(type)) return { error: `未知动作类型: ${type}` };
  const label = ACTION_META[type]?.label || type;
  if (counter && counter.count >= MAX_ACTIONS) return { error: `动作数量不能超过 ${MAX_ACTIONS} 个` };
  if (counter) counter.count += 1;
  const input = raw.config && typeof raw.config === 'object' ? raw.config : {};
  if (draft) {
    const sanitized = sanitizeDraftValue(input);
    return {
      action: {
        id: asString(raw.id || '', 100).trim() || `${type}-${index + 1}`,
        type,
        config: sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {},
      },
    };
  }
  let config;
  switch (type) {
    case 'route': {
      const routing = String(input.routing || 'order').trim().toLowerCase();
      if (!ROUTINGS.includes(routing)) return actionError(label, `路由策略必须是 ${ROUTINGS.join('/')} 之一`);
      const membersRes = normalizeMembersInput(input.members);
      if (membersRes.error) return actionError(label, membersRes.error);
      const memberIds = membersRes.members.map(m => m.model_id);
      if (input.rules !== undefined && !Array.isArray(input.rules)) return actionError(label, '规则必须为数组');
      const rules = [];
      for (const rule of input.rules || []) {
        const normalized = normalizeRule(rule, memberIds);
        if (normalized.error) return actionError(label, normalized.error);
        rules.push(normalized.rule);
      }
      const template = String(input.template || '').trim();
      if (template && !TEMPLATE_KINDS.includes(template)) return actionError(label, `未知模板: ${template}`);
      const classifier = asString(input.classifier || input.classifier_model_id || '', 100).trim();
      if (classifier && !rules.some(r => r.intent)) return actionError(label, '分类器仅在存在意图规则时使用');
      const stays = String(input.stays || '').trim().toLowerCase() === 'session' ? 'session' : 'off';
      config = { routing, members: membersRes.members, rules, classifier, template, stays };
      break;
    }
    case 'generate': {
      const modelId = asString(input.model_id || input.modelId || '', 120).trim();
      if (!modelId) return actionError(label, '请选择生成模型');
      const prompt = asString(input.prompt || '', MAX_TEMPLATE_LENGTH).trim();
      if (!prompt) return actionError(label, '提示词不能为空');
      const system = asString(input.system || '', MAX_TEXT_FIELD);
      const maxTokensRaw = input.max_tokens === undefined ? 1024 : Number(input.max_tokens);
      if (!Number.isFinite(maxTokensRaw) || maxTokensRaw < 1 || maxTokensRaw > 8192) return actionError(label, 'max_tokens 必须在 1-8192 之间');
      const temperatureRaw = input.temperature === undefined || input.temperature === '' ? null : Number(input.temperature);
      if (temperatureRaw !== null && (!Number.isFinite(temperatureRaw) || temperatureRaw < 0 || temperatureRaw > 2)) return actionError(label, 'temperature 必须在 0-2 之间');
      config = {
        model_id: modelId,
        prompt,
        system,
        max_tokens: Math.floor(maxTokensRaw),
        ...(temperatureRaw !== null ? { temperature: temperatureRaw } : {}),
      };
      break;
    }
    case 'if': {
      const condRes = normalizeCondition(input.condition);
      if (condRes.error) return actionError(label, condRes.error);
      const thenRes = normalizeActionList(input.then || [], { depth: depth + 1, counter });
      if (thenRes.error) return actionError(label, `then ${thenRes.error}`);
      const elseRes = normalizeActionList(input.else || [], { depth: depth + 1, counter });
      if (elseRes.error) return actionError(label, `else ${elseRes.error}`);
      config = { condition: condRes.condition, then: thenRes.actions, else: elseRes.actions };
      break;
    }
    case 'set_variable': {
      const name = asString(input.name || '', 64).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return actionError(label, '变量名只能包含字母、数字、下划线，且不能以数字开头');
      if (input.value === undefined) return actionError(label, '缺少变量值');
      config = { name, value: input.value };
      break;
    }
    case 'format_text': {
      const template = asString(input.template || '', MAX_TEMPLATE_LENGTH);
      if (!template) return actionError(label, '文本模板不能为空');
      config = { template };
      break;
    }
    case 'delay': {
      const ms = Number(input.ms);
      if (!Number.isFinite(ms) || ms < 0 || ms > MAX_DELAY_MS) return actionError(label, `延迟必须在 0-${MAX_DELAY_MS} 毫秒之间`);
      config = { ms: Math.floor(ms) };
      break;
    }
    case 'http': {
      const method = String(input.method || 'GET').trim().toUpperCase();
      if (!HTTP_METHODS.includes(method)) return actionError(label, `HTTP 方法必须是 ${HTTP_METHODS.join('/')} 之一`);
      const url = asString(input.url || '', 2048).trim();
      if (!url) return actionError(label, '请求地址不能为空');
      if (!/^https?:\/\//i.test(url)) return actionError(label, 'HTTP 地址必须以 http:// 或 https:// 开头');
      const headers = normalizeActionJsonObject(input.headers || {}, 16 * 1024);
      if (headers === null) return actionError(label, '请求头格式无效或过大');
      const body = input.body === undefined ? '' : (typeof input.body === 'string' ? asString(input.body, MAX_TEMPLATE_LENGTH) : normalizeActionJsonObject(input.body, MAX_TEMPLATE_LENGTH));
      if (body === null) return actionError(label, '请求体格式无效或过大');
      const timeoutRaw = input.timeout_ms === undefined ? 15000 : Number(input.timeout_ms);
      if (!Number.isFinite(timeoutRaw) || timeoutRaw < 1000 || timeoutRaw > 20000) return actionError(label, '超时必须在 1000-20000 毫秒之间');
      config = { method, url, headers, ...(body ? { body } : {}), timeout_ms: Math.floor(timeoutRaw) };
      break;
    }
    case 'notify': {
      const title = asString(input.title || '', 200).trim();
      const body = asString(input.body || '', MAX_TEXT_FIELD).trim();
      if (!title && !body) return actionError(label, '通知内容不能为空');
      const channel = String(input.channel || 'all').trim().toLowerCase();
      if (!['inapp', 'bark', 'all'].includes(channel)) return actionError(label, '通知渠道只能是 inapp / bark / all');
      config = { title, body, channel };
      break;
    }
    case 'plugin_tool': {
      const name = asString(input.name || '', 120).trim();
      if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) return actionError(label, '请选择有效的插件工具');
      const args = normalizeActionJsonObject(input.args || {}, 32 * 1024);
      if (args === null) return actionError(label, '插件工具参数无效或过大');
      config = { name, args };
      break;
    }
    case 'modify_request': {
      const patch = {};
      if (input.model !== undefined) {
        const model = asString(input.model, 120).trim();
        if (model) patch.model = model;
      }
      if (input.system !== undefined) patch.system = asString(input.system, MAX_TEXT_FIELD);
      if (input.system_append !== undefined) patch.system_append = asString(input.system_append, MAX_TEXT_FIELD);
      if (input.reasoning_effort !== undefined) {
        const effort = String(input.reasoning_effort || '').trim().toLowerCase();
        if (effort && !EFFORTS.includes(effort)) return actionError(label, `推理强度必须是 ${EFFORTS.join('/')} 或留空`);
        patch.reasoning_effort = effort;
      }
      if (input.temperature !== undefined && input.temperature !== '') {
        const temp = Number(input.temperature);
        if (!Number.isFinite(temp) || temp < 0 || temp > 2) return actionError(label, 'temperature 必须在 0-2 之间');
        patch.temperature = temp;
      }
      if (input.max_tokens !== undefined && input.max_tokens !== '') {
        const mt = Number(input.max_tokens);
        if (!Number.isFinite(mt) || mt < 1 || mt > 32768) return actionError(label, 'max_tokens 必须在 1-32768 之间');
        patch.max_tokens = Math.floor(mt);
      }
      if (!Object.keys(patch).length) return actionError(label, '至少配置一项请求改写');
      config = patch;
      break;
    }
    default:
      return { error: `未知动作类型: ${type}` };
  }
  return {
    action: {
      id: asString(raw.id || '', 100).trim() || `${type}-${index + 1}`,
      type,
      config,
    },
  };
}

function normalizeActionList(list, opts = {}) {
  if (!Array.isArray(list)) return { error: '动作列表必须为数组' };
  const counter = opts.counter || { count: 0 };
  const actions = [];
  for (let i = 0; i < list.length; i += 1) {
    const res = normalizeAction(list[i], { index: i, depth: opts.depth || 0, counter, draft: opts.draft === true });
    if (res.error) return res;
    actions.push(res.action);
  }
  return { actions };
}

function normalizeOutputConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const source = asString(input.source || '', 200).trim();
  const format = String(input.format || 'auto').trim().toLowerCase();
  return { source, format: FORMATS.includes(format) ? format : 'auto' };
}

function normalizeShortcutConfig(raw, { draft = false } = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const listRes = normalizeActionList(Array.isArray(input.actions) ? input.actions : [], { draft });
  if (listRes.error) return listRes;
  const variables = {};
  if (input.variables && typeof input.variables === 'object' && !Array.isArray(input.variables)) {
    for (const [key, value] of Object.entries(input.variables)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') variables[key] = value;
    }
  }
  return {
    config: {
      version: 1,
      variables,
      actions: listRes.actions,
      output: normalizeOutputConfig(input.output),
    },
  };
}

/** 校验并规范化快捷指令输入（元信息 + 触发器 + 动作）。 */
function normalizeShortcutInput(input, { existing = null, draft = false } = {}) {
  if (!input || typeof input !== 'object') return { error: '快捷指令数据格式无效' };
  const name = asString(input.name ?? existing?.name ?? '', 255).trim();
  if (!name && !draft) return { error: '快捷指令名称不能为空' };
  const icon = asString(input.icon ?? existing?.icon ?? 'flash-20-regular', 64).trim();
  const description = asString(input.description ?? input.note ?? existing?.description ?? '', 2000).trim();
  const enabled = input.enabled === false ? false : true;
  const configRes = normalizeShortcutConfig(input.config !== undefined ? input.config : existing?.config, { draft });
  if (configRes.error) return configRes;

  let triggers = [];
  if (input.triggers !== undefined) {
    if (!Array.isArray(input.triggers)) return { error: '触发器必须为数组' };
    const seen = new Set();
    for (let i = 0; i < input.triggers.length; i += 1) {
      const res = normalizeTrigger(input.triggers[i], { index: i, draft });
      if (res.error) return res;
      if (seen.has(res.trigger.id)) return { error: `触发器 id 重复: ${res.trigger.id}` };
      seen.add(res.trigger.id);
      triggers.push(res.trigger);
    }
    if (triggers.filter(t => t.type === 'virtual_model').length > 1) {
      return { error: '同一条快捷指令只能有一个虚拟模型触发器' };
    }
  } else if (existing && Array.isArray(existing.triggers)) {
    triggers = existing.triggers;
  }

  return {
    shortcut: {
      name,
      description,
      icon,
      enabled,
      config: configRes.config,
      triggers,
    },
  };
}

module.exports = {
  MAX_ACTIONS,
  MAX_DEPTH,
  MAX_STEPS,
  MAX_DURATION_MS,
  MAX_DELAY_MS,
  MAX_INPUT_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_ARTIFACT_BYTES,
  TRIGGER_TYPES,
  TRIGGER_LABELS,
  ACTION_TYPES,
  ACTION_META,
  normalizeScheduleConfig,
  normalizeGatewayConditions,
  normalizeTrigger,
  normalizeAction,
  normalizeActionList,
  normalizeOutputConfig,
  normalizeShortcutConfig,
  normalizeShortcutInput,
  normalizeCondition,
  normalizeTime,
  validTimeZone,
  asString,
};
