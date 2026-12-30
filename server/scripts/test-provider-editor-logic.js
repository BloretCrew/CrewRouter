'use strict';

const assert = require('node:assert/strict');
const Logic = require('../../public/js/provider-editor/logic.js');

// 预览草稿 -> 表单值
const draftForm = Logic.draftToFormValues({
  name: ' DeepSeek ',
  base_url: 'https://api.deepseek.com/v1/',
  format: 'openai',
  api_key: 'sk-draft-key',
  models_url: 'https://api.deepseek.com/v1/models',
  notes: '按量',
});
assert.equal(draftForm.name, ' DeepSeek ');
assert.equal(draftForm.base_url, 'https://api.deepseek.com/v1');
assert.equal(draftForm.api_keys[0].key, 'sk-draft-key');
assert.equal(draftForm.models_url, 'https://api.deepseek.com/v1/models');
assert.equal(draftForm.notes, '按量');

// 服务端详情 -> 表单值（密钥进入密码输入模型；留空密钥字段不回填）
const detailForm = Logic.detailToFormValues({
  id: 'p1',
  name: 'Provider',
  base_url: 'https://example.test/v1',
  format: 'openai',
  enabled: true,
  api_keys: [{ key: 'sk-existing-1', weight: 2 }],
  api_key_select_mode: 'weight',
  key_mode: 'fixed',
  quota_mode: 'cpa',
  quota_script: '{"plugin_id":"p","auth_index":"a"}',
  cpa_management_url: 'https://cpa.test',
  has_cpa_management_key: true,
  has_magpie_gateway_key: true,
  tags: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
  endpoints: [{ url: 'https://alt.test/v1', format: 'anthropic', enabled: true, label: 'Alt' }],
});
assert.equal(detailForm.id, 'p1');
assert.equal(detailForm.api_keys[0].key, 'sk-existing-1');
assert.equal(detailForm.api_key_select_mode, 'weight');
assert.equal(detailForm.cpa_plugin_id, 'p');
assert.equal(detailForm.cpa_auth_index, 'a');
assert.equal(detailForm.cpa_management_key, '');
assert.equal(detailForm.magpie_gateway_key, '');
assert.deepEqual(detailForm.tags, [1, 2]);
assert.equal(detailForm.endpoints[0].label, 'Alt');

// 校验
assert.equal(Logic.validateProviderForm({ name: '', base_url: '', format: 'openai' }).length, 2);
assert.equal(Logic.validateProviderForm({ name: 'A', base_url: 'javascript:alert(1)', format: 'openai' }).length, 1);
assert.equal(Logic.validateProviderForm({ name: 'A', base_url: 'https://a.test', format: 'bad' }).length, 1);
assert.equal(Logic.validateProviderForm({ name: 'A', base_url: 'https://a.test', format: 'openai' }).length, 0);
assert.equal(Logic.validateProviderForm({ name: 'A', base_url: 'https://a.test', format: 'openai', quota_mode: 'plugin', quota_script: '{bad' }).length, 1);

// 保存负载：多 Key / 主 Key / 权重、端点、标签不混入（标签单独 PUT）
const payload = Logic.buildProviderPayload({
  ...detailForm,
  name: 'Updated',
  base_url: 'https://example.test/v1/',
  api_keys: [{ key: 'sk-new-1', weight: 3 }, { key: 'sk-new-2', weight: 1 }],
  endpoints: [{ url: 'https://alt.test/v1/', format: 'anthropic', enabled: true, label: 'Alt' }, { url: '', format: 'openai' }],
  billing_kind: 'payg',
});
assert.equal(payload.name, 'Updated');
assert.equal(payload.base_url, 'https://example.test/v1');
assert.equal(payload.api_key, 'sk-new-1');
assert.deepEqual(payload.api_keys, [{ key: 'sk-new-1', weight: 3 }, { key: 'sk-new-2', weight: 1 }]);
assert.equal(payload.api_key_select_mode, 'weight');
assert.equal(payload.billing_kind, 'payg');
assert.equal(payload.endpoints.length, 1);
assert.equal(payload.endpoints[0].url, 'https://alt.test/v1');
assert(!('tags' in payload));

