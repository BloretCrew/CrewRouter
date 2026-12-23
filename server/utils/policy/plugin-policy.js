'use strict';

// 插件策略扩展：policy:preCheck / policy:ruleProvider / policy:action。
// 插件只接收脱敏后的信号摘要（不含 prompt 正文、密钥、凭证），可提前拒绝或贡献额外决策。
// 无订阅者时全部零开销旁路。

const Logger = require('../../logger');

function signalSummary(signals = {}) {
  return {
    identity: {
      harness: signals.identity?.harness || 'unknown',
      protocol: signals.identity?.protocol || null,
      path: signals.identity?.path || '',
      stream: signals.identity?.stream === true,
    },
    request: {
      model: signals.request?.model || null,
      modelCandidates: Array.isArray(signals.request?.modelCandidates) ? signals.request.modelCandidates.slice(0, 50) : [],
      messageCount: signals.request?.messageCount ?? 0,
      bodyBytes: signals.request?.bodyBytes ?? 0,
      hasTools: signals.request?.hasTools === true,
      tools: Array.isArray(signals.request?.tools) ? signals.request.tools.slice(0, 50) : [],
      mcpServers: Array.isArray(signals.request?.mcpServers) ? signals.request.mcpServers.slice(0, 50) : [],
      imageCount: signals.request?.imageCount ?? 0,
      hasAttachments: signals.request?.hasAttachments === true,
    },
    semantics: {
      type: signals.semantics?.type || null,
      confidence: signals.semantics?.confidence ?? null,
    },
    session: {
      sessionId: signals.session?.sessionId || null,
      parentSessionId: signals.session?.parentSessionId || null,
      subagentId: signals.session?.subagentId || null,
      project: signals.session?.project || null,
      compaction: signals.session?.compaction === true,
    },
    actor: {
      userId: signals.actor?.userId ?? null,
      username: signals.actor?.username || null,
      teamId: signals.actor?.teamId ?? null,
      keyId: signals.actor?.keyId ?? null,
      keyName: signals.actor?.keyName || '',
      isAdmin: signals.actor?.isAdmin === true,
      tags: Array.isArray(signals.actor?.tags) ? signals.actor.tags.slice(0, 50) : [],
      balance: signals.actor?.balance ?? null,
      policyBypass: signals.actor?.policyBypass === true,
    },
    network: {
      ip: signals.network?.ip || null,
      origin: signals.network?.origin || null,
    },
  };
}

async function applyPolicyPreCheck(req, signals) {
  let hooks;
  try { hooks = require('../../plugins/hooks'); } catch (_) { return null; }
  if (!hooks || typeof hooks.hasSubscribers !== 'function' || !hooks.hasSubscribers('policy:preCheck')) return null;
  try {
    const out = await hooks.apply('policy:preCheck', {
      blocked: false,
      reason: '',
      status: 403,
      action: 'block',
      code: 'policy_plugin_blocked',
      options: {},
      extraSignals: {},
    }, {
      requestType: signals.identity?.protocol || 'openai',
      path: signals.identity?.path || '',
      model: signals.request?.model || null,
    });
    if (!out || typeof out !== 'object') return null;
    if (out.extraSignals && typeof out.extraSignals === 'object' && !Array.isArray(out.extraSignals)) {
      if (!signals.pluginSignals || typeof signals.pluginSignals !== 'object') signals.pluginSignals = {};
      for (const [key, value] of Object.entries(out.extraSignals)) {
        if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(key)) continue;
        if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
          signals.pluginSignals[key] = typeof value === 'string' ? value.slice(0, 256) : value;
        }
      }
    }
    if (out.blocked !== true) return null;
    return {
      policy: { id: 0, name: 'plugin:preCheck', scope_type: 'global', scope_id: null, version: 0, category: 'plugin' },
      action: String(out.action || 'block'),
      severity: 85,
      options: out.options && typeof out.options === 'object' && !Array.isArray(out.options) ? out.options : {},
      reasons: ['plugin_pre_check'],
      statusCode: Number.isInteger(out.status) && out.status >= 400 && out.status <= 599 ? out.status : 403,
      code: String(out.code || 'policy_plugin_blocked').slice(0, 64),
      message: String(out.reason || '请求被插件策略拦截').slice(0, 500),
    };
  } catch (error) {
    Logger.warn(`[策略] policy:preCheck 钩子异常: ${error.message}`);
    return null;
  }
}

