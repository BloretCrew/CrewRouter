'use strict';
const express = require('express');
const { withReadSnapshot } = require('../../utils/postgres-read-snapshot');
const { createSessionDecoder } = require('../../utils/usage-compress-codec');
const { readSessionListing } = require('./listing-queries');
const router = express.Router();
const { pool, requireAuth, Logger, ensureClientEventsTable, daysParam, pageParams, truncStr, pressureLevel, cleanDisplayText, readMessagePreview, extractCwd, DEFAULT_PAGE_SIZE } = require('./shared');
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

    const items = rows.map(row => {
      const meta = details.get(row.last_record_id) || {};
      const models = Array.isArray(row.models) ? row.models.slice(0, 10) : [];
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
        pressureLevel: pressureLevel(Number(row.last_prompt_tokens || 0)),
        summaryCreatedAt: row.summary_created_at || null,
      };
    });

    res.json({ days, page, pageSize, total, items });
  } catch (error) {
    Logger.error('[会话列表] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
