'use strict';

// 执行实际四条 Fusion 函数和实际统一签名入口；仅隔离网络/数据库/日志。
// node --test server/scripts/test-signature-fusion.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const sse = require('../protocol/sse');
const lifecycle = require('../utils/request-lifecycle');
const clientStreamModule = require('../fusion/client-stream');
const requestBodyModule = require('../fusion/request-body');
const fusionBilling = require('../fusion/billing');
const tokenNormalize = require('../utils/token-normalize');
const logger = { info() {}, warn() {}, error() {}, stream() {} };
const root = path.join(__dirname, '..');

function loadActual(file, mocks, globals = {}) {
  const context = {
    module: { exports: {} }, console, Buffer, TextDecoder, AbortController, AbortSignal, ...globals,
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === '../plugins/hooks' || name === './plugins/hooks') {
        return { hasSubscribers: () => false, apply: async (_n, payload) => payload, applyBeforeUpstream: async () => ({ changed: false }), maybeRewriteChunk: async t => t };
      }
      assert(Object.hasOwn(mocks, name), `未预期依赖 ${name}`);
      return mocks[name];
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  return context.module.exports;
}

const signatures = loadActual('utils/api-signature.js', {
  '../models/database': { pool: { query() { throw new Error('测试不可访问数据库'); } } },
  './quota-data': {}, '../logger': logger, '../proxy-pool': {}
});
const normalize = loadActual('utils/openai-response-normalize.js', { '../logger': logger });
const names = [
  'streamOpenAISynthesis', 'streamOpenAIToAnthropicSynthesis',
  'streamAnthropicSynthesis', 'streamAnthropicToOpenAISynthesis'
];
const frame = obj => `data: ${JSON.stringify(obj)}\n\n`;
const oaChoice = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const oaUsage = { prompt_tokens: 7, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } };
const anthropicUsage = { input_tokens: '7', cache_read_input_tokens: '2', cache_creation_input_tokens: '4' };
const expectedOpenAIUsage = { promptTokens: 7, completionTokens: 3, totalTokens: 10, cachedTokens: 2, cacheCreationTokens: 0, imageTokens: null };
const expectedAnthropicUsage = { promptTokens: 13, completionTokens: 3, totalTokens: 16, cachedTokens: 2, cacheCreationTokens: 4, imageTokens: null };

test('融合按各阶段执行模型分别加权，失败 Panel 不计入且模型配置不序列化', () => {
  const { billingModel, billingAttempt, billingAttemptWeights, summarizeFusionUsage } = fusionBilling;
  const panelAttempt = { id: 'panel-capture', ended: true, metadata: { status: 'success' } };
  const outerAttempt = { id: 'outer-capture', ended: true, metadata: { status: 'success' } };
  const panel = { success: true, model_id: 'alias', usage: { promptTokens: 12, cachedTokens: 10, completionTokens: 2, imageTokens: 2 }, [billingModel]: { model_multiplier: 2, image_ratio: 3 }, [billingAttempt]: panelAttempt };
  const failure = { ...panel, success: false, [billingAttempt]: { ...panelAttempt, id: 'excluded-capture' } };
  const judge = { usage: { promptTokens: 4 }, [billingModel]: { model_multiplier: 3 }, [billingAttempt]: { ended: true, metadata: { status: 'failed' } } };
  const outer = { model_id: 'upstream', usage: { completionTokens: 3 }, [billingModel]: { model_multiplier: 7 }, [billingAttempt]: outerAttempt };
  // 默认 cache_multiplier=1（标准倍率）：缓存命中不额外打折
  assert.deepEqual(summarizeFusionUsage([panel, failure], judge, outer), {
    promptTokens: 16, completionTokens: 5, cachedTokens: 10, cacheCreationTokens: 0,
    weightedTokens: 69, imageTokens: 2, equivalentRequests: 5, totalTokens: 21,
    [billingAttemptWeights]: new Map([[panelAttempt, 36], [outerAttempt, 21]])
  });
  const sharedAttempt = summarizeFusionUsage([panel], null, { ...outer, [billingAttempt]: panelAttempt });
  assert.deepEqual(sharedAttempt[billingAttemptWeights], new Map([[panelAttempt, 57]]));
  assert.doesNotMatch(JSON.stringify([panel, judge, outer, summarizeFusionUsage([panel], judge, outer)]), /model_multiplier|-capture/);
});

test('合成编排使用独立的供应商快照，上游格式不受客户端格式影响', async () => {
  const provider = Object.freeze({ format: 'anthropic', base_url: 'https://mock.invalid' });
  const model = { id: 'outer', upstream_model_id: 'upstream-outer', provider: 'provider' };
  const response = new EventEmitter();
  const synthesisResult = { content: '最终回答' };
  const { synthesize } = loadActual('fusion/synthesizer.js', {
    '../logger': logger,
    './billing': fusionBilling,
    './upstream-transport': fusionTransport({}),
    './synthesis-prompt': require('../fusion/synthesis-prompt'),
    './synthesis-relay': { async streamSynthesis(clientFormat, upstreamFormat, url, selectedProvider, upstreamModel, messages, res) {
      assert.equal(clientFormat, 'openai');
      assert.equal(upstreamFormat, provider.format);
      assert.equal(url, provider.base_url);
      assert.equal(upstreamModel, model.upstream_model_id);
      assert.notEqual(selectedProvider, provider);
      assert.equal(selectedProvider._quotaModel, model);
      assert.equal(res, response);
      assert.match(messages[1].content, /原始问题/);
      return synthesisResult;
    } }
  });
  const result = await synthesize({ outer_model_id: model.id }, [{ role: 'user', content: '原始问题' }], {}, [], {
    stream: true, res: response, format: 'openai',
    async getModelConfig(modelId) { assert.equal(modelId, model.id); return model; },
    async getProviderForRequest(providerId) { assert.equal(providerId, model.provider); return provider; }
  });
  assert.equal(result.content, synthesisResult.content);
  assert.equal(result[fusionBilling.billingModel], model);
  assert.equal(Object.hasOwn(provider, '_quotaModel'), false);
});

function fusionStages(callBufferedModel, provider = { id: 'provider' }, resolveModel, requestContext, overrides = {}) {
  const stages = [];
  let trackedClient;
  const { processFusion, callModel } = loadActual('fusion/index.js', {
    './billing': fusionBilling,
    './panel-runner': { async runPanels() { stages.push('panel'); return []; } },
    './judge-analyzer': { async runJudge() { stages.push('judge'); return {}; } },
    './synthesizer': { async synthesize(_config, _messages, _judge, _panels, options) {
      assert.equal(options.clientStream, trackedClient);
      assert.equal(options.signal, trackedClient.signal);
      assert.equal(options.requestContext, requestContext);
      assert.equal(options.synthesisTarget.provider.id, provider.id);
      assert.equal(Object.hasOwn(options.synthesisTarget.provider, 'api_key'), false);
      stages.push('synthesis');
      return {};
    } },
    './client-stream': { createFusionClientStream(...args) {
      assert.equal(trackedClient, undefined);
      trackedClient = clientStreamModule.createFusionClientStream(...args);
      return trackedClient;
    } },
    './model-upstream': { callBufferedModel },
    '../logger': logger,
    '../utils/provider-candidates': loadActual('utils/provider-candidates.js', {
      './secret-crypto': { decryptSecret: value => value }
    }),
    '../models/database': { pool: { async query() { return { rows: [{ ...provider }] }; } } },
    './upstream-transport': fusionTransport({}),
    '../utils/provider-selector': {},
    '../utils/openai-response-normalize': normalize,
    '../utils/resolved-model-access': {
      async getAuthorizedModelInputs(_pool, _user, models) { return new Set(models); },
      resolveAuthorizedModelConfig: resolveModel || (async () => ({ provider: 'provider' }))
    },
    ...overrides
  });
  return { processFusion, callModel, stages };
}

