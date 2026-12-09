'use strict';

/**
 * Resolve a human-readable title for a harness session.
 *
 * Notifications used to print only the raw session id, which tells the user
 * nothing. A session has two usable title sources:
 *  1. the cached summary's "## 目标" line (generated on demand),
 *  2. the first explicit <user_query> of the session.
 * Both fall back to null so callers can keep the short id.
 */

const { sessionKeyFor } = require('./session-identity');
const { sessionKeySql } = require('./usage-session-sql');
const { sessionTitleFromSummary, sessionTitleFromPrompt } = require('./hook-notify-format');

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 500;
const SUMMARY_FETCH_LIMIT = 6;

const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.title;
}

function cacheSet(key, title) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { title: title || '', at: Date.now() });
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      return part.text || part.content || part.input_text || '';
    }).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') return content.text || content.content || '';
  return '';
}

/** Pick the first explicit user query; prompts wrapped in injected context still work. */
function firstUserTitle(messages) {
  if (!Array.isArray(messages)) return '';
  let fallback = '';
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    const text = contentText(message.content);
    if (!text.trim()) continue;
    if (/<user_query\b/i.test(text)) {
      const title = sessionTitleFromPrompt(text);
      if (title) return title;
    }
    if (!fallback) fallback = sessionTitleFromPrompt(text);
  }
  return fallback;
}

async function readSummaryTitle(db, userId, sessionKey) {
  const result = await db.query(
    'SELECT summary FROM session_summaries WHERE user_id = $1 AND session_key = $2',
    [userId, sessionKey]
  );
  return sessionTitleFromSummary(result.rows?.[0]?.summary);
}

async function readPromptTitle(db, userId, sessionKey) {
  // Match the expression of idx_usage_records_session_order so the lookup stays
  // sub-millisecond instead of scanning the whole usage table.
  const keySql = sessionKeySql('u');
  const result = await db.query(
    `SELECT u.messages FROM usage_records u
      WHERE u.user_id = $1
        AND md5(${keySql}) = md5($2::text) AND ${keySql} = $2
        AND u.messages IS NOT NULL
      ORDER BY (u.created_at IS NULL), COALESCE(u.created_at, '-infinity'), u.id
      LIMIT $3`,
    [userId, sessionKey, SUMMARY_FETCH_LIMIT]
  );
  for (const row of result.rows || []) {
    const title = firstUserTitle(row.messages);
    if (title) return title;
  }
  return '';
}

async function resolveSessionTitle(db, { userId, harness, sessionId } = {}) {
  if (!db || !userId || !sessionId) return '';
  const sessionKey = sessionKeyFor(sessionId, harness);
  if (!sessionKey) return '';
  const cacheKey = `${userId}|${sessionKey}`;
  const cached = cacheGet(cacheKey);
  if (cached !== null) return cached;

  let title = '';
  try {
    title = await readSummaryTitle(db, userId, sessionKey);
    if (!title) title = await readPromptTitle(db, userId, sessionKey);
  } catch {
    // Title lookup is best-effort; the notification still delivers with the short id.
    return '';
  }
  cacheSet(cacheKey, title);
  return title;
}

function clearSessionTitleCache() {
  cache.clear();
}

module.exports = { resolveSessionTitle, clearSessionTitleCache, firstUserTitle };
