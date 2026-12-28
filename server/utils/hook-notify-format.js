'use strict';

/**
 * Harness hook notification copy.
 *
 * Hook payloads carry internal identifiers (grok, tool_use, run_terminal_command)
 * that are meaningless in a push notification. All user-facing text is composed
 * here so the router and the digest scheduler share one vocabulary.
 */

const CATEGORY = Object.freeze({
  COMPLETED: 'completed',
  ATTENTION: 'attention',
  ERROR: 'error',
  ACTIVITY: 'activity',
});

const HARNESS_LABELS = Object.freeze({
  claude_code: 'Claude Code',
  codex: 'Codex',
  qwen_code: 'Qwen Code',
  grok: 'Grok',
  opencode: 'OpenCode',
  hermes: 'Hermes',
  openclaw: 'OpenClaw',
  deepseek_harness: 'DeepSeek Harness',
  blora_agent: 'Blora Agent',
});

const EVENT_LABELS = Object.freeze({
  session_start: '会话开始',
  session_end: '会话结束',
  prompt_submit: '用户提问',
  tool_use: '工具调用',
  tool_use_failure: '工具失败',
  permission_denied: '权限被拒绝',
  notification: '客户端通知',
  response_stop: '任务完成',
  response_stop_failure: '任务异常',
  subagent_start: '子任务开始',
  subagent_stop: '子任务结束',
  pre_compact: '即将压缩上下文',
  post_compact: '上下文压缩完成',
});

const TOOL_LABELS = Object.freeze({
  bash: '终端命令',
  shell: '终端命令',
  run_terminal_command: '终端命令',
  terminal: '终端命令',
  command: '终端命令',
  read: '读取文件',
  read_file: '读取文件',
  readfile: '读取文件',
  write: '写入文件',
  write_file: '写入文件',
  writefile: '写入文件',
  edit: '编辑文件',
  edit_file: '编辑文件',
  editfile: '编辑文件',
  multiedit: '批量编辑',
  grep: '搜索内容',
  rg: '搜索内容',
  glob: '查找文件',
  ls: '列出目录',
  list_directory: '列出目录',
  webfetch: '抓取网页',
  webfetch_tool: '抓取网页',
  websearch: '联网搜索',
  web_search: '联网搜索',
  task: '创建子任务',
  todowrite: '更新任务清单',
  todoread: '读取任务清单',
  notebookedit: '编辑笔记本',
  notebook_read: '读取笔记本',
});

const MESSAGE_LABELS = Object.freeze([
  [/waiting for your next prompt/i, '等待你的下一步指示'],
  [/waiting for (your )?input/i, '等待你的输入'],
  [/user question requested/i, '需要你回答问题'],
  [/permission (is )?required/i, '需要你确认权限'],
  [/\bpermission prompt\b/i, '需要你确认权限'],
  [/service unavailable/i, '服务不可用'],
  [/too many requests/i, '请求过多'],
  [/bad request/i, '请求无效'],
  [/unauthorized/i, '认证失败'],
  [/forbidden/i, '访问被拒绝'],
  [/not found/i, '资源不存在'],
  [/insufficient tool messages following tool_calls message/i, '工具调用后缺少工具结果'],
  [/rate limit(ed)?/i, '请求频率受限'],
  [/timeout|timed out/i, '请求超时'],
  [/overloaded/i, '服务过载'],
]);

const NOTIFICATION_TYPE_LABELS = Object.freeze({
  elicitation_dialog: '需要你回答问题',
  permission_prompt: '需要你确认权限',
  permission_request: '需要你确认权限',
  idle_prompt: '等待你的下一步指示',
  agent_error: '任务出错',
  recap_paused: '任务已暂停',
});

function harnessLabel(value) {
  const key = String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return HARNESS_LABELS[key] || String(value || 'Harness');
}

function eventLabel(event) {
  return EVENT_LABELS[event] || '事件';
}

