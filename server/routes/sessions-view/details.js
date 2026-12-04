'use strict';
const express = require('express');
const { readUsagePage, readClientEventPage } = require('./detail-queries');
const { sortTimeline } = require('./timeline-order');
const { withReadSnapshot } = require('../../utils/postgres-read-snapshot');
const { decodeSessionMessages } = require('../../utils/usage-compress-codec');
const router = express.Router();
const {
  pool, requireAuth, Logger, ensureClientEventsTable, clientEventToTimeline, pageParams,
  buildDetailNextCursor, buildDetailRecords, DETAIL_PAGE_SIZE,
} = require('./shared');

function* decodeDetailRows(rows, startIndex) {
  for (const { record, messages } of decodeSessionMessages(rows, startIndex)) {
    yield { ...record, messages };
  }
}

router.get('/sessions/:sessionKey/messages', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  const sessionKey = String(req.params.sessionKey || '').slice(0, 200).trim();
  if (!sessionKey) return res.status(400).json({ error: '缺少 sessionKey' });
  const { page, pageSize, offset } = pageParams(req.query, DETAIL_PAGE_SIZE);
  const cursorMatch = /^(client-)?([1-9][0-9]{0,18})$/.exec(String(req.query.beforeId || '').trim());
  const cursorId = cursorMatch && BigInt(cursorMatch[2]) <= 9223372036854775807n ? cursorMatch[2] : null;
  const clientCursor = cursorId && Boolean(cursorMatch[1]);
  const cursor = cursorId && !clientCursor ? { id: cursorId } : null;

  try {
    await ensureClientEventsTable();
    // 客户端 hook 事件与 usage 记录使用同一 logical_session_id 汇合，不能只在独立看板展示。
    // 相邻页共享同一个时间边界，边界事件归较新页。
    const { usagePage, eventsOnly, clientPage } = await withReadSnapshot(pool, async db => {
      const usagePage = clientCursor ? { total: 0, rows: [] }
        : await readUsagePage(db, { userId, sessionKey, cursor, pageSize, offset });
      const eventsOnly = !usagePage.total && !cursor;
      const clientPage = await readClientEventPage(db, {
        userId, sessionKey,
        lowerTime: usagePage.lowerTime ?? null,
        upperTime: usagePage.upperTime ?? null,
        includeEvents: usagePage.rows.length > 0,
        pagination: eventsOnly ? { cursorId, offset: clientCursor ? 0 : offset, pageSize } : null,
      });
      return { usagePage, eventsOnly, clientPage };
    });
    const { rows: rawRows, pageStart = 0 } = usagePage;
    const records = buildDetailRecords(usagePage.hasDelta ? decodeDetailRows(rawRows, pageStart) : rawRows);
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
    if (!eventsOnly) sortTimeline(records, rawRows.slice(pageStart), clientPage.rows);
    const nextCursor = eventsOnly ? buildDetailNextCursor(clientPage.hasMore, {
      created_at: records[0]?.ts, id: records[0]?.id,
    }) : buildDetailNextCursor(usagePage.hasMore, rawRows[pageStart]);

    res.json({ sessionKey, page, pageSize, total: usagePage.total + clientPage.total, records, nextCursor });
  } catch (error) {
    Logger.error('[会话详情] 查询错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
