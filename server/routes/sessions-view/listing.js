'use strict';
const express = require('express');
const { withReadSnapshot } = require('../../utils/postgres-read-snapshot');
const { createSessionDecoder } = require('../../utils/usage-compress-codec');
const { readSessionListing } = require('./listing-queries');
const router = express.Router();
const { pool, requireAuth, Logger, ensureClientEventsTable, daysParam, pageParams, truncStr, pressureLevel, pressureInfo, cleanDisplayText, readMessagePreview, extractCwd, DEFAULT_PAGE_SIZE } = require('./shared');
const { firstUserTitle } = require('../../utils/session-title');
const { sessionTitleFromSummary } = require('../../utils/hook-notify-format');

router.get('/sessions', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const days = daysParam(req.query.days);
  const source = String(req.query.source || '').trim();
  const { page, pageSize, offset } = pageParams(req.query, DEFAULT_PAGE_SIZE);

  try {
    await ensureClientEventsTable();
    const { total, rows, previewRows } = await withReadSnapshot(pool, db =>
      readSessionListing(db, { userId, days, offset, pageSize, source }));

    const details = new Map();
    for (const row of previewRows) {
      let toolCallCount = Number(row.tool_call_count || 0);
      let lastToolName = row.last_tool_name || null;
      let cwd = null;
      let title = '';
      let lastMessagePreview = cleanDisplayText(row.response_preview || '');
      let rawMessages = row.raw_messages;
      if (row.compression_chain) {
        const decode = createSessionDecoder();
        for (const entry of row.compression_chain) decode(entry, false);
        rawMessages = decode({ ...row, messages: rawMessages }, false).messages;
      }
      if (rawMessages) {
        const preview = readMessagePreview(rawMessages, { countTools: !row.tool_call_count, findLastTool: !lastToolName });
        if (!row.tool_call_count) {
          toolCallCount = preview.toolCallCount;
        }
        lastToolName ||= preview.lastToolName;
        cwd = extractCwd(rawMessages);
        lastMessagePreview = preview.lastText ?? lastMessagePreview;
        title = firstUserTitle(rawMessages);
      }
      title ||= sessionTitleFromSummary(row.summary || '');
      details.set(row.id, { toolCallCount, lastToolName, cwd, title, lastMessagePreview: truncStr(lastMessagePreview, 500) });
    }

    let modelWindows = {};
    const modelIds = [...new Set(rows.map(row => row.last_model_id).filter(Boolean))];
    if (modelIds.length) {
      try {
        const result = await pool.query(
          `SELECT id, context_window FROM models WHERE id = ANY($1::text[]) AND context_window IS NOT NULL AND context_window > 0`,
          [modelIds]
        );
        modelWindows = Object.fromEntries(result.rows.map(row => [row.id, Number(row.context_window)]));
      } catch (_) { modelWindows = {}; }
    }
    const items = rows.map(row => {
      const meta = details.get(row.last_record_id) || {};
      const models = Array.isArray(row.models) ? row.models.slice(0, 10) : [];
      const contextWindow = row.last_model_id && modelWindows[row.last_model_id] ? modelWindows[row.last_model_id] : null;
      return {
        sessionKey: row.session_key,
        harness: row.harness || 'unknown',
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        requestCount: Number(row.request_count || 0),
        totalTokens: Number(row.total_tokens || 0),
        totalCachedTokens: Number(row.total_cached_tokens || 0),
        models,
        toolCallCount: Number(meta.toolCallCount || 0),
        lastToolName: meta.lastToolName || null,
        cwd: meta.cwd || null,
        title: meta.title || null,
        summary: row.summary || null,
        lastMessagePreview: meta.lastMessagePreview || null,
        ...(() => {
          const info = pressureInfo(Number(row.last_prompt_tokens || 0), contextWindow);
          return {
            pressureLevel: info.level,
            pressurePercent: info.percent,
            pressureWindow: info.window,
            pressureWindowKnown: info.windowKnown,
          };
        })(),
        contextWindow,
        summaryCreatedAt: row.summary_created_at || null,
        summaryStale: Boolean(row.summary && row.summary_record_count != null && Number(row.session_record_count || 0) > Number(row.summary_record_count)),
        summaryThroughRecordId: row.summary_through_record_id == null ? null : Number(row.summary_through_record_id),
        summaryRecordCount: row.summary_record_count == null ? null : Number(row.summary_record_count),
      };
    });

    res.json({ days, page, pageSize, total, items });
  } catch (error) {
    Logger.error('[会话列表] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});



const EXPORT_MAX_RECORDS = 5000;

function markdownFromSession(sessionKey, records) {
  const lines = [`# 会话导出：${sessionKey}`, '', `> 导出时间：${new Date().toISOString()}`, ''];
  for (const record of records) {
    lines.push(`## ${record.ts ? new Date(record.ts).toISOString() : '未知时间'} · ${record.model || '未知模型'}`, '');
    for (const evt of record.events || []) {
      if (evt.type === 'text' || evt.role === 'user' || evt.role === 'assistant') {
        const who = evt.role === 'user' ? '用户' : evt.role === 'assistant' ? '助手' : '文本';
        lines.push(`### ${who}`, '', String(evt.text || ''), '');
      } else if (evt.type === 'tool_call') {
        lines.push(`- 工具调用：${evt.name || 'unknown'} ${(evt.argsPreview || '').slice(0, 200)}`);
      } else if (evt.type === 'tool_result') {
        lines.push(`- 工具结果：${evt.name || ''} ${String(evt.resultPreview || '').slice(0, 200)}`);
      } else if (evt.type === 'thinking') {
        lines.push(`- 思考：${String(evt.preview || '').slice(0, 200)}`);
      }
    }
    if (record.response) lines.push('', `**回复**：${String(record.response).slice(0, 4000)}`);
    lines.push('');
  }
  return lines.join('\n');
}

async function resolveSessionRecordsForExport(db, userId, sessionKey) {
  const { sessionKeyFilter, sessionVisibleFilterSql } = require('../../utils/usage-session-sql');
  const rows = await db.query(
    `SELECT u.id, u.created_at, u.model_id, u.tokens_used, u.cost, u.messages, u.response, u.storage_mode, u.delta_seq, u.delta_base
     FROM usage_records u
     WHERE u.user_id = $1 AND ${sessionKeyFilter('u')} AND ${sessionVisibleFilterSql('u')} AND u.created_at >= NOW() - INTERVAL '90 days'
     ORDER BY u.created_at ASC, u.id ASC LIMIT $3`,
    [userId, sessionKey, EXPORT_MAX_RECORDS]
  );
  return rows.rows;
}

router.get('/sessions/:sessionKey/export', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const sessionKey = String(req.params.sessionKey || '').slice(0, 200).trim();
    if (!sessionKey) return res.status(400).json({ error: '缺少 sessionKey' });
    const format = req.query.format === 'json' ? 'json' : (req.query.format === 'md' || req.query.format === 'markdown' ? 'markdown' : 'json');
    const includeTools = req.query.include_tools !== '0' && req.query.include_tools !== 'false';
    const rawRows = await resolveSessionRecordsForExport(pool, userId, sessionKey);
    if (!rawRows.length) {
      const meta = await pool.query('SELECT display_name, starred, archived FROM user_session_metadata WHERE user_id = $1 AND session_key = $2', [userId, sessionKey]).catch(() => ({ rows: [] }));
      return res.status(404).json({ error: '会话不存在或无可导出内容', metadata: meta.rows[0] || null });
    }
    const { buildDetailRecords, pressureInfo } = require('../sessions-view-data');
    const { decodeSessionMessages } = require('../../utils/usage-compress-codec');
    const decoded = Array.from(decodeSessionMessages(rawRows, 0), ({ record, messages }) => ({ ...record, messages }));
    let records = buildDetailRecords(decoded);
    records = records.map(record => ({
      id: record.id,
      ts: record.ts,
      model: record.model,
      tokens: record.tokens,
      cachedTokens: record.cachedTokens,
      cost: record.cost,
      events: (record.events || []).filter(evt => includeTools || !['tool_call', 'tool_result'].includes(evt.type)),
    }));
    const meta = (await pool.query(
      'SELECT display_name, starred, archived, updated_at FROM user_session_metadata WHERE user_id = $1 AND session_key = $2', [userId, sessionKey]
    ).catch(() => ({ rows: [] }))).rows[0] || null;
    if (format === 'markdown') {
      const md = markdownFromSession(sessionKey, records);
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="session-${encodeURIComponent(sessionKey.slice(0, 32))}.md"`);
      return res.send(md);
    }
    res.json({ sessionKey, exportedAt: new Date().toISOString(), metadata: meta, records });
  } catch (error) {
    Logger.error('[会话导出] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/sessions/:sessionKey/metadata', requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT display_name, starred, archived, updated_at FROM user_session_metadata WHERE user_id = $1 AND session_key = $2',
      [req.authUser.id, req.params.sessionKey]
    );
    res.json({ sessionKey: req.params.sessionKey, ...(r.rows[0] || { display_name: null, starred: false, archived: false, updated_at: null }) });
  } catch (error) {
    Logger.error('[会话元数据] 读取失败:', error);
    res.status(500).json({ error: '读取失败' });
  }
});

router.put('/sessions/:sessionKey/metadata', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const displayName = body.displayName === undefined ? null : String(body.displayName || '').trim().slice(0, 200) || null;
    const starred = body.starred === true;
    const archived = body.archived === true;
    const { ACTIONS, logAction } = require('../../utils/audit-log');
    const result = await pool.query(
      `INSERT INTO user_session_metadata(user_id, session_key, display_name, starred, archived, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (user_id, session_key) DO UPDATE SET display_name = EXCLUDED.display_name, starred = EXCLUDED.starred, archived = EXCLUDED.archived, updated_at = NOW()
       RETURNING display_name, starred, archived, updated_at`,
      [req.authUser.id, req.params.sessionKey, displayName, starred, archived]
    );
    logAction({
      userId: req.authUser.id, username: req.authUser.username || '用户', isAdmin: false,
      action: ACTIONS.USER_CONVERSATION || 'session.metadata.update', resourceType: 'session', resourceId: req.params.sessionKey,
      description: '更新会话元数据', details: { starred, archived, display_name: displayName },
    }).catch(() => {});
    res.json({ sessionKey: req.params.sessionKey, ...result.rows[0] });
  } catch (error) {
    Logger.error('[会话元数据] 保存失败:', error);
    res.status(500).json({ error: '保存失败' });
  }
});

module.exports = router;
