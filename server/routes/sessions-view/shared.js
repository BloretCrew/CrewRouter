'use strict';
const INTERNAL_LLM_MAX_TOKENS = 8000;
const crypto = require('crypto');
const viewData = require('../sessions-view-data');

const { pool } = require('../../models/database');

const { requireAuth } = require('../../middleware/auth');

const Logger = require('../../logger');

const config = require('../../config-loader');

const { expandSessionMessages } = require('../../utils/usage-compress');

const { getInternalAccessToken } = require('../../utils/internal-oauth');

const { resolveSummaryApiKeyId } = require('../../utils/model-selection');

const { formatSummaryError } = require('../../utils/summary-error');

async function ensureClientEventsTable() {
  await pool.query(`CREATE TABLE IF NOT EXISTS client_events (
    id BIGSERIAL PRIMARY KEY, user_id INTEGER, harness TEXT NOT NULL, event TEXT NOT NULL,
    session_id TEXT, tool_name TEXT, cwd TEXT, ts TIMESTAMPTZ NOT NULL DEFAULT now(), payload JSONB DEFAULT '{}'::jsonb,
    logical_session_id TEXT, parent_session_id TEXT, session_id_source TEXT, session_confidence TEXT
  )`);
}


async function resolveSummaryTarget(userId, records) {
  const own = await pool.query(
    `SELECT ak.id, ak.current_model_id,
            (SELECT akm.model_id FROM api_key_models akm
              JOIN models m ON m.id = akm.model_id
             WHERE akm.api_key_id = ak.id AND akm.enabled IS DISTINCT FROM FALSE
             ORDER BY akm.sort_order ASC, akm.id ASC LIMIT 1) AS queued_model_id
       FROM api_keys ak
      WHERE ak.user_id = $1 AND ak.enabled = TRUE AND ak.name ILIKE 'crewrouter'
      ORDER BY ak.id ASC LIMIT 1`,
    [userId]
  );
  const ownKey = own.rows[0];
  if (ownKey) {
    const ownModelId = String(ownKey.queued_model_id || ownKey.current_model_id || '').trim();
    if (ownModelId) return { apiKeyId: Number(ownKey.id), modelId: ownModelId };
  }
  const apiKeyId = resolveSummaryApiKeyId(records);
  return { apiKeyId, modelId: await resolveSummaryModelId(apiKeyId) };
}

async function resolveSummaryModelId(apiKeyId) {
  if (!apiKeyId) return null;
  const queued = await pool.query(
    `SELECT akm.model_id FROM api_key_models akm
      JOIN models m ON m.id = akm.model_id
     WHERE akm.api_key_id = $1 AND akm.enabled IS DISTINCT FROM FALSE
     ORDER BY akm.sort_order ASC, akm.id ASC LIMIT 1`,
    [apiKeyId]
  );
  if (queued.rows[0]?.model_id) return String(queued.rows[0].model_id);
  const current = await pool.query('SELECT current_model_id FROM api_keys WHERE id = $1 AND enabled = TRUE LIMIT 1', [apiKeyId]);
  return current.rows[0]?.current_model_id ? String(current.rows[0].current_model_id) : null;
}

async function callInternalLLM(promptText, userId, apiKeyId = null, modelId = null) {
  // 用 OAuth access token 调用本地网关，避免读取 API Key 原文
  const accessToken = await getInternalAccessToken(userId, apiKeyId);
  const port = config.app?.port || 20003;
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`,
      'X-CrewRouter-Signature-Mode': 'header',
      'X-CrewRouter-Call-Purpose': 'session_summary',
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: promptText }],
      max_tokens: INTERNAL_LLM_MAX_TOKENS,
    }),
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(formatSummaryError(j, res.status));
  const signatureHeader = res.headers.get('x-crewrouter-signature');
  const content = j.choices?.[0]?.message?.content || '';
  if (!content && signatureHeader) return '';
  return content;
}

function readWebStream(bodyStream) {
  const reader = bodyStream.getReader();
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => reader.read(),
        return: () => { reader.releaseLock(); return Promise.resolve({ done: true, value: undefined }); },
      };
    }
  };
}

async function* streamInternalLLM(promptText, userId, apiKeyId = null, modelId = null) {
  const accessToken = await getInternalAccessToken(userId, apiKeyId);
  const port = config.app?.port || 20003;
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${accessToken}`,
      'Accept': 'text/event-stream',
      // header 模式保证正文不包含签名，流式下也不会向正文注入任何内容
      'X-CrewRouter-Signature-Mode': 'header',
      'X-CrewRouter-Call-Purpose': 'session_summary',
    },
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: promptText }],
      max_tokens: INTERNAL_LLM_MAX_TOKENS,
      stream: true,
    }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(formatSummaryError(j, res.status));
  }
  const decoder = new TextDecoder();
  let buf = '';
  let dataLines = [];
  const consumeLine = function* (raw) {
    const line = raw.replace(/\r$/, '');
    if (line === '') {
      if (!dataLines.length) return;
      const data = dataLines.join('\n').trim();
      dataLines = [];
      if (data === '[DONE]') return 'done';
      let j;
      try { j = JSON.parse(data); } catch (_) { return; }
      if (j.error) throw new Error(formatSummaryError(j, j.error?.code));
      const delta = j.choices?.[0]?.delta?.content;
      if (delta) yield delta;
      return;
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  };
  for await (const chunk of readWebStream(res.body)) {
    buf += decoder.decode(chunk, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const raw of lines) {
      for (const value of consumeLine(raw)) { if (value === 'done') return; yield value; }
    }
  }
  buf += decoder.decode();
  if (buf) {
    for (const value of consumeLine(buf)) { if (value === 'done') return; yield value; }
  }
  for (const value of consumeLine('')) { if (value === 'done') return; yield value; }
}

module.exports = { ...viewData, crypto, pool, requireAuth, Logger, config, expandSessionMessages, getInternalAccessToken, resolveSummaryApiKeyId, formatSummaryError, ensureClientEventsTable, resolveSummaryTarget, resolveSummaryModelId, callInternalLLM, readWebStream, streamInternalLLM };
