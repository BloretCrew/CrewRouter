const { compressSession } = require('../utils/usage-compress');
const { buildCompressionPlan, expandSessionMessages } = require('../utils/usage-compress-codec');
const { pool } = require('../models/database');
const { sessionKeySql } = require('../utils/usage-session-sql');
const { SESSION_ID, SESSION_ARCHIVED } = require('../utils/usage-retention-sql');

(async () => {
  // 抽 10 个多记录会话（>5 条）做 dry-run
  const candidates = await pool.query(`
    SELECT ${SESSION_ID} AS sk, COUNT(*) FILTER (WHERE (${SESSION_ARCHIVED}) IS NOT TRUE) AS n,
      BOOL_OR(${SESSION_ARCHIVED}) IS TRUE AS has_archived
    FROM usage_records
    WHERE ${SESSION_ID} IS NOT NULL
    GROUP BY 1 HAVING COUNT(*) FILTER (WHERE (${SESSION_ARCHIVED}) IS NOT TRUE) > 0
      AND COUNT(*) > 5 AND SUM(LENGTH(messages::text)) < 200000000
    ORDER BY has_archived DESC, n DESC LIMIT 10
  `);
  console.log('candidates:', candidates.rows.length);
  let pass = 0;
  for (const row of candidates.rows) {
    const sk = row.sk;
    const recs = await pool.query(
      `SELECT id, messages, user_id AS "userId", ${sessionKeySql()} AS "sessionKey" FROM usage_records
       WHERE ${SESSION_ID} = $1 AND (${SESSION_ARCHIVED}) IS NOT TRUE ORDER BY created_at, id`,
      [sk]
    );
    const dr = await compressSession(sk, { dryRun: true });
    const plan = buildCompressionPlan(recs.rows, { standalone: row.has_archived });
    const expanded = expandSessionMessages(plan);
    const originalBytes = plan.reduce((total, row) => total + row.orig_ctx_bytes, 0);
    const deltaBytes = plan.reduce((total, row) => total + Buffer.byteLength(JSON.stringify(row.messages)), 0);
    const ok = !dr.skipped && dr.recordCount === plan.length &&
      dr.compressedCount === plan.filter(row => row.storage_mode === 'delta').length &&
      dr.originalBytes === originalBytes && dr.deltaBytes === deltaBytes &&
      expanded.every((messages, index) => JSON.stringify(messages) === JSON.stringify(recs.rows[index].messages));
    pass += ok ? 1 : 0;
    console.log(`${ok ? 'PASS' : 'CHECK'} ${String(sk).slice(0,16)} n=${recs.rows.length} savedBytes=${dr.savedBytes}`);
  }
  console.log(`result: pass=${pass}/${candidates.rows.length}`);
  process.exit(pass === candidates.rows.length ? 0 : 1);
})().catch(e => { console.error('ERR:', e.message); process.exit(1); });
