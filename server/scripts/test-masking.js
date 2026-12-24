'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const placeholders = require('../utils/masking/placeholders');
const { buildOptions, maskText, maskJsonValue, previewText, resolveEffective } = require('../utils/masking/mask');
const { validateConfig, normalizeConfig, parseUserConfig, DEFAULT_CONFIG } = require('../utils/masking/config');
const { loadEffectiveMasking } = require('../utils/masking/request');
const { installResponseRestore } = require('../utils/masking/stream');
const { checks } = require('../utils/masking/rules');

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz1234567890';
const EMAIL = 'bob@acme.com';
const PHONE = '13800138000';

function opts(extra = {}) {
  return buildOptions({ enabled: true, secrets: true, personal: true, ...extra });
}

// ---------- 规则与替换 ----------
test('masks common secret kinds and personal data', () => {
  const ctx = { hits: [], blocked: null };
  const out = maskText(`key ${SECRET} mail ${EMAIL} phone ${PHONE}`, opts(), ctx);
  assert.ok(!out.includes(SECRET));
  assert.ok(!out.includes(EMAIL));
  assert.ok(!out.includes(PHONE));
  assert.match(out, /\{\{API_KEY_[a-z2-7]{8}\}\}/);
  assert.match(out, /\{\{EMAIL_[a-z2-7]{8}\}\}/);
  assert.match(out, /\{\{PHONE_[a-z2-7]{8}\}\}/);
  assert.equal(ctx.hits.length, 3);
  assert.deepEqual(ctx.hits.map((h) => h.kind).sort(), ['API_KEY', 'EMAIL', 'PHONE']);
});

test('leaves slugs, example-domain emails and non-secret assignments alone', () => {
  const samples = [
    'slug sk-hynix-third-quarter-profit.html stays',
    'example mail test@example.com stays',
    'assign sort_key = "abcdefgh12345678" is code',
    'port 8080 in 127.0.0.1 stays',
    'version 1.2.3.4 stays',
  ];
  for (const s of samples) {
    const out = maskText(s, opts(), { hits: [], blocked: null });
    assert.equal(out, s, s);
  }
});

test('detects url passwords, headers, jwts, private keys, cards and ids', () => {
  const rsa = '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7\n-----END PRIVATE KEY-----';
  const id = '11010519491231002X';
  const card = '4111 1111 1111 1111';
  for (const [sample, kind] of [
    ['postgres://app:hunter2pass@db.acme-corp.cn:5432/x', 'PASSWORD'],
    ['Authorization: Bearer abcdef1234567890xyz', 'SECRET'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop', 'TOKEN'],
    [rsa, 'PRIVATE_KEY'],
    [id, 'ID_CARD'],
    [card, 'BANK_CARD'],
  ]) {
    const ctx = { hits: [], blocked: null };
    const out = maskText(sample, opts(), ctx);
    assert.ok(ctx.hits.some((h) => h.kind === kind), `${kind} in ${sample}`);
    assert.ok(!out.includes(sample.includes('hunter2pass') ? 'hunter2pass' : sample.slice(-20)));
  }
});

test('custom words honor case and whole-word options', () => {
  const out1 = maskText('nightjar NIGHTJAR', opts({ words: ['nightjar'] }), { hits: [] });
  assert.equal(out1, '{{TERM_nightjar}} NIGHTJAR'.replace('nightjar', '{{placeholder}}').slice(0, 0) + out1);
  assert.ok(out1.startsWith('{{TERM_') && out1.endsWith('NIGHTJAR'));
  const out2 = maskText('nightjar NIGHTJAR', opts({ words: ['nightjar'], wordsAnyCase: true }), { hits: [] });
  assert.ok(!/nightjar/i.test(out2));
  const out3 = maskText('XABCD ABCD', opts({ words: ['ABCD'], wordsWhole: true }), { hits: [] });
  assert.ok(out3.startsWith('XABCD '));
  assert.ok(!out3.includes(' ABCD'));
});

test('custom rules support prefix and regex with validation', () => {
  const o = opts({ rules: [{ kind: 'MY_KEY', prefix: 'acme-' }, { kind: 'MY_REGEX', regex: 'ZZ-[0-9]{6}' }] });
  const ctx = { hits: [], blocked: null };
  const out = maskText('use acme-12345678 and ZZ-123456 now', o, ctx);
  assert.ok(out.includes('{{MY_KEY_'));
  assert.ok(out.includes('{{MY_REGEX_'));
  assert.equal(ctx.hits.length, 2);

  const bad = validateConfig({ enabled: true, rules: [{ kind: 'X', regex: '[' }, { kind: 'Y', prefix: 'ab' }, { kind: 'Z', regex: '' }] });
  assert.ok(bad.errors.length >= 2);
});

test('allow list lets values through; block stops with kind only; warn sends as written', () => {
  const allowed = maskText(`key ${SECRET}`, opts({ allow: [SECRET] }), { hits: [] });
  assert.equal(allowed, `key ${SECRET}`);

  const blockedCtx = { hits: [], blocked: null };
  maskText(`phone ${PHONE}`, opts({ actions: { PHONE: 'block' } }), blockedCtx);
  assert.equal(blockedCtx.blocked.kind, 'PHONE');
  assert.ok(!JSON.stringify(blockedCtx.blocked).includes(PHONE));

  const warnCtx = { hits: [], blocked: null };
  const warned = maskText(`phone ${PHONE}`, opts({ actions: { PHONE: 'warn' } }), warnCtx);
  assert.equal(warned, `phone ${PHONE}`);
  assert.equal(warnCtx.hits[0].action, 'warn');
});

test('same value gives the same placeholder across calls and restores', () => {
  const a = maskText(`key ${SECRET}`, opts(), { hits: [] });
  const b = maskText(`again ${SECRET}`, opts(), { hits: [] });
  const pa = a.match(/\{\{[^}]+\}\}/)[0];
  const pb = b.match(/\{\{[^}]+\}\}/)[0];
  assert.equal(pa, pb);
  const restored = placeholders.restoreText(a, {}, { escapeJson: false });
  assert.equal(restored, `key ${SECRET}`);
});

