const { compressSession } = require('../utils/usage-compress');
const { buildCompressionPlan, expandSessionMessages } = require('../utils/usage-compress-codec');
const { pool } = require('../models/database');
const { sessionKeySql } = require('../utils/usage-session-sql');

(async () => {
  // 抽 10 个多记录会话（>5 条）做 dry-run
  const candidates = await pool.query(`
    SELECT plugin_meta->'attribution'->>'sessionId' sk, COUNT(*) n
    FROM usage_records
    WHERE plugin_meta->'attribution'->>'sessionId' IS NOT NULL
      AND (plugin_meta->'attribution'->>'archived') IS DISTINCT FROM 'true'
    GROUP BY 1 HAVING COUNT(*) > 5 AND SUM(LENGTH(messages::text)) < 200000000
    ORDER BY n DESC LIMIT 10
  `);
  console.log('candidates:', candidates.rows.length);
  let pass = 0;
  for (const row of candidates.rows) {
    const sk = row.sk;
    const recs = await pool.query(
      `SELECT id, messages, user_id AS "userId", ${sessionKeySql()} AS "sessionKey" FROM usage_records
       WHERE plugin_meta->'attribution'->>'sessionId' = $1 ORDER BY created_at, id`,
      [sk]
    );
    const dr = await compressSession(sk, { dryRun: true });
    const plan = buildCompressionPlan(recs.rows);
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
