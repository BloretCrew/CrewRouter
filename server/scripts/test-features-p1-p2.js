'use strict';

// P1/P2 行为验收（无需服务进程）：
// - 调用列表/详情/导出的用途与内部调用开关
// - 四协议接入示例与特殊字符转义
// - 路由统计聚合（预置尝试链）
// - 模型目录同步 context_window（另见 test-gateway-sync.js）
// - 会话导出与元数据接口（另见观测集成测试）
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../..');

// 1) 接入示例：四种协议 + curl/python/node 完整，特殊字符被安全转义
function loadClientConfig() {
  const source = fs.readFileSync(path.join(ROOT, 'public/js/client-config.js'), 'utf8');
  const sandbox = { window: {}, globalThis: {}, console, JSON, String, Object, Array, Error, RegExp, Date, Math, Number, Boolean, encodeURIComponent, decodeURIComponent };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'client-config.js' });
  const api = sandbox.CrewRouterClientConfig;
  assert(api && typeof api.connectExamples === 'function', 'connectExamples exported');
  return api;
}

const clientConfig = loadClientConfig();
const trickyKey = "sk-te'st$HOME`id`\"\\\nline";
const examples = clientConfig.connectExamples({
  baseUrl: 'http://127.0.0.1:20002/v1', apiKey: trickyKey, model: 'claude-fable-5',
});
assert.deepEqual(Object.keys(examples).sort(), ['anthropic_messages', 'gemini', 'openai_chat', 'openai_responses']);
for (const [protocol, item] of Object.entries(examples)) {
  assert(item.label && item.endpoint && item.curl && item.python && item.node, `${protocol} has all snippets`);
  assert(item.endpoint.startsWith('http://127.0.0.1:20002/'), `${protocol} endpoint derived from base URL`);
  // Shell 片段使用 $'...' 引号，单引号/反斜杠/换行安全转义，未闭合前不出现裸控制符
  assert(item.curl.includes("$'"), `${protocol} curl uses ANSI-C shell quoting`);
  assert(!/\n[^\\]/.test(item.curl.split(' \\\n').join(''), `${protocol} curl body has no raw newline inside quotes`), `${protocol} curl keeps newlines escaped`);
  // Python/Node 使用 JSON.stringify 转义，引号不会截断字符串字面量
  const expectedHeaderKey = protocol === 'openai_chat' || protocol === 'openai_responses' ? `Bearer ${trickyKey}` : trickyKey;
  assert(item.python.includes(JSON.stringify(expectedHeaderKey).slice(1, 8)), `${protocol} python safely quotes key`);
  assert(item.node.includes('JSON.stringify'), `${protocol} node safely quotes key`);
  assert(item.python.includes('requests.post'), `${protocol} python snippet present`);
  assert(item.node.includes('fetch'), `${protocol} node snippet present`);
}
assert(examples.openai_chat.endpoint.endsWith('/v1/chat/completions'));
assert(examples.openai_responses.endpoint.endsWith('/v1/responses'));
assert(examples.anthropic_messages.endpoint.endsWith('/v1/messages'));
assert(examples.gemini.endpoint.endsWith('/v1beta/models/claude-fable-5:generateContent'));
// 普通密钥保持可读
const normal = clientConfig.connectExamples({ baseUrl: 'https://cr.example.test', apiKey: 'sk-abc123', model: 'm1' });
assert(normal.openai_chat.curl.includes("sk-abc123"), 'normal key appears in curl');
assert(normal.anthropic_messages.endpoint === 'https://cr.example.test/v1/messages');
assert(normal.gemini.endpoint === 'https://cr.example.test/v1beta/models/m1:generateContent');

// 2) 调用日志筛选与导出：内部调用默认隐藏、管理员可切换、purpose/call_purpose 过滤
const filters = require('../utils/usage-logs-filter');
const adminFilter = filters.buildUsageLogsFilter({ purpose: 'primary', call_purpose: 'session_summary' });
assert(adminFilter.where.includes("plugin_meta->'request_semantics'->>'type'"), 'purpose filter applied');
assert(adminFilter.where.includes("plugin_meta->>'call_purpose'"), 'call_purpose filter applied');
assert(adminFilter.where.includes("NOT IN ('session_summary','provider_parse','model_trace')"), 'internal calls hidden by default');
assert.equal(adminFilter.params.includes('primary'), true);
assert.equal(adminFilter.params.includes('session_summary'), true);
const adminInclude = filters.buildUsageLogsFilter({ include_internal: '1' });
assert.equal(adminInclude.where.includes('NOT IN'), false, 'admin toggle shows internal calls');
const userFilter = filters.buildUserUsageLogsFilter(42, { purpose: 'compaction', include_internal: 'true' });
assert.equal(userFilter.where.startsWith('WHERE u.user_id = $1'), true);
assert.equal(userFilter.where.includes('NOT IN'), false, 'user toggle supported');
assert.equal(userFilter.params.includes(42), true);
assert.equal(userFilter.params.includes('compaction'), true);
assert.equal(filters.normalizePurpose('PRIMARY'), 'primary');
assert.equal(filters.normalizePurpose('invalid'), null);
assert.equal(filters.normalizeCallPurpose('session_summary'), 'session_summary');

