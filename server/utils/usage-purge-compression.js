'use strict';

const { createSessionDecoder } = require('./usage-compress-codec');
const { attributionSessionId } = require('./usage-retention-sql');
const { readCursorBatches } = require('./postgres-read-snapshot');

const sameSession = (left, right) => `md5(${attributionSessionId(left)}) = md5(${attributionSessionId(right)})
  AND ${attributionSessionId(left)} = ${attributionSessionId(right)}`;

// PostgreSQL 的升序排序把空时间放在末尾，同时间的记录按 ID 排序。
const precedes = (left, right) => `(
  (${left}.created_at, ${left}.id) < (${right}.created_at, ${right}.id)
  OR (${right}.created_at IS NULL AND (${left}.created_at IS NOT NULL OR ${left}.id < ${right}.id))
)`;

async function rebaseSurvivingDeltas(client, ids) {
  // 只重建删除边界后的首条幸存增量，其余幸存记录可继续引用原有前缀。
  const sql = `
    WITH boundaries AS MATERIALIZED (
      SELECT successor.*
      FROM usage_records removed
      CROSS JOIN LATERAL (
        SELECT next.id, next.created_at, next.plugin_meta, next.storage_mode, next.delta_seq
        FROM usage_records next
        WHERE ${sameSession('next', 'removed')} AND next.delta_seq IS NOT NULL
          AND ${precedes('removed', 'next')}
        ORDER BY next.created_at, next.id LIMIT 1
      ) successor
      WHERE removed.id = ANY($1::bigint[]) AND removed.delta_seq IS NOT NULL
        AND successor.storage_mode = 'delta' AND successor.delta_seq = removed.delta_seq + 1
        AND NOT (successor.id = ANY($1::bigint[]))
    ), chains AS (
      SELECT boundary.id AS boundary_id, chain.id, chain.delta_seq
      FROM boundaries boundary
      CROSS JOIN LATERAL (
        SELECT previous.id, previous.created_at
        FROM usage_records previous
        WHERE ${sameSession('previous', 'boundary')} AND previous.delta_seq IS NOT NULL
          AND previous.storage_mode IS DISTINCT FROM 'delta' AND ${precedes('previous', 'boundary')}
        ORDER BY previous.created_at DESC, previous.id DESC LIMIT 1
      ) anchor
      JOIN usage_records chain ON ${sameSession('chain', 'boundary')} AND chain.delta_seq IS NOT NULL
        AND (chain.id = anchor.id OR ${precedes('anchor', 'chain')})
        AND (chain.id = boundary.id OR ${precedes('chain', 'boundary')})
    )
    SELECT chains.boundary_id, usage.id, usage.storage_mode, usage.delta_seq, usage.delta_base, usage.messages
    FROM chains JOIN usage_records usage USING (id)
    ORDER BY chains.boundary_id, chains.delta_seq
  `;

  let boundaryId;
  let decode;
  let intact;
  await readCursorBatches(client, sql, [ids], 16, async rows => {
    for (const row of rows) {
      if (row.boundary_id !== boundaryId) {
        boundaryId = row.boundary_id;
        decode = createSessionDecoder();
        intact = true;
      }
      const { messages, prefixLength } = decode(row, false);
      if (row.storage_mode === 'delta' && prefixLength !== row.delta_base) intact = false;
      // 旧版清理若已经切断这段链，保留剩余数据，避免把缺失前缀写回为完整记录。
      if (!intact || row.id !== boundaryId) continue;
      const { rowCount } = await client.query(`UPDATE usage_records SET messages = $2::jsonb,
        storage_mode = 'full', delta_base = NULL WHERE id = $1 AND storage_mode = 'delta'`,
      [row.id, JSON.stringify(messages)]);
      if (rowCount !== 1) throw new Error('用量清理更新增量基底失败');
    }
  });
}

module.exports = { rebaseSurvivingDeltas };
