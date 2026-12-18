// 演示数据模块 — 提供所有控制台和管理后台的模拟数据

// 确定性伪随机（基于种子，保证每次请求结果一致）
function seededRand(seed) {
  let x = Math.sin(seed + 1) * 10000;
  return x - Math.floor(x);
}

// ========== 基础数据 ==========

const DEMO_USER = {
  id: 1,
  username: 'Demo User',
  email: 'demo@crewrouter.com',
  avatar: null,
  isAdmin: true,
  balance: 9999,
  refund_balance: 0,
  api_signature_enabled: false,
  api_signature_template: '',
  email_verified: true,
  group_id: 1,
  team_id: 1,
  rate_limit_rpm: 0,
  rate_limit_tpm: 0,
  tags: '',
  created_at: '2025-01-01T00:00:00Z'
};

// 用户组
const DEMO_GROUPS = [
  { id: 1, name: '标准组', description: '标准用户组，适用于日常开发使用', is_default: true, created_at: '2025-01-01T00:00:00Z' },
  { id: 2, name: '高级组', description: '高级用户组，适用于重度使用场景', is_default: false, created_at: '2025-01-15T00:00:00Z' },
];

// 用户组规则
const DEMO_GROUP_RULES = [
  { id: 1, group_id: 1, rule_type: 'requests', rule_value: 5000, duration_hours: 24, description: '每日请求次数上限', created_at: '2025-01-01T00:00:00Z' },
  { id: 2, group_id: 1, rule_type: 'tokens', rule_value: 5000000, duration_hours: 24, description: '每日 Token 用量上限', created_at: '2025-01-01T00:00:00Z' },
  { id: 3, group_id: 1, rule_type: 'requests', rule_value: 100000, duration_hours: 720, description: '每月请求次数上限', created_at: '2025-01-01T00:00:00Z' },
  { id: 4, group_id: 2, rule_type: 'requests', rule_value: 20000, duration_hours: 24, description: '每日请求次数上限', created_at: '2025-01-15T00:00:00Z' },
  { id: 5, group_id: 2, rule_type: 'tokens', rule_value: 20000000, duration_hours: 24, description: '每日 Token 用量上限', created_at: '2025-01-15T00:00:00Z' },
  { id: 6, group_id: 2, rule_type: 'requests', rule_value: 500000, duration_hours: 720, description: '每月请求次数上限', created_at: '2025-01-15T00:00:00Z' },
];