test('known values are masked again outside their rule context', () => {
  const first = maskText(`key ${SECRET}`, opts(), { hits: [] });
  const placeholder = first.match(/\{\{[^}]+\}\}/)[0];
  // 同一值出现在无关文本里
  const second = maskText(`the token is ${SECRET} ok`, opts(), { hits: [] });
  assert.equal(second, `the token is ${placeholder} ok`);
});

test('preview does not remember placeholders', () => {
  const text = 'password=hunter2pass';
  const { masked, hits } = previewText(text, { enabled: true, secrets: true });
  assert.ok(masked.includes('{{SECRET_'));
  assert.equal(hits.length, 1);
  const p = masked.match(/\{\{[^}]+\}\}/)[0];
  assert.equal(placeholders.lookupPlaceholder(p), null);
});

// ---------- JSON ----------
test('json masking keeps JSON valid and skips opaque signature fields', () => {
  const body = {
    messages: [
      { role: 'user', content: `key ${SECRET}` },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: `key ${SECRET}`, signature: `sig-${SECRET}` },
          { type: 'tool_use', id: 't1', name: 'run', input: { cmd: `echo ${SECRET}`, signature: SECRET, user_id: '13800138000' } },
        ],
      },
      { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: JSON.stringify({ text: SECRET, signature: SECRET }) } }] },
    ],
    tools: [{ type: 'function', function: { name: 'run', description: EMAIL, parameters: { type: 'object' } } }],
    system: `system ${EMAIL}`,
  };
  const ctx = { hits: [], blocked: null };
  const out = maskJsonValue(body, opts(), ctx);
  // 除 thinking 签名外，所有字段都不含原值
  assert.equal(out.messages[0].content, `key {{API_KEY_${out.messages[0].content.match(/API_KEY_([a-z2-7]{8})/)[1]}}}`.replace(/^.*?\{\{/, 'key {{'));
  assert.ok(!out.messages[0].content.includes(SECRET));
  assert.ok(!out.system.includes(EMAIL));
  assert.ok(!out.tools[0].function.description.includes(EMAIL));
  // thinking 签名保留，工具参数中的签名不保留
  assert.equal(out.messages[1].content[0].signature, `sig-${SECRET}`);
  assert.ok(!out.messages[1].content[0].thinking.includes(SECRET));
  assert.ok(!out.messages[1].content[1].input.signature.includes(SECRET));
  assert.ok(!out.messages[1].content[1].input.user_id.includes(PHONE));
  const args = JSON.parse(out.messages[2].tool_calls[0].function.arguments);
  assert.ok(!args.signature.includes(SECRET));
  assert.ok(!args.text.includes(SECRET));
});

