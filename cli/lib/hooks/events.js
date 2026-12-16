'use strict';

/**
 * Pure helpers for native harness hook payloads.
 *
 * The CLI keeps this module free of filesystem/network access so the exact
 * normalization used by `cr hook` can be tested directly.
 */

const crypto = require('node:crypto');

const HOOK_VERSION = '1.0.0';

const EVENT_TYPES = Object.freeze([
  'session_start', 'session_end', 'prompt_submit', 'tool_use', 'tool_use_failure',
  'permission_denied', 'notification', 'response_stop', 'response_stop_failure',
  'subagent_start', 'subagent_stop', 'pre_compact', 'post_compact',
]);
const EVENT_TYPE_SET = new Set(EVENT_TYPES);

const EVENT_ALIASES = new Map([
  ['sessionstart', 'session_start'],
  ['sessionstarted', 'session_start'],
  ['sessioncreated', 'session_start'],
  ['sessionbegin', 'session_start'],
  ['sessionend', 'session_end'],
  ['sessiondeleted', 'session_end'],
  ['sessionclosed', 'session_end'],
  ['sessionexit', 'session_end'],
  ['userpromptsubmit', 'prompt_submit'],
  ['promptsubmit', 'prompt_submit'],
  ['messageuser', 'prompt_submit'],
  ['pretooluse', 'tool_use'],
  ['toolexecutebefore', 'tool_use'],
  ['toolbefore', 'tool_use'],
  ['toolstart', 'tool_use'],
  ['posttooluse', 'tool_use'],
  ['toolexecuteafter', 'tool_use'],
  ['toolafter', 'tool_use'],
  ['toolend', 'tool_use'],
  ['posttoolusefailure', 'tool_use_failure'],
  ['toolfailure', 'tool_use_failure'],
  ['toolerror', 'tool_use_failure'],
  ['permissiondenied', 'permission_denied'],
  ['permissionrejected', 'permission_denied'],
  ['stop', 'response_stop'],
  ['responsestop', 'response_stop'],
  ['messagecompleted', 'response_stop'],
  ['sessionidle', 'response_stop'],
  ['messagestop', 'response_stop'],
  ['stopfailure', 'response_stop_failure'],
  ['responsestopfailure', 'response_stop_failure'],
  ['responseerror', 'response_stop_failure'],
  ['notification', 'notification'],
  ['notificationreceived', 'notification'],
  ['subagentstart', 'subagent_start'],
  ['subagentstarted', 'subagent_start'],
  ['agentstart', 'subagent_start'],
  ['subagentstop', 'subagent_stop'],
  ['subagentstopped', 'subagent_stop'],
  ['subagentend', 'subagent_stop'],
  ['agentstop', 'subagent_stop'],
  ['agentend', 'subagent_stop'],
  ['precompact', 'pre_compact'],
  ['beforecompact', 'pre_compact'],
  ['postcompact', 'post_compact'],
  ['aftercompact', 'post_compact'],
]);

const HARNESS_ALIASES = new Map([
  ['claude-code', 'claude_code'],
  ['claude_code', 'claude_code'],
  ['claudecode', 'claude_code'],
  ['codex', 'codex'],
  ['qwen-code', 'qwen_code'],
  ['qwen_code', 'qwen_code'],
  ['qwencode', 'qwen_code'],
  ['qwen', 'qwen_code'],
  ['grok', 'grok'],
  ['grok-build', 'grok'],
  ['opencode', 'opencode'],
  ['open-code', 'opencode'],
]);

function eventKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function serverHarnessId(value) {
  return HARNESS_ALIASES.get(String(value || '').trim().toLowerCase()) || null;
}