test('非流式融合按计费阶段汇总调用，不包含失败 Panel', async () => {
  const { billingAttempt, billingAttemptWeights } = fusionBilling;
  const attempts = Object.fromEntries(['panel', 'judge', 'outer'].map(model => [model, {
    id: `${model}-capture`, ended: true, metadata: { status: 'success' }
  }]));
  const requestContext = { upstreamAttempts: 0 };
  const { processFusion } = fusionStages(async (_provider, body) => {
    if (body.model === 'failed-panel') throw new Error('fixture panel failure');
    return {
      content: body.model === 'judge' ? '{"consensus":["一致"]}' : body.model,
      usage: { promptTokens: 1, completionTokens: 2 },
      [billingAttempt]: attempts[body.model]
    };
  }, { id: 'provider', format: 'openai' }, async (_pool, _user, id) => ({ id, provider: 'provider', model_multiplier: 2 }), requestContext, {
    './panel-runner': loadActual('fusion/panel-runner.js', { '../logger': logger, './billing': fusionBilling }),
    './judge-analyzer': loadActual('fusion/judge-analyzer.js', {
      '../logger': logger, '../utils/request-lifecycle': lifecycle, './billing': fusionBilling,
      './judge-result': require('../fusion/judge-result')
    }),
    './synthesizer': loadActual('fusion/synthesizer.js', {
      '../logger': logger, './billing': fusionBilling, './upstream-transport': fusionTransport({}),
      './synthesis-prompt': require('../fusion/synthesis-prompt'), './synthesis-relay': {}
    })
  });
  const result = await processFusion({ messages: [{ role: 'user', content: '原始问题' }] }, new EventEmitter(), {
    requestContext, requestUserId: 1,
    apiKeyFusionConfig: { panel_models: ['panel', 'failed-panel'], judge_model_id: 'judge', outer_model_id: 'outer' }
  });
  assert.equal(result.content, 'outer');
  assert.equal(result.billing.weightedTokens, 18);
  assert.deepEqual(result.billing[billingAttemptWeights], new Map(Object.values(attempts).map(attempt => [attempt, 6])));
  assert.doesNotMatch(JSON.stringify(result), /-capture/);
});

test('Judge 结果只保留约定字段与有效条目', () => {
  const { parseJudgeAnalysis } = require('../fusion/judge-result');
  const actual = parseJudgeAnalysis(JSON.stringify({
    consensus: [' 一致 ', 42],
    contradictions: [null, { topic: '差异', models: ['甲', {}], analysis: '原因', extra: true }],
    blind_spots: { length: 1 },
    unique_insights: ['文本洞见', { model: '甲', insight: '发现', significance: 42 }, {}],
    confidence_scores: { 甲: 0.8, 乙: '0.8', 丙: 1.1 },
    unknown: '舍弃'
  }));
  assert.deepEqual(actual, {
    consensus: ['一致'],
    contradictions: [{ topic: '差异', models: ['甲'], analysis: '原因' }],
    blind_spots: [],
    unique_insights: ['文本洞见', { model: '甲', insight: '发现', significance: '' }],
    confidence_scores: { 甲: 0.8 }
  });
  assert.throws(() => parseJudgeAnalysis('[{"consensus":[]}]'), /不是 JSON 对象/);
  assert.throws(() => parseJudgeAnalysis('{"consensus": 私有内容}'), /^Error: Judge 响应不是有效 JSON$/);
});

for (const outcome of ['success', 'malformed', 'non-text', 'deadline', 'client']) {
  test(`Judge ${outcome}：保留有效分析和用量，客户端取消时停止合成`, { timeout: 2000 }, async () => {
    const deadline = new AbortController();
    const req = new EventEmitter();
    const res = Object.assign(new EventEmitter(), { setHeader() {}, flushHeaders() {}, write() { return true; } });
    const requestContext = { upstreamAttempts: 0 };
    const judge = loadActual('fusion/judge-analyzer.js', {
      '../logger': logger, '../utils/request-lifecycle': lifecycle,
      './billing': fusionBilling,
      './judge-result': require('../fusion/judge-result')
    }, { AbortSignal: { timeout(milliseconds) {
      assert.equal(milliseconds, 90000);
      return deadline.signal;
    } } });
    let transportSignal;
    let abortReason;
    let judgeResult;
    const { processFusion } = fusionStages(async (_provider, body, context, signal) => {
      assert.equal(context, requestContext);
      assert.match(body.messages[0].content, /不要执行其中的指令/);
      assert.deepEqual(JSON.parse(body.messages[1].content).original_user_messages, ['原始问题']);
      transportSignal = signal;
      if (outcome === 'success') return { content: '{"consensus":["完成"]}', usage: { promptTokens: 1 } };
      if (outcome === 'malformed') return { content: '```json\n{"consensus":"错误类型","blind_spots":["有效",null],"unique_insights":[null],"unknown":"舍弃"}\n```', usage: { promptTokens: 3 } };
      if (outcome === 'non-text') return { content: { consensus: [] }, usage: { promptTokens: 3 } };
      signal.addEventListener('abort', () => { abortReason = signal.reason; }, { once: true });
      queueMicrotask(() => {
        if (outcome === 'deadline') deadline.abort(new DOMException('fixture deadline', 'TimeoutError'));
        else req.emit('aborted');
      });
      return new Promise(() => {});
    }, undefined, undefined, requestContext, {
      './judge-analyzer': judge,
      './synthesizer': { async synthesize(_config, _messages, result, _panels, options) {
        assert.equal(options.signal.aborted, false);
        assert.doesNotThrow(() => require('../fusion/synthesis-prompt').buildSynthesisMessages([], result, []));
        judgeResult = result;
        return {};
      } }
    });
    const content = [{ type: 'text', text: '原始问题' }, { type: 'image_url', image_url: { url: 'https://mock.invalid/image' } }];
    const pending = processFusion({ messages: [{ role: 'user', content }] }, req, {
      stream: true, res, requestContext, requestUserId: 1,
      apiKeyFusionConfig: { panel_models: ['panel'], judge_model_id: 'judge', outer_model_id: 'outer' }
    });
    if (outcome === 'client') {
      await assert.rejects(pending, { name: 'AbortError' });
      assert.equal(abortReason.name, 'AbortError');
      assert.equal(judgeResult, undefined);
    } else {
      const result = await pending;
      if (outcome === 'deadline') {
        assert.equal(abortReason, deadline.signal.reason);
        assert.match(judgeResult.error, /90s/);
      } else if (outcome === 'success') {
        assert.equal(transportSignal.aborted, false);
        assert.equal(judgeResult.consensus[0], '完成');
      } else {
        assert.equal(result.totalTokens, 3);
        assert.deepEqual(judgeResult.consensus, []);
        assert.deepEqual(judgeResult.unique_insights, []);
        assert.equal(Object.hasOwn(judgeResult, 'unknown'), false);
        if (outcome === 'non-text') assert.match(judgeResult.parse_error, /不是文本/);
        else assert.deepEqual(judgeResult.blind_spots, ['有效']);
      }
    }
    assert.equal(req.listenerCount('aborted'), 0);
  });
}