const DEMO_PROVIDERS = [
  { id: 'openai', name: 'OpenAI', base_url: 'https://api.openai.com/v1', format: 'openai', enabled: true, created_by: null, notes: '', created_at: '2025-01-01T00:00:00Z' },
  { id: 'anthropic', name: 'Anthropic', base_url: 'https://api.anthropic.com', format: 'anthropic', enabled: true, created_by: null, notes: '', created_at: '2025-01-01T00:00:00Z' },
  { id: 'deepseek', name: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', format: 'openai', enabled: true, created_by: null, notes: '', created_at: '2025-03-01T00:00:00Z' },
];

const DEMO_MODELS = [
  // OpenAI
  { id: 'gpt-4.1', name: 'GPT-4.1', alias: '', series: 'GPT', description: 'OpenAI 2025 旗舰模型，百万级上下文', enabled: true, provider: 'openai', provider_name: 'OpenAI', upstream_model_id: 'gpt-4.1', input_price_per_1k_tokens: 0.002, output_price_per_1k_tokens: 0.008, cached_output_price_per_1k_tokens: 0.0005, model_multiplier: 0.8, completion_multiplier: 0.8, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/gpt.svg', created_at: '2025-04-01T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
  { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', alias: '', series: 'GPT', description: 'GPT-4.1 轻量版，速度与成本平衡', enabled: true, provider: 'openai', provider_name: 'OpenAI', upstream_model_id: 'gpt-4.1-mini', input_price_per_1k_tokens: 0.0004, output_price_per_1k_tokens: 0.0016, cached_output_price_per_1k_tokens: 0.0001, model_multiplier: 0.15, completion_multiplier: 0.15, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/gpt.svg', created_at: '2025-04-01T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
  { id: 'o4-mini', name: 'o4-mini', alias: '', series: 'o', description: 'OpenAI 推理模型，擅长复杂逻辑和代码', enabled: true, provider: 'openai', provider_name: 'OpenAI', upstream_model_id: 'o4-mini', input_price_per_1k_tokens: 0.0011, output_price_per_1k_tokens: 0.0044, cached_output_price_per_1k_tokens: 0.000275, model_multiplier: 0.5, completion_multiplier: 0.5, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/gpt.svg', created_at: '2025-05-01T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
  // Anthropic
  { id: 'claude-opus-4-20250514', name: 'Claude Opus 4', alias: '', series: 'Claude', description: 'Anthropic 最强模型，深度推理与创作', enabled: true, provider: 'anthropic', provider_name: 'Anthropic', upstream_model_id: 'claude-opus-4-20250514', input_price_per_1k_tokens: 0.015, output_price_per_1k_tokens: 0.075, cached_output_price_per_1k_tokens: 0.0015, model_multiplier: 5.0, completion_multiplier: 5.0, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/claude.svg', created_at: '2025-05-14T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
  { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', alias: '', series: 'Claude', description: 'Anthropic 高性能模型，速度与能力兼备', enabled: true, provider: 'anthropic', provider_name: 'Anthropic', upstream_model_id: 'claude-sonnet-4-20250514', input_price_per_1k_tokens: 0.003, output_price_per_1k_tokens: 0.015, cached_output_price_per_1k_tokens: 0.0003, model_multiplier: 1.2, completion_multiplier: 1.2, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/claude.svg', created_at: '2025-05-14T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
  { id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', alias: '', series: 'Claude', description: 'Anthropic 快速轻量模型，极致性价比', enabled: true, provider: 'anthropic', provider_name: 'Anthropic', upstream_model_id: 'claude-3-5-haiku-20241022', input_price_per_1k_tokens: 0.0008, output_price_per_1k_tokens: 0.004, cached_output_price_per_1k_tokens: 0.00008, model_multiplier: 0.3, completion_multiplier: 0.3, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/claude.svg', created_at: '2025-01-01T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
  // DeepSeek
  { id: 'deepseek-chat', name: 'DeepSeek V3', alias: '', series: 'DeepSeek', description: 'DeepSeek 旗舰 MoE 模型，671B 参数', enabled: true, provider: 'deepseek', provider_name: 'DeepSeek', upstream_model_id: 'deepseek-chat', input_price_per_1k_tokens: 0.00014, output_price_per_1k_tokens: 0.00028, cached_output_price_per_1k_tokens: 0.000014, model_multiplier: 0.05, completion_multiplier: 0.05, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/deepseek.svg', created_at: '2025-03-01T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
  { id: 'deepseek-reasoner', name: 'DeepSeek R1', alias: '', series: 'DeepSeek', description: 'DeepSeek 推理模型，强化学习驱动的思维链', enabled: true, provider: 'deepseek', provider_name: 'DeepSeek', upstream_model_id: 'deepseek-reasoner', input_price_per_1k_tokens: 0.00055, output_price_per_1k_tokens: 0.00219, cached_output_price_per_1k_tokens: 0.00014, model_multiplier: 0.2, completion_multiplier: 0.2, billing_mode: 'token', rate_limit_rpm: 0, rate_limit_tpm: 0, icon_url: '', series_icon_url: '/icons/series/deepseek.svg', created_at: '2025-03-01T00:00:00Z', thinking_model_id: null, non_thinking_model_id: null },
];

const DEMO_TEAMS = [
  { id: 1, name: 'Demo Team', description: '演示团队', is_personal: true, is_default: true, created_at: '2025-01-01T00:00:00Z' }
];

const DEMO_API_KEYS = [
  {
    id: 1, name: '生产环境 Key', key_type: 'normal', key_prefix: 'sk-demo-prod', key_value: 'sk-demo-prod-xxxxxxxxxxxx', custom_model_name: '', current_model_id: 'gpt-4.1', current_model_name: 'GPT-4.1', current_model_series_icon_url: '/icons/series/gpt.svg',
    model_queue: [
      { model_id: 'gpt-4.1', name: 'GPT-4.1', series_icon_url: '/icons/series/gpt.svg', sort_order: 0 },
      { model_id: 'deepseek-chat', name: 'DeepSeek V3', series_icon_url: '/icons/series/deepseek.svg', sort_order: 1 }
    ],
    request_model_bindings: [
      { request_model_name: 'fast-chat', harness: null, model_id: 'deepseek-chat', created_at: '2025-06-01T09:00:00Z', last_used_at: null },
      { request_model_name: 'fast-chat', harness: 'codex', model_id: 'gpt-4.1', created_at: '2025-06-02T09:00:00Z', last_used_at: null }
    ],
    current_model_provider_name: 'OpenAI',
    current_model_test_ok: true, current_model_test_latency_ms: 320, current_model_test_tokens_per_second: 45.2, current_model_test_tested_at: '2025-06-28T12:00:00Z',
    is_system: false, enabled: true, created_at: '2025-01-15T10:00:00Z', last_used_at: '2025-06-28T14:30:00Z', expires_at: null,
    signature_enabled: false, signature_template: '', swallow_images: false, crewrouter_commands: true, schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null,
    total_tokens: 1250000, total_cost: 4.85, total_requests: 3200,
    tags: [{ id: 1, name: '生产', color: '#22c55e' }]
  },
  {
    id: 2, name: '测试环境 Key', key_type: 'normal', key_prefix: 'sk-demo-test', key_value: 'sk-demo-test-xxxxxxxxxxxx', custom_model_name: '', current_model_id: 'deepseek-chat', current_model_name: 'DeepSeek V3', current_model_series_icon_url: '/icons/series/deepseek.svg',
    model_queue: [
      { model_id: 'deepseek-chat', name: 'DeepSeek V3', series_icon_url: '/icons/series/deepseek.svg', sort_order: 0 }
    ],
    current_model_provider_name: 'DeepSeek',
    current_model_test_ok: true, current_model_test_latency_ms: 210, current_model_test_tokens_per_second: 78.5, current_model_test_tested_at: '2025-06-27T16:00:00Z',
    is_system: false, enabled: true, created_at: '2025-02-01T08:00:00Z', last_used_at: '2025-06-27T18:00:00Z', expires_at: null,
    signature_enabled: false, signature_template: '', swallow_images: false, crewrouter_commands: true, schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null,
    total_tokens: 450000, total_cost: 0.92, total_requests: 1500,
    tags: [{ id: 2, name: '测试', color: '#3b82f6' }]
  },
  // 以下为 apiKeys 页验收用的演示数据：系统 Key、多标签（+N）、禁用、定时、即将过期、Co-Key，以及足够多的卡片让吸顶栏能滚出
  {
    id: 3, name: 'CrewRouter', key_type: 'normal', key_prefix: 'sk-demo-sys', key_value: 'sk-demo-sys-xxxxxxxxxxxx', custom_model_name: '', current_model_id: 'gpt-4.1', current_model_name: 'GPT-4.1', current_model_series_icon_url: '/icons/series/gpt.svg',
    current_model_provider_name: 'OpenAI', is_system: true, enabled: true, signature_enabled: false, signature_template: '', swallow_images: false, crewrouter_commands: true, schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null, expires_at: null,
    created_at: '2025-01-01T00:00:00Z', last_used_at: '2025-06-28T09:00:00Z',
    total_tokens: 82000, total_cost: 0.31, total_requests: 240, tags: []
  },
  {
    id: 4, name: '多项目共用 Key', key_type: 'normal', key_prefix: 'sk-demo-multi', key_value: 'sk-demo-multi-xxxxxxxxxxx', custom_model_name: '', current_model_id: 'claude-3-5-haiku-20241022', current_model_name: 'Claude 3.5 Haiku', current_model_series_icon_url: '/icons/series/claude.svg',
    model_queue: [
      { model_id: 'claude-3-5-haiku-20241022', name: 'Claude 3.5 Haiku', series_icon_url: '/icons/series/claude.svg', sort_order: 0 },
      { model_id: 'deepseek-chat', name: 'DeepSeek V3', series_icon_url: '/icons/series/deepseek.svg', sort_order: 1 },
      { model_id: 'gpt-4.1', name: 'GPT-4.1', series_icon_url: '/icons/series/gpt.svg', sort_order: 2 }
    ],
    current_model_provider_name: 'Anthropic', is_system: false, enabled: true, signature_enabled: false, signature_template: '', swallow_images: false, crewrouter_commands: true, schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null, expires_at: null,
    created_at: '2025-03-10T08:00:00Z', last_used_at: '2025-06-26T11:00:00Z',
    total_tokens: 320000, total_cost: 1.12, total_requests: 860,
    tags: [{ id: 1, name: '生产', color: '#22c55e' }, { id: 2, name: '测试', color: '#3b82f6' }, { id: 3, name: '前端', color: '#a855f7' }, { id: 4, name: '后端', color: '#f59e0b' }, { id: 5, name: '数据分析', color: '#06b6d4' }, { id: 6, name: '实验', color: '#ec4899' }]
  },
  {
    id: 5, name: '已停用的旧 Key', key_type: 'normal', key_prefix: 'sk-demo-old', key_value: 'sk-demo-old-xxxxxxxxxxxx', custom_model_name: '', current_model_id: '', current_model_name: '', current_model_series_icon_url: '',
    current_model_provider_name: '', is_system: false, enabled: false, signature_enabled: false, signature_template: '', swallow_images: false, crewrouter_commands: true, schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null, expires_at: null,
    created_at: '2024-11-02T08:00:00Z', last_used_at: null,
    total_tokens: 0, total_cost: 0, total_requests: 0, tags: []
  },
  {
    id: 6, name: '工作日定时 Key', key_type: 'normal', key_prefix: 'sk-demo-sched', key_value: 'sk-demo-sched-xxxxxxxxxxx', custom_model_name: '', current_model_id: 'deepseek-reasoner', current_model_name: 'DeepSeek R1', current_model_series_icon_url: '/icons/series/deepseek.svg',
    current_model_provider_name: 'DeepSeek', is_system: false, enabled: true, signature_template: '', crewrouter_commands: true,
    schedule_enabled: true, schedule_on_time: '09:00:00', schedule_off_time: '18:00:00', schedule_days: [1, 2, 3, 4, 5], schedule_timezone: 'Asia/Shanghai',
    signature_enabled: true, swallow_images: true,
    expires_at: new Date(Date.now() + 3 * 86400000).toISOString(),
    created_at: '2025-04-01T08:00:00Z', last_used_at: '2025-06-25T10:00:00Z',
    total_tokens: 98000, total_cost: 0.4, total_requests: 310, tags: [{ id: 4, name: '后端', color: '#f59e0b' }]
  },
  {
    id: 7, name: '团队共享 Key', key_type: 'co_key', is_co_key: true, is_owner: true, owner: { username: 'Demo User' }, members: [{ id: 11, username: 'alice' }, { id: 12, username: 'bob' }, { id: 13, username: 'carol' }], key_prefix: 'sk-demo-team', key_value: 'sk-demo-team-xxxxxxxxxxxx', custom_model_name: '', current_model_id: 'gpt-4.1', current_model_name: 'GPT-4.1', current_model_series_icon_url: '/icons/series/gpt.svg',
    current_model_provider_name: 'OpenAI', is_system: false, enabled: true, signature_enabled: false, signature_template: '', swallow_images: false, crewrouter_commands: true, schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null, expires_at: null,
    created_at: '2025-05-01T08:00:00Z', last_used_at: '2025-06-28T08:00:00Z',
    total_tokens: 210000, total_cost: 0.88, total_requests: 540, tags: [{ id: 3, name: '前端', color: '#a855f7' }]
  },
  {
    id: 8, name: '合作方共享给我的 Key', key_type: 'co_key', is_co_key: true, is_owner: false, owner: { username: 'partner_dev' }, key_prefix: 'sk-demo-shared', key_value: '', custom_model_name: '', current_model_id: 'deepseek-chat', current_model_name: 'DeepSeek V3', current_model_series_icon_url: '/icons/series/deepseek.svg',
    current_model_provider_name: 'DeepSeek', is_system: false, enabled: true, signature_enabled: false, signature_template: '', swallow_images: false, crewrouter_commands: true, schedule_enabled: false, schedule_on_time: null, schedule_off_time: null, schedule_days: null, schedule_timezone: null, expires_at: null,
    created_at: '2025-05-20T08:00:00Z', last_used_at: '2025-06-24T08:00:00Z',
    total_tokens: 56000, total_cost: 0.12, total_requests: 130, tags: []
  }
];

const DEMO_KEY_TAGS = [
  { id: 1, name: '生产', color: '#22c55e', sort_order: 0 },
  { id: 2, name: '测试', color: '#3b82f6', sort_order: 1 },
  { id: 3, name: '前端', color: '#a855f7', sort_order: 2 },
  { id: 4, name: '后端', color: '#f59e0b', sort_order: 3 },
  { id: 5, name: '数据分析', color: '#06b6d4', sort_order: 4 },
  { id: 6, name: '实验', color: '#ec4899', sort_order: 5 }
];

const DEMO_PROVIDER_TAGS = [
  { id: 1, name: '主力', color: '#22c55e', sort_order: 0 },
  { id: 2, name: '备用', color: '#f59e0b', sort_order: 1 },
];

// ========== 生成统计数据 ==========

function generateDemoStats(days, startDate, endDate) {
  const daily = [];
  let totalRequests = 0, totalTokens = 0, totalPrompt = 0, totalCompletion = 0, totalCached = 0, totalCost = 0;

  // 预定义每日数据（固定，不依赖 Math.random）
  const dailyPattern = [
    { r: 135, t: 480 }, { r: 142, t: 510 }, { r: 98, t: 350 }, { r: 110, t: 400 }, { r: 65, t: 220 },
    { r: 55, t: 180 }, { r: 78, t: 270 }, { r: 148, t: 530 }, { r: 155, t: 560 }, { r: 130, t: 460 },
    { r: 120, t: 430 }, { r: 105, t: 380 }, { r: 60, t: 200 }, { r: 50, t: 170 }, { r: 140, t: 500 },
    { r: 160, t: 580 }, { r: 125, t: 450 }, { r: 115, t: 410 }, { r: 100, t: 360 }, { r: 70, t: 240 },
    { r: 58, t: 195 }, { r: 145, t: 520 }, { r: 150, t: 540 }, { r: 138, t: 490 }, { r: 118, t: 420 },
    { r: 108, t: 390 }, { r: 62, t: 210 }, { r: 52, t: 175 }, { r: 132, t: 470 }, { r: 128, t: 460 },
  ];
  const today = new Date();

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().split('T')[0];
    const pat = dailyPattern[i % dailyPattern.length];
    const requests = pat.r;
    const tokens = pat.t * requests;
    const prompt = Math.floor(tokens * (0.55 + seededRand(i * 7) * 0.15));
    const completion = tokens - prompt;
    const cached = Math.floor(prompt * (0.15 + seededRand(i * 13) * 0.2));
    const cost = parseFloat((tokens * 0.0000035).toFixed(6));
    const latency = 180 + Math.floor(seededRand(i * 19) * 350);

    daily.push({ date: dateStr, requests, tokens, prompt_tokens: prompt, completion_tokens: completion, cached_tokens: cached, cost, avg_latency: latency });
    totalRequests += requests;
    totalTokens += tokens;
    totalPrompt += prompt;
    totalCompletion += completion;
    totalCached += cached;
    totalCost += cost;
  }

  // 每个模型使用不同比例，确保数据各不相同
  const modelDefs = [
    { id: 'gpt-4.1', name: 'GPT-4.1', reqPct: 0.22, tokPct: 0.28, costPct: 0.32, lat: 268, cachePct: 0.35 },
    { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', reqPct: 0.18, tokPct: 0.18, costPct: 0.22, lat: 342, cachePct: 0.28 },
    { id: 'deepseek-chat', name: 'DeepSeek V3', reqPct: 0.25, tokPct: 0.22, costPct: 0.08, lat: 195, cachePct: 0.42 },
    { id: 'deepseek-reasoner', name: 'DeepSeek R1', reqPct: 0.10, tokPct: 0.12, costPct: 0.12, lat: 580, cachePct: 0.18 },
    { id: 'o4-mini', name: 'o4-mini', reqPct: 0.15, tokPct: 0.14, costPct: 0.18, lat: 380, cachePct: 0.25 },
    { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', reqPct: 0.10, tokPct: 0.06, costPct: 0.05, lat: 155, cachePct: 0.32 },
  ];

  return {
    daily,
    byModel: modelDefs.map(m => ({
      model_id: m.id, model_name: m.name,
      requests: Math.floor(totalRequests * m.reqPct),
      tokens: Math.floor(totalTokens * m.tokPct),
      prompt_tokens: Math.floor(totalPrompt * m.tokPct),
      completion_tokens: Math.floor(totalCompletion * m.tokPct),
      cached_tokens: Math.floor(totalCached * m.cachePct),
      cost: parseFloat((totalCost * m.costPct).toFixed(6)),
      avg_latency: m.lat
    })),
    hourly: Array.from({ length: 24 }, (_, h) => {
      const peak = h >= 9 && h <= 22;
      const base = peak ? 70 : 8;
      return {
        hour: h,
        requests: base + Math.floor(seededRand(h * 31) * 50),
        tokens: (base * 350) + Math.floor(seededRand(h * 37) * 10000),
        cached_tokens: Math.floor(seededRand(h * 41) * 4000),
        cost: parseFloat((seededRand(h * 43) * 0.08).toFixed(6))
      };
    }),
    byApiKey: DEMO_API_KEYS.map(k => ({
      key_id: k.id, key_name: k.name, key_prefix: k.key_prefix,
      requests: k.total_requests, tokens: k.total_tokens,
      cached_tokens: Math.floor(k.total_tokens * 0.2),
      cost: k.total_cost
    })),
    summary: {
      total_requests: totalRequests,
      total_tokens: totalTokens,
      total_prompt_tokens: totalPrompt,
      total_completion_tokens: totalCompletion,
      total_cached_tokens: totalCached,
      total_cost: parseFloat(totalCost.toFixed(6)),
      avg_latency: 260,
      first_request: daily[0]?.date || null,
      last_request: daily[daily.length - 1]?.date || null
    }
  };
}

// demo 接口缺字段：按真实 /api/user/stats 的结构补上客户端维度和插件维度（示例数据）
const DEMO_SOURCE_SHARES = [
  { id: 'codex', req: 0.34, tok: 0.36, cost: 0.35, lat: 240 },
  { id: 'claude_code', req: 0.27, tok: 0.31, cost: 0.33, lat: 290 },
  { id: 'opencode', req: 0.14, tok: 0.12, cost: 0.11, lat: 230 },
  { id: 'qwen_code', req: 0.09, tok: 0.08, cost: 0.07, lat: 210 },
  { id: 'hermes', req: 0.06, tok: 0.05, cost: 0.05, lat: 260 },
  { id: 'openclaw', req: 0.04, tok: 0.03, cost: 0.04, lat: 280 },
  { id: 'unknown', req: 0.06, tok: 0.05, cost: 0.05, lat: 300 },
];
function withDemoSourceStats(stats) {
  const { buildSourceStats } = require('../utils/source-stats');
  const s = stats.summary || {};
  const rows = DEMO_SOURCE_SHARES.map(src => ({
    request_source: src.id,
    requests: Math.floor((s.total_requests || 0) * src.req),
    tokens: Math.floor((s.total_tokens || 0) * src.tok),
    prompt_tokens: Math.floor((s.total_prompt_tokens || 0) * src.tok),
    completion_tokens: Math.floor((s.total_completion_tokens || 0) * src.tok),
    cached_tokens: Math.floor((s.total_cached_tokens || 0) * src.tok),
    cost: parseFloat(((s.total_cost || 0) * src.cost).toFixed(6)),
    avg_latency: src.lat,
  }));
  const { bySource, sourceSummary } = buildSourceStats(rows);
  const dailyBySource = [];
  (stats.daily || []).forEach(day => {
    DEMO_SOURCE_SHARES.forEach(src => {
      const requests = Math.floor((Number(day.requests) || 0) * src.req);
      if (requests > 0) dailyBySource.push({ date: day.date, request_source: src.id, requests, tokens: Math.floor((Number(day.tokens) || 0) * src.tok), cost: parseFloat(((Number(day.cost) || 0) * src.cost).toFixed(6)) });
    });
  });
  const bySourceModel = [];
  DEMO_SOURCE_SHARES.filter(src => src.id !== 'unknown').forEach(src => {
    (stats.byModel || []).slice(0, 3).forEach(m => {
      bySourceModel.push({ request_source: src.id, model_id: m.model_id, model_name: m.model_name, requests: Math.floor(m.requests * src.req), tokens: Math.floor(m.tokens * src.tok), cost: parseFloat((m.cost * src.cost).toFixed(6)) });
    });
  });
  bySourceModel.sort((a, b) => b.requests - a.requests);
  const total = s.total_requests || 0;
  const byPlugin = [
    { plugin_dim: 'plugin:git-helper', share: 0.12 },
    { plugin_dim: 'plugin:web-search', share: 0.08 },
    { plugin_dim: 'dim:workspace', share: 0.05 },
  ].map(p => ({ plugin_dim: p.plugin_dim, requests: Math.floor(total * p.share), tokens: Math.floor((s.total_tokens || 0) * p.share), cost: parseFloat(((s.total_cost || 0) * p.share).toFixed(6)) }));
  return {
    ...stats,
    summary: { ...s, known_requests: sourceSummary.known_requests, unknown_requests: sourceSummary.unknown_requests, identified_rate: sourceSummary.identified_rate, active_sources: sourceSummary.active_sources },
    bySource, dailyBySource, bySourceModel: bySourceModel.slice(0, 80), byPlugin, sourceSummary,
  };
}

const DEMO_LEADERBOARD = {
  leaderboard: [
    { rank: 1, username: 'Alice Zhang', avatar: null, totalRequests: 58200, totalTokens: 28500000, totalPoints: 85.5, cacheHitRate: 42.3, balance: 1200, isCurrentUser: false },
    { rank: 2, username: 'Bob Wang', avatar: null, totalRequests: 42100, totalTokens: 19800000, totalPoints: 62.4, cacheHitRate: 38.1, balance: 890, isCurrentUser: false },
    { rank: 3, username: 'Demo User', avatar: null, totalRequests: 35600, totalTokens: 15200000, totalPoints: 48.2, cacheHitRate: 35.7, balance: 9999, isCurrentUser: true },
    { rank: 4, username: 'Carol Li', avatar: null, totalRequests: 28900, totalTokens: 12100000, totalPoints: 38.9, cacheHitRate: 31.2, balance: 560, isCurrentUser: false },
    { rank: 5, username: 'David Chen', avatar: null, totalRequests: 21500, totalTokens: 8900000, totalPoints: 28.1, cacheHitRate: 28.5, balance: 340, isCurrentUser: false },
    { rank: 6, username: 'Eva Liu', avatar: null, totalRequests: 15800, totalTokens: 6200000, totalPoints: 19.8, cacheHitRate: 25.3, balance: 210, isCurrentUser: false },
    { rank: 7, username: 'Frank Wu', avatar: null, totalRequests: 9200, totalTokens: 3100000, totalPoints: 10.2, cacheHitRate: 22.1, balance: 150, isCurrentUser: false },
    { rank: 8, username: 'Grace Zhao', avatar: null, totalRequests: 4500, totalTokens: 1200000, totalPoints: 5.1, cacheHitRate: 18.9, balance: 80, isCurrentUser: false },
  ],
  totalUsers: 8,
  currentUserRank: 3
};

const DEMO_STARRED = [
  { model_id: 'gpt-4.1', team_id: 1 },
  { model_id: 'deepseek-chat', team_id: 1 },
];

const DEMO_PRODUCTS = [
  { id: 1, name: '积分充值包 · 1000', description: '适合个人开发者的基础额度', points: 1000, price: 9.9, enabled: true, created_at: '2025-05-01T00:00:00Z' },
  { id: 2, name: '积分充值包 · 10000', description: '适合团队和持续集成场景', points: 10000, price: 79, enabled: true, created_at: '2025-05-01T00:00:00Z' },
];

const DEMO_CODE_BALANCES = [
  { id: 1, code: 'DEMO-1000-ABCD', amount: 1000, used_amount: 250, remaining_amount: 750, status: 'active', created_at: '2025-05-12T09:00:00Z' },
  { id: 2, code: 'DEMO-5000-EFGH', amount: 5000, used_amount: 5000, remaining_amount: 0, status: 'used', created_at: '2025-04-18T09:00:00Z' },
];

// ========== 导出方法 ==========

let DEMO_SIGNATURE_SETTINGS = {
  api_signature_enabled: false,
  api_signature_template: ''
};

module.exports = {
  getUser() {
    return DEMO_USER;
  },

  modelLibrary() {
    return {
      starred_models: DEMO_STARRED.map(star => {
        const model = DEMO_MODELS.find(m => m.id === star.model_id) || {};
        const team = DEMO_TEAMS.find(t => t.id === star.team_id) || {};
        const provider = DEMO_PROVIDERS.find(p => p.id === model.provider) || {};
        return {
          ...model,
          id: star.model_id,
          provider_id: model.provider || '',
          provider_name: provider.name || model.provider_name || '',
          provider_enabled: provider.enabled !== false,
          team_id: star.team_id,
          team_name: team.name || '',
          is_personal: !!team.is_personal,
          is_default: !!team.is_default,
          is_hidden: false,
          is_starred: true,
          test_ok: true,
          test_latency_ms: 245,
          test_tokens_per_second: 42.1,
          test_tested_at: '2025-06-25T10:00:00Z',
        };
      }),
      teams: DEMO_TEAMS.map(team => ({
        team_id: team.id,
        team_name: team.name,
        is_personal: team.is_personal,
        is_default: team.is_default,
        description: team.description,
        custom_sort_order: null,
        providers: DEMO_PROVIDERS.filter(p => p.enabled).map(provider => {
          const models = DEMO_MODELS.filter(m => m.provider === provider.id);
          return {
            provider_id: provider.id,
            provider_name: provider.name,
            provider_notes: provider.notes || '',
            provider_enabled: provider.enabled,
            tags: provider.id === 'deepseek' ? [{ id: 'demo-region-cn', name: '国内', color: '#6366f1' }] : [],
            model_count: models.length,
            series_count: [...new Set(models.map(m => m.series).filter(Boolean))].length,
            test_tested_count: models.length,
            test_success_count: provider.id === 'deepseek' ? models.length - 1 : models.length,
            test_failed_count: provider.id === 'deepseek' ? 1 : 0,
            test_avg_latency_ms: 250,
            test_avg_tokens_per_second: 45.2,
            test_latest_tested_at: '2025-06-25T10:00:00Z',
            custom_sort_order: null,
            models_loaded: true,
            models: models.map((m, idx) => ({
              ...m,
              model_id: m.id,
              is_starred: DEMO_STARRED.some(s => String(s.model_id) === String(m.id) && String(s.team_id) === String(team.id)),
              custom_sort_order: null,
              test_ok: !(provider.id === 'deepseek' && idx === models.length - 1),
              test_latency_ms: [245, 182, 310, 156, 278, 198, 142, 335][idx % 8],
              test_tokens_per_second: [42.1, 55.3, 31.8, 62.5, 38.2, 48.7, 71.2, 28.4][idx % 8],
              test_total_tokens: 1000,
              test_error: null,
              test_tested_at: '2025-06-25T10:00:00Z'
            }))
          };
        })
      }))
    };
  },

  myProviders() {
    return [
      { id: 'demo-local', name: '本地演示上游', base_url: 'https://api.example.com/v1', format: 'openai', enabled: true, models: DEMO_MODELS.slice(0, 2), created_at: '2025-04-12T10:00:00Z' },
    ];
  },

  myTeamModels() {
    return DEMO_MODELS;
  },

  apiKeys() {
    return DEMO_API_KEYS;
  },

  stats(params) {
    const days = parseInt(params?.days) || 30;
    return withDemoSourceStats(generateDemoStats(days, params?.start, params?.end));
  },

  projectStats() {
    const now = new Date();
    const projects = [
      { workspace_path: '/workspace/crewrouter', requests: 1280, tokens: 3850000, cost: 12.4, active_days: 18, last_activity: now.toISOString(), sources: { codex: 540, claude_code: 420, opencode: 320 } },
      { workspace_path: '/workspace/plugin-lab', requests: 760, tokens: 2140000, cost: 6.8, active_days: 12, last_activity: new Date(now - 86400000).toISOString(), sources: { qwen_code: 410, codex: 350 } },
      { workspace_path: '/workspace/analytics-dashboard', requests: 430, tokens: 980000, cost: 3.1, active_days: 8, last_activity: new Date(now - 3 * 86400000).toISOString(), sources: { hermes: 240, openclaw: 190 } },
    ];
    return { summary: { requests: 2470, tokens: 6970000, cost: 22.3, projects: 3, active_days: 24, last_activity: now.toISOString(), analysis_status: { pending_requests: 0, last_scanned_at: now.toISOString() } }, projects, daily: Array.from({ length: 14 }, (_, i) => ({ date: new Date(now - (13 - i) * 86400000).toISOString().slice(0, 10), requests: 100 + i * 17, tokens: 250000 + i * 21000, cost: 0.8 + i * 0.07, projects: 2 + (i % 2) })) };
  },

  messageStats() {
    return { summary: { analyzed_requests: 36, active_days: 12, avg_daily_requests: 3, total_tokens: 1260000, git_rate: 0.72, analysis_status: { pending_requests: 0 } }, by_workspace: [{ workspace_path: '/workspace/crewrouter', requests: 24 }], by_block: [{ block: 'workspace', requests: 19, occurrences: 32 }, { block: 'git', requests: 15, occurrences: 21 }], by_source: [{ request_source: 'codex', requests: 16, messages: 64, characters: 18500, tokens: 680000 }, { request_source: 'claude_code', requests: 12, messages: 48, characters: 14200, tokens: 420000 }, { request_source: 'opencode', requests: 8, messages: 32, characters: 9600, tokens: 160000 }], daily: Array.from({ length: 14 }, (_, i) => ({ date: new Date(Date.now() - (13 - i) * 86400000).toISOString().slice(0, 10), requests: 1 + i, tokens: 50000 + i * 7000 })) };
  },

  statsFilters() {
    return {
      models: DEMO_MODELS.map(m => ({ model_id: m.id, name: m.name })),
      providers: DEMO_PROVIDERS.map(p => ({ provider_id: p.id, name: p.name })),
      teams: DEMO_TEAMS.map(t => ({ id: t.id, name: t.name }))
    };
  },

  leaderboard() {
    return DEMO_LEADERBOARD;
  },

  balance() {
    const group = DEMO_GROUPS.find(g => g.id === DEMO_USER.group_id);
    const rules = DEMO_GROUP_RULES.filter(r => r.group_id === group?.id).map(r => ({
      ...r,
      current: r.rule_type === 'requests' ? Math.floor(r.rule_value * 0.35) : Math.floor(r.rule_value * 0.28)
    }));
    return {
      balance: 9999,
      refund_balance: 0,
      rate_limit_rpm: 0,
      rate_limit_tpm: 0,
      group: group ? { ...group, rules } : null
    };
  },

  currentModel() {
    // 与真实接口一致：返回模型行对象，而不是字符串
    return { currentModel: { id: 'gpt-4.1', name: 'GPT-4.1', provider_name: 'OpenAI', series_icon_url: '/icons/series/gpt.svg' } };
  },

  providerTags() {
    return DEMO_PROVIDER_TAGS;
  },

  providersQuota() {
    return {
      providers: [
        { id: 'openai', name: 'OpenAI', quota: { used: 312.7, total: 500, remaining: 187.3, unit: 'USD', planName: 'Pro 计划' }, enabled: true },
        { id: 'anthropic', name: 'Anthropic', quota: { used: 87.2, total: 200, remaining: 112.8, unit: 'USD', planName: 'Scale 计划' }, enabled: true },
        { id: 'deepseek', name: 'DeepSeek', quota: { used: 28.3, total: 100, remaining: 71.7, unit: 'USD', planName: '按量计费' }, enabled: true },
      ]
    };
  },

  keyTags() {
    return DEMO_KEY_TAGS;
  },

  settings() {
    return { ...DEMO_SIGNATURE_SETTINGS };
  },

  updateSignatureSettings({ enabled, template } = {}) {
    DEMO_SIGNATURE_SETTINGS = {
      api_signature_enabled: enabled === true,
      api_signature_template: typeof template === 'string' ? template : ''
    };
  },

  // ========== 管理后台数据 ==========
  adminUsers() {
    return [
      { ...DEMO_USER, team_name: 'Demo Team', group_name: '标准组', tags: '' },
      { id: 2, username: 'Alice Zhang', email: 'alice@example.com', email_verified: true, avatar: null, balance: 1200, refund_balance: 0, is_admin: false, tags: '', rate_limit_rpm: 0, rate_limit_tpm: 0, created_at: '2025-01-10T00:00:00Z', team_id: 2, team_name: 'Alice Team', group_id: 1, group_name: '标准组' },
      { id: 3, username: 'Bob Wang', email: 'bob@example.com', email_verified: true, avatar: null, balance: 890, refund_balance: 0, is_admin: false, tags: '', rate_limit_rpm: 0, rate_limit_tpm: 0, created_at: '2025-01-15T00:00:00Z', team_id: 3, team_name: 'Bob Team', group_id: 2, group_name: '高级组' },
      { id: 4, username: 'Carol Li', email: 'carol@example.com', email_verified: true, avatar: null, balance: 560, refund_balance: 0, is_admin: false, tags: '', rate_limit_rpm: 0, rate_limit_tpm: 0, created_at: '2025-02-01T00:00:00Z', team_id: 4, team_name: 'Carol Team', group_id: null, group_name: null },
    ];
  },

  adminProviders() {
    return DEMO_PROVIDERS;
  },

  adminModels() {
    return DEMO_MODELS;
  },

  adminTeams() {
    return DEMO_TEAMS;
  },

  adminStats() {
    // 生成与真实 /api/admin/stats 一致的结构
    const daily = [];
    const today = new Date();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split('T')[0];
      const pat = [135,142,98,110,65,55,78,148,155,130,120,105,60,50,140,160,125,115,100,70,58,145,150,138,118,108,62,52,132,128][i % 30];
      const tok = pat * (380 + Math.floor(seededRand(i * 11) * 140));
      daily.push({ date: dateStr, requests: pat, tokens: tok, cached_tokens: Math.floor(tok * 0.25), cost: parseFloat((tok * 0.0000035).toFixed(6)) });
    }
    return {
      users: 4,
      models: DEMO_MODELS.length,
      apiKeys: DEMO_API_KEYS.length,
      daily,
      byModel: [
        { model_id: 'gpt-4.1', model_name: 'GPT-4.1', requests: 3800, tokens: 1900000, cached_tokens: 380000, cost: 6.65 },
        { model_id: 'claude-sonnet-4-20250514', model_name: 'Claude Sonnet 4', requests: 2600, tokens: 1300000, cached_tokens: 260000, cost: 4.55 },
        { model_id: 'deepseek-chat', model_name: 'DeepSeek V3', requests: 3500, tokens: 1050000, cached_tokens: 350000, cost: 0.73 },
        { model_id: 'o4-mini', model_name: 'o4-mini', requests: 2200, tokens: 880000, cached_tokens: 180000, cost: 1.76 },
        { model_id: 'deepseek-reasoner', model_name: 'DeepSeek R1', requests: 1200, tokens: 720000, cached_tokens: 100000, cost: 1.98 },
        { model_id: 'gpt-4.1-mini', model_name: 'GPT-4.1 Mini', requests: 1500, tokens: 450000, cached_tokens: 120000, cost: 0.36 },
      ],
      byProvider: [
        { provider: 'OpenAI', requests: 3800, tokens: 1900000, cached_tokens: 380000, cost: 6.65 },
        { provider: 'Anthropic', requests: 2600, tokens: 1300000, cached_tokens: 260000, cost: 4.55 },
        { provider: 'DeepSeek', requests: 4700, tokens: 1770000, cached_tokens: 450000, cost: 2.71 },
      ],
      byUser: [
        { user_id: 2, user_name: 'Alice Zhang', requests: 3800, tokens: 1900000, cached_tokens: 380000, cost: 6.65, avg_latency: 420 },
        { user_id: 3, user_name: 'Bob Wang', requests: 2600, tokens: 1300000, cached_tokens: 260000, cost: 4.55, avg_latency: 510 },
        { user_id: 4, user_name: 'Carol Li', requests: 2200, tokens: 880000, cached_tokens: 180000, cost: 1.76, avg_latency: 360 },
      ],
      byTeam: [
        { team_id: 2, team_name: 'Alice Team', requests: 3800, tokens: 1900000, cached_tokens: 380000, cost: 6.65, avg_latency: 420 },
        { team_id: 3, team_name: 'Bob Team', requests: 2600, tokens: 1300000, cached_tokens: 260000, cost: 4.55, avg_latency: 510 },
        { team_id: 4, team_name: 'Carol Team', requests: 2200, tokens: 880000, cached_tokens: 180000, cost: 1.76, avg_latency: 360 },
      ],
      byGroup: [
        { group_id: 1, group_name: '标准组', requests: 3800, tokens: 1900000, cached_tokens: 380000, cost: 6.65, avg_latency: 420 },
        { group_id: 2, group_name: '高级组', requests: 2600, tokens: 1300000, cached_tokens: 260000, cost: 4.55, avg_latency: 510 },
        { group_id: null, group_name: '未分配用户组', requests: 2200, tokens: 880000, cached_tokens: 180000, cost: 1.76, avg_latency: 360 },
      ]
    };
  },

  docsContent() {
    return {
      overview: 'CrewRouter 演示接口文档：使用 /v1/chat/completions 兼容 OpenAI API。',
      examples: 'curl http://demo.local/v1/chat/completions -H "Authorization: Bearer sk-demo-prod"',
      notes: '演示模式返回固定数据，不会调用真实上游。'
    };
  },

  adminSettings() {
    return {
      'app.name': 'CrewRouter',
      'defaultBalance': 100,
      'defaultKeyExpiry': '',
      'billing_mode': 'token',
      'rate_price_per_request': 0.01,
      'proxy_pool_subscription_url': '',
      'proxy_pool_manual_proxies': [],
      'system_proxy_enabled': false,
      'system_proxy_url': '',
      'registration_enabled': true
    };
  },

  feishuLoginConfig() {
    return {
      enabled: false,
      appId: '',
      appSecret: '',
      hasAppSecret: false,
      tenantKey: '',
      redirectUri: 'https://example.com/auth/feishu/callback',
      source: 'settings',
    };
  },

  adminGroups() {
    return DEMO_GROUPS.map(g => ({
      ...g,
      member_count: g.id === 1 ? 3 : 1,
      rule_count: DEMO_GROUP_RULES.filter(r => r.group_id === g.id).length
    }));
  },

  adminGroupRules(groupId) {
    return DEMO_GROUP_RULES.filter(r => r.group_id === parseInt(groupId));
  },

  products() {
    return DEMO_PRODUCTS;
  },

  codeBalances() {
    return DEMO_CODE_BALANCES;
  },

  adminProducts() {
    return DEMO_PRODUCTS;
  },

  adminRedemptionCodes() {
    return DEMO_CODE_BALANCES.map((item, index) => ({ ...item, id: index + 1, value: item.amount, used: item.status === 'used', expires_at: null }));
  },

  latencyStats(params = {}) {
    const requestedDays = parseInt(params.days, 10) || 30;
    const days = Math.max(1, Math.min(requestedDays, 90));
    const clipped = requestedDays > 90;
    const now = Date.now();
    const daily = Array.from({ length: Math.min(days, 30) }, (_, i) => {
      const base = 420 + Math.floor(seededRand(i * 97) * 260);
      const tps = 62 + seededRand(i * 101) * 34;
      return {
        date: new Date(now - (Math.min(days, 30) - 1 - i) * 86400000).toISOString().slice(0, 10),
        requests: 60 + Math.floor(seededRand(i * 103) * 90),
        measuredRequests: 54 + Math.floor(seededRand(i * 107) * 80),
        ttft: { p50: base, p75: base + 120, p95: base + 380, p99: base + 620 },
        e2e: { p50: base + 1800, p75: base + 2600, p95: base + 5200, p99: base + 7600 },
        outputTps: { p50: tps, p75: tps + 12, p95: tps + 26, p99: tps + 38 }
      };
    });
    const providerRows = [
      { id: 'openai', name: 'OpenAI', requests: 1860, measuredRequests: 1780, ttft: { p50: 430, p75: 560, p95: 820, p99: 1080 }, e2e: { p50: 2400, p75: 3200, p95: 5600, p99: 7800 }, outputTps: { p50: 78.4, p75: 92.1, p95: 118.6, p99: 136.2 }, cacheHitRate: 0.64 },
      { id: 'anthropic', name: 'Anthropic', requests: 1240, measuredRequests: 1204, ttft: { p50: 520, p75: 680, p95: 960, p99: 1240 }, e2e: { p50: 3100, p75: 4200, p95: 6900, p99: 9200 }, outputTps: { p50: 61.2, p75: 74.8, p95: 96.4, p99: 112.8 }, cacheHitRate: 0.72 },
      { id: 'deepseek', name: 'DeepSeek', requests: 890, measuredRequests: 845, ttft: { p50: 680, p75: 860, p95: 1320, p99: 1680 }, e2e: { p50: 3800, p75: 5100, p95: 8200, p99: 10400 }, outputTps: { p50: 48.6, p75: 60.2, p95: 78.4, p99: 92.1 }, cacheHitRate: 0.58 }
    ];
    const modelRows = DEMO_MODELS.slice(0, 6).map((model, index) => {
      const provider = providerRows.find(row => row.id === model.provider) || providerRows[index % providerRows.length];
      return {
        id: model.id,
        name: model.name,
        requests: 520 - index * 48,
        measuredRequests: 498 - index * 46,
        ttft: provider.ttft,
        e2e: provider.e2e,
        outputTps: provider.outputTps,
        cacheHitRate: provider.cacheHitRate
      };
    });
    const totalRequests = 3990;
    const measuredRequests = 3829;
    return {
      window: { start: daily[0]?.date, end: daily[daily.length - 1]?.date, days, requestedDays, clipped, maxDays: 90, timezone: 'Asia/Shanghai' },
      coverage: { totalRequests, measuredRequests, rate: measuredRequests / totalRequests },
      summary: {
        requests: totalRequests,
        measuredRequests,
        coverage: measuredRequests / totalRequests,
        ttft: { p50: 470, p75: 610, p95: 920, p99: 1180 },
        e2e: { p50: 2700, p75: 3600, p95: 6100, p99: 8400 },
        tpot: { p50: 18.4, p75: 22.6, p95: 31.2, p99: 38.8 },
        outputTps: { p50: 72.6, p75: 86.4, p95: 112.8, p99: 132.1 },
        upstreamProcessing: { p50: 210, p75: 280, p95: 460, p99: 620 },
        upstreamProcessingAvg: 246,
        cacheHitRate: 0.66,
        tpsThresholds: { ge50: 0.82, ge80: 0.46, ge90: 0.31, ge100: 0.18 }
      },
      byModel: modelRows,
      byProvider: providerRows,
      daily,
      rateLimits: providerRows.map((row, index) => ({
        providerId: row.id,
        providerName: row.name,
        serviceTier: index === 0 ? 'priority' : 'default',
        observedAt: new Date(now - index * 3600000).toISOString(),
        rateLimit: {
          vendor: row.id === 'anthropic' ? 'anthropic' : 'openai',
          headers: row.id === 'anthropic'
            ? { 'anthropic-ratelimit-requests-remaining': '982', 'anthropic-ratelimit-requests-limit': '1000', 'anthropic-ratelimit-requests-reset': '6m0s', 'anthropic-ratelimit-tokens-remaining': '1884000', 'anthropic-ratelimit-tokens-limit': '2000000', 'anthropic-ratelimit-tokens-reset': '6m0s' }
            : { 'x-ratelimit-remaining-requests': '9942', 'x-ratelimit-limit-requests': '10000', 'x-ratelimit-reset-requests': '6m0s', 'x-ratelimit-remaining-tokens': '29640000', 'x-ratelimit-limit-tokens': '30000000', 'x-ratelimit-reset-tokens': '6m0s' },
          retry_after: null,
          processing_ms: 210,
          request_id: `req_demo_limit_${index}`
        }
      })),
      rateLimitNote: null,
      generatedAt: new Date().toISOString()
    };
  },

  usageLogs(page, limit) {
    // 生成 50 条模拟调用记录
    const allLogs = [];
    const now = Date.now();
    const models = [
      { id: 'gpt-4.1', name: 'GPT-4.1', provider: 'openai', provider_name: 'OpenAI', series: 'GPT' },
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', provider: 'anthropic', provider_name: 'Anthropic', series: 'Claude' },
      { id: 'deepseek-chat', name: 'DeepSeek V3', provider: 'deepseek', provider_name: 'DeepSeek', series: 'DeepSeek' },
      { id: 'deepseek-reasoner', name: 'DeepSeek R1', provider: 'deepseek', provider_name: 'DeepSeek', series: 'DeepSeek' },
      { id: 'o4-mini', name: 'o4-mini', provider: 'openai', provider_name: 'OpenAI', series: 'o' },
      { id: 'gpt-4.1-mini', name: 'GPT-4.1 Mini', provider: 'openai', provider_name: 'OpenAI', series: 'GPT' },
    ];
    const users = [
      { id: 1, username: 'Demo User' },
      { id: 2, username: 'Alice Zhang' },
      { id: 3, username: 'Bob Wang' },
    ];
    const keys = [
      { id: 1, key_prefix: 'sk-demo-prod', name: '生产环境 Key' },
      { id: 2, key_prefix: 'sk-demo-test', name: '测试环境 Key' },
    ];

    for (let i = 0; i < 50; i++) {
      const m = models[i % models.length];
      const u = users[i % users.length];
      const k = keys[i % keys.length];
      const prompt = 800 + Math.floor(seededRand(i * 53) * 2000);
      const completion = 200 + Math.floor(seededRand(i * 59) * 1500);
      const cached = Math.floor(prompt * seededRand(i * 61));
      const tokens = prompt + completion;
      const ts = new Date(now - i * 3600000 * (1 + seededRand(i * 67) * 3));
      const latency = 150 + Math.floor(seededRand(i * 71) * 400);
      const isStream = i % 7 !== 0;
      const ttft = isStream ? 120 + Math.floor(seededRand(i * 73) * 900) : null;
      const generation = isStream ? 900 + Math.floor(seededRand(i * 79) * 6400) : null;
      const tpot = generation != null && completion > 1 ? generation / (completion - 1) : null;
      const outputTps = generation != null && generation > 0 ? completion / (generation / 1000) : null;
      const e2e = latency + (generation || 0);

      allLogs.push({
        id: i + 1,
        user_id: u.id,
        model_id: m.id,
        api_key_id: k.id,
        tokens_used: tokens,
        prompt_tokens: prompt,
        completion_tokens: completion,
        cached_tokens: cached,
        provider_id: m.provider,
        request_type: 'chat_completions',
        latency_ms: 150 + Math.floor(seededRand(i * 71) * 400),
        is_stream: isStream,
        ttft_ms: ttft,
        upstream_first_byte_ms: ttft == null ? null : Math.max(40, Math.round(ttft * 0.72)),
        generation_ms: generation,
        tpot_ms: tpot == null ? null : Math.round(tpot * 1000) / 1000,
        output_tps: outputTps == null ? null : Math.round(outputTps * 1000) / 1000,
        e2e_ms: e2e,
        upstream_processing_ms: 90 + Math.floor(seededRand(i * 83) * 300),
        service_tier: i % 5 === 0 ? 'priority' : 'default',
        rate_limit: {
          vendor: m.provider === 'anthropic' ? 'anthropic' : 'openai',
          headers: m.provider === 'anthropic'
            ? {
              'anthropic-ratelimit-requests-limit': '1000',
              'anthropic-ratelimit-requests-remaining': String(1000 - (i % 40)),
              'anthropic-ratelimit-requests-reset': '2026-10-21T12:00:00Z',
              'anthropic-ratelimit-tokens-limit': '2000000',
              'anthropic-ratelimit-tokens-remaining': String(2000000 - (i % 500) * 1000),
              'anthropic-ratelimit-tokens-reset': '2026-10-21T12:00:00Z'
            }
            : {
              'x-ratelimit-limit-requests': '10000',
              'x-ratelimit-remaining-requests': String(10000 - (i % 80)),
              'x-ratelimit-reset-requests': '6m0s',
              'x-ratelimit-limit-tokens': '30000000',
              'x-ratelimit-remaining-tokens': String(30000000 - (i % 600) * 10000),
              'x-ratelimit-reset-tokens': '6m0s'
            },
          processing_ms: 90 + Math.floor(seededRand(i * 83) * 300),
          request_id: `req_demo_${i + 1}`
        },
        ip_address: '192.168.1.' + (10 + (i % 50)),
        request_source: ['codex', 'claude_code', 'opencode', 'qwen_code', 'hermes', 'openclaw', 'unknown'][i % 7],
        cost: parseFloat((tokens * 0.0000035).toFixed(6)),
        created_at: ts.toISOString(),
        username: u.username,
        key_prefix: k.key_prefix,
        key_name: k.name,
        series: m.series,
        model_name: m.name,
        provider_name: m.provider_name
      });
    }

    const total = allLogs.length;
    const p = page || 1;
    const l = limit || 50;
    const start = (p - 1) * l;
    const logs = allLogs.slice(start, start + l);

    return { logs, total, page: p, limit: l };
  },

  usageLogDetail(id) {
    const list = this.usageLogs(1, 1000);
    const base = list.logs.find(l => l.id === id);
    if (!base) return null;
    // demo 模式补全 messages / response 大字段（真实模式下由详情接口返回）
    return Object.assign({}, base, {
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: `演示请求 #${id}` }
      ],
      response: `演示响应：这是调用记录 #${id} 的 AI 回复内容。`
    });
  }
};
