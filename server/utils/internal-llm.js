'use strict';

// 服务端内部模型调用：使用当前用户自己的 API Key 签发内部 OAuth 令牌，
// 经本地网关调用指定模型，确保模型授权、积分与用量统计沿用用户自身权限。

const config = require('../config-loader');
const { pool } = require('../models/database');
const { getInternalAccessToken } = require('./internal-oauth');
const { loadUserCatalog } = require('./shortcut-route-engine');

function messageText(message) {
  const raw = message?.content;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    }).join('');
  }
  return '';
}

async function resolveUserApiKey(db, userId) {
  const r = await (db || pool).query(
    `SELECT id, current_model_id
       FROM api_keys
      WHERE user_id = $1 AND enabled = TRUE
      ORDER BY (name ILIKE 'crewrouter') DESC, id ASC
      LIMIT 1`,
    [userId]
  );
  return r.rows[0] || null;
}

async function resolveDefaultModel(db, userId) {
  const key = await resolveUserApiKey(db, userId);
  if (key?.current_model_id) {
    const catalog = await loadUserCatalog(db || pool, userId);
    if (catalog.catalog.some(m => m.id === key.current_model_id)) return key.current_model_id;
  }
  const { catalog } = await loadUserCatalog(db || pool, userId);
  const pick = catalog.find(m => !/embed|rerank|image|tts|whisper|audio|ocr/i.test(String(m.model || m.id)));
  return pick?.id || '';
}

async function assertModelAvailable(db, userId, modelId) {
  const { catalog } = await loadUserCatalog(db || pool, userId);
  const hit = catalog.find(m => m.id === modelId);
  if (!hit) throw new Error(`模型不可用或无权使用: ${modelId}`);
  return hit;
}

/**
 * 调用用户自己的模型。返回 { content, usage, model, raw }。
 */
async function callInternalLLM({
  db = pool,
  userId,
  apiKeyId = null,
  modelId,
  prompt = '',
  system = '',
  messages = null,
  maxTokens = 1024,
  temperature = null,
  tools = null,
  toolChoice = undefined,
  responseFormat = undefined,
  purpose = 'shortcut',
  timeoutMs = 60000,
  signal = null,
}) {
  const targetModel = String(modelId || '').trim() || await resolveDefaultModel(db, userId);
  if (!targetModel) throw new Error('没有可用模型，请先在模型库中启用模型');
  await assertModelAvailable(db, userId, targetModel);
  if (targetModel.startsWith('virtual/') || targetModel.startsWith('group/')) {
    throw new Error('生成动作只能调用真实模型');
  }
  const key = apiKeyId ? { id: apiKeyId } : await resolveUserApiKey(db, userId);
  if (!key?.id) throw new Error('未找到可用的 API Key，请先在控制台创建并启用 API Key');
  const accessToken = await getInternalAccessToken(userId, key.id);
  const port = Number(config.app?.port) || 20003;
  const msgList = Array.isArray(messages) && messages.length
    ? messages
    : [
        ...(system ? [{ role: 'system', content: String(system) }] : []),
        { role: 'user', content: String(prompt || '') },
      ];
  const body = {
    model: targetModel,
    messages: msgList,
    max_tokens: Math.max(1, Math.min(8192, Number(maxTokens) || 1024)),
    stream: false,
  };
  if (Number.isFinite(Number(temperature)) && temperature !== null) body.temperature = Number(temperature);
  if (Array.isArray(tools) && tools.length) body.tools = tools.slice(0, 64);
  if (toolChoice !== undefined && toolChoice !== null && toolChoice !== '') body.tool_choice = toolChoice;
  if (responseFormat && typeof responseFormat === 'object') body.response_format = responseFormat;

  const timeout = AbortSignal.timeout(Math.max(1000, Math.min(120000, Number(timeoutMs) || 60000)));
  const combinedSignal = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${accessToken}`,
        'X-CrewRouter-Signature-Mode': 'header',
        'X-CrewRouter-Call-Purpose': String(purpose || 'shortcut').slice(0, 64),
      },
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error('模型调用超时');
    throw new Error(`模型调用失败: ${error.message}`);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || data?.message || `模型调用失败（${response.status}）`;
    throw new Error(String(message).slice(0, 300));
  }
  const message = data?.choices?.[0]?.message || {};
  const content = (messageText(message) || String(message.reasoning_content || '')).trim();
  return {
    content,
    usage: data?.usage || null,
    model: targetModel,
    raw: data,
  };
}

module.exports = {
  callInternalLLM,
  resolveUserApiKey,
  resolveDefaultModel,
  assertModelAvailable,
  messageText,
};
