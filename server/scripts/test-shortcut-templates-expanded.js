'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { allTemplates, templateById, instantiateTemplate, TEMPLATE_CATEGORIES } = require('../utils/shortcut-templates');
const { templatesOf } = require('../utils/shortcut-route-templates');
const { normalizeShortcutInput, normalizeAction, normalizeTrigger, ACTION_TYPES, TRIGGER_TYPES } = require('../utils/shortcut-validation');
const { shortcutExportPayload } = require('../routes/user/shortcuts');

const CATALOG = [
  { id: 'm-strong', model: 'gpt-4o', providerName: 'P1', billingKind: 'plan', maker: true, out: 20, released: 1, reasoning: true, supportsImages: true, small: false, tiny: false },
  { id: 'm-cheap', model: 'gpt-4o-mini', providerName: 'P2', billingKind: 'payg', maker: true, out: 0.5, released: 2, reasoning: false, supportsImages: false, small: true, tiny: true },
];

test('模板库：30+ 模板覆盖四类，结构完整且全部通过校验', () => {
  const list = allTemplates(CATALOG);
  assert.ok(list.length >= 30, `templates ${list.length}`);
  assert.equal(TEMPLATE_CATEGORIES.length, 4);
  const cats = new Set(list.map(t => t.category));
  for (const c of ['model-routing', 'automation', 'integration', 'operations']) assert.ok(cats.has(c), c);
  const ids = new Set();
  for (const t of list) {
    assert.ok(!ids.has(t.id), `duplicate template id ${t.id}`);
    ids.add(t.id);
    assert.ok(t.name && t.desc && t.icon);
    assert.ok(t.preview && Array.isArray(t.preview.triggers) && Array.isArray(t.preview.steps));
    assert.ok(t.config && Array.isArray(t.config.actions));
    assert.ok(Array.isArray(t.triggers));
    assert.equal(typeof t.ready, 'boolean');
    const normalized = normalizeShortcutInput({ name: t.name, description: t.desc, config: t.config, triggers: t.triggers });
    assert.equal(normalized.error, undefined, `${t.id}: ${normalized.error}`);
  }
  const routeTemplates = templatesOf(CATALOG);
  assert.equal(routeTemplates.length, 6);
  for (const rt of routeTemplates) assert.ok(templateById(rt.kind, CATALOG), `route template ${rt.kind}`);
});

test('模板实例化与导出：保留触发器配置、导出剔除签名密钥', () => {
  const tpl = templateById('daily-usage-digest', CATALOG);
  const input = instantiateTemplate(tpl, { name: '我的日报' });
  assert.equal(input.name, '我的日报');
  assert.ok(input.triggers.some(tr => tr.type === 'schedule'));
  const normalized = normalizeShortcutInput(input);
  assert.equal(normalized.error, undefined);
  const exported = shortcutExportPayload({
    name: 'x', description: '', icon: '', enabled: true,
    config: { version: 1, variables: {}, actions: [], output: {} },
    triggers: [{ id: 't1', type: 'webhook', enabled: true, config: { signature_header: 'x-sig', signature_secret: 'super-secret', rate_limit_per_minute: 60 } }],
  });
  assert.equal(exported.schema_version, 1);
  assert.equal(exported.secrets_included, false);
  assert.equal(exported.shortcut.triggers[0].config.signature_secret, undefined);
});