const exportMod = require('../utils/usage-logs-export');
let exportedText = '';
const fakeRes = {
  headers: {},
  setHeader(key, value) { this.headers[key] = value; },
  send(body) { exportedText = body; },
};
(async () => {
  await exportMod.sendUsageLogsExport({
    async query(sql, params) {
      assert(sql.includes("plugin_meta->'request_semantics'"), 'export selects request semantics');
      assert(sql.includes("plugin_meta->>'call_purpose'"), 'export selects call purpose');
      assert(sql.includes('cache_creation_tokens'), 'export selects breakdown');
      assert(params.length > 1, 'filter params passed to export');
      return { rows: [{
        created_at: new Date('2026-12-29T00:00:00Z'), model_name: 'm1', upstream_model_id: 'm1', series: 's', provider_name: 'p',
        key_prefix: 'sk', key_name: 'key', request_type: 'chat', request_source: 'codex',
        request_semantics: { type: 'primary', confidence: 'high', reason_codes: ['default'] }, call_purpose: 'user_request',
        tokens_used: 100, prompt_tokens: 60, completion_tokens: 40, cached_tokens: 10, cache_creation_tokens: 5, reasoning_tokens: 7,
        queued_ms: 9, masking_ms: 4, connect_send_ms: 6, error_message: 'none', cost: 0.1, latency_ms: 200, is_stream: false,
        ttft_ms: 50, tpot_ms: 2, output_tps: 20, e2e_ms: 250, upstream_processing_ms: 120, service_tier: 'default', ip_address: '127.0.0.1',
      }] };
    },
  }, fakeRes, adminFilter, 10, { admin: true });
  const csv = exportedText.replace(/^\uFEFF/, '');
  const [header, row] = csv.split('\n');
  for (const label of ['用途', '调用来源', '缓存写Token', '思考Token', '排队ms', '脱敏ms', '连接发送ms', '错误信息']) {
    assert(header.includes(label), `CSV header includes ${label}`);
  }
  assert(row.includes('primary') && row.includes('user_request') && row.includes('5') && row.includes('7'), 'CSV row values include purpose/breakdown');

  // 3) 路由统计聚合：真实路由处理器 + 内存池，校验重试/回退/429 聚合
  const routePath = path.join(ROOT, 'server/routes/admin/gateway-console.js');
  let handler;
  const routes = [];
  const express = () => ({
    get(route, ...handlers) { routes.push({ method: 'GET', route, handler: handlers.at(-1) }); },
    post() {}, put() {}, delete() {}, use() {},
  });
  express.Router = express;
  let capturedSql = [];
  const pool = {
    async query(sql, params) {
      capturedSql.push(sql);
      if (sql.includes("COALESCE(provider_id, '(unknown)') AS provider")) {
        return { rows: [{ provider: 'p1', attempts: 4, retried: 2, rate_limited: 2, failed: 1 }, { provider: 'p2', attempts: 3, retried: 0, rate_limited: 0, failed: 0 }] };
      }
      if (sql.includes('COALESCE(http_status, 0)::int AS status_code')) {
        return { rows: [{ status_code: 429, attempts: 2 }, { status_code: 200, attempts: 3 }] };
      }
      if (sql.includes('COALESCE(selected_model')) {
        return { rows: [{ model: 'm1', requests: 5, retried: 2, failed: 1, avg_attempts: 1.6, avg_total_ms: 120.5 }] };
      }
      if (sql.includes('AS retried_requests')) {
        return { rows: [{ requests: 5, retried_requests: 2, success: 4, failed: 1, avg_attempts: 1.6, avg_total_ms: 120.5 }] };
      }
      return { rows: [] };
    },
  };
  const moduleObj = { exports: {} };
  vm.runInNewContext(fs.readFileSync(routePath, 'utf8'), {
    module: moduleObj, exports: moduleObj.exports, express, Buffer, console,
    require(id) {
      if (id === 'express') return express;
      if (id === '../../models/database') return { pool };
      if (id === '../../middleware/auth') return { requireAuth() {}, requireAdmin() {} };
      if (id === '../../logger') return { info() {}, warn() {}, error() {} };
      if (id === '../../utils/gateway-runtime-metrics') return { snapshot: () => ({ activeRequests: 1, peakSinceBoot: 2 }) };
      if (id === '../../utils/gateway-route-trace') return require('../utils/gateway-route-trace');
      if (id === '../../utils/api-key-governance') return require('../utils/api-key-governance');
      return require(id);
    },
    URL, JSON, Object, Array, String, Number, Boolean, Error, Math, Promise, Set, Map, Date, parseInt, setTimeout, clearTimeout,
  }, { filename: routePath });
  const statsRoute = routes.find(r => r.route === '/gateway-console/route-stats');
  assert(statsRoute, 'route-stats route registered');
  let payload;
  await statsRoute.handler({ query: { days: '7' } }, { status() { return this; }, json(body) { payload = body; } });
  assert.equal(payload.days, 7);
  assert.equal(payload.totals.requests, 5);
  assert.equal(payload.totals.retriedRequests, 2);
  assert.equal(payload.totals.failed, 1);
  assert.equal(payload.byProvider[0].provider, 'p1');
  assert.equal(payload.byProvider[0].rate_limited, 2);
  assert.equal(payload.byModel[0].retried, 2);
  assert.equal(payload.statusCodes.find(row => row.status_code === 429).attempts, 2);
  assert(capturedSql.some(sql => sql.includes('retried = TRUE')), 'retried attempts aggregated');

  console.log('PASS features: connect examples (4 protocols + escaping), usage purpose filter/export, route stats aggregation');
})().catch(error => { console.error(error); process.exitCode = 1; });