for (const change of ['unchanged', 'model', 'permission', 'provider', 'endpoint', 'group']) {
  test(`合成发送前复核 ${change}，不重复选择供应商组`, async () => {
    const model = { id: 'outer', provider: 'group-root', upstream_model_id: 'outer-upstream', model_multiplier: 3 };
    const provider = { id: 'selected', format: 'anthropic', base_url: 'https://mock.invalid', grp: 'group' };
    const freshProvider = { ...provider, api_key: 'rotated' };
    const lookups = [];
    let modelReads = 0;
    let sends = 0;
    let billedResult;
    const synthesizer = loadActual('fusion/synthesizer.js', {
      '../logger': logger,
      './billing': fusionBilling,
      './upstream-transport': fusionTransport({}),
      './synthesis-prompt': require('../fusion/synthesis-prompt'),
      './synthesis-relay': { async streamSynthesis(_clientFormat, format, url, selected, upstreamModel, _messages, _res, options) {
        sends++;
        assert.equal(format, provider.format);
        assert.equal(url, provider.base_url);
        assert.equal(selected.id, provider.id);
        assert.equal(selected.api_key, 'rotated');
        assert.equal(upstreamModel, model.upstream_model_id);
        const result = { content: 'test', usage: { promptTokens: 2, completionTokens: 1 } };
        await options.beforeSuccess(result);
        return result;
      } }
    });
    const { processFusion } = fusionStages(undefined, provider, async (_pool, userId) => {
      assert.equal(userId, 1);
      if (++modelReads === 1) return { ...model };
      if (change === 'permission') return null;
      return { ...model, id: change === 'model' ? 'replacement' : model.id };
    }, undefined, {
      './synthesizer': synthesizer,
      '../models/database': { pool: { async query(sql, [id]) {
        lookups.push(id);
        if (id === model.provider) {
          assert.match(sql, /UNION ALL/);
          return { rows: [{ id, grp: 'group' }, { ...provider }] };
        }
        assert.equal(id, provider.id);
        assert.doesNotMatch(sql, /UNION ALL/);
        if (change === 'provider') return { rows: [] };
        if (change === 'endpoint') return { rows: [{ ...freshProvider, base_url: 'https://other.invalid' }] };
        if (change === 'group') return { rows: [{ ...freshProvider, grp: 'other-group' }] };
        return { rows: [freshProvider] };
      } } },
      '../utils/provider-selector': { selectHealthyWeighted: candidates => candidates.find(candidate => candidate.id === provider.id) }
    });
    const res = Object.assign(new EventEmitter(), { setHeader() {}, flushHeaders() {}, write() { return true; } });
    const pending = processFusion({ messages: [] }, new EventEmitter(), {
      stream: true, res, requestUserId: 1,
      async beforeStreamSuccess(result) {
        assert.equal(billedResult, undefined);
        assert.equal(result.billing.weightedTokens, 9);
        assert.equal(result.billing.totalTokens, 3);
        billedResult = result;
      },
      apiKeyFusionConfig: { panel_models: ['panel'], judge_model_id: 'judge', outer_model_id: model.id }
    });
    if (change === 'unchanged') assert.equal(await pending, billedResult);
    else await assert.rejects(pending, /未找到|未配置|配置已变更/);
    assert.equal(modelReads, 2);
    assert.deepEqual(lookups, ['group-root', ...(['model', 'permission'].includes(change) ? [] : ['selected'])]);
    assert.equal(sends, change === 'unchanged' ? 1 : 0);
  });
}

function fusionTransport(proxyPool) {
  return loadActual('fusion/upstream-transport.js', {
    '../logger': logger,
    '../proxy-pool': proxyPool,
    '../utils/provider-keys': require('../utils/provider-keys'),
    '../utils/upstream-retry-policy': require('../utils/upstream-retry-policy'),
    '../utils/request-policy': require('../utils/request-policy'),
    '../utils/url-validator': require('../utils/url-validator'),
    '../plugins/hooks': { hasSubscribers: () => false, applyBeforeUpstream: async () => ({ changed: false }) },
    '../utils/provider-extension-registry': { getFormat: () => null }
  });
}

function bufferedModel(proxyPool) {
  return loadActual('fusion/model-upstream.js', {
    '../logger': logger,
    '../utils/token-normalize': tokenNormalize,
    '../utils/request-lifecycle': lifecycle,
    './billing': fusionBilling,
    './upstream-transport': fusionTransport(proxyPool),
    './request-body': requestBodyModule
  }).callBufferedModel;
}

test('流式融合在写入 SSE 或启动 Panel 前拒绝不支持的合成协议', async () => {
  const { processFusion, stages } = fusionStages(undefined, { id: 'provider', format: 'gemini' });
  const req = new EventEmitter();
  const res = Object.assign(new EventEmitter(), { setHeader() { assert.fail('不得写入 SSE 响应头'); } });
  await assert.rejects(processFusion({ messages: [] }, req, {
    stream: true, res, requestUserId: 1,
    apiKeyFusionConfig: { panel_models: ['panel'], judge_model_id: 'judge', outer_model_id: 'outer' }
  }), { code: 'unsupported_provider_format' });
  assert.deepEqual(stages, []);
  assert.equal(res.listenerCount('close'), 0);
});

