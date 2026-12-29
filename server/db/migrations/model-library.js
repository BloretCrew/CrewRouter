'use strict';

// 用户模型库排序/隐藏/星标、模型测试结果与可用率聚合表。
// 每个函数幂等（CREATE/ALTER ... IF NOT EXISTS），由 server/db/migrations/index.js 在启动时按序调用。
const { pool } = require('../../models/database');
const Logger = require('../../logger');

async function ensureModelResolutionIndexes() {
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_models_enabled_alias_id
    ON models (alias, id) WHERE enabled = TRUE AND alias != ''`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_models_enabled_upstream_id
    ON models (upstream_model_id, id) WHERE enabled = TRUE`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_models_provider_upstream_id
    ON models (provider, upstream_model_id, id)`);
}

// ========== 自动迁移：用户模型库排序 ==========
async function ensureUserModelLibraryOrderTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_model_library_team_orders (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, team_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_model_library_provider_orders (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        provider_id VARCHAR(100) NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, team_id, provider_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_model_library_model_orders (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        provider_id VARCHAR(100) NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, team_id, provider_id, model_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_mlo_team_user_order ON user_model_library_team_orders(user_id, sort_order)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_mlo_provider_user_team_order ON user_model_library_provider_orders(user_id, team_id, sort_order)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_mlo_model_user_team_provider_order ON user_model_library_model_orders(user_id, team_id, provider_id, sort_order)`);
    Logger.info('[迁移] 用户模型库排序表已就绪');
  } catch (err) {
    Logger.error(`[迁移] 用户模型库排序表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：用户模型库隐藏偏好 ==========
async function ensureUserModelLibraryHiddenTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_model_library_hidden_providers (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        provider_id VARCHAR(100) NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, team_id, provider_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_model_library_hidden_models (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        provider_id VARCHAR(100) NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, team_id, provider_id, model_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_mlh_provider_user_team ON user_model_library_hidden_providers(user_id, team_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_mlh_model_user_team_provider ON user_model_library_hidden_models(user_id, team_id, provider_id)`);
    Logger.info('[迁移] 用户模型库隐藏偏好表已就绪');
  } catch (err) {
    Logger.error(`[迁移] 用户模型库隐藏偏好表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：用户模型库星标 ==========
async function ensureUserModelLibraryStarredTables() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_model_library_starred_models (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
        provider_id VARCHAR(100) NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, team_id, provider_id, model_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_mls_user_created ON user_model_library_starred_models(user_id, created_at DESC)`);
    Logger.info('[迁移] 用户模型库星标表已就绪');
  } catch (err) {
    Logger.error(`[迁移] 用户模型库星标表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：模型测试结果表 ==========
async function ensureModelTestResultsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS model_test_results (
        model_id VARCHAR(255) PRIMARY KEY,
        ok BOOLEAN NOT NULL,
        latency_ms INTEGER,
        tokens_per_second DECIMAL(10,2),
        total_tokens INTEGER,
        error TEXT,
        tested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    Logger.info('[迁移] 表 model_test_results 已就绪');
  } catch (err) {
    Logger.error(`[迁移] model_test_results 表创建跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：模型调用可用率日/15 分钟槽聚合 ==========
async function ensureModelUptimeDailyTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS model_uptime_daily (
        model_id VARCHAR(255) NOT NULL,
        day DATE NOT NULL,
        success INTEGER NOT NULL DEFAULT 0,
        fail INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (model_id, day)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_model_uptime_day ON model_uptime_daily(day)`);
    Logger.info('[迁移] 表 model_uptime_daily 已就绪');
  } catch (err) {
    Logger.error(`[迁移] model_uptime_daily 表创建跳过: ${err.message}`);
    throw err;
  }

  try {
    // hour 列存 15 分钟槽起点（TIMESTAMPTZ）；表名历史兼容保留 hourly
    await pool.query(`
      CREATE TABLE IF NOT EXISTS model_uptime_hourly (
        model_id VARCHAR(255) NOT NULL,
        hour TIMESTAMPTZ NOT NULL,
        success INTEGER NOT NULL DEFAULT 0,
        fail INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (model_id, hour)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_model_uptime_hour ON model_uptime_hourly(hour)`);
    Logger.info('[迁移] 表 model_uptime_hourly 已就绪（15 分钟槽，保留 24h）');
  } catch (err) {
    Logger.error(`[迁移] model_uptime_hourly 表创建跳过: ${err.message}`);
    throw err;
  }

  try {
    const { startUptimeCleanup } = require('../../utils/model-uptime');
    startUptimeCleanup();
  } catch (err) {
    Logger.error(`[迁移] model uptime 清理任务启动跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：模型性能快照 ==========
async function ensureModelPerformanceSchema() {
  const { ensureModelPerformanceSchema: ensure } = require('../../utils/model-performance-store');
  await ensure();
}

// ========== 自动迁移：模型榜单记录 ==========
async function ensureModelBenchmarkRankingsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS model_benchmark_rankings (
        id BIGSERIAL PRIMARY KEY,
        model_id VARCHAR(255) NOT NULL,
        model_name VARCHAR(255) NOT NULL DEFAULT '',
        source VARCHAR(64) NOT NULL,
        category VARCHAR(100) NOT NULL,
        score_label VARCHAR(80) NOT NULL DEFAULT '分数',
        score NUMERIC(14,4),
        rank INTEGER,
        config VARCHAR(120) NOT NULL DEFAULT '',
        updated_at VARCHAR(64) NOT NULL DEFAULT '',
        url VARCHAR(500) NOT NULL DEFAULT '',
        source_label VARCHAR(100) NOT NULL DEFAULT '',
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(source, category, model_id, config)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_model_benchmark_rankings_match ON model_benchmark_rankings(model_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_model_benchmark_rankings_source ON model_benchmark_rankings(source, category)`);
    Logger.info('[迁移] 模型榜单记录表已就绪');
  } catch (err) {
    Logger.error(`[迁移] 模型榜单记录表创建跳过: ${err.message}`);
    throw err;
  }
}

module.exports = { ensureModelResolutionIndexes, ensureUserModelLibraryOrderTables, ensureUserModelLibraryHiddenTables, ensureUserModelLibraryStarredTables, ensureModelTestResultsTable, ensureModelPerformanceSchema, ensureModelUptimeDailyTable, ensureModelBenchmarkRankingsTable };
