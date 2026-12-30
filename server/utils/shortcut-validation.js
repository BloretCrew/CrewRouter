'use strict';

// 快捷指令校验与规范化：触发器、动作链、输出配置。
// 服务端保存、预览、Blora Agent 生成草稿都使用同一套规则。
// 触发器/动作类型与元数据来自 shortcut-registry.js。

const {
  normalizeMembersInput,
  ROUTINGS,
} = require('./shortcut-route-engine');
const { TEMPLATE_KINDS } = require('./shortcut-route-templates');
const { normalizeRule } = require('./shortcut-route-rules');
const {
  TRIGGER_TYPES,
  TRIGGER_LABELS,
  ACTION_TYPES,
  ACTION_META,
  getActionDef,
} = require('./shortcut-registry');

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
const MAX_LOOP_ITERATIONS = 100;
const MAX_PARALLEL = 8;
const MAX_SUBFLOW_DEPTH = 4;

const FORMATS = Object.freeze(['auto', 'text', 'json']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const CONDITION_OPS = Object.freeze(['equals', 'not_equals', 'contains', 'not_contains', 'gt', 'gte', 'lt', 'lte', 'exists', 'empty']);
const WEEKDAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const EVENT_TYPES = Object.freeze(['usage.threshold', 'balance.low', 'quota.exhausted', 'model.failure', 'model.recovered', 'model.added', 'model.removed', 'shortcut.failed']);
const TEXT_OPERATIONS = Object.freeze(['trim', 'upper', 'lower', 'replace', 'regex_replace', 'split', 'join', 'truncate', 'strip_html', 'slugify']);
const ARRAY_OPERATIONS = Object.freeze(['length', 'join', 'first', 'last', 'sort', 'unique', 'reverse', 'limit', 'filter', 'map', 'sum', 'avg', 'min', 'max']);
const ENCODE_OPERATIONS = Object.freeze(['base64_encode', 'base64_decode', 'url_encode', 'url_decode', 'sha256', 'md5', 'uuid']);
const DATE_OPERATIONS = Object.freeze(['now', 'format', 'parse', 'add', 'diff']);
const ON_ERROR_MODES = Object.freeze(['stop', 'continue', 'fallback']);

function asString(value, max = MAX_TEXT_FIELD) {
  return String(value == null ? '' : value).slice(0, max);
}

function asStringArray(value, maxItems = 50, maxLen = 200) {
  if (!Array.isArray(value)) return [];
  return value.map(v => asString(v, maxLen).trim()).filter(Boolean).slice(0, maxItems);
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

function validHttpUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  return /^https?:\/\//i.test(text) ? text : '';
}

function normalizeScheduleConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const timezone = validTimeZone(input.timezone) || 'Asia/Shanghai';
  const jitterRaw = Number(input.jitter_seconds);
  const jitter = Number.isFinite(jitterRaw) ? Math.max(0, Math.min(3600, Math.floor(jitterRaw))) : 0;
  const misfireRaw = String(input.misfire_policy || 'skip').trim().toLowerCase();
  const misfire = ['skip', 'run_once'].includes(misfireRaw) ? misfireRaw : 'skip';
  const kind = String(input.type || input.preset || (input.cron ? 'cron' : (input.at ? 'once' : (input.minutes ? 'interval' : (input.days ? 'weekly' : (input.day_of_month ? 'monthly' : 'daily')))))).toLowerCase();
  if (kind === 'interval' || kind === 'every_minutes' || kind === 'every_hours') {
    const isHours = kind === 'every_hours';
    const n = Math.floor(Number(isHours ? input.hours : input.minutes));
    const minutes = isHours ? n * 60 : n;
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 7 * 1440) {
      return { error: '定时间隔必须在 1 分钟到 7 天之间' };
    }
    return { config: { type: 'interval', minutes, timezone, jitter_seconds: jitter, misfire_policy: misfire } };
  }
  if (kind === 'daily' || kind === 'hourly') {
    return { config: { type: 'daily', time: kind === 'hourly' ? '00:00' : normalizeTime(input.time, '09:00'), timezone, jitter_seconds: jitter, misfire_policy: misfire } };
  }
  if (kind === 'weekly') {
    const days = [...new Set((Array.isArray(input.days) ? input.days : []).map(d => String(d || '').trim().toLowerCase().slice(0, 3)).filter(d => WEEKDAYS.includes(d)))];
    if (!days.length) return { error: '每周触发至少选择一天' };
    return { config: { type: 'weekly', days: WEEKDAYS.filter(d => days.includes(d)), time: normalizeTime(input.time, '09:00'), timezone, jitter_seconds: jitter, misfire_policy: misfire } };
  }
  if (kind === 'monthly') {
    const day = Math.floor(Number(input.day_of_month || input.day));
    if (!Number.isFinite(day) || day < 1 || day > 31) return { error: '每月触发日期必须在 1-31 之间' };
    return { config: { type: 'monthly', day_of_month: day, time: normalizeTime(input.time, '09:00'), timezone, jitter_seconds: jitter, misfire_policy: misfire } };
  }
  if (kind === 'cron') {
    const cron = asString(input.cron || '', 120).trim();
    const fields = cron.split(/\s+/).filter(Boolean);
    if (fields.length < 5 || fields.length > 6 || !/^[0-9A-Za-z*/,?\-LW# ]+$/.test(cron)) {
      return { error: 'cron 表达式需要 5 或 6 个字段' };
    }
    return { config: { type: 'cron', cron, timezone, jitter_seconds: jitter, misfire_policy: misfire } };
  }
  if (kind === 'once') {
    const atRaw = String(input.at || '').trim();
    const date = atRaw ? new Date(atRaw) : null;
    if (!date || Number.isNaN(date.getTime())) return { error: '单次触发需要有效的 ISO 时间' };
    return { config: { type: 'once', at: date.toISOString(), timezone, jitter_seconds: jitter, misfire_policy: misfire } };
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
  if (input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)) {
    const headers = {};
    for (const [k, v] of Object.entries(input.headers).slice(0, 20)) {
      const key = asString(k, 100).trim().toLowerCase();
      if (!key) continue;
      if (Array.isArray(v)) {
        const list = v.map(x => asString(x, 300).trim()).filter(Boolean).slice(0, 20);
        if (list.length) headers[key] = list;
      } else if (v !== undefined && v !== null && String(v).trim() !== '') {
        headers[key] = asString(v, 300).trim();
      }
    }
    if (Object.keys(headers).length) conditions.headers = headers;
  }
  const apiKeys = asStringArray(input.api_keys, 20, 100);
  if (apiKeys.length) conditions.api_keys = apiKeys;
  const protocols = asStringArray(input.protocols, 8, 32).map(v => v.toLowerCase());
  if (protocols.length) conditions.protocols = [...new Set(protocols)];
  const systemKeywords = asStringArray(input.system_keywords, 20, 120);
  if (systemKeywords.length) conditions.system_keywords = systemKeywords;
  if (typeof input.stream === 'boolean') conditions.stream = input.stream;
  if (typeof input.new_turn === 'boolean') conditions.new_turn = input.new_turn;
  if (typeof input.tools === 'boolean') conditions.tools = input.tools;
  else {
    const tools = asStringArray(input.tools, 20, 120);
    if (tools.length) conditions.tools = tools;
  }
  const responseFormat = asString(input.response_format || '', 64).trim();
  if (responseFormat) conditions.response_format = responseFormat;
  const modelPrefix = asString(input.model_prefix || '', 120).trim();
  if (modelPrefix) conditions.model_prefix = modelPrefix;
  const modelRegex = asString(input.model_regex || '', 200).trim();
  if (modelRegex) {
    try { new RegExp(modelRegex); conditions.model_regex = modelRegex; } catch (_) { return { error: '模型正则表达式无效' }; }
  }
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
  const hasCond = conditions.models || conditions.agents || conditions.keywords || conditions.headers
    || conditions.api_keys || conditions.protocols || conditions.system_keywords
    || conditions.stream !== undefined || conditions.new_turn !== undefined || conditions.tools !== undefined
    || conditions.response_format || conditions.model_prefix || conditions.model_regex
    || conditions.compact || conditions.images || conditions.effort || conditions.tokens || conditions.intent || conditions.time;
  if (!hasCond) return { error: '网关条件至少需要一个条件' };
  return { conditions };
}