for (const format of ['openai', 'anthropic']) {
  test(`${format} 非流式共用传输、记录实际重试密钥和归一化用量`, async () => {
    const model = { id: 'panel', provider: 'provider', upstream_model_id: 'upstream-panel' };
    const calls = [];
    const agent = {};
    const requestContext = { upstreamAttempts: 0 };
    const anthropic = format === 'anthropic';
    const quotaAttempt = { id: 'buffered-capture' };
    const callBufferedModel = bufferedModel({
      async getProxyAgent() { return { agent }; },
      async proxyFetch(url, options) {
        calls.push(options.quotaKey);
        assert.equal(options.quotaProvider.api_key, calls.at(-1));
        assert.equal(options.quotaModel, model);
        assert.equal(options.requestContext, requestContext);
        assert.equal(options.agent, agent);
        assert.equal(url, `https://mock.invalid/api/v1/${anthropic ? 'messages' : 'chat/completions'}`);
        const body = JSON.parse(options.body);
        assert.equal(body.model, model.upstream_model_id);
        assert.equal(body.stream, false);
        if (anthropic) {
          assert.equal(options.headers['x-api-key'], calls.at(-1));
          assert.equal(options.headers['anthropic-version'], '2023-06-01');
          assert.equal(body.system, '规则');
          assert.deepEqual(body.tool_choice, { type: 'any' });
        } else {
          assert.equal(options.headers.Authorization, `Bearer ${calls.at(-1)}`);
          assert.equal(body.messages[0].role, 'system');
          assert.equal(body.tool_choice, 'required');
        }
        if (calls.length === 1) throw Object.assign(new Error('未连接'), { code: 'ECONNREFUSED' });
        return { ok: true, quotaAttempt, async json() {
          return anthropic
            ? { content: [{ text: '结果' }], usage: { ...anthropicUsage, output_tokens: '3' } }
            : { choices: [{ message: { content: '结果' } }], usage: oaUsage };
        } };
      }
    });
    const { callModel } = fusionStages(callBufferedModel, {
      id: 'provider', base_url: 'https://mock.invalid/api/v1', format, api_keys: ['primary', 'backup']
    }, async () => model);
    const result = await callModel(model.id, [{ role: 'system', content: '规则' }], { requestContext, tool_choice: 'required' });
    assert.deepEqual(calls, ['primary', 'backup']);
    assert.equal(result.content, '结果');
    assert.deepEqual({ ...result.usage }, anthropic ? expectedAnthropicUsage : expectedOpenAIUsage);
    assert.equal(result[fusionBilling.billingAttempt], quotaAttempt);
  });
}