function toolLabel(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  const key = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return TOOL_LABELS[key] || TOOL_LABELS[key.replace(/_tool$/, '')] || raw;
}

const STATUS_LABELS = new Map([
  [400, '请求无效'],
  [401, '认证失败'],
  [403, '访问被拒绝'],
  [404, '资源不存在'],
  [408, '请求超时'],
  [429, '请求过多'],
  [500, '服务内部错误'],
  [502, '上游网关错误'],
  [503, '服务不可用'],
  [504, '上游超时'],
]);

/** Translate common harness messages; unknown text stays but gets a Chinese label. */
function messageLabel(message) {
  const text = String(message || '').trim();
  if (!text) return '';
  // Status codes are more reliable than free text: "Service Unavailable" may
  // accompany 429, so map the code before scanning the message.
  const status = errorTypeFromMessage(text);
  if (status && STATUS_LABELS.has(status)) {
    return status === 429 ? '接口错误（请求过多）' : `接口错误（${STATUS_LABELS.get(status)}）`;
  }
  for (const [pattern, label] of MESSAGE_LABELS) {
    if (pattern.test(text)) return label;
  }
  return `详情：${text.length > 160 ? `${text.slice(0, 160)}…` : text}`;
}

function notificationTypeLabel(type) {
  return NOTIFICATION_TYPE_LABELS[String(type || '').trim().toLowerCase()] || '';
}

function errorTypeFromMessage(message) {
  const text = String(message || '').trim();
  const match = text.match(/status\s+(\d{3})/i) || text.match(/http\s*(\d{3})/i);
  return match ? Number(match[1]) : null;
}

/** Classify one canonical hook event for both single-send and digest paths. */
function classifyHookEvent({ event, detail } = {}) {
  const recapStatus = String(detail?.recapStatus || '').trim().toLowerCase();
  if (recapStatus === 'completed') return CATEGORY.COMPLETED;
  if (recapStatus === 'paused') return CATEGORY.ATTENTION;
  if (recapStatus === 'impossible') return CATEGORY.ERROR;
  const type = String(detail?.notificationType || '').trim().toLowerCase();
  const message = String(detail?.message || detail?.error || '');
  if (event === 'response_stop') return CATEGORY.COMPLETED;
  if (event === 'permission_denied') return CATEGORY.ATTENTION;
  if (event === 'tool_use_failure' || event === 'response_stop_failure') return CATEGORY.ERROR;
  if (event === 'notification') {
    if (type === 'idle_prompt') return CATEGORY.ACTIVITY;
    if (type === 'elicitation_dialog' || type === 'permission_prompt' || type === 'permission_request') return CATEGORY.ATTENTION;
    if (type.includes('error') || /\b(error|failed|failure)\b/i.test(message)) return CATEGORY.ERROR;
    return CATEGORY.ACTIVITY;
  }
  return CATEGORY.ACTIVITY;
}

function shortSession(sessionId) {
  const value = String(sessionId || '').trim();
  return value ? `${value.slice(0, 18)}${value.length > 18 ? '…' : ''}` : '';
}

const TITLE_MAX = 40;
const INJECTED_TITLE_BLOCKS = [
  /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi,
  /<system-reminder\b[^>]*>[\s\S]*$/gi,
  /<user_info\b[^>]*>[\s\S]*?<\/user_info>/gi,
  /<rules\b[^>]*>[\s\S]*?<\/rules>/gi,
  /<environment_context\b[^>]*>[\s\S]*?<\/environment_context>/gi,
  /<git_status\b[^>]*>[\s\S]*?<\/git_status>/gi,
  /<task-notification\b[^>]*>[\s\S]*?<\/task-notification>/gi,
  /[ \t]*#[ \t]*AGENTS\.md instructions\b[\s\S]*?<\/INSTRUCTIONS>/gi,
  /[ \t]*#[ \t]*AGENTS\.md instructions\b[^\n]*/gi,
  /<INSTRUCTIONS\b[^>]*>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<codex_internal_context\b[^>]*>[\s\S]*?<\/codex_internal_context>/gi,
  /<codex_internal_context\b[^>]*>[\s\S]*$/gi,
];

