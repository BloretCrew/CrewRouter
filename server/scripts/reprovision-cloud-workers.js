'use strict';

// 重新开通失败用户的云端 Worker（修复目录创建后可用）。
// 用法：node server/scripts/reprovision-cloud-workers.js 1 3 12
const workers = require('../utils/cloud-agent-workers');
const { pool } = require('../models/database');

async function main() {
  const ids = process.argv.slice(2).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!ids.length) throw new Error('请提供至少一个用户 ID');
  for (const userId of ids) {
    const result = await workers.provisionCloudWorker(userId, { mode: 'sandbox', quotaMb: 512 });
    console.log(`user ${userId} -> ${result.ok ? 'ready' : `failed: ${result.error}`}`);
  }
  await pool.end();
}

main().catch((error) => { console.error(error.message); process.exit(1); });
