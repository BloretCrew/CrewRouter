'use strict';

// 按用户当前的云端模式与工作区配额重新开通云端 Worker。
// 用法：node server/scripts/reprovision-cloud-workers.js 1 3 12
const workers = require('../utils/cloud-agent-workers');
const { pool } = require('../models/database');

async function main() {
  const ids = process.argv.slice(2).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!ids.length) throw new Error('请提供至少一个用户 ID');
  const users = await pool.query(
    `SELECT id, cloud_agent_enabled, cloud_agent_mode, cloud_agent_workspace_quota_mb
       FROM users WHERE id = ANY($1::int[])`,
    [ids]
  );
  const byId = new Map(users.rows.map(row => [Number(row.id), row]));
  for (const userId of ids) {
    const row = byId.get(userId);
    if (!row) {
      console.log(`user ${userId} -> skipped: user not found`);
      continue;
    }
    if (row.cloud_agent_enabled !== true) {
      console.log(`user ${userId} -> skipped: cloud agent disabled`);
      continue;
    }
    const result = await workers.provisionCloudWorker(userId, {
      mode: row.cloud_agent_mode || 'light',
      quotaMb: row.cloud_agent_workspace_quota_mb ?? 512,
    });
    console.log(`user ${userId} -> ${result.ok ? 'ready' : `failed: ${result.error}`}`);
  }
  await pool.end();
}

main().catch((error) => { console.error(error.message); process.exit(1); });