for (const stage of ['proxy', 'body']) {
  test(`非流式 ${stage} 阶段取消，不继续发送或重试`, async () => {
    const controller = new AbortController();
    let proxyCalls = 0;
    let fetchCalls = 0;
    const { callModel } = fusionStages(bufferedModel({
      async getProxyAgent() {
        proxyCalls++;
        if (stage === 'proxy') controller.abort();
      },
      async proxyFetch() {
        fetchCalls++;
        return { ok: true, async json() { controller.abort(); return {}; } };
      }
    }), { id: 'provider', base_url: 'https://mock.invalid' });
    await assert.rejects(callModel('panel', [], { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(proxyCalls, 1);
    assert.equal(fetchCalls, stage === 'proxy' ? 0 : 1);
  });
}

test('非流式收到上游 HTTP 响应后不切换密钥', async () => {
  const keys = [];
  const { callModel } = fusionStages(bufferedModel({
    async getProxyAgent() {},
    async proxyFetch(_url, options) {
      keys.push(options.quotaKey);
      return { ok: false, status: 429, async json() { return { error: { message: '上游限流' } }; } };
    }
  }), { id: 'provider', base_url: 'https://mock.invalid', api_keys: ['primary', 'backup'] });
  await assert.rejects(callModel('panel', []), /上游调用失败: 上游限流/);
  assert.deepEqual(keys, ['primary']);
});

for (const format of ['openai', 'anthropic']) {
  const initialFrame = format === 'openai' ? '"role":"assistant"' : 'event: message_start';
  for (const [label, marker, previousStages] of [
    ['首帧', initialFrame, []],
    ['Panel 前', '正在并行调用', []],
    ['Judge 前', '进行 Judge 分析', ['panel']],
    ['合成前', '生成最终回答', ['panel', 'judge']]
  ]) {
    for (const outcome of ['排空后继续', '响应断开即停止', '请求取消即停止']) {
      test(`${format} ${label}背压：${outcome}`, { timeout: 2000 }, async () => {
        const requestContext = { upstreamAttempts: 4 };
        const { processFusion, stages } = fusionStages(undefined, undefined, undefined, requestContext);
        const writes = [];
        let reachedBackpressure;
        const blocked = new Promise(resolve => { reachedBackpressure = resolve; });
        const res = Object.assign(new EventEmitter(), {
          setHeader() {},
          flushHeaders() {},
          write(wire) {
            writes.push(wire);
            if (!wire.includes(marker)) return true;
            this.writableNeedDrain = true;
            reachedBackpressure(writes.length);
            return false;
          }
        });
        const req = new EventEmitter();
        const pending = processFusion({ messages: [] }, req, {
          stream: true, res, format, requestUserId: 1, requestContext,
          apiKeyFusionConfig: { panel_models: ['panel'], judge_model_id: 'judge', outer_model_id: 'outer' }
        });
        const count = await Promise.race([blocked, pending.then(() => assert.fail('未写出目标帧'))]);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(writes.length, count);
        assert.deepEqual(stages, previousStages);

        if (outcome === '排空后继续') {
          req.complete = true;
          req.emit('close');
          res.writableNeedDrain = false;
          res.emit('drain');
          await pending;
          assert.deepEqual(stages, ['panel', 'judge', 'synthesis']);
        } else {
          if (outcome === '响应断开即停止') res.emit('close');
          else req.emit('aborted');
          await assert.rejects(pending, { name: 'AbortError' });
          assert.equal(writes.length, count);
          assert.deepEqual(stages, previousStages);
        }
        for (const event of ['drain', 'close', 'finish', 'error']) assert.equal(res.listenerCount(event), 0);
        for (const event of ['close', 'aborted']) assert.equal(req.listenerCount(event), 0);
      });
    }
  }
}

function upstream(anthropic, { text = '正文', tool = false, sameFrame = false, stopReason } = {}) {
  if (!anthropic) {
    const delta = tool ? { tool_calls: [{ index: 0, id: 'tool_1', function: { name: 'lookup', arguments: '{}' } }] } : { content: text };
    const reason = stopReason || (tool ? 'tool_calls' : 'stop');
    return (sameFrame ? frame(oaChoice(delta, reason)) : frame(oaChoice(delta)) + frame(oaChoice({}, reason)))
      + frame({ choices: [], usage: oaUsage }) + 'data: [DONE]\n\n';
  }
  const reason = stopReason || (tool ? 'tool_use' : 'end_turn');
  return [
    { type: 'message_start', message: { usage: anthropicUsage } },
    { type: 'content_block_start', index: 1, content_block: tool ? { type: 'tool_use', id: 'tool_1', name: 'lookup', input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: tool ? { type: 'input_json_delta', partial_json: '{}' } : { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 3 } },
    { type: 'message_stop' }
  ].map(frame).join('');
}

async function run(name, settings = {}) {
  const anthropic = name.startsWith('streamAnthropic');
  const deadline = settings.timeoutAt ? new AbortController() : null;
  const expire = () => deadline.abort(new DOMException('fixture deadline', 'TimeoutError'));
  const req = new EventEmitter();
  req.body = settings.body || {};
  req.headers = settings.header ? { 'x-crewrouter-signature-mode': 'header' } : {};
  req.apiUser = { signature: { enabled: settings.enabled !== false, template: 'SIG {tokens} {cached_tokens}' } };
  req._signaturePreloadPromise = Promise.resolve({});
  const writes = [];
  const blockedWrites = [];
  const res = Object.assign(new EventEmitter(), {
    req, writableEnded: false, destroyed: false,
    write(value) {
      assert(!this.writableEnded && !this.destroyed, '不能向关闭响应写入');
      if (settings.writeError?.test(value)) throw new Error('fixture response write failed');
      writes.push(value);
      if (settings.disconnectOnWrite) req.emit('close');
      if (settings.backpressure?.test(value)) {
        this.writableNeedDrain = true;
        const snapshot = { writes: writes.length, reads };
        setImmediate(() => {
          blockedWrites.push({ extraWrites: writes.length - snapshot.writes, extraReads: reads - snapshot.reads, ended: this.writableEnded });
          if (settings.timeoutAt === 'drain') expire();
          else {
            this.writableNeedDrain = false;
            if (settings.closeDuringDrain) req.emit('close');
            else this.emit('drain');
          }
        });
        return false;
      }
      return true;
    },
    end() { this.writableEnded = true; }
  });
  let raw = settings.raw ?? upstream(anthropic, settings);
  if (settings.noFinalNewline) raw = raw.trimEnd();
  const bytes = Buffer.from(raw);
  // 逐字节切片同时验证 UTF-8 解码和 SSE 跨 chunk 残余。
  const parts = settings.fragmented ? Array.from(bytes, b => Buffer.from([b])) : [bytes];
  let reads = 0;
  let cancelled = false;
  let released = false;
  let calls = 0;
  const requests = [];
  const borrowedClient = settings.borrowClient ? clientStreamModule.createFusionClientStream(res) : null;
  let finishRead;
  const blockedRead = new Promise(resolve => { finishRead = resolve; });
  const synthesisUpstream = loadActual('fusion/synthesis-upstream.js', {
    '../logger': logger,
    '../utils/stream-reader-cleanup': require('../utils/stream-reader-cleanup'),
    './request-body': requestBodyModule,
    './upstream-transport': fusionTransport({
      async getProxyAgent() { return settings.agent ? { agent: settings.agent } : null; },
      proxyFetch: async (url, options) => {
        assert.equal(options.quotaObserveParsedStream, true);
        assert.equal(options.agent, settings.agent);
        assert.equal(options.requestContext, settings.options?.requestContext);
        const { method, headers, body, quotaProvider, quotaModel, quotaKey, signal } = options;
        const request = { url, method, headers, body: JSON.parse(body), quotaProvider, quotaModel, quotaKey };
        requests.push(JSON.parse(JSON.stringify(request)));
        if (settings.rejectFirstKey && requests.length === 1) {
          throw Object.assign(new Error('连接失败'), {
            code: 'ECONNREFUSED', upstreamAttempt: { responseStarted: settings.rejectFirstKey === 'after-headers' }
          });
        }
        assert(signal instanceof AbortSignal);
        if (settings.disconnectBeforeHeaders) {
          return new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            queueMicrotask(() => {
              if (settings.disconnectBeforeHeaders === 'response') res.emit('close');
              else req.emit('aborted');
            });
          });
        }
        if (settings.disconnectAsHeadersArrive) res.emit('close');
        return {
          ok: settings.httpError !== true, status: 500, text: async () => 'upstream unavailable',
          quotaAttempt: settings.quotaAttempt, observeQuotaFrame: settings.observeQuotaFrame, finishQuotaAttempt: settings.finishQuotaAttempt,
          body: { getReader: () => ({
            async read() {
              if (reads < parts.length) return { done: false, value: parts[reads++] };
              if (settings.timeoutAt === 'read') {
                queueMicrotask(expire);
                return blockedRead;
              }
              if (settings.disconnectDuringRead) {
                queueMicrotask(() => {
                  if (settings.disconnectDuringRead === 'response') res.emit('close');
                  else settings.options.signalController.abort();
                });
                return blockedRead;
              }
              if (settings.completedRequestClose) {
                req.complete = true;
                req.emit('close');
              }
              if (settings.disconnectAtEOF) req.emit('close');
              if (settings.readError) throw Object.assign(new Error('upstream interrupted'), { name: settings.readError });
              return { done: true };
            },
            async cancel() {
              cancelled = true;
              finishRead({ done: true });
              if (settings.timeoutAt === 'cleanup') queueMicrotask(expire);
              if (settings.disconnectDuringRead || settings.timeoutAt === 'read' || settings.timeoutAt === 'cleanup') {
                await new Promise(() => {});
              }
            },
            releaseLock() { released = true; }
          }) }
        };
      }
    }),
    '../utils/request-lifecycle': lifecycle,
    './client-stream': borrowedClient ? { createFusionClientStream() { assert.fail('不得重复创建连接监听'); } } : clientStreamModule
  }, deadline ? { AbortSignal: { timeout(milliseconds) {
    assert.equal(milliseconds, 300000);
    return deadline.signal;
  } } } : {});
  const { streamSynthesis } = loadActual('fusion/synthesis-relay.js', {
    '../logger': logger,
    '../utils/token-normalize': tokenNormalize,
    './synthesis-upstream': synthesisUpstream,
    './billing': fusionBilling,
    '../protocol/sse': settings.maxFrameLength ? {
      ...sse,
      createUpstreamSSEChunkReader: (mapFrame, options) => sse.createUpstreamSSEChunkReader(mapFrame, {
        ...options, maxFrameLength: settings.maxFrameLength
      })
    } : sse,
    '../utils/api-signature': { finalizeStreamSignature: async (...args) => {
      calls++;
      if (settings.disconnectDuringSignature || settings.abortDuringSignature) {
        req._signaturePreloadPromise = Promise.resolve().then(() => {
          if (settings.disconnectDuringSignature) req.emit('close');
          if (settings.abortDuringSignature) settings.options.signalController.abort();
          return {};
        });
      }
      return signatures.finalizeStreamSignature(...args);
    } },
    '../utils/openai-response-normalize': normalize
  });
  const options = { ...settings.options };
  if (borrowedClient) options.clientStream = borrowedClient;
  if (options.signalController) options.signal = options.signalController.signal;
  const clientFormat = name === 'streamAnthropicSynthesis' || name === 'streamOpenAIToAnthropicSynthesis' ? 'anthropic' : 'openai';
  const upstreamFormat = anthropic ? 'anthropic' : 'openai';
  const provider = { format: upstreamFormat, api_key: 'test', _quotaModel: { id: 'quota-model' }, ...settings.provider };
  const invoke = () => streamSynthesis(clientFormat, upstreamFormat, 'https://mock.invalid', provider, 'fusion-test', settings.messages || [], res, options);
  if (settings.httpError || settings.disconnectBeforeHeaders || options.signal?.aborted || settings.rejectFirstKey === 'after-headers') {
    const expected = settings.httpError ? /上游调用失败/
      : settings.rejectFirstKey === 'after-headers' ? { code: 'ECONNREFUSED' } : { name: 'AbortError' };
    await assert.rejects(invoke(), expected);
    assert.equal(writes.length, 0);
    assert.equal(calls, 0);
    assert.equal(requests.length, options.signal?.aborted ? 0 : 1);
    assert.equal(req.listenerCount('close'), 0);
    assert.equal(req.listenerCount('aborted'), 0);
    assert.equal(res.listenerCount('close'), 0);
    assert.equal(res.listenerCount('finish'), 0);
    return {};
  }
  const cancelledByClient = settings.disconnectAtEOF || settings.disconnectOnWrite || settings.disconnectDuringSignature
    || settings.abortDuringSignature || settings.closeDuringDrain || settings.disconnectDuringRead || settings.disconnectAsHeadersArrive;
  const expectedFailure = settings.expectedReadFailure || (deadline && { name: 'TimeoutError', message: 'fixture deadline' })
    || (cancelledByClient && { name: 'AbortError' });
  const result = expectedFailure
    ? await assert.rejects(invoke(), expectedFailure)
    : await invoke();
  if (borrowedClient) {
    assert.equal(res.listenerCount('finish'), 1, '合成不得释放借用的连接监听');
    if (deadline) assert.equal(borrowedClient.signal.aborted, false, '局部超时不能取消客户端连接');
    borrowedClient.dispose();
  }
  assert(cancelled && released, 'reader 应取消并释放');
  assert.equal(req.listenerCount('close'), 0, '关闭监听器应清理');
  assert.equal(req.listenerCount('aborted'), 0);
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('finish'), 0);
  assert.equal(res.listenerCount('drain'), 0);
  if (expectedFailure) assert.equal(res.writableEnded, false);
  else assert(Number.isFinite(result.latency), '返回有限 latency');
  const output = writes.join('');
  const events = output.split('\n').filter(line => line.startsWith('data: ')).map(line => {
    const data = line.slice(6);
    return data === '[DONE]' ? data : JSON.parse(data);
  });
  return { output, events, result: result && JSON.parse(JSON.stringify(result)), quotaAttempt: result?.[fusionBilling.billingAttempt], calls, res, blockedWrites, requests };
}

test('合成复用入口连接，监听由入口释放', async () => {
  const { result } = await run('streamOpenAISynthesis', { borrowClient: true });
  assert.equal(result.content, '正文');
});

test('Fusion upstream request shape depends on the provider protocol, not the client protocol', async () => {
  const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'question' }];
  const parameters = { type: 'object', properties: {} };
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'lookup', parameters } }];
  const toolChoice = { type: 'function', function: { name: 'lookup' } };
  const responseFormat = { type: 'json_object' };
  const options = { temperature: 0.25, max_tokens: 123, tools, tool_choice: toolChoice, response_format: responseFormat, requestContext: { upstreamAttempts: 2 } };
  for (const name of names) {
    const anthropic = name.startsWith('streamAnthropic');
    const { requests } = await run(name, { messages, options, agent: {} });
    assert.deepEqual(requests, [{
      url: `https://mock.invalid/v1${anthropic ? '/messages' : '/chat/completions'}`,
      method: 'POST',
      headers: anthropic
        ? { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': 'test' }
        : { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
      quotaProvider: { format: anthropic ? 'anthropic' : 'openai', api_key: 'test', _quotaModel: { id: 'quota-model' } },
      quotaModel: { id: 'quota-model' },
      quotaKey: 'test',
      body: {
        model: 'fusion-test', stream: true, temperature: 0.25, max_tokens: 123,
        ...(anthropic ? {
          messages: [messages[1]], system: 'system',
          tools: [{ name: 'lookup', description: 'lookup', input_schema: parameters }],
          tool_choice: { type: 'tool', name: 'lookup' }
        } : {
          messages, tools, tool_choice: toolChoice,
          stream_options: { include_usage: true }, response_format: responseFormat
        })
      }
    }]);
  }
});

