'use strict';

// 路由组条件规则：在请求里可观察到的特征（压缩请求、带图片、推理强度、来源客户端、
// 时间窗口、token 长度、意图）决定首选成员。规则按顺序取第一条完整匹配。
// 与 magpie 的 Rule 对应最小子集，不含 pause/where/folders。

const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const WEEKDAYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
const DAY_ORDER = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);

function normalizeDays(days) {
  if (!Array.isArray(days)) return [];
  return days.map(d => String(d || '').trim().toLowerCase().slice(0, 3)).filter(d => WEEKDAYS.includes(d));
}

/** 校验并规范化一条规则；返回 { rule } 或 { error }。members 为组内合法成员 id 列表。 */
function normalizeRule(raw, members) {
  if (!raw || typeof raw !== 'object') return { error: '规则格式无效' };
  const memberSet = new Set(members || []);
  const uses = [];
  const pushUse = (id) => {
    const v = String(id || '').trim();
    if (!v) return;
    if (!memberSet.has(v)) throw new Error(`规则指向的成员不在组里: ${v}`);
    if (!uses.includes(v)) uses.push(v);
  };
  try {
    if (raw.use !== undefined && raw.use !== null && raw.use !== '') pushUse(raw.use);
    if (Array.isArray(raw.more)) for (const m of raw.more) pushUse(m);
  } catch (error) {
    return { error: error.message };
  }
  if (uses.length === 0) return { error: '规则需要指定目标成员（use）' };

  const rule = { use: uses[0] };
  if (uses.length > 1) rule.more = uses.slice(1);

  if (raw.useEffort !== undefined && raw.useEffort !== null && raw.useEffort !== '') {
    const e = String(raw.useEffort).trim().toLowerCase();
    if (!EFFORTS.includes(e)) return { error: `useEffort 必须是 ${EFFORTS.join('/')} 之一` };
    rule.useEffort = e;
  }
  if (raw.compact === true) rule.compact = true;
  if (raw.images === true) rule.images = true;
  if (raw.effort !== undefined && raw.effort !== null && raw.effort !== '') {
    const e = String(raw.effort).trim().toLowerCase();
    if (e !== 'on' && !EFFORTS.includes(e)) return { error: `effort 必须是 on 或 ${EFFORTS.join('/')} 之一` };
    rule.effort = e;
  }
  if (raw.tokens !== undefined && raw.tokens !== null && raw.tokens !== '') {
    const n = Number(raw.tokens);
    if (!Number.isFinite(n) || n < 0) return { error: 'tokens 阈值必须是非负数字' };
    if (n > 0) rule.tokens = Math.floor(n);
  }
  if (Array.isArray(raw.agents)) {
    const agents = raw.agents.map(a => String(a || '').trim()).filter(Boolean);
    if (agents.length) rule.agents = [...new Set(agents)];
  }
  if (raw.intent !== undefined && raw.intent !== null && raw.intent !== '') {
    const intent = String(raw.intent).trim();
    if (!intent) return { error: 'intent 不能为空' };
    rule.intent = intent;
  }
  if (raw.time && typeof raw.time === 'object') {
    const tw = normalizeTimeWindow(raw.time);
    if (tw.error) return { error: tw.error };
    rule.time = tw.window;
  }
  // 至少一个条件
  const hasCond = rule.compact || rule.images || rule.effort || rule.tokens
    || (rule.agents && rule.agents.length) || rule.intent || rule.time;
  if (!hasCond) return { error: '规则至少需要一个匹配条件（compact/images/effort/tokens/agents/intent/time）' };
  return { rule };
}

function normalizeTimeWindow(raw) {
  const from = String(raw.from || '').trim();
  const to = String(raw.to || '').trim();
  const timeRe = /^([01]?\d|2[0-3]):([0-5]\d)$/;
  if (!timeRe.test(from) || !timeRe.test(to)) return { error: '时间窗口需要 HH:MM 格式的 from 和 to' };
  const window = { from: padTime(from), to: padTime(to) };
  if (Array.isArray(raw.days)) {
    const days = normalizeDays(raw.days);
    if (days.length) window.days = DAY_ORDER.filter(d => days.includes(d));
  }
  if (raw.zone) {
    const zone = String(raw.zone).trim();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
    } catch (_) {
      return { error: `无法识别时区: ${zone}` };
    }
    window.zone = zone;
  }
  return { window };
}

