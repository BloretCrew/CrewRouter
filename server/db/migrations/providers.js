'use strict';

// 供应商（providers）配额、密钥加密、多端点与代理池字段迁移。
// 每个函数幂等（CREATE/ALTER ... IF NOT EXISTS），由 server/db/migrations/index.js 在启动时按序调用。
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { encryptSecret } = require('../../utils/secret-crypto');

// 为 providers 添加 quota_script 字段（额度查询脚本）
async function ensureProviderQuotaScript() {
  try {
    const col = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'quota_script'
    `);
    if (col.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN quota_script TEXT DEFAULT ''`);
      Logger.info('[迁移] 已为 providers 表添加 quota_script 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] quota_script 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加 Grok OIDC 刷新字段
async function ensureProviderGrokOAuthColumns() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS oauth_issuer VARCHAR(500)`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS oauth_client_id VARCHAR(200)`);
    Logger.info('[迁移] providers Grok OIDC 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers Grok OIDC 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加 quota_mode 字段（额度查询方式）
async function ensureProviderQuotaMode() {
  try {
    const col = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'quota_mode'
    `);
    if (col.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN quota_mode VARCHAR(32) DEFAULT 'script'`);
      Logger.info('[迁移] 已为 providers 表添加 quota_mode 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] quota_mode 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加 quota_enabled 字段（额度查询开关）
async function ensureProviderQuotaEnabled() {
  try {
    const col = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'quota_enabled'
    `);
    if (col.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN quota_enabled BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 providers 表添加 quota_enabled 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] quota_enabled 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加火山方舟查询凭据与参数字段
async function ensureProviderArkUsageColumns() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS magpie_gateway_url TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS magpie_gateway_key TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS cpa_management_url TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS cpa_management_key TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_access_key TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_secret_key TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_region VARCHAR(64) DEFAULT 'cn-north-1'`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_service VARCHAR(64) DEFAULT 'ark'`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_usage_action VARCHAR(64) DEFAULT 'GetInferenceUsage'`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS ark_usage_params JSONB DEFAULT '{}'::jsonb`);
    Logger.info('[迁移] providers 火山方舟额度字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] 火山方舟额度字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加 notes 字段（供应商备注）
async function ensureProviderNotes() {
  try {
    const col = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'notes'
    `);
    if (col.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN notes TEXT DEFAULT ''`);
      Logger.info('[迁移] 已为 providers 表添加 notes 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] notes 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加测试配置：模型测试时使用的 User-Agent
async function ensureProviderTestUserAgent() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS test_user_agent TEXT DEFAULT ''`);
    Logger.info('[迁移] providers.test_user_agent 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers.test_user_agent 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加额度定时查询字段
async function ensureProviderQuotaSchedule() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_schedule_enabled BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_schedule_interval INTEGER DEFAULT 3600`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_checked_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_ok BOOLEAN`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_result JSONB`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS quota_last_error TEXT`);
    Logger.info('[迁移] providers 额度定时查询字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers 额度定时查询字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加模型列表自动同步字段（开关、models.dev 登记 id、上次同步状态）
async function ensureProviderModelSyncColumns() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_enabled BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS models_dev_provider_id VARCHAR(200) DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_checked_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_ok BOOLEAN`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_result JSONB`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_sync_last_error TEXT`);
    Logger.info('[迁移] providers 模型列表自动同步字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers 模型同步字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 扩大 providers.api_key 字段长度（VARCHAR(500) → TEXT，兼容长密钥）
async function ensureProviderApiKeyLength() {
  try {
    const col = await pool.query(`
      SELECT data_type, character_maximum_length FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'api_key'
    `);
    if (col.rows.length > 0 && col.rows[0].data_type === 'character varying') {
      await pool.query(`ALTER TABLE providers ALTER COLUMN api_key TYPE TEXT`);
      Logger.info('[迁移] 已将 providers.api_key 字段类型扩展为 TEXT');
    }
  } catch (err) {
    Logger.error(`[迁移] providers.api_key 字段类型扩展跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加动态密钥相关字段
async function ensureProviderKeyScript() {
  const columns = [
    { name: 'key_mode', type: "VARCHAR(20) DEFAULT 'fixed'" },
    { name: 'key_script', type: "TEXT DEFAULT ''" },
    { name: 'key_refresh_interval', type: 'INTEGER DEFAULT 3600' },
    { name: 'key_expires_at', type: 'TIMESTAMP' },
    { name: 'key_last_refresh_at', type: 'TIMESTAMP' },
    { name: 'key_last_error', type: 'TEXT' }
  ];
  for (const col of columns) {
    try {
      const existing = await pool.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'providers' AND column_name = $1
      `, [col.name]);
      if (existing.rows.length === 0) {
        await pool.query(`ALTER TABLE providers ADD COLUMN ${col.name} ${col.type}`);
        Logger.info(`[迁移] 已为 providers 表添加 ${col.name} 字段`);
      }
    } catch (err) {
      Logger.error(`[迁移] ${col.name} 字段迁移跳过: ${err.message}`);
    throw err;
    }
  }
}

// ========== 自动迁移：供应商 API Key 加密存储 ==========
async function ensureProviderKeyEncryption() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT id, api_key, api_keys FROM providers FOR UPDATE');
    for (const row of result.rows) {
      const apiKey = encryptSecret(row.api_key);
      let apiKeys = row.api_keys;
      if (Array.isArray(apiKeys)) {
        apiKeys = apiKeys.map((entry) => {
          if (typeof entry === 'string') return encryptSecret(entry);
          if (!entry || typeof entry !== 'object') return entry;
          return { ...entry, key: entry.key ? encryptSecret(entry.key) : entry.key };
        });
      }
      const serialized = apiKeys == null ? null : JSON.stringify(apiKeys);
      if (apiKey !== row.api_key || serialized !== (row.api_keys == null ? null : JSON.stringify(row.api_keys))) {
        await client.query('UPDATE providers SET api_key = $1, api_keys = $2::jsonb WHERE id = $3', [apiKey, serialized, row.id]);
      }
    }
    await client.query('COMMIT');
    Logger.info('[迁移] providers API Key 已加密存储');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    Logger.error(`[迁移] providers API Key 加密迁移失败: ${err.message}`);
    throw err;
  } finally {
    client.release();
  }
}

// ========== 自动迁移：供应商多 API Key（固定密钥列表 + 选择模式） ==========
async function ensureProviderMultiApiKeyColumns() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS api_keys JSONB DEFAULT NULL`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS api_key_select_mode VARCHAR(20) DEFAULT 'order'`);
    // 将仅有单 api_key、尚无 api_keys 的供应商回填为数组，便于统一读取
    await pool.query(`
      UPDATE providers
      SET api_keys = jsonb_build_array(jsonb_build_object('key', api_key, 'weight', 1))
      WHERE (api_keys IS NULL OR api_keys = 'null'::jsonb OR api_keys = '[]'::jsonb)
        AND api_key IS NOT NULL
        AND TRIM(api_key) <> ''
    `);
    Logger.info('[迁移] providers 多 API Key 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers 多 API Key 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：供应商多端点（附加端点 URL + 各自格式） ==========
async function ensureProviderEndpointsColumn() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS endpoints JSONB DEFAULT '[]'::jsonb`);
    Logger.info('[迁移] providers.endpoints 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers.endpoints 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 providers 添加代理池字段 ==========
async function ensureProviderProxyPool() {
  try {
    const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'providers'`);
    const colNames = cols.rows.map(r => r.column_name);
    if (!colNames.includes('proxy_pool')) {
      await pool.query(`ALTER TABLE providers ADD COLUMN proxy_pool TEXT DEFAULT '[]'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN proxy_enabled BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 providers 表添加代理池字段');
    }
    if (!colNames.includes('proxy_subscription_url')) {
      await pool.query(`ALTER TABLE providers ADD COLUMN proxy_subscription_url TEXT DEFAULT ''`);
      Logger.info('[迁移] 已为 providers 表添加代理池订阅地址字段');
    }
    if (!colNames.includes('proxy_mode')) {
      await pool.query(`ALTER TABLE providers ADD COLUMN proxy_mode VARCHAR(20) DEFAULT 'pool'`);
      Logger.info('[迁移] 已为 providers 表添加 proxy_mode 字段');
    }
    if (!colNames.includes('proxy_url')) {
      await pool.query(`ALTER TABLE providers ADD COLUMN proxy_url TEXT DEFAULT ''`);
      Logger.info('[迁移] 已为 providers 表添加 proxy_url 字段');
    }
    if (!colNames.includes('proxy_use_system')) {
      await pool.query(`ALTER TABLE providers ADD COLUMN proxy_use_system BOOLEAN DEFAULT FALSE`);
      Logger.info('[迁移] 已为 providers 表添加 proxy_use_system 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] providers 代理池字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 providers 添加 header 转发相关字段 ==========
async function ensureProviderHeaderFields() {
  try {
    const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'providers'`);
    const colNames = cols.rows.map(r => r.column_name);
    if (!colNames.includes('content_type_mode')) {
      await pool.query(`ALTER TABLE providers ADD COLUMN content_type_mode VARCHAR(20) DEFAULT 'hardcoded'`);
      Logger.info('[迁移] 已为 providers 表添加 content_type_mode 字段');
    }
    if (!colNames.includes('forward_headers')) {
      await pool.query(`ALTER TABLE providers ADD COLUMN forward_headers BOOLEAN DEFAULT TRUE`);
      Logger.info('[迁移] 已为 providers 表添加 forward_headers 字段');
    }
  } catch (err) {
    Logger.error(`[迁移] providers header 转发字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 为 providers 添加临时倍率调整规则字段（时段 × 系数，不改动模型原倍率）
async function ensureProviderMultiplierRulesColumn() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS multiplier_rules JSONB DEFAULT '[]'::jsonb`);
    Logger.info('[迁移] providers.multiplier_rules 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers.multiplier_rules 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// 插件供应商扩展字段：模型列表来源 / 价格目录解析 / 代理解析，以及插件密钥模式所需的 key_mode 宽度
async function ensureProviderExtensionColumns() {
  try {
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS model_source VARCHAR(64) DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_rates_parser VARCHAR(64) DEFAULT ''`);
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS proxy_resolver VARCHAR(64) DEFAULT ''`);
    const width = await pool.query(`
      SELECT character_maximum_length FROM information_schema.columns
      WHERE table_name = 'providers' AND column_name = 'key_mode'
    `);
    if (width.rows.length && (width.rows[0].character_maximum_length == null || Number(width.rows[0].character_maximum_length) < 64)) {
      await pool.query(`ALTER TABLE providers ALTER COLUMN key_mode TYPE VARCHAR(64)`);
    }
    Logger.info('[迁移] providers 插件扩展字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] providers 插件扩展字段迁移跳过: ${err.message}`);
    throw err;
  }
}

module.exports = { ensureProviderQuotaScript, ensureProviderGrokOAuthColumns, ensureProviderQuotaMode, ensureProviderQuotaEnabled, ensureProviderArkUsageColumns, ensureProviderNotes, ensureProviderTestUserAgent, ensureProviderQuotaSchedule, ensureProviderModelSyncColumns, ensureProviderApiKeyLength, ensureProviderKeyScript, ensureProviderKeyEncryption, ensureProviderMultiApiKeyColumns, ensureProviderEndpointsColumn, ensureProviderProxyPool, ensureProviderHeaderFields, ensureProviderExtensionColumns, ensureProviderMultiplierRulesColumn };