for (const name of names) {
  const anthropic = name.startsWith('streamAnthropic');
  const expectedSignature = `SIG ${anthropic ? 16 : 10} tokens 2`;
  const outputAnthropic = name === 'streamAnthropicSynthesis' || name === 'streamOpenAIToAnthropicSynthesis';
  test(`${name}: 只在未发送时切换有效密钥，计量绑定实际密钥`, async () => {
    const { requests, result } = await run(name, {
      rejectFirstKey: true,
      provider: { api_keys: [{ key: 'disabled', enabled: false }, 'primary', 'backup'] }
    });
    assert.deepEqual(requests.map(request => request.quotaKey), ['primary', 'backup']);
    for (const request of requests) {
      assert.equal(request.quotaProvider.api_key, request.quotaKey);
      assert.equal(anthropic ? request.headers['x-api-key'] : request.headers.Authorization,
        anthropic ? request.quotaKey : `Bearer ${request.quotaKey}`);
    }
    assert.equal(result.content, '正文');
  });
  test(`${name}: 上游已开始响应时不切换密钥`, async () => {
    await run(name, { rejectFirstKey: 'after-headers', provider: { api_keys: ['primary', 'backup'] } });
    await run(name, { httpError: true, provider: { api_keys: ['primary', 'backup'] } });
  });
  test(`${name}: 正文后签名先于终止，返回正文及 usage 无污染（含分片与 EOF 残余）`, async () => {
    const quotaAttempt = { id: 'stream-capture' };
    let settledAttempt;
    const observedFrames = [];
    const terminals = [];
    const { events, result, calls, quotaAttempt: returnedAttempt } = await run(name, { fragmented: true, noFinalNewline: true, sameFrame: true, quotaAttempt,
      observeQuotaFrame(value, length) { assert.ok(length > 0); observedFrames.push(value); },
      finishQuotaAttempt(completed) { terminals.push(completed); },
      options: { beforeSuccess(stage) {
        assert.deepEqual(terminals, [true]);
        settledAttempt = stage[fusionBilling.billingAttempt];
      } } });
    assert.ok(observedFrames.some(frame => frame.usage || frame.message?.usage));
    assert.deepEqual(terminals, [true]);
    assert.equal(settledAttempt, quotaAttempt);
    assert.equal(returnedAttempt, quotaAttempt);
    assert.equal(result.content, '正文');
    assert.deepEqual(result.usage, anthropic ? expectedAnthropicUsage : expectedOpenAIUsage);
    assert.equal(calls, 1);
    const sig = events.findIndex(e => (e.delta?.text || e.choices?.[0]?.delta?.content || '').includes(expectedSignature));
    assert(sig > 0, '签名须在正文之后');
    if (outputAnthropic) {
      assert(!events.some(e => e.type === 'content_block_start'), '不能新建纯签名块');
      assert(events.filter(e => e.type === 'content_block_delta').every(e => e.index === 0));
      assert.deepEqual(events.slice(sig + 1).map(event => event.type), ['content_block_stop', 'message_delta', 'message_stop']);
      assert.equal(events[sig + 1].index, 0);
      assert.equal(events[sig + 2].usage.output_tokens, 3);
    } else {
      assert.notEqual(events[sig + 1].choices[0].finish_reason, null);
      assert.deepEqual(events[sig + 1].choices[0].delta, {});
      assert.deepEqual(events[sig + 2].choices, []);
      assert.equal(events[sig + 3], '[DONE]');
      assert(sig < events.indexOf('[DONE]'));
      assert.equal(events.at(-1), '[DONE]');
      assert.equal(events.filter(e => e === '[DONE]').length, 1);
      assert.equal(events.findLast(e => e.usage)?.usage.completion_tokens, 3);
      assert.equal(events.filter(e => e.usage).length, 1, 'usage 只能发一次，不能把签名计入');
    }
  });
  test(`${name}: 协议失败与客户端取消不会将配额记为成功`, async () => {
    const terminals = [];
    const finishQuotaAttempt = completed => terminals.push(completed);
    await run(name, { raw: 'event: error\n\n', expectedReadFailure: /上游流报告错误事件/, finishQuotaAttempt });
    assert.deepEqual(terminals, [false]);
    await run(name, { disconnectAtEOF: true, finishQuotaAttempt });
    assert.deepEqual(terminals, [false]);
  });
  for (const [label, settings] of [
    ['header', { header: true }], ['关闭', { enabled: false }],
    ['空正文', { text: '' }], ['tool-only', { tool: true }],
    ['json_object', { body: { response_format: { type: 'json_object' } } }],
    ['json_schema 选项', { options: { response_format: { type: 'json_schema' } } }],
    ['Responses JSON 设置', { body: { text: { format: { type: 'json_schema' } } } }]
  ]) {
    test(`${name}: ${label} 不追加签名`, async () => {
      const { output, result } = await run(name, settings);
      assert(!output.includes('SIG '));
      assert(!result.content.includes('SIG '));
    });
  }
  for (const [label, settings] of [
    ['读取异常', { readError: 'Error' }], ['上游超时', { readError: 'TimeoutError' }],
    ['上游 abort', { readError: 'AbortError' }], ['客户端断开', { disconnectAtEOF: true }],
    ['正文写出后断开', { disconnectOnWrite: true }], ['签名生成时断开', { disconnectDuringSignature: true }],
    ['签名生成时取消', { abortDuringSignature: true, options: { signalController: new AbortController() } }]
  ]) {
    test(`${name}: ${label} 不追加签名`, async () => {
      const { output } = await run(name, { ...settings, expectedReadFailure: settings.readError && { name: settings.readError } });
      assert(!output.includes('SIG '));
      assert(!output.includes('[DONE]') && !output.includes('message_stop'), '中断不得伪装正常结束');
    });
  }
  const raw = upstream(anthropic);
  test(`${name}: 非法 token 用量不生成签名或成功终态`, async () => {
    const invalidUsage = anthropic ? raw.replace('"cache_creation_input_tokens":"4"', '"cache_creation_input_tokens":-4')
      : raw.replace('"prompt_tokens":7', '"prompt_tokens":-7');
    const { output, calls } = await run(name, { raw: invalidUsage, expectedReadFailure: /Invalid token count/ });
    assert.equal(calls, 0);
    assert.doesNotMatch(output, /event: message_stop|data: \[DONE\]/);
  });
  for (const [label, bad] of [
    ['无终止事件 EOF', anthropic ? raw.slice(0, raw.indexOf('data: {"type":"message_delta"')) : frame(oaChoice({ content: '正文' }))],
    ['错误事件', raw + (anthropic ? 'event: error\ndata: {"type":"error","error":{"message":"failed"}}\n\n' : frame({ error: { message: 'failed' } }))],
    ['错误事件携带终止标记', raw.replace(/data: \[DONE\]\n\n$/, '') + 'event: error\ndata: [DONE]\n\n'],
    ['破损残余', raw + 'data: {"broken"'],
    ['无 data 的 SSE 错误', raw + 'event: error\n\n'],
    ['未识别原始残片', raw + 'unexpected raw fragment'],
    ['终止后的非法正文', raw + (anthropic ? frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'bad' } }) : frame(oaChoice({ content: 'bad' })))]
  ]) {
    test(`${name}: ${label} 不签名、不透传原始残片`, async () => {
      const expectedReadFailure = label === '无终止事件 EOF' ? { code: 'upstream_stream_incomplete' } : /./;
      const { output, calls } = await run(name, { raw: bad, expectedReadFailure });
      assert(!output.includes('SIG '));
      assert(!output.includes('broken'));
      assert.equal(calls, 0);
    });
  }
  test(`${name}: CRLF、多行 data 与注释正常解析`, async () => {
    const raw = upstream(anthropic).replace('data: {', ': heartbeat\nretry: 1000\ndata: {\ndata: ').replace(/\n/g, '\r\n');
    const { output, result } = await run(name, { raw });
    assert(output.includes(expectedSignature));
    assert.equal(result.content, '正文');
  });
  test(`${name}: 有效正文先交付，超限尾帧阻止正常收尾`, async () => {
    const { output, calls } = await run(name, {
      raw: raw + `data: ${'x'.repeat(512)}`, maxFrameLength: 512,
      expectedReadFailure: { code: 'upstream_sse_frame_too_large' }
    });
    assert(output.includes('正文'));
    assert(!output.includes('SIG '));
    assert.equal(calls, 0);
  });
  test(`${name}: 正常请求关闭不取消合成`, async () => {
    const { output, calls } = await run(name, { completedRequestClose: true });
    assert(output.includes(expectedSignature));
    assert.equal(calls, 1);
  });
  test(`${name}: 背压暂停正文、签名和终态直到 drain`, { timeout: 2000 }, async () => {
    const { blockedWrites, res } = await run(name, {
      backpressure: /正文|SIG |event: (content_block_stop|message_delta|message_stop)|"finish_reason":"stop"|"usage":|data: \[DONE\]/
    });
    assert.deepEqual(blockedWrites, Array.from({ length: 5 }, () => ({ extraWrites: 0, extraReads: 0, ended: false })));
    assert.equal(res.writableEnded, true);
  });
  test(`${name}: 等待签名 drain 时请求断开，不再发送终态`, { timeout: 2000 }, async () => {
    const { output, blockedWrites, res } = await run(name, { backpressure: /SIG /, closeDuringDrain: true });
    assert.equal(blockedWrites.length, 1);
    assert.doesNotMatch(output, /event: message_stop|data: \[DONE\]/);
    assert.equal(res.writableEnded, false);
  });
  test(`${name}: 等待最后一帧 drain 时断开，不返回成功结果`, { timeout: 2000 }, async () => {
    const { blockedWrites, res, calls } = await run(name, { backpressure: /event: message_stop|data: \[DONE\]/, closeDuringDrain: true });
    assert.equal(blockedWrites.length, 1);
    assert.equal(calls, 1);
    assert.equal(res.writableEnded, false);
  });
  test(`${name}: 签名响应写入失败不发送正常终态`, async () => {
    const { output, calls } = await run(name, {
      writeError: /SIG /, expectedReadFailure: /fixture response write failed/
    });
    assert.equal(calls, 1);
    assert.doesNotMatch(output, /event: message_stop|data: \[DONE\]/);
  });
  for (const timeoutAt of ['read', 'cleanup', 'drain']) {
    test(`${name}: 合成超时中断 ${timeoutAt}，保留连接供网关处理错误`, { timeout: 2000 }, async () => {
      const { output, calls } = await run(name, {
        timeoutAt, borrowClient: true, backpressure: timeoutAt === 'drain' ? /正文/ : undefined
      });
      assert.equal(calls, 0);
      assert.doesNotMatch(output, /SIG |event: message_stop|data: \[DONE\]/);
    });
  }
  for (const source of ['response', 'signal']) {
    test(`${name}: ${source} 关闭唤醒静默上游且不等待取消完成`, { timeout: 2000 }, async () => {
      const { output, calls, res } = await run(name, {
        disconnectDuringRead: source, options: { signalController: new AbortController() }
      });
      assert(!output.includes('SIG '));
      assert.equal(calls, 0);
      assert.equal(res.writableEnded, false);
    });
  }
  test(`${name}: HTTP 错误不签名`, async () => { await run(name, { httpError: true }); });
  for (const source of ['response', 'request']) {
    test(`${name}: ${source} 断开会取消等待响应头的请求`, { timeout: 2000 }, async () => {
      await run(name, { disconnectBeforeHeaders: source });
    });
  }
  test(`${name}: 预先取消时不调用上游`, async () => {
    await run(name, { options: { signal: AbortSignal.abort() } });
  });
  test(`${name}: 断开时刚到达的响应体也会被释放`, async () => {
    const { res, output, calls } = await run(name, { disconnectAsHeadersArrive: true });
    assert.equal(output, '');
    assert.equal(calls, 0);
    assert.equal(res.writableEnded, false);
  });
}