function padTime(v) {
  const [h, m] = v.split(':');
  return `${String(Number(h)).padStart(2, '0')}:${m}`;
}

function minutesOf(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

// 在指定时区（或本地时间）取得日期对应的星期和分钟
function zonedParts(at, zone) {
  const date = at instanceof Date ? at : new Date(at);
  if (!zone) {
    return { day: WEEKDAYS[date.getDay()], minutes: date.getHours() * 60 + date.getMinutes() };
  }
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
  const day = String(parts.weekday || '').toLowerCase().slice(0, 3);
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return { day, minutes: hour * 60 + Number(parts.minute) };
}

/** 时间窗口是否包含 at。跨午夜窗口属于它开始的那一天。 */
function timeWindowHolds(window, at) {
  if (!window || !window.from || !window.to) return false;
  const { day, minutes } = zonedParts(at, window.zone);
  const from = minutesOf(window.from);
  const to = minutesOf(window.to);
  const days = Array.isArray(window.days) && window.days.length ? window.days : null;
  if (from === to) {
    // 全天；days 只限制当天
    return !days || days.includes(day);
  }
  if (from < to) {
    return minutes >= from && minutes < to && (!days || days.includes(day));
  }
  // 跨午夜：from..24:00 属于当天，00:00..to 属于第二天（看前一天是否在 days）
  if (minutes >= from) return !days || days.includes(day);
  if (minutes < to) {
    if (!days) return true;
    const prev = DAY_ORDER[(DAY_ORDER.indexOf(day) + 6) % 7];
    return days.includes(prev);
  }
  return false;
}

function effortRank(effort) {
  const idx = EFFORTS.indexOf(effort);
  return idx;
}

function effortHolds(ruleEffort, asked) {
  if (!asked) return false;
  if (ruleEffort === 'on') return true;
  const want = effortRank(ruleEffort);
  const have = effortRank(asked);
  if (want < 0) return false;
  if (have < 0) return false;
  return have >= want;
}

/** 一条规则在当前请求上下文下是否完整匹配。 */
function ruleMatches(rule, ctx) {
  if (!rule || typeof rule !== 'object') return false;
  let any = false;
  if (rule.compact) {
    any = true;
    if (!ctx.compact) return false;
  }
  if (rule.images) {
    any = true;
    if (!ctx.images) return false;
  }
  if (rule.effort) {
    any = true;
    if (!effortHolds(rule.effort, ctx.effort)) return false;
  }
  if (rule.tokens) {
    any = true;
    if (!(Number(ctx.tokens) >= rule.tokens)) return false;
  }
  if (rule.agents && rule.agents.length) {
    any = true;
    if (!ctx.agent || !rule.agents.includes(ctx.agent)) return false;
  }
  if (rule.intent) {
    any = true;
    if (!ctx.intent || ctx.intent !== rule.intent) return false;
  }
  if (rule.time) {
    any = true;
    if (!timeWindowHolds(rule.time, ctx.at || new Date())) return false;
  }
  if (rule.uses && rule.uses.length) {
    // 仅用于校验规则名
  }
  return any;
}

/** 第一条完整匹配的规则（含编号、use/more/useEffort）。无匹配返回 null。 */
function matchRule(rules, ctx) {
  if (!Array.isArray(rules)) return null;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (ruleMatches(r, ctx)) {
      const uses = [];
      if (r.use) uses.push(r.use);
      if (Array.isArray(r.more)) for (const m of r.more) if (m && !uses.includes(m)) uses.push(m);
      return { n: i + 1, use: uses[0] || '', uses, useEffort: r.useEffort || '', rule: r };
    }
  }
  return null;
}

/** 组内规则涉及的所有 intent 文案（去重，按出现顺序）。 */
function intentsOf(rules) {
  const out = [];
  if (!Array.isArray(rules)) return out;
  for (const r of rules) {
    if (r && typeof r.intent === 'string' && r.intent && !out.includes(r.intent)) out.push(r.intent);
  }
  return out;
}

module.exports = {
  EFFORTS,
  WEEKDAYS,
  normalizeRule,
  normalizeTimeWindow,
  timeWindowHolds,
  zonedParts,
  ruleMatches,
  matchRule,
  intentsOf,
};