/** Collapse whitespace, strip markup and clamp a title to a notification-friendly line. */
function clampTitle(value, max = TITLE_MAX) {
  const text = String(value || '')
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?>/g, ' ')
    .replace(/[*`>#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Pull the "目标" line from a cached session summary (several historical formats). */
function sessionTitleFromSummary(summary) {
  const text = String(summary || '');
  if (!text.trim()) return '';
  const match = text.match(/^[ \t>*#-]*目标[ \t>*#]*[：:]?[ \t]*\n+([^\n#]+)/m)
    || text.match(/目标[ \t>*#]*[：:][ \t]*([^\n#]+)/);
  return match ? clampTitle(match[1]) : '';
}

/** Extract the first explicit user query from a prompt payload, ignoring injected context. */
function sessionTitleFromPrompt(text) {
  let raw = String(text || '');
  if (!raw.trim()) return '';
  for (const pattern of INJECTED_TITLE_BLOCKS) raw = raw.replace(pattern, ' ');
  const query = raw.match(/<user_query\b[^>]*>([\s\S]*?)<\/user_query>/i);
  if (query && query[1].trim()) raw = query[1];
  return clampTitle(raw);
}

function sessionLine(event) {
  const title = String(event.sessionTitle || '').trim();
  if (title) return `会话「${title}」`;
  const session = shortSession(event.sessionId);
  return session ? `会话 ${session}` : '';
}

/**
 * Human-readable copy for one hook event.
 * Titles stay short; bodies use Chinese labels only, never raw field names.
 */
function formatHookEvent(event = {}) {
  const harness = harnessLabel(event.harness);
  const category = classifyHookEvent(event);
  const type = String(event.detail?.notificationType || '').trim().toLowerCase();
  const message = String(event.detail?.message || event.detail?.error || '').trim();
  const session = sessionLine(event);
  const tool = toolLabel(event.toolName);

  if (category === CATEGORY.COMPLETED) {
    const summary = String(event.detail?.summary || '').trim();
    const title = `CrewRouter · ${harness} · 任务完成`;
    const base = session ? `${session}${event.sessionTitle ? '' : ' '}已完成。` : '任务已完成。';
    return { title, body: summary ? `${base}\n${summary}` : base, category };
  }
  if (category === CATEGORY.ATTENTION) {
    const reason = notificationTypeLabel(type) || (event.event === 'permission_denied' ? '权限被拒绝' : '') || '需要你处理';
    const title = `CrewRouter · ${harness} · 需要你处理`;
    const lines = [reason];
    const summary = String(event.detail?.summary || '').trim();
    if (summary) lines.push(summary);
    if (message && !summary && !MESSAGE_LABELS.some(([pattern]) => pattern.test(message))) lines.push(messageLabel(message));
    if (session) lines.push(session);
    return { title, body: lines.join('\n'), category };
  }
  if (category === CATEGORY.ERROR) {
    const status = errorTypeFromMessage(message);
    const title = event.detail?.recapStatus === 'impossible'
      ? `CrewRouter · ${harness} · 任务无法完成`
      : `CrewRouter · ${harness} · 任务出错`;
    const summary = String(event.detail?.summary || '').trim();
    const detail = summary || (status
      ? `接口错误（${STATUS_LABELS.get(status) || '请求失败'}，HTTP ${status}）`
      : (message ? messageLabel(message) : eventLabel(event.event)));
    const lines = [detail];
    if (session) lines.push(session);
    return { title, body: lines.join('\n'), category };
  }

  const label = event.event === 'tool_use' && tool ? tool : eventLabel(event.event);
  const title = `CrewRouter · ${harness} · ${label}`;
  const lines = [label];
  if (session) lines.push(session);
  if (event.cwd) lines.push(`目录：…${String(event.cwd).slice(-48)}`);
  return { title, body: lines.join('\n'), category };
}

function plural(count, unit) {
  return `${count} 个${unit}`;
}

const ACTIONABLE = new Set([CATEGORY.COMPLETED, CATEGORY.ATTENTION, CATEGORY.ERROR]);

function summaryLine(counts = {}) {
  const parts = [];
  if (counts[CATEGORY.COMPLETED]) parts.push(plural(counts[CATEGORY.COMPLETED], '任务完成'));
  if (counts[CATEGORY.ATTENTION]) parts.push(`${counts[CATEGORY.ATTENTION]} 个问题待回复`);
  if (counts[CATEGORY.ERROR]) parts.push(plural(counts[CATEGORY.ERROR], '错误'));
  if (counts[CATEGORY.ACTIVITY]) parts.push(`${counts[CATEGORY.ACTIVITY]} 次工具调用`);
  return parts.join('，');
}

function digestDetailText(sample = {}) {
  const category = classifyHookEvent(sample);
  const session = sessionLine(sample);
  const summary = String(sample.detail?.summary || '').trim();
  if (category === CATEGORY.COMPLETED) {
    return session ? `${session}${sample.sessionTitle ? '' : ' '}已完成` : '';
  }
  if (category === CATEGORY.ATTENTION) {
    const type = String(sample.detail?.notificationType || '').trim().toLowerCase();
    const reason = notificationTypeLabel(type) || (sample.event === 'permission_denied' ? '权限被拒绝' : '') || '需要你处理';
    const extra = summary ? `（${clampTitle(summary, 60)}）` : '';
    const text = `${reason}${extra}`;
    return session ? `${session}：${text}` : text;
  }
  if (category === CATEGORY.ERROR) {
    let detail = summary ? clampTitle(summary, 60) : '';
    if (!detail) {
      const message = String(sample.detail?.message || sample.detail?.error || '').trim();
      const status = errorTypeFromMessage(message);
      if (status) detail = `HTTP ${status} ${STATUS_LABELS.get(status) || '请求失败'}`;
      else if (message) detail = messageLabel(message);
      else detail = eventLabel(sample.event);
    }
    return session ? `${session}：${detail}` : detail;
  }
  return '';
}

function collectDigestDetails(rows = []) {
  const merged = new Map();
  for (const row of rows) {
    if (!ACTIONABLE.has(row.category)) continue;
    let samples = Array.isArray(row.samples) ? row.samples.filter(Boolean) : [];
    if (!samples.length && row.last_event && typeof row.last_event === 'object') samples = [row.last_event];
    // Older digest rows only carried last_event; use the total count when only
    // one sample exists so the detail still reflects repeated events.
    const singleWeight = samples.length === 1 ? Math.max(1, Number(row.count) || 1) : 1;
    for (const raw of samples) {
      const sample = raw && typeof raw === 'object' ? { ...raw, harness: raw.harness || row.harness } : null;
      if (!sample) continue;
      const sampleCategory = classifyHookEvent(sample);
      if (!ACTIONABLE.has(sampleCategory)) continue;
      const text = digestDetailText(sample);
      if (!text) continue;
      const key = `${row.harness}|${sampleCategory}|${text}`;
      const existing = merged.get(key);
      if (existing) { existing.count += singleWeight; continue; }
      merged.set(key, {
        harness: row.harness,
        harnessLabel: harnessLabel(row.harness),
        category: sampleCategory,
        label: eventLabel(sample.event),
        sessionTitle: sample.sessionTitle || null,
        text,
        count: singleWeight,
      });
    }
  }
  const rank = { [CATEGORY.ATTENTION]: 0, [CATEGORY.ERROR]: 1, [CATEGORY.COMPLETED]: 2 };
  return [...merged.values()].sort((a, b) => (rank[a.category] - rank[b.category]) || (b.count - a.count));
}

function digestWindow(rows = []) {
  let startedAt = null;
  let endedAt = null;
  for (const row of rows) {
    const first = row.first_event_at ? new Date(row.first_event_at) : null;
    const last = row.last_event_at ? new Date(row.last_event_at) : null;
    if (first && !Number.isNaN(first.getTime()) && (!startedAt || first < startedAt)) startedAt = first;
    if (last && !Number.isNaN(last.getTime()) && (!endedAt || last > endedAt)) endedAt = last;
  }
  return {
    windowStart: startedAt ? startedAt.toISOString() : null,
    windowEnd: endedAt ? endedAt.toISOString() : null,
  };
}

function digestTotals(rows = []) {
  let totalEvents = 0;
  let toolCalls = 0;
  for (const row of rows) {
    const count = Number(row.count) || 0;
    totalEvents += count;
    if (row.category === CATEGORY.ACTIVITY) toolCalls += count;
  }
  return { totalEvents, toolCalls };
}

/**
 * Merge rows from hook_notify_digest into one notification.
 * rows: [{ harness, category, count, samples?, last_event?, first_event_at?, last_event_at? }]
 * Returns null when only activity rows remain.
 */
function formatDigest(rows = []) {
  const byHarness = new Map();
  for (const row of rows) {
    const category = row.category;
    if (!Object.values(CATEGORY).includes(category)) continue;
    if (!byHarness.has(row.harness)) {
      byHarness.set(row.harness, { completed: 0, attention: 0, error: 0, activity: 0 });
    }
    byHarness.get(row.harness)[category] += Number(row.count) || 0;
  }
  const hasActionable = (counts) => counts[CATEGORY.COMPLETED] || counts[CATEGORY.ATTENTION] || counts[CATEGORY.ERROR];
  const harnesses = [...byHarness.entries()].filter(([, counts]) => hasActionable(counts));
  if (!harnesses.length) return null;

  const totalCounts = { completed: 0, attention: 0, error: 0, activity: 0 };
  for (const [, counts] of harnesses) {
    for (const key of Object.keys(totalCounts)) totalCounts[key] += Number(counts[key]) || 0;
  }
  const details = collectDigestDetails(rows);
  const { totalEvents, toolCalls } = digestTotals(rows);
  const extraMeta = { ...digestWindow(rows), totalEvents, toolCalls };
  const detailLines = details.slice(0, 4).map(detail =>
    `· ${harnesses.length > 1 ? `${harnessLabel(detail.harness)} · ` : ''}${detail.text}${detail.count > 1 ? ` × ${detail.count}` : ''}`
  );

  if (harnesses.length === 1) {
    const [key, counts] = harnesses[0];
    const label = harnessLabel(key);
    const body = [`${summaryLine(counts)}。`, ...detailLines].join('\n');
    return {
      title: `CrewRouter · ${label} 摘要`,
      body,
      metadata: {
        digest: true,
        harnesses: [key],
        counts,
        countsByHarness: { [key]: counts },
        details: details.slice(0, 8),
        ...extraMeta,
      },
    };
  }

  const lines = harnesses.map(([key, counts]) => `${harnessLabel(key)}：${summaryLine(counts)}`);
  const body = [`${lines.join('\n')}。`, ...detailLines].join('\n');
  return {
    title: 'CrewRouter 任务摘要',
    body,
    metadata: {
      digest: true,
      harnesses: harnesses.map(([key]) => key),
      counts: totalCounts,
      countsByHarness: Object.fromEntries(harnesses),
      details: details.slice(0, 8),
      ...extraMeta,
    },
  };
}

module.exports = {
  CATEGORY,
  HARNESS_LABELS,
  EVENT_LABELS,
  TOOL_LABELS,
  harnessLabel,
  eventLabel,
  toolLabel,
  messageLabel,
  notificationTypeLabel,
  classifyHookEvent,
  formatHookEvent,
  formatDigest,
  summaryLine,
  clampTitle,
  sessionTitleFromSummary,
  sessionTitleFromPrompt,
};