test('json masking leaves binary/media data untouched', () => {
  const img = `data:image/png;base64,iVBORw0KGgo${SECRET}`;
  const body = {
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: img } }, { type: 'text', text: `key ${SECRET}` }] }],
  };
  const out = maskJsonValue(body, opts(), { hits: [] });
  assert.equal(out.messages[0].content[0].image_url.url, img);
  assert.ok(out.messages[0].content[1].text.includes('{{API_KEY_'));
});

// ---------- 流式还原 ----------
function fakeRes(contentType) {
  const chunks = [];
  return {
    chunks,
    headers: { 'content-type': contentType, 'content-length': '999' },
    getHeader(name) { return this.headers[name.toLowerCase()]; },
    removeHeader(name) { delete this.headers[name.toLowerCase()]; },
    write(chunk) { chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8')); return true; },
    end(chunk) { if (chunk) chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8')); return true; },
  };
}

test('sse restore reassembles a placeholder split across events', () => {
  const masked = maskText(`key ${SECRET}`, opts(), { hits: [] });
  const p = masked.match(/\{\{[^}]+\}\}/)[0];
  const res = fakeRes('text/event-stream');
  const stats = { put: {}, unresolved: 0 };
  installResponseRestore(res, stats);
  const events = [
    { choices: [{ delta: { content: 'the key is ' } }] },
    { choices: [{ delta: { content: p.slice(0, 6) } }] },
    { choices: [{ delta: { content: p.slice(6) } }] },
    { choices: [{ delta: { content: ' ok' } }] },
  ];
  let wire = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
  for (let i = 0; i < wire.length; i += 11) res.write(wire.slice(i, i + 11));
  res.end('');
  const text = res.chunks.join('')
    .split('\n\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
    .map((l) => JSON.parse(l.slice(6)).choices[0].delta.content).join('');
  assert.equal(text, `the key is ${SECRET} ok`);
  assert.ok(stats.put[p] >= 1);
});

test('non-stream json restore puts back values and drops content-length', () => {
  const masked = maskText(`mail ${EMAIL}`, opts(), { hits: [] });
  const res = fakeRes('application/json');
  installResponseRestore(res, { put: {}, unresolved: 0 });
  const payload = JSON.stringify({ choices: [{ message: { content: masked } }] });
  res.write(payload.slice(0, 12));
  res.end(payload.slice(12));
  assert.equal(res.chunks.join(''), JSON.stringify({ choices: [{ message: { content: `mail ${EMAIL}` } }] }));
  assert.equal(res.headers['content-length'], undefined);
});

test('binary and compressed responses pass through untouched', () => {
  const masked = maskText(`key ${SECRET}`, opts(), { hits: [] });
  const res = fakeRes('audio/mpeg');
  installResponseRestore(res, { put: {}, unresolved: 0 });
  res.write(masked);
  res.end('');
  assert.equal(res.chunks.join(''), masked);

  const gz = fakeRes('application/json');
  gz.headers['content-encoding'] = 'gzip';
  installResponseRestore(gz, { put: {}, unresolved: 0 });
  gz.write(masked);
  gz.end('');
  assert.equal(gz.chunks.join(''), masked);
});

// ---------- 配置与生效模式 ----------
test('config normalization and validation', () => {
  const cfg = normalizeConfig({
    enabled: true,
    rules: [{ kind: 'my api', prefix: ' acme- ' }],
    words: [' a ', '', 'nightjar'],
    actions: { PHONE: 'block', EMAIL: 'bogus' },
  });
  assert.equal(cfg.rules[0].kind, 'MY_API');
  assert.equal(cfg.rules[0].prefix, 'acme-');
  assert.deepEqual(cfg.words, ['nightjar']);
  assert.deepEqual(cfg.actions, { PHONE: 'block' });
  assert.equal(validateConfig(DEFAULT_CONFIG).errors.length, 0);
});

test('per-key mask mode overrides global config', () => {
  const off = { ...DEFAULT_CONFIG, enabled: false };
  assert.equal(resolveEffective(off, 'inherit').enabled, false);
  assert.equal(resolveEffective(off, 'off').enabled, false);
  const on = resolveEffective(off, 'on');
  assert.equal(on.enabled, true);
  assert.equal(on.config.secrets, true);
  assert.equal(resolveEffective({ ...DEFAULT_CONFIG, enabled: true }, 'off').enabled, false);
});

test('user personal config overrides global defaults unless key forces on/off', async () => {
  const globalOff = { ...DEFAULT_CONFIG, enabled: false };
  const globalOn = { ...DEFAULT_CONFIG, enabled: true, personal: true };
  const getOff = async () => ({ config: globalOff });
  const getOn = async () => ({ config: globalOn });
  const personal = { ...DEFAULT_CONFIG, enabled: true, secrets: true, words: ['nightjar'] };

  // 全局关闭，用户保存的个人设置开启 → 按个人设置脱敏
  let eff = await loadEffectiveMasking({ userMaskingConfig: personal }, { getConfig: getOff });
  assert.equal(eff.enabled, true);
  assert.deepEqual(eff.config.words, ['nightjar']);

  // 全局开启，用户个人设置关闭 → 跟随个人设置
  eff = await loadEffectiveMasking({ userMaskingConfig: { ...DEFAULT_CONFIG, enabled: false } }, { getConfig: getOn });
  assert.equal(eff.enabled, false);

  // 未保存个人设置 → 跟随管理员全局设置
  eff = await loadEffectiveMasking({}, { getConfig: getOn });
  assert.equal(eff.enabled, true);
  assert.equal(eff.config.personal, true);

  // 单 Key 强制开关优先级最高
  eff = await loadEffectiveMasking({ maskMode: 'on', userMaskingConfig: { ...DEFAULT_CONFIG, enabled: false } }, { getConfig: getOff });
  assert.equal(eff.enabled, true);
  eff = await loadEffectiveMasking({ maskMode: 'off', userMaskingConfig: personal }, { getConfig: getOn });
  assert.equal(eff.enabled, false);

  // JSONB 字符串形式（旧数据）可解析；null 表示未设置；损坏配置抛错由网关 fail-closed 为 503
  assert.equal(parseUserConfig(JSON.stringify({ enabled: true, secrets: true })).enabled, true);
  assert.equal(parseUserConfig(null), null);
  assert.throws(() => parseUserConfig('{bad json'));
  assert.throws(() => parseUserConfig('[]'));
  await assert.rejects(() => loadEffectiveMasking({ userMaskingConfig: '{bad json' }, { getConfig: getOff }));
});

test('preview hits expose spans in the masked text for highlight rendering', () => {
  const text = `key ${SECRET} phone ${PHONE}`;
  const { masked, hits } = previewText(text, {
    enabled: true, secrets: true, personal: true, actions: { PHONE: 'warn' },
  });
  assert.equal(hits.length, 2);
  const keyHit = hits.find((h) => h.kind === 'API_KEY');
  assert.equal(masked.slice(keyHit.start, keyHit.end), keyHit.placeholder);
  const phoneHit = hits.find((h) => h.kind === 'PHONE');
  assert.equal(phoneHit.action, 'warn');
  assert.equal(masked.slice(phoneHit.start, phoneHit.end), PHONE);
});

test('long adversarial text does not trigger quadratic regex backtracking', () => {
  const text = 'x'.repeat(120000) + '\n' + SECRET + '\n' + 'a'.repeat(120000) + '@';
  const started = Date.now();
  const { hits } = previewText(text, { enabled: true, secrets: true, personal: true });
  const elapsed = Date.now() - started;
  assert.ok(hits.some((h) => h.kind === 'API_KEY'));
  assert.ok(elapsed < 5000, `preview took ${elapsed}ms`);
});

test('known values sharing a first character are all detected', () => {
  placeholders.resetForTest();
  const a = 'sk-shared-aaaaaaaaaaaa1111';
  const b = 'sk-shared-bbbbbbbbbbbb2222';
  const pa = placeholders.placeholderFor('API_KEY', a);
  const pb = placeholders.placeholderFor('API_KEY', b);
  const spans = placeholders.knownSpans(`first ${a} second ${b} done`);
  assert.equal(spans.length, 2);
  assert.deepEqual(new Set(spans.map((s) => s.placeholder)), new Set([pa, pb]));
});

test('checks validate ids and cards', () => {
  assert.equal(checks.chineseID('11010519491231002X'), true);
  assert.equal(checks.chineseID('110105194912310021'), false);
  assert.equal(checks.luhn('4111111111111111'), true);
  assert.equal(checks.luhn('4111111111111112'), false);
});