test('触发器与动作规范化：新增类型的最小有效配置', () => {
  const triggers = [
    { type: 'manual', config: { input_schema: [{ name: 'text', label: '文本', type: 'string', required: true }] } },
    { type: 'schedule', config: { type: 'cron', cron: '*/5 * * * *', timezone: 'UTC' } },
    { type: 'webhook', config: { response_mode: 'async', response_status: 202, response_template: 'ok', signature_header: 'x-sig', rate_limit_per_minute: 10 } },
    { type: 'gateway', config: { conditions: { headers: { 'x-a': '1' }, protocols: ['openai'], stream: true, tools: ['lookup'], response_format: 'json_object', model_prefix: 'gpt', model_regex: '^gpt', new_turn: true, system_keywords: ['coding'] } } },
    { type: 'virtual_model', config: { name: 'v', aliases: ['alias1'], capabilities: ['vision'], quota: { daily: 100 } } },
    { type: 'form', config: { title: 'f', fields: [{ name: 'text', label: '内容', type: 'string' }] } },
    { type: 'event', config: { event: 'usage.threshold', threshold: 10, filters: { model_id: 'm1' } } },
    { type: 'rss', config: { url: 'https://example.com/feed.xml', interval_minutes: 30, limit: 5 } },
    { type: 'subflow', config: { input_schema: { text: 'string' }, output_schema: {} } },
    { type: 'chat_command', config: { command: '/translate', description: '翻译' } },
    { type: 'email', config: { from_contains: 'a@', subject_contains: 'alert' } },
    { type: 'file_watch', config: { pattern: '*.txt', events: ['create', 'update'] } },
  ];
  assert.deepEqual(new Set(triggers.map(t => t.type)), new Set(TRIGGER_TYPES));
  for (const tr of triggers) {
    const res = normalizeTrigger(tr);
    assert.equal(res.error, undefined, `${tr.type}: ${res.error}`);
  }
  const actions = [
    ['json_extract', { source: '{{last}}', path: 'a.b' }],
    ['text_transform', { text: 'x', operation: 'upper' }],
    ['date_time', { operation: 'now' }],
    ['array_ops', { input: '[1]', operation: 'length' }],
    ['math', { expression: '1+1' }],
    ['encode_hash', { operation: 'sha256', value: 'x' }],
    ['document_extract', { text: 'x' }],
    ['read_url', { url: '{{input.url}}' }],
    ['artifact_write', { name: 'a.txt', content: 'x' }],
    ['classify', { labels: ['a', 'b'], text: 'x' }],
    ['extract', { fields: { name: 'string' }, text: 'x' }],
    ['summarize', { text: 'x' }],
    ['translate', { text: 'x', target_language: 'English' }],
    ['embed', { text: 'x' }],
    ['compare', { model_ids: ['m1', 'm2'], prompt: 'x' }],
    ['image_generate', { prompt: 'cat' }],
    ['speech', { operation: 'tts', text: 'hi' }],
    ['switch', { value: '{{last}}', cases: [{ match: 'a', actions: [] }] }],
    ['loop', { items: '[1,2]', actions: [{ type: 'format_text', config: { template: '{{vars.item}}' } }] }],
    ['parallel', { branches: [{ id: 'b1', actions: [] }] }],
    ['retry', { actions: [{ type: 'format_text', config: { template: 'x' } }] }],
    ['try_catch', { actions: [], catch: [] }],
    ['call_shortcut', { shortcut_id: 'other' }],
    ['return', { value: 'x' }],
    ['wait_until', { until: '2030-01-01T00:00:00Z' }],
    ['respond', { status: 200, body: 'ok' }],
    ['reject', { status: 403, message: 'no' }],
    ['quota_guard', { min_balance: 1, action: 'reject' }],
    ['rate_limit', { limit: 5, window_ms: 60000 }],
    ['cache', { key: 'k' }],
    ['rewrite_response', { replacements: [{ find: 'a', replace: 'b' }] }],
    ['email', { to: 'user@example.com', subject: 's' }],
    ['rss', { url: 'https://example.com/feed.xml' }],
    ['mcp_tool', { tool: 't' }],
    ['connector', { connector_id: 'c', action: 'a' }],
    ['secret_read', { name: 'API_KEY' }],
    ['storage_set', { key: 'k', value: 1 }],
    ['storage_get', { key: 'k' }],
    ['storage_delete', { key: 'k' }],
    ['storage_incr', { key: 'k', amount: 1 }],
    ['variable_ops', { operation: 'convert', name: 'n', type: 'number' }],
  ];
  for (const [type, config] of actions) {
    assert.ok(ACTION_TYPES.includes(type), type);
    const res = normalizeAction({ type, config });
    assert.equal(res.error, undefined, `${type}: ${res.error}`);
  }
  const meta = normalizeAction({ type: 'format_text', config: { template: 'x' }, on_error: 'fallback', retry: { max_attempts: 2, backoff_ms: 100 }, fallback: [{ type: 'format_text', config: { template: 'fb' } }] });
  assert.equal(meta.error, undefined);
  assert.equal(meta.action.on_error, 'fallback');
  assert.equal(meta.action.retry.max_attempts, 2);
  assert.equal(meta.action.fallback.length, 1);
});
