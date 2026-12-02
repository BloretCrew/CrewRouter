'use strict';

// 插件系统与 API 错误记录等系统级表。
// 每个函数幂等（CREATE/ALTER ... IF NOT EXISTS），由 server/db/migrations/index.js 在启动时按序调用。
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { ensureUsagePurgeIndex, ensureUsageSessionIndex, ensureUsageCompressionIndex } = require('../../utils/usage-log-indexes');

// ========== 自动迁移：API 调用错误记录 ==========
async function ensureApiErrorRecordsTable() {
  const { ensureApiErrorRecordsTable: ensure, startErrorRecordsCleanup } = require('../../utils/error-records');
  await ensure();
  startErrorRecordsCleanup();
}

// ========== 自动迁移：插件系统 ==========
async function ensurePluginsTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS plugins (
        id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        version VARCHAR(32) DEFAULT '',
        description TEXT DEFAULT '',
        author VARCHAR(255) DEFAULT '',
        enabled BOOLEAN DEFAULT FALSE,
        permissions JSONB DEFAULT '[]'::jsonb,
        config JSONB DEFAULT '{}'::jsonb,
        error_count INTEGER DEFAULT 0,
        last_error TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS plugin_data (
        plugin_id VARCHAR(100) NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
        key VARCHAR(200) NOT NULL,
        value JSONB,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (plugin_id, key)
      )
    `);
    await require('../../utils/plugin-task-queue').ensureSchema(pool);
    // 插件商店来源与每日更新检测相关列（幂等）
    await pool.query(`ALTER TABLE plugins
      ADD COLUMN IF NOT EXISTS store_id TEXT,
      ADD COLUMN IF NOT EXISTS store_source TEXT,
      ADD COLUMN IF NOT EXISTS store_download TEXT,
      ADD COLUMN IF NOT EXISTS store_sha256 TEXT,
      ADD COLUMN IF NOT EXISTS store_latest_version TEXT,
      ADD COLUMN IF NOT EXISTS store_checked_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS store_update_available BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS store_latest JSONB`);
    Logger.info('[迁移] 插件表（plugins / plugin_data）已就绪');
  } catch (err) {
    Logger.error(`[迁移] 插件表创建跳过: ${err.message}`);
    throw err;
  }

  // 供应商上游转发 UA（区别于连通性测试用的 test_user_agent）
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'request_user_agent'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN request_user_agent TEXT DEFAULT ''`);
      Logger.info('[迁移] 已为 providers 表添加 request_user_agent 列');
    }
  } catch (err) {
    Logger.error(`[迁移] providers.request_user_agent 列添加跳过: ${err.message}`);
    throw err;
  }

  // 用量记录的插件附加元数据（stats:record 钩子写入）
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'usage_records' AND column_name = 'plugin_meta'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN plugin_meta JSONB`);
      Logger.info('[迁移] 已为 usage_records 表添加 plugin_meta 列');
    }
    const indexClient = await pool.connect();
    try {
      await ensureUsagePurgeIndex(indexClient);
      await ensureUsageSessionIndex(indexClient);
      await ensureUsageCompressionIndex(indexClient);
    } finally { indexClient.release(true); }
  } catch (err) {
    Logger.error(`[迁移] usage_records 插件元数据或索引迁移失败: ${err.message}`);
    throw err;
  }

  // 用户个人主题选择（'' 表示跟随站点默认）
  try {
    const colCheck = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'users' AND column_name = 'theme_id'
    `);
    if (colCheck.rows.length === 0) {
      await pool.query(`ALTER TABLE users ADD COLUMN theme_id VARCHAR(100) DEFAULT ''`);
      Logger.info('[迁移] 已为 users 表添加 theme_id 列');
    }
  } catch (err) {
    Logger.error(`[迁移] users.theme_id 列添加跳过: ${err.message}`);
    throw err;
  }
}

module.exports = { ensurePluginsTables, ensureApiErrorRecordsTable };
