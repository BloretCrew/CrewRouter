'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  TRIGGER_DEFS,
  ACTION_DEFS,
  TRIGGER_TYPES,
  ACTION_TYPES,
  actionMetadataList,
  triggerMetadataList,
  i18nEntries,
} = require('../utils/shortcut-registry');
const validation = require('../utils/shortcut-validation');
const { buildShortcutMetadataPayload } = require('../routes/user/shortcuts');
const { buildGeneratePrompt } = require('../utils/shortcut-generate');
const { listVisibleTools } = require('../mcp/tools');

const EXPECTED_TRIGGERS = [
  'manual', 'schedule', 'webhook', 'gateway', 'virtual_model', 'form',
  'event', 'rss', 'subflow', 'chat_command', 'email', 'file_watch',
];
const EXPECTED_ACTIONS = [
  'route', 'generate', 'modify_request', 'respond', 'reject', 'quota_guard', 'rate_limit', 'cache', 'rewrite_response',
  'classify', 'extract', 'summarize', 'translate', 'embed', 'compare', 'image_generate', 'speech',
  'json_extract', 'text_transform', 'date_time', 'array_ops', 'math', 'encode_hash', 'document_extract', 'read_url', 'artifact_write',
  'if', 'switch', 'loop', 'parallel', 'retry', 'try_catch', 'call_shortcut', 'return', 'wait_until', 'delay',
  'http', 'notify', 'email', 'rss', 'mcp_tool', 'connector', 'plugin_tool',
  'set_variable', 'format_text', 'variable_ops', 'secret_read', 'storage_set', 'storage_get', 'storage_delete', 'storage_incr',
];

test('注册表契约：全部触发器与动作类型齐全且元数据完整', () => {
  assert.deepEqual([...TRIGGER_TYPES].sort(), [...EXPECTED_TRIGGERS].sort());
  assert.deepEqual([...ACTION_TYPES].sort(), [...EXPECTED_ACTIONS].sort());
  assert.deepEqual([...validation.TRIGGER_TYPES].sort(), [...TRIGGER_TYPES].sort());
  assert.deepEqual([...validation.ACTION_TYPES].sort(), [...ACTION_TYPES].sort());
  for (const def of [...TRIGGER_DEFS, ...ACTION_DEFS]) {
    assert.ok(def.labels?.zh && def.labels?.en, `${def.type} labels zh/en`);
    assert.ok(def.descriptions?.zh && def.descriptions?.en, `${def.type} descriptions zh/en`);
    assert.ok(def.group, `${def.type} group`);
    assert.equal(typeof def.dryRun, 'string');
    assert.equal(typeof def.sideEffect, 'boolean');
    assert.ok(def.configSchema && def.configSchema.type === 'object', `${def.type} schema object`);
    assert.ok(Object.keys(def.configSchema.properties || {}).length > 0, `${def.type} schema properties`);
    assert.ok(def.defaultConfig && typeof def.defaultConfig === 'object', `${def.type} default config`);
    assert.ok(def.aiHint, `${def.type} ai hint`);
  }
});

test('注册表契约：列表元数据、模板库与 Schema 完整', () => {
  const payload = buildShortcutMetadataPayload([{ id: 'm1', model: 'gpt-4o', providerName: 'p' }]);
  assert.equal(payload.action_types.length, EXPECTED_ACTIONS.length);
  assert.equal(payload.trigger_types.length, EXPECTED_TRIGGERS.length);
  for (const item of payload.action_types) {
    assert.ok(item.config_schema?.properties, `${item.value} list schema`);
    assert.ok(item.default_config, `${item.value} list defaults`);
    assert.ok(item.label && item.label_en);
    assert.ok(item.group);
  }
  for (const item of payload.trigger_types) {
    assert.ok(item.config_schema?.properties, `${item.value} trigger schema`);
  }
  assert.ok(payload.templates.length >= 30, `templates ${payload.templates.length} >= 30`);
  const cats = new Set(payload.templates.map(t => t.category));
  for (const c of ['model-routing', 'automation', 'integration', 'operations']) assert.ok(cats.has(c), `category ${c}`);
  for (const t of payload.templates) {
    assert.ok(t.id && t.name && t.desc);
    assert.ok(Array.isArray(t.prerequisites));
    assert.ok(t.preview && Array.isArray(t.preview.steps));
    assert.ok(t.config && Array.isArray(t.config.actions));
    assert.ok(Array.isArray(t.triggers));
  }
  assert.equal(actionMetadataList().length, EXPECTED_ACTIONS.length);
  assert.equal(triggerMetadataList().length, EXPECTED_TRIGGERS.length);
});

test('注册表契约：AI 生成提示、MCP 工具与 i18n 同步', () => {
  const prompt = buildGeneratePrompt({ prompt: '测试', catalog: [], templates: [], pluginTools: [] });
  for (const type of [...EXPECTED_ACTIONS, ...EXPECTED_TRIGGERS]) {
    assert.ok(prompt.includes(`- ${type}:`), `AI prompt includes ${type}`);
  }
  const toolNames = new Set(listVisibleTools({ isAdmin: true }).map(t => t.name));
  for (const name of ['cr_list_shortcut_capabilities', 'cr_list_shortcut_templates', 'cr_validate_shortcut', 'cr_export_shortcut', 'cr_import_shortcut', 'cr_get_run', 'cr_cancel_run', 'cr_list_events', 'cr_emit_event']) {
    assert.ok(toolNames.has(name), `MCP tool ${name}`);
  }
  const docs = fs.readFileSync(path.join(__dirname, '../../docs/shortcuts.md'), 'utf8');
  for (const type of [...EXPECTED_ACTIONS, ...EXPECTED_TRIGGERS]) {
    assert.ok(docs.includes(`\`${type}\``), `docs mention ${type}`);
  }
  const zh = JSON.parse(fs.readFileSync(path.join(__dirname, '../../lang/zh.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../../lang/en.json'), 'utf8'));
  for (const [key, enValue] of Object.entries(i18nEntries())) {
    assert.ok(Object.prototype.hasOwnProperty.call(zh, key), `zh has ${key.slice(0, 20)}`);
    assert.ok(Object.prototype.hasOwnProperty.call(en, key), `en has ${key.slice(0, 20)}`);
    assert.ok(en[key], `en value for ${key.slice(0, 20)}`);
    void enValue;
  }
});