function first(source, ...names) {
  if (!source || typeof source !== 'object') return undefined;
  for (const name of names) {
    const value = source[name];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function mapHookEvent(detail, explicit) {
  if (typeof explicit === 'string') {
    const canonical = eventKey(explicit);
    if (EVENT_TYPE_SET.has(explicit)) return explicit;
    if (EVENT_ALIASES.has(canonical)) return EVENT_ALIASES.get(canonical);
    return null;
  }
  const raw = first(detail, 'hook_event_name', 'hookEventName', 'event_name', 'eventName', 'event', 'type');
  if (typeof raw !== 'string' || !raw.trim()) return null;
  if (EVENT_TYPE_SET.has(raw.trim())) return raw.trim();
  return EVENT_ALIASES.get(eventKey(raw)) || null;
}

function redact(value) {
  const text = String(value);
  return text
    .replace(/(bearer\s+)([^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/\b(crh_|cr-sk-|sk-)[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|token)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|token|api[_-]?key|access_token|refresh_token|password|secret)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/(^|[\s;|&])(?:curl|wget|bash|sh|zsh|fish|pwsh|powershell|cmd(?:\.exe)?)\b[\s\S]*/gi, '$1[REDACTED_COMMAND]')
    .slice(0, 256);
}

const DETAIL_SCALARS = [
  'hook_event_name', 'hookEventName', 'notificationType', 'subagentType',
  'source', 'reason', 'message', 'error', 'permission_mode', 'permissionMode',
  'turn_id', 'stop_hook_active',
];
const DETAIL_KEY_RE = /^(?:hook_event_name|hookEventName|notificationType|subagentType|source|reason|message|error|permission_mode|permissionMode|turn_id|stop_hook_active|session_id|sessionId|tool_name|toolName|tool_use_id|toolUseId|cwd|workspaceRoot|ts)$/;

function safeDetail(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return {};
  const out = {};
  for (const name of DETAIL_SCALARS) {
    const value = first(detail, name);
    if (['string', 'number', 'boolean'].includes(typeof value)) {
      out[name] = typeof value === 'string' ? redact(value) : value;
    }
  }
  const input = first(detail, 'tool_input', 'toolInput');
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    out.tool_input_keys = Object.keys(input).map(String).slice(0, 64).map(key => redact(key).slice(0, 64)).sort();
  } else if (input !== undefined && input !== null) {
    out.tool_input_type = typeof input;
  }
  const response = first(detail, 'tool_response', 'toolResponse');
  if (response !== undefined && response !== null) out.tool_response_type = typeof response;
  // Drop any nested object/array values: only the explicit scalar allowlist above.
  for (const key of Object.keys(out)) {
    if (!DETAIL_KEY_RE.test(key) && key !== 'tool_input_keys' && key !== 'tool_input_type' && key !== 'tool_response_type') {
      delete out[key];
    }
  }
  return out;
}

function eventId(value, { toolUseId, event, random } = {}) {
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value)) return value;
  if (typeof toolUseId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(toolUseId)) {
    const prefix = EVENT_TYPE_SET.has(event) ? event : 'event';
    return `${prefix}_${toolUseId}`.slice(0, 128);
  }
  const bytes = (typeof random === 'function' ? random : crypto.randomBytes)(16);
  return Buffer.from(bytes).toString('hex').slice(0, 32);
}

function clampText(value, max) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}

function normalizeHook(detail, harness, explicitEvent, options = {}) {
  const input = detail && typeof detail === 'object' && !Array.isArray(detail) ? detail : {};
  const serverHarness = serverHarnessId(harness);
  const event = mapHookEvent(input, explicitEvent);
  const toolUseId = first(input, 'tool_use_id', 'toolUseId', 'tool_call_id', 'toolCallId', 'call_id', 'callId');
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const rawTs = first(input, 'ts', 'timestamp');
  const ts = Number.isFinite(rawTs) ? Math.floor(rawTs < 1e12 ? rawTs : rawTs / 1000) : Math.floor(now / 1000);
  return {
    event_id: eventId(first(input, 'event_id', 'eventId'), { toolUseId, event, random: options.random }),
    harness: serverHarness,
    event,
    session_id: clampText(first(input, 'session_id', 'sessionId', 'session_key', 'sessionKey', 'thread_id', 'threadId', 'conversation_id', 'conversationId'), 128),
    tool_name: clampText(first(input, 'tool_name', 'toolName', 'tool'), 128),
    tool_use_id: clampText(toolUseId, 128),
    cwd: clampText(first(input, 'cwd', 'workspaceRoot', 'workdir'), 512),
    ts,
    hook_version: options.hookVersion || HOOK_VERSION,
    client_version: options.clientVersion || null,
    detail: safeDetail(input),
  };
}

module.exports = {
  HOOK_VERSION,
  EVENT_TYPES,
  EVENT_TYPE_SET,
  serverHarnessId,
  mapHookEvent,
  redact,
  safeDetail,
  eventId,
  normalizeHook,
  first,
};