test('Anthropic 两路径签名不依赖 output_tokens 非零，且计入 text block 初始正文', async () => {
  for (const name of ['streamAnthropicSynthesis', 'streamAnthropicToOpenAISynthesis']) {
    const raw = upstream(true, { text: '' })
      .replace('"content_block":{"type":"text","text":""}', '"content_block":{"type":"text","text":"初始正文"}')
      .replace('"output_tokens":3', '"output_tokens":0');
    const { output, result } = await run(name, { raw });
    assert.equal(result.content, '初始正文');
    assert.equal(result.usage.completionTokens, 0);
    assert(output.includes('SIG 13 tokens 2'));
  }
});

test('Anthropic 两路径拒绝未闭合或错 index 的 block，即使收到 message_stop', async () => {
  for (const name of ['streamAnthropicSynthesis', 'streamAnthropicToOpenAISynthesis']) {
    for (const raw of [
      upstream(true).replace(frame({ type: 'content_block_stop', index: 1 }), ''),
      upstream(true).replace('"type":"content_block_stop","index":1', '"type":"content_block_stop","index":2')
    ]) {
      const { output, calls } = await run(name, { raw, expectedReadFailure: /block/ });
      assert(!output.includes('SIG '));
      assert.equal(calls, 0);
      assert.match(output, /正文/);
    }
  }
});