// 密钥留空：不提交 api_keys/api_key，保留原值；秘密字段留空也不提交
const blankSecrets = Logic.buildProviderPayload({
  ...detailForm,
  api_keys: [{ key: '', weight: 1 }],
  cpa_management_key: '',
  magpie_gateway_key: '',
  ark_secret_key: '',
});
assert(!('api_keys' in blankSecrets));
assert(!('api_key' in blankSecrets));
assert(!('cpa_management_key' in blankSecrets));
assert(!('magpie_gateway_key' in blankSecrets));
assert(!('ark_secret_key' in blankSecrets));

// 非空秘密字段提交
const filledSecrets = Logic.buildProviderPayload({
  ...detailForm,
  cpa_management_key: ' cpa-secret ',
  ark_secret_key: 'ark-secret',
  quota_mode: 'cpa',
  cpa_management_url: 'https://cpa.test',
});
assert.equal(filledSecrets.cpa_management_key, 'cpa-secret');
assert.equal(filledSecrets.ark_secret_key, 'ark-secret');
assert.equal(filledSecrets.quota_script, JSON.stringify({ plugin_id: 'p', auth_index: 'a' }));
const magpiePayload = Logic.buildProviderPayload({
  ...detailForm,
  quota_mode: 'magpie',
  magpie_gateway_url: 'https://magpie.test',
  magpie_gateway_key: 'magpie-secret',
});
assert.equal(magpiePayload.magpie_gateway_key, 'magpie-secret');
assert.equal(magpiePayload.magpie_gateway_url, 'https://magpie.test');

// 网关锁定：只提交本地展示字段，绝不覆盖连接/密钥/额度
const lockedPayload = Logic.buildProviderPayload({
  ...detailForm,
  id: 'gw-child',
  name: 'Gateway Child',
  base_url: 'https://override.invalid/v1',
  api_keys: [{ key: 'sk-override', weight: 1 }],
  quota_mode: 'cpa',
  cpa_management_key: 'cpa-override',
  billing_kind: 'plan',
}, { gatewayLocked: true });
assert.deepEqual(lockedPayload, { id: 'gw-child', name: 'Gateway Child', enabled: true, notes: '', billing_kind: 'plan' });

// 快速添加保存体
const createBody = Logic.buildQuickAddCreateBody({
  name: 'New', base_url: 'https://new.test/v1/', format: 'responses',
  api_key: 'sk-new', models_url: 'https://new.test/v1/models', notes: 'n', billing_kind: 'payg',
});
assert.deepEqual(createBody, {
  name: 'New', base_url: 'https://new.test/v1', format: 'responses', enabled: true,
  models_url: 'https://new.test/v1/models', notes: 'n', billing_kind: 'payg', api_key: 'sk-new',
});
assert(!('api_key' in Logic.buildQuickAddCreateBody({ name: 'N', base_url: 'https://n.test', format: 'openai', api_key: '' })));

// 重复检测（名称或规范化 Base URL）
const duplicates = Logic.findDuplicateProviders(
  { name: 'DeepSeek', base_url: 'https://api.deepseek.com/v1/' },
  [
    { id: 'a', name: 'deepseek', base_url: 'https://other.test/v1', format: 'openai' },
    { id: 'b', name: 'Other', base_url: 'https://api.deepseek.com/v1', format: 'openai' },
    { id: 'c', name: 'Unrelated', base_url: 'https://unrelated.test', format: 'openai' },
  ]
);
assert.deepEqual(duplicates.map(item => item.id), ['a', 'b']);

console.log('PASS provider editor logic: draft/detail mapping, validation, payload, secret preservation, gateway lock, duplicates');