async function applyPolicyRuleProviders(req, signals) {
  let hooks;
  try { hooks = require('../../plugins/hooks'); } catch (_) { return []; }
  if (!hooks || typeof hooks.hasSubscribers !== 'function' || !hooks.hasSubscribers('policy:ruleProvider')) return [];
  try {
    const out = await hooks.apply('policy:ruleProvider', { rules: [] }, {
      requestType: signals.identity?.protocol || 'openai',
      path: signals.identity?.path || '',
      model: signals.request?.model || null,
    });
    const rules = Array.isArray(out?.rules) ? out.rules.slice(0, 20) : [];
    const decisions = [];
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      const action = String(rule.action || 'block');
      if (!['block', 'custom', 'warn', 'notify', 'shadow', 'throttle', 'downgrade', 'queue', 'step_up', 'approval'].includes(action)) continue;
      const statusCode = Number.isInteger(rule.statusCode) && rule.statusCode >= 400 && rule.statusCode <= 599 ? rule.statusCode : undefined;
      decisions.push({
        policy: { id: 0, name: String(rule.name || 'plugin:ruleProvider').slice(0, 100), scope_type: 'global', scope_id: null, version: 0, category: 'plugin' },
        action,
        severity: Number(rule.severity) || 80,
        options: rule.options && typeof rule.options === 'object' && !Array.isArray(rule.options) ? rule.options : {},
        reasons: ['plugin_rule_provider'],
        statusCode: statusCode || (action === 'queue' ? 429 : 403),
        code: String(rule.code || 'policy_plugin_blocked').slice(0, 64),
        message: String(rule.message || '请求被插件策略规则拦截').slice(0, 500),
      });
    }
    return decisions;
  } catch (error) {
    Logger.warn(`[策略] policy:ruleProvider 钩子异常: ${error.message}`);
    return [];
  }
}

function extractRequestText(body) {
  const parts = [];
  let total = 0;
  const MAX = 50000;
  const visit = (value, depth = 0) => {
    if (total >= MAX || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const remaining = MAX - total;
      const piece = value.slice(0, remaining);
      if (piece) { parts.push(piece); total += piece.length; }
      return;
    }
    if (depth > 6) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const key of ['messages', 'input', 'contents', 'system', 'instructions', 'prompt', 'text', 'content', 'parts']) {
        if (Object.prototype.hasOwnProperty.call(value, key)) visit(value[key], depth + 1);
      }
    }
  };
  visit(body);
  return parts.join('\n');
}

async function applyPolicyContentCheck(req, meta = {}) {
  let hooks;
  try { hooks = require('../../plugins/hooks'); } catch (_) { return null; }
  if (!hooks || typeof hooks.hasSubscribers !== 'function' || !hooks.hasSubscribers('policy:contentCheck')) return null;
  const text = extractRequestText(req?.body);
  if (!text) return null;
  try {
    const out = await hooks.apply('policy:contentCheck', {
      blocked: false,
      status: 400,
      action: 'block',
      code: 'policy_content_blocked',
      reason: '',
      text,
    }, {
      requestType: meta.requestType || 'gateway',
      model: meta.model || req?.body?.model || null,
      userId: req?.apiUser?.userId ?? null,
      teamId: req?.apiUser?.teamId ?? null,
    });
    if (!out || typeof out !== 'object' || out.blocked !== true) return null;
    const status = Number.isInteger(out.status) && out.status >= 400 && out.status <= 599 ? out.status : 400;
    return {
      blocked: true,
      status,
      message: String(out.reason || '请求内容被插件策略拦截').slice(0, 500),
      code: String(out.code || 'policy_content_blocked').slice(0, 64),
    };
  } catch (error) {
    Logger.warn(`[策略] policy:contentCheck 钩子异常: ${error.message}`);
    return null;
  }
}

module.exports = { signalSummary, applyPolicyPreCheck, applyPolicyRuleProviders, applyPolicyContentCheck, extractRequestText };
