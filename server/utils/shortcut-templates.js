'use strict';

// 快捷指令模板库：模型路由（6 个目录推导模板）+ 自动化 / 集成 / 运维模板，总数 30+。
// 每个模板提供分类、前置条件、预览、配置与一键实例化。

const { templatesOf, TEMPLATE_NAMES, TEMPLATE_DESCS, TEMPLATE_IDS } = require('./shortcut-route-templates');

function routeTemplateEntry(t, catalog) {
  const g = t.group || null;
  const ready = !!(g && Array.isArray(g.members) && g.members.length);
  const action = g ? {
    id: 'route',
    type: 'route',
    config: {
      routing: g.routing || 'order',
      members: (g.members || []).map(member => (typeof member === 'string'
        ? { model_id: member, enabled: true, weight: 1 }
        : { model_id: member.model_id || member.modelId, enabled: member.enabled !== false, weight: member.weight || 1 })),
      rules: g.rules || [],
      classifier: g.classifier || '',
      template: t.kind || '',
    },
  } : null;
  return {
    id: TEMPLATE_IDS[t.kind] || t.kind,
    kind: t.kind,
    category: 'model-routing',
    name: t.name || TEMPLATE_NAMES[t.kind],
    desc: t.desc || TEMPLATE_DESCS[t.kind],
    icon: 'flash-20-regular',
    ready,
    need: t.need || '',
    why: t.why || '',
    of: t.of || '',
    prerequisites: t.need ? [t.need] : [],
    preview: {
      triggers: ['virtual_model'],
      steps: action ? [{ type: 'route', label: `路由 ${action.config.members.length} 个模型（${action.config.routing}）` }] : [],
      members: g ? g.members : [],
    },
    group: g,
    config: {
      version: 1,
      variables: {},
      actions: action ? [action] : [],
      output: { source: '', format: 'auto' },
    },
    triggers: [{
      type: 'virtual_model',
      enabled: true,
      config: { name: t.name || TEMPLATE_NAMES[t.kind], description: t.desc || TEMPLATE_DESCS[t.kind] },
    }],
    catalog_size: (catalog || []).length,
  };
}

function modelOf(catalog) {
  const list = Array.isArray(catalog) ? catalog : [];
  const pick = list.find(m => m && !/embed|rerank|image|tts|whisper|audio|ocr/i.test(String(m.model || m.id)));
  return pick?.id || 'model-required';
}

function makeTemplateDef({ id, category, name, desc, icon, triggers, actions, variables, output, requiresModel, prerequisites, preview, ready = true }) {
  return (catalog) => {
    const modelReady = !requiresModel || (Array.isArray(catalog) && catalog.length > 0);
    return {
      id,
      kind: id,
      category,
      name,
      desc,
      icon: icon || 'sparkle-20-regular',
      ready: ready && modelReady,
      need: modelReady ? '' : 'model',
      why: modelReady ? '' : '需要至少一个可用模型',
      prerequisites: prerequisites || (requiresModel ? ['model'] : []),
      preview: preview || { triggers: triggers.map(t => t.type), steps: actions.map(a => ({ type: a.type, label: a.type })) },
      group: null,
      config: { version: 1, variables: variables || {}, actions, output: output || { source: '', format: 'auto' } },
      triggers,
    };
  };
}