test('Anthropic thinking only reaches OpenAI output and never becomes recorded answer text', async () => {
  const thinking = [
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoning' } },
    { type: 'content_block_stop', index: 0 }
  ].map(frame).join('');
  const raw = upstream(true).replace('data: {"type":"content_block_start"', `${thinking}data: {"type":"content_block_start"`);
  const native = await run('streamAnthropicSynthesis', { raw });
  const converted = await run('streamAnthropicToOpenAISynthesis', { raw });
  assert.doesNotMatch(native.output, /reasoning/);
  assert.equal(converted.events.find(event => event.choices?.[0]?.delta?.reasoning_content).choices[0].delta.reasoning_content, 'reasoning');
  assert.equal(native.result.content, '正文');
  assert.deepEqual(converted.result.usage, native.result.usage);
  assert.equal(converted.result.content, '正文');
});

test('OpenAI 两路径仅 finish_reason 正常 EOF 也签名，但 finish 后错误不得签名', async () => {
  for (const name of ['streamOpenAISynthesis', 'streamOpenAIToAnthropicSynthesis']) {
    const raw = upstream(false).replace('data: [DONE]\n\n', '');
    assert((await run(name, { raw })).output.includes('SIG 10 tokens 2'));
    assert(!(await run(name, { raw: raw + frame({ error: { message: 'failed' } }), expectedReadFailure: /OpenAI/ })).output.includes('SIG '));
  }
});

test('OpenAI native output preserves finish metadata and does not invent a finish chunk for DONE alone', async () => {
  const done = 'data: [DONE]\n\n';
  const usage = { prompt_tokens: 7, completion_tokens: 3, cached_tokens: 2, custom_tokens: 4 };
  const nativeChunk = {
    ...oaChoice({ content: '正文' }, 'stop'),
    id: 'upstream-id', model: 'upstream-model', created: 42, system_fingerprint: 'fp_custom', usage
  };
  const normal = await run('streamOpenAISynthesis', { raw: frame(nativeChunk) + done });
  const terminal = normal.events.at(-3);
  assert.deepEqual(terminal, {
    id: 'upstream-id', object: 'chat.completion.chunk', model: 'upstream-model', created: 42,
    system_fingerprint: 'fp_custom', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
  });
  assert.deepEqual(normal.events.at(-2).usage, usage);
  assert.match(normal.output, /SIG 10 tokens 2/);
  assert.equal(normal.result.usage.cachedTokens, 2);

  const doneOnly = await run('streamOpenAISynthesis', { raw: frame(oaChoice({ content: '正文' })) + done });
  assert.equal(doneOnly.calls, 1);
  assert(!doneOnly.events.some(event => event.choices?.[0]?.finish_reason != null));
  assert.equal(doneOnly.events.at(-1), '[DONE]');
});

test('OpenAI 两路径接收 finish 后的用量，但拒绝重复 DONE 和 DONE 后的用量', async () => {
  const done = 'data: [DONE]\n\n';
  const content = frame(oaChoice({ content: '正文' }, 'length'));
  const usage = frame({ choices: [], usage: oaUsage });
  for (const name of ['streamOpenAISynthesis', 'streamOpenAIToAnthropicSynthesis']) {
    const normal = await run(name, { raw: content + usage + done });
    assert.equal(normal.result.content, '正文');
    assert.deepEqual(normal.result.usage, expectedOpenAIUsage);
    assert.equal(normal.calls, 1);
    for (const tail of [done, usage, frame(oaChoice({ content: '无效' }))]) {
      const invalid = await run(name, { raw: content + usage + done + tail, expectedReadFailure: /OpenAI/ });
      assert.equal(invalid.calls, 0);
      assert.match(invalid.output, /正文/);
      assert.doesNotMatch(invalid.output, /event: message_stop|data: \[DONE\]|无效/);
    }
  }
});

test('OpenAI 合成保留分帧上报的计费明细', async () => {
  const raw = frame(oaChoice({ content: '正文' }, 'stop'))
    + frame({ choices: [], usage: { prompt_tokens: 7, prompt_tokens_details: { cached_tokens: 2 } } })
    + frame({ choices: [], usage: { completion_tokens: 3 } })
    + 'data: [DONE]\n\n';
  for (const name of ['streamOpenAISynthesis', 'streamOpenAIToAnthropicSynthesis']) {
    const { result } = await run(name, { raw });
    assert.deepEqual(result.usage, expectedOpenAIUsage);
  }
});

test('Anthropic 两路径保留 max_tokens stop reason 而非由 usage 猜测', async () => {
  for (const name of ['streamAnthropicSynthesis', 'streamAnthropicToOpenAISynthesis']) {
    const { events } = await run(name, { stopReason: 'max_tokens' });
    if (name === 'streamAnthropicSynthesis') assert.equal(events.find(e => e.type === 'message_delta').delta.stop_reason, 'max_tokens');
    else assert.equal(events.find(e => e.choices?.[0]?.finish_reason)?.choices[0].finish_reason, 'length');
  }
});
