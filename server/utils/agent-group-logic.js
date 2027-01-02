'use strict';

// 群聊触发解析与提示词构造的纯函数集合（不依赖数据库/网络，便于单测）。

// 第一期的云端 Blora Agent：每期都可以被 @blora 唤起。第二期会在此之上加入连接器 Agent。
const CLOUD_AGENT = Object.freeze({
  id: null,
  kind: 'cloud',
  mentionKey: 'blora',
  displayName: 'Blora',
  isDefault: true
});

const MENTION_PATTERN = /(^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_][\p{L}\p{N}_.-]{0,59})/gu;

function normalizeMentionKey(value) {
  return String(value ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
    .replace(/\s+/g, '');
}

function agentMentionKey(agent) {
  return normalizeMentionKey(agent?.mentionKey ?? agent?.mention_key ?? agent?.key ?? agent?.display_name ?? agent?.displayName);
}

/**
 * 按出现顺序返回消息中 @ 到的 Agent（同一 Agent 只返回一次）。
 * @param {string} text
 * @param {Array<object>} agents
 */
function parseMentions(text, agents = []) {
  const content = String(text || '');
  const byKey = new Map();
  for (const agent of agents || []) {
    const key = agentMentionKey(agent);
    if (key && !byKey.has(key)) byKey.set(key, agent);
  }
  if (!byKey.size) return [];
  const matched = [];
  const seen = new Set();
  MENTION_PATTERN.lastIndex = 0;
  let match;
  while ((match = MENTION_PATTERN.exec(content))) {
    const key = normalizeMentionKey(match[2]);
    if (byKey.has(key) && !seen.has(key)) {
      seen.add(key);
      matched.push(byKey.get(key));
    }
  }
  return matched;
}

/**
 * 解析某条群消息应当由哪个 Agent 回复。返回 null 表示不触发回复。
 * - triggerMode='always'：由默认 Agent（isDefault / is_default，否则第一个）回复。
 * - triggerMode='mention'：仅当消息中 @ 到某个 Agent 时由第一个被 @ 的 Agent 回复。
 */
function resolveGroupTrigger({ triggerMode, text, agents = [] }) {
  const list = Array.isArray(agents) && agents.length ? agents : [CLOUD_AGENT];
  if (triggerMode === 'always') {
    const preferred = list.find(agent => agent.isDefault === true || agent.is_default === true) || list[0];
    return preferred || null;
  }
  const matched = parseMentions(text, list);
  return matched[0] || null;
}

function displayNameForUser(member) {
  const name = member?.name ?? member?.display_name ?? member?.username ?? '';
  const trimmed = String(name || '').trim();
  return trimmed || `用户${member?.id ? `#${member.id}` : ''}`;
}

function buildGroupSystemPrompt({ group, members = [] }) {
  const names = members.map(m => displayNameForUser(m)).filter(Boolean);
  const lines = [
    `你正在名为「${String(group?.name || '群聊').slice(0, 100)}」的多人群聊中，以 Blora Agent 的身份参与对话。`,
    '多位群成员会轮流发消息；每条用户消息都以「【发送者昵称】」开头标明发送者。',
    '请只针对最后一条消息的内容进行回复，直接面向群成员作答，使用与群内消息相同的语言。'
  ];
  if (names.length) lines.push(`群成员：${names.join('、')}。`);
  lines.push('消息中出现 @Blora 表示成员在叫你。');
  const extra = String(group?.system_prompt || '').trim();
  if (extra) lines.push('', extra);
  return lines.join('\n');
}

/**
 * 把群消息记录转换为模型 API 的 messages 数组：
 * - 只保留完整的助手消息与有内容的用户消息；用户消息带入发送者标注；
 * - 合并相邻同角色消息，保证 user/assistant 交替（兼容 Anthropic）；
 * - 按 maxChars 字符预算保留最近的上下文，且至少保留最后一条消息。
 * - 第一条 message 为 system 提示词。
 */
function buildGroupModelMessages({ group, messages = [], members = [], maxChars = 32000 }) {
  const nameById = new Map();
  for (const member of members || []) {
    if (member?.id != null) nameById.set(Number(member.id), displayNameForUser(member));
  }

  const entries = [];
  for (const message of messages || []) {
    if (!message) continue;
    const status = message.status || 'complete';
    const content = String(message.content || '').trim();
    if (!content) continue;
    if (message.sender_type === 'assistant') {
      if (status !== 'complete') continue;
      entries.push({ role: 'assistant', content });
    } else if (message.sender_type === 'user') {
      const name = nameById.get(Number(message.sender_user_id)) || '成员';
      entries.push({ role: 'user', content: `【${name}】${content}` });
    }
  }

  const merged = [];
  for (const entry of entries) {
    const last = merged[merged.length - 1];
    if (last && last.role === entry.role) last.content += `\n\n${entry.content}`;
    else merged.push({ role: entry.role, content: entry.content });
  }

  let total = 0;
  const kept = [];
  for (let index = merged.length - 1; index >= 0; index -= 1) {
    const item = merged[index];
    if (kept.length && total + item.content.length > maxChars) break;
    kept.unshift({ role: item.role, content: item.content });
    total += item.content.length;
  }
  if (kept.length === 1 && kept[0].content.length > maxChars) {
    kept[0] = { role: kept[0].role, content: kept[0].content.slice(-maxChars) };
  }
  // 模型 API（尤其 Anthropic）要求首条非 system 消息为 user。
  while (kept.length && kept[0].role !== 'user') kept.shift();

  const system = buildGroupSystemPrompt({ group, members });
  return [{ role: 'system', content: system }, ...kept];
}

module.exports = {
  CLOUD_AGENT,
  normalizeMentionKey,
  parseMentions,
  resolveGroupTrigger,
  displayNameForUser,
  buildGroupSystemPrompt,
  buildGroupModelMessages
};