function buildActions(catalog) {
  const model = modelOf(catalog);
  const manual = (extra = {}) => ({ type: 'manual', enabled: true, config: { note: '', input_schema: [], ...extra } });
  const schedule = (config) => ({ type: 'schedule', enabled: true, config: { timezone: 'Asia/Shanghai', jitter_seconds: 0, misfire_policy: 'skip', ...config } });
  const webhook = () => ({ type: 'webhook', enabled: true, config: { response_mode: 'sync', response_status: 200, rate_limit_per_minute: 60 } });
  const event = (name, extra = {}) => ({ type: 'event', enabled: true, config: { event: name, filters: {}, threshold: null, ...extra } });
  const chat = (command) => ({ type: 'chat_command', enabled: true, config: { command, description: '' } });
  const rssTrigger = () => ({ type: 'rss', enabled: true, config: { url: 'https://example.com/feed.xml', interval_minutes: 60, limit: 10 } });

  return [
    // ---------------- automation ----------------
    makeTemplateDef({
      id: 'daily-usage-digest', category: 'automation', name: '每日用量日报', desc: '每天固定时间汇总用量摘要并发送站内通知。',
      triggers: [schedule({ type: 'daily', time: '09:00' })],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '每日用量摘要（{{trigger.config.time}}）：{{input.scheduled_at}}' } },
        { id: 'notify', type: 'notify', config: { title: '每日用量日报', body: '{{last}}', channel: 'inapp' } },
      ],
      preview: { triggers: ['schedule'], steps: [{ type: 'format_text' }, { type: 'notify' }] },
    }),
    makeTemplateDef({
      id: 'weekly-usage-report', category: 'automation', name: '每周用量周报', desc: '每周一发送用量周报通知。',
      triggers: [schedule({ type: 'weekly', days: ['mon'], time: '09:00' })],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '本周用量周报：{{input.scheduled_at}}' } },
        { id: 'notify', type: 'notify', config: { title: '每周用量周报', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'balance-low-alert', category: 'automation', name: '余额不足提醒', desc: '余额低于阈值时发送通知。',
      triggers: [event('balance.low', { threshold: 10 })],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '余额不足：当前 {{input.value}}' } },
        { id: 'notify', type: 'notify', config: { title: '余额不足', body: '{{last}}', channel: 'all', severity: 'warning' } },
      ],
    }),
    makeTemplateDef({
      id: 'usage-threshold-alert', category: 'automation', name: '用量阈值提醒', desc: '用量达到阈值时触发提醒。',
      triggers: [event('usage.threshold', { threshold: 100000 })],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '用量已达阈值：{{input.value}}' } },
        { id: 'notify', type: 'notify', config: { title: '用量阈值提醒', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'model-failure-alert', category: 'automation', name: '模型失败告警', desc: '模型请求失败时发送告警。',
      triggers: [event('model.failure')],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '模型失败：{{input.model_id}} {{input.error}}' } },
        { id: 'notify', type: 'notify', config: { title: '模型失败告警', body: '{{last}}', channel: 'all', severity: 'error' } },
      ],
    }),
    makeTemplateDef({
      id: 'model-recovered-notify', category: 'automation', name: '模型恢复通知', desc: '模型恢复可用时发送通知。',
      triggers: [event('model.recovered')],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '模型已恢复：{{input.model_id}}' } },
        { id: 'notify', type: 'notify', config: { title: '模型恢复', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'shortcut-failed-alert', category: 'automation', name: '快捷指令失败提醒', desc: '快捷指令运行失败时发送通知。',
      triggers: [event('shortcut.failed')],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '快捷指令失败：{{input.shortcut_id}} {{input.error}}' } },
        { id: 'notify', type: 'notify', config: { title: '快捷指令失败', body: '{{last}}', channel: 'inapp', severity: 'error' } },
      ],
    }),
    makeTemplateDef({
      id: 'model-added-notify', category: 'automation', name: '新模型上架通知', desc: '模型目录新增模型时通知。',
      triggers: [event('model.added')],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '新增模型：{{input.model_id}}' } },
        { id: 'notify', type: 'notify', config: { title: '新模型上架', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'model-removed-notify', category: 'automation', name: '模型下线通知', desc: '模型从目录移除时通知。',
      triggers: [event('model.removed')],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '模型已下线：{{input.model_id}}' } },
        { id: 'notify', type: 'notify', config: { title: '模型下线', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'gateway-keyword-notify', category: 'automation', name: '网关关键词旁路通知', desc: '网关请求命中关键词时旁路异步通知，不阻塞原请求。',
      triggers: [{ type: 'gateway', enabled: true, config: { conditions: { keywords: ['紧急', '告警'] }, priority: 100, delivery: 'sidecar' } }],
      actions: [
        { id: 'notify', type: 'notify', config: { title: '网关关键词命中', body: '{{input.text}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'request-archive', category: 'automation', name: '请求内容归档', desc: '网关请求旁路写入持久状态，便于后续查询。',
      triggers: [{ type: 'gateway', enabled: true, config: { conditions: { keywords: ['记录'] }, priority: 120, delivery: 'sidecar' } }],
      actions: [
        { id: 'store', type: 'storage_set', config: { key: 'last_request', value: '{{input.text}}', ttl_ms: 0 } },
      ],
    }),
    makeTemplateDef({
      id: 'conversation-summarize', category: 'automation', name: '对话总结指令', desc: '在对话中用 /summary 触发摘要并直接返回。',
      triggers: [chat('/summary')],
      requiresModel: true,
      actions: [
        { id: 'sum', type: 'summarize', config: { model_id: model, text: '{{input.text}}', max_length: 500, style: 'concise' } },
        { id: 'resp', type: 'respond', config: { status: 200, headers: {}, body: '{{steps.sum.text}}', format: 'text' } },
      ],
    }),
    makeTemplateDef({
      id: 'conversation-translate', category: 'automation', name: '对话翻译指令', desc: '在对话中用 /translate 触发翻译并直接返回。',
      triggers: [chat('/translate')],
      requiresModel: true,
      actions: [
        { id: 'tr', type: 'translate', config: { model_id: model, text: '{{input.text}}', target_language: 'English', source_language: '', glossary: '' } },
        { id: 'resp', type: 'respond', config: { status: 200, headers: {}, body: '{{steps.tr.text}}', format: 'text' } },
      ],
    }),
    makeTemplateDef({
      id: 'prompt-enhancer', category: 'automation', name: '提示词增强指令', desc: '用 /enhance 将简短提示词扩写为更清晰的提示词。',
      triggers: [chat('/enhance')],
      requiresModel: true,
      actions: [
        { id: 'gen', type: 'generate', config: { model_id: model, prompt: '请把下面的需求改写为清晰、可执行的提示词：\n{{input.text}}', system: '', max_tokens: 1024 } },
        { id: 'resp', type: 'respond', config: { status: 200, headers: {}, body: '{{steps.gen.text}}', format: 'text' } },
      ],
    }),

    // ---------------- integration ----------------
    makeTemplateDef({
      id: 'feishu-notify', category: 'integration', name: '飞书机器人通知', desc: '通过飞书自定义机器人 Webhook 发送通知。',
      triggers: [webhook()],
      prerequisites: ['webhook_token'],
      variables: { webhook_token: '' },
      actions: [
        { id: 'http', type: 'http', config: { method: 'POST', url: 'https://open.feishu.cn/open-apis/bot/v2/hook/{{vars.webhook_token}}', headers: { 'Content-Type': 'application/json' }, body: '{"msg_type":"text","content":{"text":"{{last}}"}}', timeout_ms: 15000 } },
      ],
    }),
    makeTemplateDef({
      id: 'dingtalk-notify', category: 'integration', name: '钉钉机器人通知', desc: '通过钉钉自定义机器人 Webhook 发送通知。',
      triggers: [webhook()],
      prerequisites: ['webhook_token'],
      variables: { webhook_token: '' },
      actions: [
        { id: 'http', type: 'http', config: { method: 'POST', url: 'https://oapi.dingtalk.com/robot/send?access_token={{vars.webhook_token}}', headers: { 'Content-Type': 'application/json' }, body: '{"msgtype":"text","text":{"content":"{{last}}"}}', timeout_ms: 15000 } },
      ],
    }),
    makeTemplateDef({
      id: 'wecom-notify', category: 'integration', name: '企业微信机器人通知', desc: '通过企业微信机器人 Webhook 发送通知。',
      triggers: [webhook()],
      prerequisites: ['webhook_token'],
      variables: { webhook_token: '' },
      actions: [
        { id: 'http', type: 'http', config: { method: 'POST', url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key={{vars.webhook_token}}', headers: { 'Content-Type': 'application/json' }, body: '{"msgtype":"text","text":{"content":"{{last}}"}}', timeout_ms: 15000 } },
      ],
    }),
    makeTemplateDef({
      id: 'telegram-notify', category: 'integration', name: 'Telegram 通知', desc: '通过 Telegram Bot API 发送消息。',
      triggers: [webhook()],
      prerequisites: ['bot_token', 'chat_id'],
      variables: { bot_token: '', chat_id: '' },
      actions: [
        { id: 'http', type: 'http', config: { method: 'POST', url: 'https://api.telegram.org/bot{{vars.bot_token}}/sendMessage', headers: { 'Content-Type': 'application/json' }, body: '{"chat_id":"{{vars.chat_id}}","text":"{{last}}"}', timeout_ms: 15000 } },
      ],
    }),
    makeTemplateDef({
      id: 'discord-notify', category: 'integration', name: 'Discord 通知', desc: '通过 Discord Webhook 发送消息。',
      triggers: [webhook()],
      prerequisites: ['webhook_token'],
      variables: { webhook_token: '' },
      actions: [
        { id: 'http', type: 'http', config: { method: 'POST', url: 'https://discord.com/api/webhooks/{{vars.webhook_token}}', headers: { 'Content-Type': 'application/json' }, body: '{"content":"{{last}}"}', timeout_ms: 15000 } },
      ],
    }),
    makeTemplateDef({
      id: 'github-event-notify', category: 'integration', name: 'GitHub 事件通知', desc: '接收 GitHub Webhook 后发送站内通知。',
      triggers: [webhook()],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: 'GitHub 事件：{{input.action}} {{input.repository.full_name}}' } },
        { id: 'notify', type: 'notify', config: { title: 'GitHub 事件', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'email-send', category: 'integration', name: '发送邮件', desc: '手动输入收件人与内容后通过 SMTP 发送邮件。',
      triggers: [manual({ input_schema: [{ name: 'to', label: '收件人', type: 'string', required: true }, { name: 'text', label: '内容', type: 'textarea', required: true }] })],
      prerequisites: ['smtp'],
      actions: [
        { id: 'email', type: 'email', config: { to: '{{input.to}}', subject: '快捷指令通知', body: '{{input.text}}', html: '' } },
      ],
    }),
    makeTemplateDef({
      id: 'web-page-summary', category: 'integration', name: '网页抓取摘要', desc: '抓取公网 URL 并生成摘要后通知。',
      triggers: [manual({ input_schema: [{ name: 'url', label: '网页地址', type: 'string', required: true }] })],
      requiresModel: true,
      actions: [
        { id: 'read', type: 'read_url', config: { url: '{{input.url}}', method: 'GET', headers: {}, max_bytes: 65536, strip_html: true } },
        { id: 'sum', type: 'summarize', config: { model_id: model, text: '{{steps.read.text}}', max_length: 500, style: 'concise' } },
        { id: 'notify', type: 'notify', config: { title: '网页摘要', body: '{{steps.sum.text}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'rss-digest', category: 'integration', name: 'RSS 摘要推送', desc: '定时轮询 RSS，新条目出现时生成摘要并通知。',
      triggers: [rssTrigger()],
      requiresModel: true,
      actions: [
        { id: 'sum', type: 'summarize', config: { model_id: model, text: '{{input.items}}', max_length: 500, style: 'concise' } },
        { id: 'notify', type: 'notify', config: { title: 'RSS 更新', body: '{{steps.sum.text}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'form-collect', category: 'integration', name: '表单收集与通知', desc: '公开表单提交后保存内容并通知。',
      triggers: [{ type: 'form', enabled: true, config: { title: '内容提交', description: '', fields: [{ name: 'text', label: '内容', type: 'textarea', required: true }], success_message: '已提交' } }],
      actions: [
        { id: 'store', type: 'storage_set', config: { key: 'form_submission', value: '{{input}}', ttl_ms: 0 } },
        { id: 'notify', type: 'notify', config: { title: '收到表单提交', body: '{{input.text}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'file-watch-notify', category: 'integration', name: '文件变化通知', desc: '监听文件变化并发送通知。',
      triggers: [{ type: 'file_watch', enabled: true, config: { pattern: '*', events: ['create', 'update'], path: '' } }],
      actions: [
        { id: 'notify', type: 'notify', config: { title: '文件变化', body: '{{input.path}} {{input.event}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'rss-fetch-notify', category: 'integration', name: '定时抓取 RSS 通知', desc: '定时抓取 RSS 并推送最新条目标题。',
      triggers: [schedule({ type: 'interval', minutes: 60 })],
      actions: [
        { id: 'rss', type: 'rss', config: { url: 'https://example.com/feed.xml', limit: 10 } },
        { id: 'notify', type: 'notify', config: { title: 'RSS 更新', body: '{{steps.rss.text}}', channel: 'inapp' } },
      ],
    }),

    // ---------------- operations ----------------
    makeTemplateDef({
      id: 'quota-exhausted-alert', category: 'operations', name: '额度耗尽告警', desc: '额度耗尽时发送告警通知。',
      triggers: [event('quota.exhausted')],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '额度耗尽：{{input.provider_id}} {{input.model_id}}' } },
        { id: 'notify', type: 'notify', config: { title: '额度耗尽', body: '{{last}}', channel: 'all', severity: 'error' } },
      ],
    }),
    makeTemplateDef({
      id: 'model-health-check', category: 'operations', name: '模型健康检查', desc: '定时触发健康检查并通知结果。',
      triggers: [schedule({ type: 'interval', minutes: 60 })],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '模型健康检查：{{input.scheduled_at}}' } },
        { id: 'notify', type: 'notify', config: { title: '模型健康检查', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'run-failure-alert', category: 'operations', name: '运行失败告警', desc: '快捷指令运行失败时发送告警。',
      triggers: [event('shortcut.failed')],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '运行失败：{{input.shortcut_id}} {{input.error}}' } },
        { id: 'notify', type: 'notify', config: { title: '运行失败告警', body: '{{last}}', channel: 'all', severity: 'error' } },
      ],
    }),
    makeTemplateDef({
      id: 'daily-artifact-export', category: 'operations', name: '每日产物导出', desc: '每天生成一份文本产物供下载。',
      triggers: [schedule({ type: 'daily', time: '23:00' })],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '导出时间：{{input.scheduled_at}}' } },
        { id: 'file', type: 'artifact_write', config: { name: 'daily-report.txt', mime: 'text/plain', content: '{{last}}', encoding: 'utf8' } },
      ],
    }),
    makeTemplateDef({
      id: 'weekly-ops-report', category: 'operations', name: '每周运维报告', desc: '每周发送运维摘要通知。',
      triggers: [schedule({ type: 'weekly', days: ['mon'], time: '08:30' })],
      actions: [
        { id: 'fmt', type: 'format_text', config: { template: '运维周报：{{input.scheduled_at}}' } },
        { id: 'notify', type: 'notify', config: { title: '运维周报', body: '{{last}}', channel: 'inapp' } },
      ],
    }),
    makeTemplateDef({
      id: 'backup-shortcut-export', category: 'operations', name: '导出快捷指令快照', desc: '手动运行生成当前配置快照产物。',
      triggers: [manual({ input_schema: [{ name: 'snapshot', label: '快照内容', type: 'textarea', required: false }] })],
      actions: [
        { id: 'file', type: 'artifact_write', config: { name: 'shortcut-snapshot.json', mime: 'application/json', content: '{{input}}', encoding: 'utf8' } },
      ],
    }),
  ];
}

function allTemplates(catalog = []) {
  const route = templatesOf(catalog || []).map(t => routeTemplateEntry(t, catalog || []));
  const builders = buildActions(catalog || []);
  const extra = builders.map(build => build(catalog || []));
  return [...route, ...extra];
}

function templateById(id, catalog = []) {
  return allTemplates(catalog).find(t => t.id === id || t.kind === id) || null;
}

function instantiateTemplate(template, { name = '' } = {}) {
  const tplName = String(name || template?.name || '快捷指令').trim();
  const config = template?.config && typeof template.config === 'object'
    ? JSON.parse(JSON.stringify(template.config))
    : { version: 1, variables: {}, actions: [], output: { source: '', format: 'auto' } };
  const triggers = Array.isArray(template?.triggers) ? JSON.parse(JSON.stringify(template.triggers)) : [];
  for (const tr of triggers) {
    if (tr.type === 'virtual_model') {
      if (!tr.config) tr.config = {};
      if (!tr.config.name) tr.config.name = tplName;
    }
    if (tr.type === 'form') {
      if (!tr.config) tr.config = {};
      if (!tr.config.title) tr.config.title = tplName;
    }
  }
  return {
    name: tplName,
    description: template?.desc || '',
    icon: template?.icon || 'flash-20-regular',
    enabled: true,
    config,
    triggers,
  };
}

const TEMPLATE_CATEGORIES = Object.freeze([
  { id: 'model-routing', label: '模型路由', label_en: 'Model routing' },
  { id: 'automation', label: '自动化', label_en: 'Automation' },
  { id: 'integration', label: '集成', label_en: 'Integration' },
  { id: 'operations', label: '运维', label_en: 'Operations' },
]);

module.exports = {
  allTemplates,
  templateById,
  instantiateTemplate,
  routeTemplateEntry,
  TEMPLATE_CATEGORIES,
};
