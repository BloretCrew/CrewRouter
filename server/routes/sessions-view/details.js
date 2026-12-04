'use strict';
const express = require('express');
const { readUsagePage, readClientEventPage } = require('./detail-queries');
const router = express.Router();
const {
  pool, requireAuth, Logger, ensureClientEventsTable, clientEventToTimeline, pageParams,
  buildDetailNextCursor, buildDetailRecords, DETAIL_PAGE_SIZE,
} = require('./shared');

router.get('/sessions/:sessionKey/messages', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const sessionKey = String(req.params.sessionKey || '').slice(0, 200).trim();
  if (!sessionKey) return res.status(400).json({ error: '缺少 sessionKey' });
  const { page, pageSize, offset } = pageParams(req.query, DETAIL_PAGE_SIZE);
  const cursorId = String(req.query.beforeId || '').trim();
  const cursor = /^[1-9][0-9]{0,18}$/.test(cursorId) && BigInt(cursorId) <= 9223372036854775807n
    ? { id: cursorId } : null;

  try {
    const usagePage = await readUsagePage(pool, { userId, sessionKey, cursor, pageSize, offset });
    if (!usagePage.total) return res.json({ sessionKey, page, pageSize, total: 0, records: [] });
    const { rows: rawDetailRows } = usagePage;

    const records = buildDetailRecords(rawDetailRows);
    // 客户端 hook 事件与 usage 记录使用同一 logical_session_id 汇合，不能只在独立看板展示。
    // 相邻页共享同一个时间边界，边界事件归较新页。
    await ensureClientEventsTable();
    const clientPage = await readClientEventPage(pool, {
      userId, sessionKey,
      lowerTime: usagePage.lowerTime ?? null,
      upperTime: usagePage.upperTime ?? null,
      includeEvents: rawDetailRows.length > 0,
    });
    for (const row of clientPage.rows) {
      records.push({
        id: `client-${row.id}`,
        ts: row.ts,
        model: null,
        tokens: 0,
        cachedTokens: 0,
        latencyMs: null,
        harness: row.harness || 'unknown',
        eventsCount: 1,
        userFingerprint: null,
        events: [clientEventToTimeline(row)],
        eventsTruncated: false,
      });
    }
    records.sort((a, b) => new Date(a.ts) - new Date(b.ts) || String(a.id).localeCompare(String(b.id)));
    const nextCursor = buildDetailNextCursor(usagePage.hasMore, rawDetailRows[0]);

    res.json({ sessionKey, page, pageSize, total: usagePage.total + clientPage.total, records, nextCursor });
  } catch (error) {
    Logger.error('[会话详情] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