function normalizeInputFields(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const field of raw.slice(0, 50)) {
    if (!field || typeof field !== 'object') continue;
    const name = asString(field.name || '', 64).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name)) continue;
    const type = String(field.type || 'string').toLowerCase();
    out.push({
      name,
      label: asString(field.label || name, 120).trim(),
      type: ['string', 'number', 'boolean', 'select', 'textarea'].includes(type) ? type : 'string',
      required: field.required === true,
      ...(Array.isArray(field.options) ? { options: field.options.map(v => asString(v, 100)).slice(0, 50) } : {}),
    });
  }
  return out;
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
    const visibilityRaw = String(inputConfig.visibility || 'private').trim().toLowerCase();
    config = {
      name: asString(inputConfig.name || raw.name || '', 255).trim(),
      description: asString(inputConfig.description || raw.description || '', 2000).trim(),
      icon: asString(inputConfig.icon || raw.icon || '', 64).trim(),
      legacy_group_id: asString(inputConfig.legacy_group_id || '', 100),
      delivery,
      aliases: asStringArray(inputConfig.aliases, 10, 120),
      visibility: ['private', 'team'].includes(visibilityRaw) ? visibilityRaw : 'private',
      capabilities: asStringArray(inputConfig.capabilities, 10, 64),
      quota: inputConfig.quota && typeof inputConfig.quota === 'object' ? sanitizeDraftValue(inputConfig.quota) : null,
    };
  } else if (type === 'manual') {
    config = {
      note: asString(inputConfig.note || raw.note || '', 500).trim(),
      input_schema: normalizeInputFields(inputConfig.input_schema),
    };
  } else if (type === 'webhook') {
    const mode = String(inputConfig.response_mode || 'sync').trim().toLowerCase();
    const status = Math.floor(Number(inputConfig.response_status) || 200);
    const rate = Math.floor(Number(inputConfig.rate_limit_per_minute) || 60);
    config = {
      response_mode: mode === 'async' ? 'async' : 'sync',
      response_status: status >= 100 && status <= 599 ? status : 200,
      response_template: asString(inputConfig.response_template || '', MAX_TEMPLATE_LENGTH),
      signature_header: asString(inputConfig.signature_header || '', 100).trim(),
      signature_secret: asString(inputConfig.signature_secret || '', 500),
      rate_limit_per_minute: Math.max(1, Math.min(10000, rate)),
    };
  } else if (type === 'form') {
    config = {
      title: asString(inputConfig.title || raw.name || '', 200).trim(),
      description: asString(inputConfig.description || '', 2000).trim(),
      fields: normalizeInputFields(inputConfig.fields || inputConfig.input_schema),
      success_message: asString(inputConfig.success_message || '已提交', 500).trim(),
    };
  } else if (type === 'event') {
    const event = String(inputConfig.event || 'usage.threshold').trim().toLowerCase();
    if (!EVENT_TYPES.includes(event)) return { error: `事件类型必须是 ${EVENT_TYPES.join('/')} 之一` };
    const thresholdRaw = inputConfig.threshold;
    const threshold = thresholdRaw === undefined || thresholdRaw === null || thresholdRaw === '' ? null : Number(thresholdRaw);
    if (threshold !== null && !Number.isFinite(threshold)) return { error: '事件阈值必须是数字' };
    config = {
      event,
      filters: inputConfig.filters && typeof inputConfig.filters === 'object' ? sanitizeDraftValue(inputConfig.filters) : {},
      threshold,
    };
  } else if (type === 'rss') {
    const url = validHttpUrl(inputConfig.url);
    if (!url && !draft) return { error: 'RSS 地址必须以 http:// 或 https:// 开头' };
    config = {
      url,
      interval_minutes: Math.max(1, Math.min(7 * 1440, Math.floor(Number(inputConfig.interval_minutes) || 60))),
      limit: Math.max(1, Math.min(100, Math.floor(Number(inputConfig.limit) || 10))),
    };
  } else if (type === 'subflow') {
    config = {
      input_schema: inputConfig.input_schema && typeof inputConfig.input_schema === 'object' ? sanitizeDraftValue(inputConfig.input_schema) : {},
      output_schema: inputConfig.output_schema && typeof inputConfig.output_schema === 'object' ? sanitizeDraftValue(inputConfig.output_schema) : {},
    };
  } else if (type === 'chat_command') {
    const command = asString(inputConfig.command || '', 64).trim();
    if (!/^\/[A-Za-z0-9_-]{1,32}$/.test(command)) {
      if (!draft) return { error: '对话指令必须以 / 开头且只包含字母、数字、下划线或连字符' };
    }
    config = {
      command,
      description: asString(inputConfig.description || '', 500).trim(),
      args_schema: inputConfig.args_schema && typeof inputConfig.args_schema === 'object' ? sanitizeDraftValue(inputConfig.args_schema) : {},
    };
  } else if (type === 'email') {
    config = {
      from_contains: asString(inputConfig.from_contains || '', 200).trim(),
      subject_contains: asString(inputConfig.subject_contains || '', 200).trim(),
      to: asString(inputConfig.to || '', 200).trim(),
    };
  } else if (type === 'file_watch') {
    const events = asStringArray(inputConfig.events, 3, 16).map(v => v.toLowerCase()).filter(v => ['create', 'update', 'delete'].includes(v));
    config = {
      pattern: asString(inputConfig.pattern || '*', 200).trim() || '*',
      events: events.length ? [...new Set(events)] : ['create'],
      path: asString(inputConfig.path || '', 500).trim(),
    };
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

function normalizeConditionNode(raw, depth = 0) {
  if (depth > 4) return { error: '条件嵌套超过 4 层' };
  if (!raw || typeof raw !== 'object') return { error: '条件格式无效' };
  if (Array.isArray(raw.all)) {
    const items = [];
    for (const item of raw.all) {
      const res = normalizeConditionNode(item, depth + 1);
      if (res.error) return res;
      items.push(res.node);
    }
    if (!items.length) return { error: '条件组至少需要一项' };
    return { node: { all: items } };
  }
  if (Array.isArray(raw.any)) {
    const items = [];
    for (const item of raw.any) {
      const res = normalizeConditionNode(item, depth + 1);
      if (res.error) return res;
      items.push(res.node);
    }
    if (!items.length) return { error: '条件组至少需要一项' };
    return { node: { any: items } };
  }
  if (raw.not && typeof raw.not === 'object') {
    const res = normalizeConditionNode(raw.not, depth + 1);
    if (res.error) return res;
    return { node: { not: res.node } };
  }
  const single = normalizeCondition(raw);
  if (single.error) return single;
  return { node: single.condition };
}

function actionError(label, message) {
  return { error: `${label}: ${message}` };
}

function normalizeActionMeta(raw, { depth = 0, counter, draft = false } = {}) {
  const meta = {};
  const onError = String(raw.on_error || 'stop').trim().toLowerCase();
  if (ON_ERROR_MODES.includes(onError) && onError !== 'stop') meta.on_error = onError;
  if (raw.retry && typeof raw.retry === 'object') {
    const maxAttempts = Math.floor(Number(raw.retry.max_attempts ?? raw.retry.attempts) || 1);
    const backoff = Math.floor(Number(raw.retry.backoff_ms) || 0);
    if (maxAttempts >= 1 && maxAttempts <= 10) {
      meta.retry = { max_attempts: maxAttempts, backoff_ms: Math.max(0, Math.min(30000, backoff)) };
    }
  }
  if (raw.timeout_ms !== undefined) {
    const timeout = Math.floor(Number(raw.timeout_ms));
    if (Number.isFinite(timeout) && timeout >= 100 && timeout <= 60000) meta.timeout_ms = timeout;
  }
  if (Array.isArray(raw.fallback)) {
    const res = normalizeActionList(raw.fallback, { depth: depth + 1, counter, draft });
    if (res.error) return { error: `fallback ${res.error}` };
    meta.fallback = res.actions;
  }
  return { meta };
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
  const metaRes = normalizeActionMeta(raw, { depth, counter, draft });
  if (metaRes.error) return metaRes;
  if (draft) {
    const sanitized = sanitizeDraftValue(input);
    return {
      action: {
        id: asString(raw.id || '', 100).trim() || `${type}-${index + 1}`,
        type,
        config: sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {},
        ...metaRes.meta,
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
      const memberFilters = input.member_filters && typeof input.member_filters === 'object'
        ? sanitizeDraftValue(input.member_filters) : {};
      const budget = input.budget && typeof input.budget === 'object' ? sanitizeDraftValue(input.budget) : {};
      config = { routing, members: membersRes.members, rules, classifier, template, stays, ...(Object.keys(memberFilters).length ? { member_filters: memberFilters } : {}), ...(Object.keys(budget).length ? { budget } : {}) };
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
      const responseFormat = String(input.response_format || 'text').trim().toLowerCase();
      const jsonSchema = input.json_schema && typeof input.json_schema === 'object' ? normalizeActionJsonObject(input.json_schema, 64 * 1024) : null;
      const tools = Array.isArray(input.tools) ? input.tools.slice(0, 32) : [];
      const fallbackModels = asStringArray(input.fallback_models, 10, 120);
      config = {
        model_id: modelId,
        prompt,
        system,
        max_tokens: Math.floor(maxTokensRaw),
        ...(temperatureRaw !== null ? { temperature: temperatureRaw } : {}),
        ...(responseFormat === 'json' ? { response_format: 'json' } : {}),
        ...(jsonSchema ? { json_schema: jsonSchema } : {}),
        ...(tools.length ? { tools } : {}),
        ...(fallbackModels.length ? { fallback_models: fallbackModels } : {}),
      };
      break;
    }
    case 'if': {
      const condRes = normalizeConditionNode(input.condition);
      if (condRes.error) return actionError(label, condRes.error);
      const thenRes = normalizeActionList(input.then || [], { depth: depth + 1, counter });
      if (thenRes.error) return actionError(label, `then ${thenRes.error}`);
      const elseRes = normalizeActionList(input.else || [], { depth: depth + 1, counter });
      if (elseRes.error) return actionError(label, `else ${elseRes.error}`);
      config = { condition: condRes.node, then: thenRes.actions, else: elseRes.actions };
      break;
    }
    case 'switch': {
      const value = input.value === undefined ? '{{last}}' : input.value;
      if (!Array.isArray(input.cases) || input.cases.length === 0) return actionError(label, '至少需要一个分支');
      const cases = [];
      for (const item of input.cases) {
        if (!item || typeof item !== 'object') return actionError(label, '分支格式无效');
        if (item.match === undefined || item.match === null) return actionError(label, '分支需要 match');
        const actionsRes = normalizeActionList(item.actions || [], { depth: depth + 1, counter });
        if (actionsRes.error) return actionError(label, `分支 ${actionsRes.error}`);
        cases.push({ match: String(item.match), actions: actionsRes.actions });
      }
      const defRes = normalizeActionList(input.default || [], { depth: depth + 1, counter });
      if (defRes.error) return actionError(label, `默认分支 ${defRes.error}`);
      config = { value, cases, default: defRes.actions };
      break;
    }
    case 'loop': {
      const items = input.items === undefined ? '{{last}}' : input.items;
      const countRaw = Math.floor(Number(input.count) || 0);
      if (countRaw < 0 || countRaw > MAX_LOOP_ITERATIONS) return actionError(label, `循环次数必须在 0-${MAX_LOOP_ITERATIONS} 之间`);
      const maxIterRaw = Math.floor(Number(input.max_iterations) || 50);
      if (maxIterRaw < 1 || maxIterRaw > MAX_LOOP_ITERATIONS) return actionError(label, `最大循环次数必须在 1-${MAX_LOOP_ITERATIONS} 之间`);
      const concurrency = Math.max(1, Math.min(MAX_PARALLEL, Math.floor(Number(input.concurrency) || 1)));
      const actionsRes = normalizeActionList(input.actions || [], { depth: depth + 1, counter });
      if (actionsRes.error) return actionError(label, actionsRes.error);
      if (!actionsRes.actions.length) return actionError(label, '循环体不能为空');
      config = { items, count: countRaw, max_iterations: maxIterRaw, concurrency, actions: actionsRes.actions };
      break;
    }
    case 'parallel': {
      if (!Array.isArray(input.branches) || input.branches.length === 0) return actionError(label, '至少需要一个分支');
      if (input.branches.length > MAX_PARALLEL) return actionError(label, `分支数量不能超过 ${MAX_PARALLEL}`);
      const branches = [];
      for (let i = 0; i < input.branches.length; i += 1) {
        const branch = input.branches[i] || {};
        const actionsRes = normalizeActionList(branch.actions || [], { depth: depth + 1, counter });
        if (actionsRes.error) return actionError(label, `分支 ${i + 1} ${actionsRes.error}`);
        branches.push({ id: asString(branch.id || `branch-${i + 1}`, 64).trim() || `branch-${i + 1}`, actions: actionsRes.actions });
      }
      config = { branches, max_concurrency: Math.max(1, Math.min(MAX_PARALLEL, Math.floor(Number(input.max_concurrency) || 4))) };
      break;
    }
    case 'retry': {
      const maxAttempts = Math.floor(Number(input.max_attempts) || 3);
      if (maxAttempts < 1 || maxAttempts > 10) return actionError(label, 'max_attempts 必须在 1-10 之间');
      const backoff = Math.floor(Number(input.backoff_ms) || 0);
      if (backoff < 0 || backoff > 30000) return actionError(label, 'backoff_ms 必须在 0-30000 之间');
      const actionsRes = normalizeActionList(input.actions || [], { depth: depth + 1, counter });
      if (actionsRes.error) return actionError(label, actionsRes.error);
      if (!actionsRes.actions.length) return actionError(label, '重试动作不能为空');
      config = { max_attempts: maxAttempts, backoff_ms: backoff, actions: actionsRes.actions };
      break;
    }
    case 'try_catch': {
      const tryRes = normalizeActionList(input.actions || [], { depth: depth + 1, counter });
      if (tryRes.error) return actionError(label, tryRes.error);
      const catchRes = normalizeActionList(input.catch || [], { depth: depth + 1, counter });
      if (catchRes.error) return actionError(label, `catch ${catchRes.error}`);
      config = { actions: tryRes.actions, catch: catchRes.actions };
      break;
    }
    case 'call_shortcut': {
      const shortcutId = asString(input.shortcut_id || input.shortcutId || '', 100).trim();
      if (!shortcutId) return actionError(label, '请选择目标快捷指令');
      const payload = input.input === undefined ? {} : (typeof input.input === 'string' ? asString(input.input, MAX_TEMPLATE_LENGTH) : normalizeActionJsonObject(input.input, 64 * 1024));
      if (payload === null) return actionError(label, '输入格式无效或过大');
      config = { shortcut_id: shortcutId, input: payload };
      break;
    }
    case 'return': {
      config = { value: input.value === undefined ? '{{last}}' : input.value };
      break;
    }
    case 'wait_until': {
      const until = asString(input.until || '', 120).trim();
      if (!until) return actionError(label, '请指定等待时间');
      const maxWait = Math.floor(Number(input.max_wait_ms) || 5000);
      if (maxWait < 0 || maxWait > 30000) return actionError(label, 'max_wait_ms 必须在 0-30000 之间');
      config = { until, max_wait_ms: maxWait };
      break;
    }
    case 'delay': {
      const ms = Number(input.ms);
      if (!Number.isFinite(ms) || ms < 0 || ms > MAX_DELAY_MS) return actionError(label, `延迟必须在 0-${MAX_DELAY_MS} 毫秒之间`);
      config = { ms: Math.floor(ms) };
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
    case 'variable_ops': {
      const operation = String(input.operation || 'delete').trim().toLowerCase();
      if (!['delete', 'merge', 'convert'].includes(operation)) return actionError(label, '变量操作必须是 delete/merge/convert');
      const name = asString(input.name || '', 64).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return actionError(label, '变量名只能包含字母、数字、下划线，且不能以数字开头');
      const type = String(input.type || 'string').trim().toLowerCase();
      if (!['string', 'number', 'boolean', 'json'].includes(type)) return actionError(label, '目标类型必须是 string/number/boolean/json');
      config = { operation, name, ...(input.value !== undefined ? { value: input.value } : {}), ...(operation === 'convert' ? { type } : {}) };
      break;
    }
    case 'json_extract': {
      config = {
        source: input.source === undefined ? '{{last}}' : input.source,
        path: asString(input.path || '', 300).trim(),
        default: input.default === undefined ? null : input.default,
        expand: input.expand === true,
      };
      break;
    }
    case 'text_transform': {
      const operation = String(input.operation || 'trim').trim().toLowerCase();
      if (!TEXT_OPERATIONS.includes(operation)) return actionError(label, `文本操作必须是 ${TEXT_OPERATIONS.join('/')} 之一`);
      config = {
        text: input.text === undefined ? '{{last}}' : input.text,
        operation,
        find: asString(input.find || '', 1000),
        replace: asString(input.replace || '', 1000),
        pattern: asString(input.pattern || '', 1000),
        flags: asString(input.flags || 'g', 16),
        separator: asString(input.separator === undefined ? ',' : input.separator, 32),
        limit: Math.max(0, Math.min(100000, Math.floor(Number(input.limit) || 0))),
      };
      break;
    }
    case 'date_time': {
      const operation = String(input.operation || 'now').trim().toLowerCase();
      if (!DATE_OPERATIONS.includes(operation)) return actionError(label, `日期操作必须是 ${DATE_OPERATIONS.join('/')} 之一`);
      const unit = String(input.unit || 'days').trim().toLowerCase();
      if (!['seconds', 'minutes', 'hours', 'days', 'weeks'].includes(unit)) return actionError(label, '时间单位无效');
      config = {
        operation,
        value: input.value === undefined ? '' : input.value,
        format: asString(input.format || '', 100),
        amount: Number(input.amount) || 0,
        unit,
        timezone: validTimeZone(input.timezone) || '',
        target: input.target === undefined ? '' : input.target,
      };
      break;
    }
    case 'array_ops': {
      const operation = String(input.operation || 'length').trim().toLowerCase();
      if (!ARRAY_OPERATIONS.includes(operation)) return actionError(label, `数组操作必须是 ${ARRAY_OPERATIONS.join('/')} 之一`);
      config = {
        input: input.input === undefined ? '{{last}}' : input.input,
        operation,
        field: asString(input.field || '', 100).trim(),
        value: input.value === undefined ? '' : input.value,
        separator: asString(input.separator === undefined ? ',' : input.separator, 32),
        limit: Math.max(0, Math.floor(Number(input.limit) || 0)),
      };
      break;
    }
    case 'math': {
      const expression = asString(input.expression || '', 500).trim();
      if (!expression) return actionError(label, '表达式不能为空');
      config = { expression, precision: Math.max(0, Math.min(10, Math.floor(Number(input.precision) || 0))) };
      break;
    }
    case 'encode_hash': {
      const operation = String(input.operation || 'base64_encode').trim().toLowerCase();
      if (!ENCODE_OPERATIONS.includes(operation)) return actionError(label, `编码操作必须是 ${ENCODE_OPERATIONS.join('/')} 之一`);
      config = { operation, value: input.value === undefined ? '{{last}}' : input.value };
      break;
    }
    case 'document_extract': {
      config = {
        source: asString(input.source || '', MAX_TEMPLATE_LENGTH),
        filename: asString(input.filename || '', 255),
        mime: asString(input.mime || '', 128),
        text: asString(input.text || '', MAX_TEMPLATE_LENGTH),
      };
      break;
    }
    case 'read_url': {
      const url = asString(input.url || '', 2048).trim();
      if (!url) return actionError(label, '请求地址不能为空');
      if (!/^https?:\/\//i.test(url) && !/^\{\{/.test(url)) return actionError(label, 'URL 必须以 http:// 或 https:// 开头');
      const method = String(input.method || 'GET').trim().toUpperCase();
      if (!['GET', 'POST'].includes(method)) return actionError(label, '方法必须是 GET 或 POST');
      const headers = normalizeActionJsonObject(input.headers || {}, 16 * 1024);
      if (headers === null) return actionError(label, '请求头格式无效或过大');
      config = {
        url,
        method,
        headers,
        ...(input.body !== undefined && input.body !== '' ? { body: asString(input.body, MAX_TEMPLATE_LENGTH) } : {}),
        max_bytes: Math.max(1024, Math.min(512 * 1024, Math.floor(Number(input.max_bytes) || 65536))),
        strip_html: input.strip_html !== false,
      };
      break;
    }
    case 'artifact_write': {
      const name = asString(input.name || 'output.txt', 255).trim() || 'output.txt';
      const mime = asString(input.mime || 'text/plain', 128).trim() || 'text/plain';
      const encoding = String(input.encoding || 'utf8').trim().toLowerCase();
      if (!['utf8', 'base64'].includes(encoding)) return actionError(label, 'encoding 必须是 utf8 或 base64');
      config = { name, mime, content: input.content === undefined ? '{{last}}' : input.content, encoding };
      break;
    }
    case 'classify': {
      const labels = Array.isArray(input.labels)
        ? asStringArray(input.labels, 50, 120)
        : (typeof input.labels === 'string' ? input.labels.split(/[\n,]/).map(v => v.trim()).filter(Boolean).slice(0, 50) : []);
      if (!labels.length) return actionError(label, '请提供至少一个标签');
      config = {
        model_id: asString(input.model_id || input.modelId || '', 120).trim(),
        text: input.text === undefined ? '{{last}}' : input.text,
        labels,
        system: asString(input.system || '', MAX_TEXT_FIELD),
      };
      break;
    }
    case 'extract': {
      const fields = normalizeActionJsonObject(input.fields || {}, 64 * 1024);
      if (fields === null) return actionError(label, '字段结构无效或过大');
      config = {
        model_id: asString(input.model_id || input.modelId || '', 120).trim(),
        text: input.text === undefined ? '{{last}}' : input.text,
        fields,
        prompt: asString(input.prompt || '', MAX_TEXT_FIELD),
      };
      break;
    }
    case 'summarize': {
      config = {
        model_id: asString(input.model_id || input.modelId || '', 120).trim(),
        text: input.text === undefined ? '{{last}}' : input.text,
        max_length: Math.max(50, Math.min(8192, Math.floor(Number(input.max_length) || 500))),
        style: asString(input.style || 'concise', 64).trim(),
      };
      break;
    }
    case 'translate': {
      const target = asString(input.target_language || input.target || '', 64).trim();
      if (!target) return actionError(label, '请指定目标语言');
      config = {
        model_id: asString(input.model_id || input.modelId || '', 120).trim(),
        text: input.text === undefined ? '{{last}}' : input.text,
        target_language: target,
        source_language: asString(input.source_language || '', 64).trim(),
        glossary: asString(input.glossary || '', MAX_TEXT_FIELD),
      };
      break;
    }
    case 'embed': {
      config = {
        model_id: asString(input.model_id || input.modelId || '', 120).trim(),
        text: input.text === undefined ? '{{last}}' : input.text,
        compare_to: input.compare_to === undefined ? '' : input.compare_to,
      };
      break;
    }
    case 'compare': {
      const modelIds = asStringArray(input.model_ids || input.models, 8, 120);
      if (modelIds.length < 2) return actionError(label, '至少需要两个模型');
      const strategy = String(input.strategy || 'all').trim().toLowerCase();
      if (!['all', 'vote', 'fastest'].includes(strategy)) return actionError(label, '策略必须是 all/vote/fastest');
      config = {
        model_ids: modelIds,
        prompt: asString(input.prompt || '{{input.text}}', MAX_TEMPLATE_LENGTH),
        system: asString(input.system || '', MAX_TEXT_FIELD),
        max_tokens: Math.max(1, Math.min(8192, Math.floor(Number(input.max_tokens) || 512))),
        strategy,
      };
      break;
    }
    case 'image_generate': {
      const prompt = asString(input.prompt || '', MAX_TEMPLATE_LENGTH).trim();
      if (!prompt) return actionError(label, '提示词不能为空');
      config = {
        model_id: asString(input.model_id || input.modelId || '', 120).trim(),
        prompt,
        size: asString(input.size || '1024x1024', 32).trim(),
        count: Math.max(1, Math.min(4, Math.floor(Number(input.count) || 1))),
      };
      break;
    }
    case 'speech': {
      const operation = String(input.operation || 'tts').trim().toLowerCase();
      if (!['tts', 'stt'].includes(operation)) return actionError(label, '操作必须是 tts 或 stt');
      if (operation === 'tts' && !asString(input.text || '', MAX_TEMPLATE_LENGTH).trim()) return actionError(label, '语音合成需要文本');
      if (operation === 'stt' && !asString(input.audio_base64 || '', MAX_TEMPLATE_LENGTH).trim()) return actionError(label, '语音转写需要音频内容');
      config = {
        model_id: asString(input.model_id || input.modelId || '', 120).trim(),
        operation,
        text: input.text === undefined ? '{{last}}' : input.text,
        voice: asString(input.voice || '', 64).trim(),
        audio_base64: asString(input.audio_base64 || '', MAX_TEMPLATE_LENGTH),
      };
      break;
    }
    case 'http': {
      const method = String(input.method || 'GET').trim().toUpperCase();
      if (!HTTP_METHODS.includes(method)) return actionError(label, `HTTP 方法必须是 ${HTTP_METHODS.join('/')} 之一`);
      const url = asString(input.url || '', 2048).trim();
      if (!url) return actionError(label, '请求地址不能为空');
      if (!/^https?:\/\//i.test(url) && !/^\{\{/.test(url)) return actionError(label, 'HTTP 地址必须以 http:// 或 https:// 开头');
      const headers = normalizeActionJsonObject(input.headers || {}, 16 * 1024);
      if (headers === null) return actionError(label, '请求头格式无效或过大');
      const body = input.body === undefined ? '' : (typeof input.body === 'string' ? asString(input.body, MAX_TEMPLATE_LENGTH) : normalizeActionJsonObject(input.body, MAX_TEMPLATE_LENGTH));
      if (body === null) return actionError(label, '请求体格式无效或过大');
      const timeoutRaw = input.timeout_ms === undefined ? 15000 : Number(input.timeout_ms);
      if (!Number.isFinite(timeoutRaw) || timeoutRaw < 1000 || timeoutRaw > 20000) return actionError(label, '超时必须在 1000-20000 毫秒之间');
      const auth = input.auth && typeof input.auth === 'object' ? sanitizeDraftValue(input.auth) : null;
      const query = input.query && typeof input.query === 'object' ? sanitizeDraftValue(input.query) : {};
      config = {
        method,
        url,
        headers,
        ...(body ? { body } : {}),
        timeout_ms: Math.floor(timeoutRaw),
        ...(auth ? { auth } : {}),
        ...(Object.keys(query).length ? { query } : {}),
        ...(input.response_path ? { response_path: asString(input.response_path, 300).trim() } : {}),
      };
      break;
    }
    case 'notify': {
      const title = asString(input.title || '', 200).trim();
      const body = asString(input.body || '', MAX_TEXT_FIELD).trim();
      if (!title && !body) return actionError(label, '通知内容不能为空');
      const channel = String(input.channel || 'all').trim().toLowerCase();
      if (!['inapp', 'bark', 'all'].includes(channel)) return actionError(label, '通知渠道只能是 inapp / bark / all');
      const severity = String(input.severity || 'info').trim().toLowerCase();
      config = { title, body, channel, ...(severity !== 'info' && ['warning', 'error'].includes(severity) ? { severity } : {}) };
      break;
    }
    case 'email': {
      const to = asString(input.to || '', 500).trim();
      if (!to) return actionError(label, '收件人不能为空');
      const subject = asString(input.subject || '', 500).trim();
      if (!subject) return actionError(label, '主题不能为空');
      config = { to, subject, body: asString(input.body || '{{last}}', MAX_TEMPLATE_LENGTH), html: asString(input.html || '', MAX_TEMPLATE_LENGTH) };
      break;
    }
    case 'rss': {
      const rawUrl = asString(input.url || '', 2048).trim();
      const url = validHttpUrl(rawUrl) || (/^\{\{/.test(rawUrl) ? rawUrl : '');
      if (!url) return actionError(label, 'Feed 地址必须以 http:// 或 https:// 开头');
      config = { url, limit: Math.max(1, Math.min(100, Math.floor(Number(input.limit) || 10))) };
      break;
    }
    case 'mcp_tool': {
      const tool = asString(input.tool || '', 120).trim();
      if (!tool) return actionError(label, '请选择 MCP 工具');
      const args = normalizeActionJsonObject(input.args || {}, 32 * 1024);
      if (args === null) return actionError(label, '参数格式无效或过大');
      config = { server: asString(input.server || '', 120).trim(), tool, args };
      break;
    }
    case 'connector': {
      const connectorId = asString(input.connector_id || '', 120).trim();
      if (!connectorId) return actionError(label, '请选择 Connector');
      const action = asString(input.action || '', 120).trim();
      if (!action) return actionError(label, '请指定动作');
      const params = normalizeActionJsonObject(input.params || {}, 32 * 1024);
      if (params === null) return actionError(label, '参数格式无效或过大');
      config = { connector_id: connectorId, action, params };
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
      if (input.messages_mode !== undefined) {
        const mode = String(input.messages_mode || 'keep').trim().toLowerCase();
        if (!['keep', 'trim'].includes(mode)) return actionError(label, 'messages_mode 必须是 keep 或 trim');
        if (mode !== 'keep') patch.messages_mode = mode;
      }
      if (input.max_messages !== undefined && input.max_messages !== '') {
        const mm = Math.floor(Number(input.max_messages));
        if (!Number.isFinite(mm) || mm < 1 || mm > 1000) return actionError(label, 'max_messages 必须在 1-1000 之间');
        patch.max_messages = mm;
      }
      if (input.redact_patterns !== undefined) {
        if (!Array.isArray(input.redact_patterns)) return actionError(label, 'redact_patterns 必须为数组');
        const patterns = input.redact_patterns.map(v => asString(v, 200)).filter(Boolean).slice(0, 50);
        for (const p of patterns) { try { new RegExp(p); } catch (_) { return actionError(label, `脱敏正则无效: ${p}`); } }
        if (patterns.length) patch.redact_patterns = patterns;
      }
      if (input.tools !== undefined) {
        if (!Array.isArray(input.tools)) return actionError(label, 'tools 必须为数组');
        patch.tools = input.tools.slice(0, 64);
      }
      if (input.tool_choice !== undefined) patch.tool_choice = input.tool_choice;
      if (input.response_format !== undefined) {
        const rf = normalizeActionJsonObject(input.response_format, 16 * 1024);
        if (rf === null) return actionError(label, 'response_format 格式无效');
        patch.response_format = rf;
      }
      if (input.stop !== undefined) {
        if (!Array.isArray(input.stop)) return actionError(label, 'stop 必须为数组');
        patch.stop = input.stop.map(v => asString(v, 100)).slice(0, 16);
      }
      if (input.top_p !== undefined && input.top_p !== '') {
        const tp = Number(input.top_p);
        if (!Number.isFinite(tp) || tp < 0 || tp > 1) return actionError(label, 'top_p 必须在 0-1 之间');
        patch.top_p = tp;
      }
      if (input.metadata !== undefined) {
        const md = normalizeActionJsonObject(input.metadata, 16 * 1024);
        if (md === null) return actionError(label, 'metadata 格式无效');
        patch.metadata = md;
      }
      if (input.headers !== undefined) {
        const hd = normalizeActionJsonObject(input.headers, 16 * 1024);
        if (hd === null) return actionError(label, 'headers 格式无效');
        patch.headers = hd;
      }
      if (!Object.keys(patch).length) return actionError(label, '至少配置一项请求改写');
      config = patch;
      break;
    }
    case 'respond': {
      const status = Math.floor(Number(input.status) || 200);
      if (status < 100 || status > 599) return actionError(label, '状态码必须在 100-599 之间');
      const headers = normalizeActionJsonObject(input.headers || {}, 16 * 1024);
      if (headers === null) return actionError(label, '响应头格式无效或过大');
      const format = String(input.format || 'text').trim().toLowerCase();
      if (!['text', 'json'].includes(format)) return actionError(label, '格式必须是 text 或 json');
      config = { status, headers, body: input.body === undefined ? '{{last}}' : input.body, format };
      break;
    }
    case 'reject': {
      const status = Math.floor(Number(input.status) || 403);
      if (status < 400 || status > 599) return actionError(label, '状态码必须在 400-599 之间');
      const message = asString(input.message || '请求已被快捷指令拒绝', 2000).trim();
      if (!message) return actionError(label, '错误提示不能为空');
      config = { status, message };
      break;
    }
    case 'quota_guard': {
      const minBalance = Number(input.min_balance);
      if (input.min_balance !== undefined && (!Number.isFinite(minBalance) || minBalance < 0)) return actionError(label, '最低余额必须是非负数字');
      const action = String(input.action || 'reject').trim().toLowerCase();
      if (!['continue', 'reject', 'downgrade'].includes(action)) return actionError(label, '动作必须是 continue/reject/downgrade');
      const fallbackModel = asString(input.fallback_model || '', 120).trim();
      if (action === 'downgrade' && !fallbackModel) return actionError(label, '降级需要指定 fallback_model');
      config = { min_balance: Number.isFinite(minBalance) ? minBalance : 0, action, fallback_model: fallbackModel };
      break;
    }
    case 'rate_limit': {
      const key = String(input.key || 'user').trim().toLowerCase();
      if (!['user', 'api_key', 'model', 'global'].includes(key)) return actionError(label, '限流维度必须是 user/api_key/model/global');
      const limit = Math.floor(Number(input.limit) || 60);
      if (limit < 1 || limit > 1000000) return actionError(label, 'limit 必须在 1-1000000 之间');
      const windowMs = Math.floor(Number(input.window_ms) || 60000);
      if (windowMs < 1000 || windowMs > 3600000) return actionError(label, 'window_ms 必须在 1000-3600000 之间');
      const action = String(input.action || 'reject').trim().toLowerCase();
      if (!['reject', 'continue'].includes(action)) return actionError(label, '动作必须是 reject 或 continue');
      config = { key, limit, window_ms: windowMs, action };
      break;
    }
    case 'cache': {
      const key = asString(input.key || '', 500).trim();
      if (!key) return actionError(label, '缓存键不能为空');
      const ttl = Math.floor(Number(input.ttl_ms) || 60000);
      if (ttl < 0 || ttl > 86400000) return actionError(label, 'ttl_ms 必须在 0-86400000 之间');
      const operation = String(input.operation || 'get_or_set').trim().toLowerCase();
      if (!['get', 'set', 'get_or_set', 'delete'].includes(operation)) return actionError(label, '操作必须是 get/set/get_or_set/delete');
      config = { key, ttl_ms: ttl, operation };
      break;
    }
    case 'rewrite_response': {
      const replacements = [];
      for (const item of Array.isArray(input.replacements) ? input.replacements.slice(0, 100) : []) {
        if (!item || typeof item !== 'object') continue;
        const find = asString(item.find || '', 1000);
        const replace = asString(item.replace || '', 1000);
        if (find) replacements.push({ find, replace });
      }
      const redact = asStringArray(input.redact, 50, 200);
      for (const p of redact) { try { new RegExp(p); } catch (_) { return actionError(label, `脱敏正则无效: ${p}`); } }
      if (!replacements.length && !redact.length) return actionError(label, '至少配置一条替换或脱敏规则');
      config = { replacements, regex: input.regex === true, redact };
      break;
    }
    case 'secret_read': {
      const name = asString(input.name || '', 100).trim();
      if (!name) return actionError(label, '请指定密钥名');
      config = { name, default: asString(input.default || '', MAX_TEXT_FIELD) };
      break;
    }
    case 'storage_set': {
      const key = asString(input.key || '', 200).trim();
      if (!key) return actionError(label, '键不能为空');
      const ttl = Math.max(0, Math.min(30 * 86400000, Math.floor(Number(input.ttl_ms) || 0)));
      config = { key, value: input.value === undefined ? '{{last}}' : input.value, ttl_ms: ttl };
      break;
    }
    case 'storage_get': {
      const key = asString(input.key || '', 200).trim();
      if (!key) return actionError(label, '键不能为空');
      config = { key, default: input.default === undefined ? null : input.default };
      break;
    }
    case 'storage_delete': {
      const key = asString(input.key || '', 200).trim();
      if (!key) return actionError(label, '键不能为空');
      config = { key };
      break;
    }
    case 'storage_incr': {
      const key = asString(input.key || '', 200).trim();
      if (!key) return actionError(label, '键不能为空');
      const amount = Number(input.amount === undefined ? 1 : input.amount);
      if (!Number.isFinite(amount)) return actionError(label, '增量必须是数字');
      config = { key, amount };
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
      ...metaRes.meta,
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
  const limits = {};
  if (input.limits && typeof input.limits === 'object') {
    for (const [key, max] of [['max_steps', MAX_STEPS], ['max_duration_ms', MAX_DURATION_MS], ['max_loop_iterations', MAX_LOOP_ITERATIONS], ['max_parallel', MAX_PARALLEL], ['max_subflow_depth', MAX_SUBFLOW_DEPTH]]) {
      const n = Number(input.limits[key]);
      if (Number.isFinite(n) && n > 0) limits[key] = Math.min(max, Math.floor(n));
    }
  }
  return {
    config: {
      version: 1,
      variables,
      actions: listRes.actions,
      output: normalizeOutputConfig(input.output),
      ...(Object.keys(limits).length ? { limits } : {}),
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
  MAX_LOOP_ITERATIONS,
  MAX_PARALLEL,
  MAX_SUBFLOW_DEPTH,
  TRIGGER_TYPES,
  TRIGGER_LABELS,
  ACTION_TYPES,
  ACTION_META,
  EVENT_TYPES,
  normalizeScheduleConfig,
  normalizeGatewayConditions,
  normalizeTrigger,
  normalizeAction,
  normalizeActionList,
  normalizeOutputConfig,
  normalizeShortcutConfig,
  normalizeShortcutInput,
  normalizeCondition,
  normalizeConditionNode,
  normalizeTime,
  validTimeZone,
  asString,
};
