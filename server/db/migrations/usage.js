'use strict';

// usage_records / trace / 加权计费等用量相关迁移与数据回填。
// 每个函数幂等（CREATE/ALTER ... IF NOT EXISTS），由 server/db/migrations/index.js 在启动时按序调用。
const { pool } = require('../../models/database');
const Logger = require('../../logger');

async function migrateUsageModelIdToLocalId() {
  const key = 'migration_usage_model_id_to_local_id_v1';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const flag = await client.query('SELECT value FROM settings WHERE key = $1', [key]);
    if (flag.rows.length > 0) {
      await client.query('COMMIT');
      return;
    }

    const r = await client.query(`
      WITH resolved AS (
        SELECT
          u.id AS usage_id,
          MIN(m.id) AS local_id
        FROM usage_records u
        JOIN models m
          ON m.provider = u.provider_id
         AND m.upstream_model_id = u.model_id
        WHERE u.model_id IS NOT NULL
          AND u.provider_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM models local
            WHERE local.id = u.model_id AND local.provider = u.provider_id
          )
        GROUP BY u.id
        HAVING COUNT(*) = 1
      )
      UPDATE usage_records u
      SET model_id = r.local_id
      FROM resolved r
      WHERE u.id = r.usage_id
    `);

    const unresolved = (await client.query(`
      SELECT COUNT(*)::int AS count FROM usage_records u
      WHERE u.model_id IS NOT NULL AND u.provider_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM models local
          WHERE local.id = u.model_id AND local.provider = u.provider_id
        )
    `)).rows[0].count;
    await client.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify({ updated: r.rowCount, unresolved, at: new Date().toISOString() })]
    );
    await client.query('COMMIT');
    Logger.info(`[迁移] usage_records.model_id 上游名 → 本地 id，更新 ${r.rowCount} 行`);
    if (unresolved > 0) Logger.warn(`[迁移] ${unresolved} 条模型历史无法唯一确认，保留原值待对账`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[迁移] usage model_id 回填跳过: ${err.message}`);
    throw err;
  } finally {
    client.release();
  }
}

async function migrateUtcWallTimestampsToShanghai() {
  const key = 'migration_utc_wall_timestamps_to_shanghai_v1';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const flag = await client.query('SELECT value FROM settings WHERE key = $1', [key]);
    if (flag.rows.length > 0) {
      await client.query('COMMIT');
      return;
    }

    // 仅迁移「默认 CURRENT_TIMESTAMP、由 DB 会话墙钟写入」的表；
    // quota_data.created_at 由 Node Date 按进程本地小时写入，不在此列。
    const tables = [
      'usage_records',
      'fusion_usage_records'
    ];
    const results = {};
    for (const table of tables) {
      const exists = await client.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
        [table]
      );
      if (exists.rows.length === 0) {
        results[table] = 'skip-missing';
        continue;
      }
      const col = await client.query(
        `SELECT data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'created_at'`,
        [table]
      );
      if (col.rows.length === 0) {
        results[table] = 'skip-no-created_at';
        continue;
      }
      // timestamp without time zone only
      if (col.rows[0].data_type !== 'timestamp without time zone') {
        results[table] = `skip-type:${col.rows[0].data_type}`;
        continue;
      }
      const r = await client.query(
        `UPDATE ${table} SET created_at = created_at + INTERVAL '8 hours'`
      );
      results[table] = r.rowCount;
      Logger.info(`[迁移] ${table}.created_at UTC墙钟 → 上海墙钟，更新 ${r.rowCount} 行`);
    }

    await client.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify({ results, at: new Date().toISOString() })]
    );
    await client.query('COMMIT');
    Logger.info('[迁移] UTC 墙钟时间对齐上海完成');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    Logger.error(`[迁移] UTC 墙钟对齐跳过: ${err.message}`);
    throw err;
  } finally {
    client.release();
  }
}

// 添加 usage_records 扩展字段
async function ensureTraceSessionTables() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS active_trace_session_id INTEGER`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS trace_sessions (
        id SERIAL PRIMARY KEY,
        public_id VARCHAR(32) UNIQUE NOT NULL,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        api_key_id INTEGER REFERENCES api_keys(id) ON DELETE SET NULL,
        request_source VARCHAR(32) DEFAULT 'unknown',
        user_agent VARCHAR(500),
        logical_session_key TEXT,
        client_session_id TEXT,
        parent_session_key TEXT,
        session_id_source TEXT,
        session_confidence TEXT,
        status VARCHAR(20) NOT NULL DEFAULT 'recording',
        started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        ended_at TIMESTAMP,
        viewed_at TIMESTAMP,
        summary JSONB NOT NULL DEFAULT '{}'::jsonb
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS trace_events (
        id BIGSERIAL PRIMARY KEY,
        session_id INTEGER NOT NULL REFERENCES trace_sessions(id) ON DELETE CASCADE,
        usage_record_id INTEGER REFERENCES usage_records(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        ok BOOLEAN NOT NULL DEFAULT TRUE,
        http_status INTEGER,
        error TEXT,
        request_type VARCHAR(50), request_source VARCHAR(32), user_agent VARCHAR(500), ip_address VARCHAR(45),
        model_id VARCHAR(255), provider_id VARCHAR(100),
        tokens_used BIGINT DEFAULT 0, prompt_tokens BIGINT DEFAULT 0, completion_tokens BIGINT DEFAULT 0,
        cached_tokens BIGINT DEFAULT 0, weighted_tokens BIGINT DEFAULT 0, cost NUMERIC(18,6) DEFAULT 0,
        latency_ms INTEGER, messages JSONB, response TEXT, reasoning_content TEXT, request_params JSONB, finish_reason VARCHAR(50),
        logical_session_key TEXT, client_session_id TEXT, parent_session_key TEXT, session_id_source TEXT, session_confidence TEXT
      )
    `);
    await pool.query(`ALTER TABLE trace_sessions ADD COLUMN IF NOT EXISTS logical_session_key TEXT`);
    await pool.query(`ALTER TABLE trace_sessions ADD COLUMN IF NOT EXISTS client_session_id TEXT`);
    await pool.query(`ALTER TABLE trace_sessions ADD COLUMN IF NOT EXISTS parent_session_key TEXT`);
    await pool.query(`ALTER TABLE trace_sessions ADD COLUMN IF NOT EXISTS session_id_source TEXT`);
    await pool.query(`ALTER TABLE trace_sessions ADD COLUMN IF NOT EXISTS session_confidence TEXT`);
    await pool.query(`ALTER TABLE trace_events ADD COLUMN IF NOT EXISTS logical_session_key TEXT`);
    await pool.query(`ALTER TABLE trace_events ADD COLUMN IF NOT EXISTS client_session_id TEXT`);
    await pool.query(`ALTER TABLE trace_events ADD COLUMN IF NOT EXISTS parent_session_key TEXT`);
    await pool.query(`ALTER TABLE trace_events ADD COLUMN IF NOT EXISTS session_id_source TEXT`);
    await pool.query(`ALTER TABLE trace_events ADD COLUMN IF NOT EXISTS session_confidence TEXT`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_trace_sessions_logical ON trace_sessions(user_id, api_key_id, logical_session_key)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_trace_sessions_user ON trace_sessions(user_id, started_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_trace_events_session ON trace_events(session_id, created_at)`);
    Logger.info('[迁移] 跟踪记录表已就绪');
  } catch (err) { Logger.error(`[迁移] 跟踪记录表迁移跳过: ${err.message}`); throw err; }
}

