'use strict';

// 撤销 OAuth 应用授权 / 客户端时，让通过自助注册（source='oauth'）建立的
// 连接器同步失效：数据库标记为 revoked，并断开已建立的 WebSocket。
// hub 采用惰性引用，避免只想加载 OAuth 路由的单元测试在导入期拉起应用数据库。

async function revokeConnectors(conn, { ids = null, authorizationId = null, clientId = null, userId = null }) {
  const filters = [];
  const params = [];
  if (Array.isArray(ids)) {
    params.push(ids);
    filters.push(`id = ANY($${params.length}::text[])`);
  } else if (authorizationId != null) {
    params.push(authorizationId);
    filters.push(`authorization_id = $${params.length}`);
  } else if (clientId != null) {
    params.push(clientId);
    filters.push(`client_id = $${params.length}`);
  } else {
    return [];
  }
  if (userId != null) {
    params.push(userId);
    filters.push(`user_id = $${params.length}`);
  }
  // 精简部署/单元测试可能没有连接器表。先用 to_regclass 探测而不是执行
  // 一条失败的 UPDATE：PostgreSQL 中的语句错误会让调用方的事务整体 abort。
  const tables = await conn.query(
    `SELECT to_regclass('public.agent_connectors') AS connectors,
            to_regclass('public.agent_connector_runs') AS runs`
  );
  if (!tables.rows[0]?.connectors) return [];
  const result = await conn.query(
    `UPDATE agent_connectors SET status = 'revoked', revoked_at = now()
      WHERE status = 'active' AND ${filters.join(' AND ')} RETURNING id`,
    params
  );
  const revoked = result.rows.map(row => row.id);
  if (revoked.length && tables.rows[0]?.runs) {
    await conn.query(
      `UPDATE agent_connector_runs SET status = 'interrupted', updated_at = now()
        WHERE status = 'running' AND connector_id = ANY($1::text[])`,
      [revoked]
    );
  }
  return revoked;
}

async function disconnectConnectors(ids, reason = 'authorization revoked') {
  if (!Array.isArray(ids) || ids.length === 0) return;
  let hub;
  try {
    ({ hub } = require('./agent-connector-hub'));
  } catch {
    return;
  }
  await Promise.allSettled(ids.map(id => hub.disconnect(id, reason)));
}

module.exports = { revokeConnectors, disconnectConnectors };