// 添加 usage_records 扩展字段
async function ensureUsageRecordsFields() {
  try {
    const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'usage_records'`);
    const colNames = cols.rows.map(r => r.column_name);
    if (!colNames.includes('prompt_tokens')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN prompt_tokens INTEGER DEFAULT 0`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN completion_tokens INTEGER DEFAULT 0`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN provider_id VARCHAR(100)`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN request_type VARCHAR(50)`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN latency_ms INTEGER`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN ip_address VARCHAR(45)`);
      Logger.info('[迁移] 已为 usage_records 表添加扩展字段');
    }
    if (!colNames.includes('messages')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN messages JSONB`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN response TEXT`);
      Logger.info('[迁移] 已为 usage_records 表添加 messages/response 字段');
    }
    if (!colNames.includes('reasoning_content')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN reasoning_content TEXT`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN request_params JSONB`);
      await pool.query(`ALTER TABLE usage_records ADD COLUMN finish_reason VARCHAR(50)`);
      Logger.info('[迁移] 已为 usage_records 表添加 reasoning_content/request_params/finish_reason 字段');
    }
    if (!colNames.includes('cached_tokens')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN cached_tokens INTEGER DEFAULT 0`);
      Logger.info('[迁移] 已为 usage_records 表添加 cached_tokens 字段');
    }
    // Playground 历史软删标记：隐藏历史列表但不删除用量明细
    if (!colNames.includes('history_hidden')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN history_hidden BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 usage_records 表添加 history_hidden 字段');
    }
    // Harness 客户端来源（Grok / Codex / Claude Code / OpenCode）
    if (!colNames.includes('request_source')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN request_source VARCHAR(32) DEFAULT 'unknown'`);
      Logger.info('[迁移] 已为 usage_records 表添加 request_source 字段');
    }
    if (!colNames.includes('user_agent')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN user_agent VARCHAR(500)`);
      Logger.info('[迁移] 已为 usage_records 表添加 user_agent 字段');
    }
    // 常用查询索引
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_records_user_created ON usage_records (user_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_records_created ON usage_records (created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_records_request_type_created ON usage_records (request_type, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_usage_records_request_source_created ON usage_records (request_source, created_at DESC)`);
  } catch (err) {
    Logger.error(`[迁移] usage_records 扩展字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：Phase 2 会话增量压缩列（usage_records） ==========
async function ensureUsageCompressColumns() {
  try {
    await require('../../utils/usage-compress').ensureUsageCompressColumns();
    Logger.info('[迁移] usage_records 增量压缩列已就绪');
  } catch (err) {
    Logger.error(`[迁移] usage_records 压缩列迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：消息结构分析持久化表 ==========
async function ensureUsageMessageAnalysisTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS usage_message_analysis (
        id SERIAL PRIMARY KEY,
        usage_id INTEGER NOT NULL REFERENCES usage_records(id) ON DELETE CASCADE UNIQUE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP NOT NULL,
        analyzed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        request_source VARCHAR(32) NOT NULL DEFAULT 'unknown',
        workspace_path TEXT,
        message_count INTEGER NOT NULL DEFAULT 0,
        total_characters INTEGER NOT NULL DEFAULT 0,
        total_lines INTEGER NOT NULL DEFAULT 0,
        metadata_message_count INTEGER NOT NULL DEFAULT 0,
        has_workspace_path BOOLEAN NOT NULL DEFAULT FALSE,
        has_git_status BOOLEAN NOT NULL DEFAULT FALSE,
        has_project_layout BOOLEAN NOT NULL DEFAULT FALSE,
        has_environment_context BOOLEAN NOT NULL DEFAULT FALSE,
        block_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
        observed_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
        "values" JSONB NOT NULL DEFAULT '{}'::jsonb,
        tokens_used BIGINT NOT NULL DEFAULT 0,
        cost DECIMAL(20, 8) NOT NULL DEFAULT 0
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_uma_created ON usage_message_analysis(created_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_uma_user_created ON usage_message_analysis(user_id, created_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_uma_source_created ON usage_message_analysis(request_source, created_at)`);
    await require('../../utils/message-analysis-store').ensureWorkspacePathIndex(pool);
    Logger.info('[迁移] 表 usage_message_analysis 已就绪');
  } catch (err) {
    Logger.error(`[迁移] usage_message_analysis 表迁移跳过: ${err.message}`);
    throw err;
  }
}

async function backfillUsageRecords() {
  try {
    const result = await pool.query(
      `UPDATE usage_records
       SET prompt_tokens = tokens_used
       WHERE prompt_tokens = 0 AND tokens_used > 0`
    );
    if (result.rowCount > 0) {
      Logger.info(`[迁移] 已回填 ${result.rowCount} 条历史记录的 prompt_tokens`);
    }
  } catch (err) {
    Logger.error(`[迁移] usage_records 回填跳过: ${err.message}`);
    throw err;
  }
}

// 用量记录保留，删除 API Key 时将 api_key_id 置空（否则有用量的密钥无法删除）
async function ensureUsageRecordsApiKeyOnDeleteSetNull() {
  try {
    const { rows } = await pool.query(`
      SELECT c.conname, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'usage_records'
        AND c.contype = 'f'
        AND pg_get_constraintdef(c.oid) LIKE '%api_key_id%'
    `);
    const needsFix = rows.some((r) => r.def && !/ON DELETE SET NULL/i.test(r.def));
    if (!needsFix && rows.length > 0) {
      Logger.info('[迁移] usage_records.api_key_id ON DELETE SET NULL 已就绪');
      return;
    }
    for (const r of rows) {
      await pool.query(`ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS ${r.conname}`);
    }
    await pool.query(`
      ALTER TABLE usage_records
      ADD CONSTRAINT usage_records_api_key_id_fkey
      FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE SET NULL
    `);
    Logger.info('[迁移] usage_records.api_key_id 已改为 ON DELETE SET NULL');
  } catch (err) {
    Logger.error(`[迁移] usage_records api_key_id 外键迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：定价改倍率相关字段 ==========
async function ensureWeightedTokensColumns() {
  try {
    // 1. 为 usage_records 添加 weighted_tokens 列
    const usageCols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'usage_records'`);
    const usageNames = usageCols.rows.map(r => r.column_name);
    if (!usageNames.includes('weighted_tokens')) {
      await pool.query(`ALTER TABLE usage_records ADD COLUMN weighted_tokens BIGINT DEFAULT 0`);
      Logger.info('[迁移] 已为 usage_records 表添加 weighted_tokens 字段');
    }

    // 2. 为 quota_data 添加 weighted_tokens 列
    const quotaCols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'quota_data'`);
    const quotaNames = quotaCols.rows.map(r => r.column_name);
    if (!quotaNames.includes('weighted_tokens')) {
      await pool.query(`ALTER TABLE quota_data ADD COLUMN weighted_tokens BIGINT DEFAULT 0`);
      Logger.info('[迁移] 已为 quota_data 表添加 weighted_tokens 字段');
    }

    // 3. 将现有模型价格统一设为 1.0（倍率模式下基础价格固定）
    await pool.query(`
      UPDATE models
      SET input_price_per_1k_tokens = 1.0,
          output_price_per_1k_tokens = 1.0,
          cached_output_price_per_1k_tokens = 1.0
      WHERE input_price_per_1k_tokens != 1.0
         OR output_price_per_1k_tokens != 1.0
    `);
    Logger.info('[迁移] 已将模型基础价格统一设为 1.0（倍率模式）');
  } catch (err) {
    Logger.error(`[迁移] weighted_tokens 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：usage_records 模型身份列（事务） ==========
async function ensureUsageModelIdentity() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await require('../../utils/usage-model-migration').ensureUsageModelIdentityColumns(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { ensureUsageModelIdentity, ensureUsageRecordsFields, ensureUsageCompressColumns, ensureUsageMessageAnalysisTable, backfillUsageRecords, ensureTraceSessionTables, ensureWeightedTokensColumns, ensureUsageRecordsApiKeyOnDeleteSetNull, migrateUsageModelIdToLocalId, migrateUtcWallTimestampsToShanghai };
