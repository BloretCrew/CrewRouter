'use strict';

// API Key、Fusion、签名、权限与注入提示词表的增量迁移。
// 每个函数幂等（CREATE/ALTER ... IF NOT EXISTS），由 server/db/migrations/index.js 在启动时按序调用。
const { pool } = require('../../models/database');
const Logger = require('../../logger');

// ========== 自动迁移：API Key 模型映射 ==========
async function ensureApiKeyModelsTable() {
  try {
    // 创建 api_key_models 表（API Key 可用的模型映射 / 有序队列）
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_key_models (
        id SERIAL PRIMARY KEY,
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        enabled BOOLEAN DEFAULT TRUE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(api_key_id, model_id)
      )
    `);
    await pool.query(`ALTER TABLE api_key_models ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_akm_api_key ON api_key_models(api_key_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_akm_key_order ON api_key_models(api_key_id, sort_order)`);
    Logger.info('[迁移] 表 api_key_models 已就绪');
  } catch (err) {
    Logger.error(`[迁移] API Key 模型映射迁移跳过: ${err.message}`);
    throw err;
  }
}

async function ensureApiKeyModelRouteParametersTable() {
  await pool.query(`
      CREATE TABLE IF NOT EXISTS api_key_model_route_parameters (
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        settings JSONB NOT NULL,
        PRIMARY KEY (api_key_id, model_id)
      );
      CREATE INDEX IF NOT EXISTS idx_akmrp_model ON api_key_model_route_parameters(model_id);
  `);
}

// ========== 自动迁移：API Key 按请求模型名绑定模型 ==========
async function ensureApiKeyRequestModelBindingsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_key_request_model_bindings (
        id SERIAL PRIMARY KEY,
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        request_model_name VARCHAR(255) NOT NULL,
        harness VARCHAR(32),
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_akrm_general_unique ON api_key_request_model_bindings(api_key_id, request_model_name) WHERE harness IS NULL`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_akrm_harness_unique ON api_key_request_model_bindings(api_key_id, harness, request_model_name) WHERE harness IS NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_akrm_api_key ON api_key_request_model_bindings(api_key_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_akrm_model ON api_key_request_model_bindings(model_id)`);
    await pool.query(`ALTER TABLE api_key_request_model_bindings ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ`);
    Logger.info('[迁移] 表 api_key_request_model_bindings 已就绪');
  } catch (err) {
    Logger.error(`[迁移] API Key 请求模型名绑定迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：API Key 按 Harness 单独绑定模型 ==========
async function ensureApiKeyHarnessModelsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_key_harness_models (
        id SERIAL PRIMARY KEY,
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        harness VARCHAR(32) NOT NULL,
        model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(api_key_id, harness)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_akhm_api_key ON api_key_harness_models(api_key_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_akhm_model ON api_key_harness_models(model_id)`);
    Logger.info('[迁移] 表 api_key_harness_models 已就绪');
  } catch (err) {
    Logger.error(`[迁移] API Key Harness 模型绑定迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：Co-Key 成员 ==========
async function ensureApiKeyMembersTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_key_members (
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (api_key_id, user_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_api_key_members_user ON api_key_members(user_id, api_key_id)`);
    Logger.info('[迁移] 表 api_key_members 已就绪');
  } catch (err) {
    Logger.error(`[迁移] Co-Key 成员表迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：操作日志 ==========
async function ensureOperationLogsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS operation_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        username VARCHAR(255) NOT NULL DEFAULT '系统',
        is_admin BOOLEAN DEFAULT FALSE,
        action VARCHAR(100) NOT NULL,
        resource_type VARCHAR(50) DEFAULT '',
        resource_id VARCHAR(100),
        description VARCHAR(500) DEFAULT '',
        details JSONB,
        ip_address VARCHAR(45),
        user_agent VARCHAR(500),
        status INTEGER,
        duration_ms INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_op_logs_user_created ON operation_logs(user_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_op_logs_created ON operation_logs(created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_op_logs_action ON operation_logs(action)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_op_logs_resource ON operation_logs(resource_type, resource_id)`);
    Logger.info('[迁移] 表 operation_logs 已就绪');
  } catch (err) {
    Logger.error(`[迁移] 操作日志表迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：API Key 标签系统 ==========
async function ensureKeyTagsTables() {
  try {
    // 创建 key_tags 表（标签定义，按用户隔离）
    await pool.query(`
      CREATE TABLE IF NOT EXISTS key_tags (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(100) NOT NULL,
        color VARCHAR(20) NOT NULL DEFAULT '#3b82f6',
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, name)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_key_tags_user ON key_tags(user_id, sort_order)`);
    Logger.info('[迁移] 表 key_tags 已就绪');

    // 创建 api_key_tags 表（Key↔标签多对多关联）
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_key_tags (
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        tag_id INTEGER NOT NULL REFERENCES key_tags(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (api_key_id, tag_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_api_key_tags_tag ON api_key_tags(tag_id)`);
    Logger.info('[迁移] 表 api_key_tags 已就绪');
  } catch (err) {
    Logger.error(`[迁移] API Key 标签系统迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 api_keys 添加 Fusion 配置字段 ==========
async function ensureApiKeyFusionConfig() {
  try {
    const col = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'api_keys' AND column_name = 'fusion_panel_models'
    `);
    if (col.rows.length === 0) {
      await pool.query(`ALTER TABLE api_keys ADD COLUMN fusion_panel_models JSONB DEFAULT '[]'::jsonb`);
      await pool.query(`ALTER TABLE api_keys ADD COLUMN fusion_judge_model_id VARCHAR(100) DEFAULT ''`);
      await pool.query(`ALTER TABLE api_keys ADD COLUMN fusion_outer_model_id VARCHAR(100) DEFAULT ''`);
      Logger.info('[迁移] 已为 api_keys 表添加 Fusion 配置字段');
    }
  } catch (err) {
    Logger.error(`[迁移] api_keys Fusion 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 api_keys 添加 Fusion 开关字段 ==========
async function ensureApiKeyFusionEnabled() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS fusion_enabled BOOLEAN DEFAULT TRUE`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS fusion_synthesis_prompt_enabled BOOLEAN DEFAULT TRUE`);
    Logger.info('[迁移] api_keys 表 Fusion 开关字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_keys Fusion 开关字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：创建 Fusion 配置表 ==========
async function ensureFusionTables() {
  try {
    // Fusion 配置表
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fusion_configs (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) UNIQUE NOT NULL,
        description TEXT DEFAULT '',
        panel_models JSONB NOT NULL DEFAULT '[]',
        judge_model_id VARCHAR(100) NOT NULL DEFAULT '',
        outer_model_id VARCHAR(100) NOT NULL DEFAULT '',
        enabled BOOLEAN DEFAULT TRUE,
        is_default BOOLEAN DEFAULT FALSE,
        max_panel_count INTEGER DEFAULT 8,
        temperature REAL DEFAULT 0.7,
        max_tokens INTEGER DEFAULT 4096,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    Logger.info('[迁移] 表 fusion_configs 已就绪');

    // Fusion 用量记录表
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fusion_usage_records (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        api_key_id INTEGER REFERENCES api_keys(id) ON DELETE SET NULL,
        config_id INTEGER REFERENCES fusion_configs(id) ON DELETE SET NULL,
        panel_results JSONB NOT NULL DEFAULT '[]',
        judge_result JSONB,
        final_content TEXT,
        total_tokens INTEGER DEFAULT 0,
        total_cost DECIMAL(10, 4) DEFAULT 0,
        latency_ms INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_fusion_usage_user ON fusion_usage_records(user_id, created_at)`);
    Logger.info('[迁移] 表 fusion_usage_records 已就绪');

    // 插入默认 Fusion 配置（如果不存在或配置无效）
    const defaultConfig = await pool.query(`SELECT id, panel_models, judge_model_id FROM fusion_configs WHERE is_default = TRUE LIMIT 1`);
    let needInsert = defaultConfig.rows.length === 0;

    // 检查现有配置是否有效（panel_models 是否是有效的模型）
    if (!needInsert && defaultConfig.rows[0]) {
      const config = defaultConfig.rows[0];
      const panelModels = config.panel_models || [];
      // 检查第一个 panel 模型是否存在
      if (panelModels.length > 0) {
        const firstModel = await pool.query("SELECT id FROM models WHERE (id = $1 OR upstream_model_id = $1 OR alias = $1) AND enabled = TRUE", [panelModels[0]]);
        if (firstModel.rows.length === 0) {
          // 模型不存在，删除旧配置
          await pool.query('DELETE FROM fusion_configs WHERE id = $1', [config.id]);
          needInsert = true;
          Logger.info('[迁移] 旧 Fusion 配置无效，将重新创建');
        }
      }
    }

    if (needInsert) {
      // 查找可用的模型 ID
      const claudeSonnet = await pool.query("SELECT upstream_model_id FROM models WHERE upstream_model_id LIKE 'claude-sonnet%' AND enabled = TRUE LIMIT 1");
      const gptModel = await pool.query("SELECT upstream_model_id FROM models WHERE upstream_model_id LIKE 'gpt%' AND enabled = TRUE LIMIT 1");
      const geminiModel = await pool.query("SELECT upstream_model_id FROM models WHERE upstream_model_id LIKE 'gemini%' AND enabled = TRUE LIMIT 1");

      const panelModels = [
        claudeSonnet.rows[0]?.upstream_model_id || 'claude-sonnet-4-20250514',
        gptModel.rows[0]?.upstream_model_id || 'gpt-5.5',
        geminiModel.rows[0]?.upstream_model_id || 'gemini-2.5-pro'
      ];
      const judgeModel = claudeSonnet.rows[0]?.upstream_model_id || 'claude-sonnet-4-20250514';

      await pool.query(`
        INSERT INTO fusion_configs (name, description, panel_models, judge_model_id, outer_model_id, is_default, enabled)
        VALUES ('general', '通用 Fusion 配置', $1::jsonb, $2, $2, TRUE, TRUE)
      `, [JSON.stringify(panelModels), judgeModel]);
      Logger.info('[迁移] 已插入默认 Fusion 配置');
    }
  } catch (err) {
    Logger.error(`[迁移] Fusion 表迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 users 添加 API 签名设置字段 ==========
async function ensureApiSignatureColumns() {
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS api_signature_enabled BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE users ALTER COLUMN api_signature_enabled SET DEFAULT FALSE`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS api_signature_template TEXT DEFAULT ''`);
    await pool.query(`ALTER TABLE users ALTER COLUMN api_signature_template SET DEFAULT ''`);
    Logger.info('[迁移] users 表 API 签名字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] users API 签名字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 api_keys 添加独立签名设置字段 ==========
async function ensureApiKeySignatureColumns() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS signature_enabled BOOLEAN DEFAULT NULL`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS signature_template TEXT DEFAULT NULL`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS quota_warning_enabled BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE api_keys ALTER COLUMN quota_warning_enabled SET DEFAULT FALSE`);
    Logger.info('[迁移] api_keys 表独立签名字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_keys 签名字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 api_keys 添加启用/调度字段 ==========
async function ensureApiKeyEnabledColumns() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS enabled BOOLEAN DEFAULT TRUE`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS schedule_enabled BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS schedule_on_time TIME`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS schedule_off_time TIME`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS schedule_days INTEGER[] DEFAULT '{0,1,2,3,4,5,6}'`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS schedule_timezone VARCHAR(50) DEFAULT 'Asia/Shanghai'`);
    Logger.info('[迁移] api_keys 表启用/调度字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_keys 启用/调度字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 api_keys 添加吞图字段 ==========
async function ensureApiKeySwallowImages() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS swallow_images BOOLEAN DEFAULT FALSE`);
    Logger.info('[迁移] api_keys 表 swallow_images 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_keys swallow_images 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 api_keys 添加隐私脱敏覆盖字段 ==========
async function ensureApiKeyMaskMode() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS mask_mode VARCHAR(16) DEFAULT 'inherit'`);
    Logger.info('[迁移] api_keys 表 mask_mode 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_keys mask_mode 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 users 添加个人隐私脱敏配置 ==========
async function ensureUserMaskingConfig() {
  try {
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS masking_config JSONB DEFAULT NULL`);
    Logger.info('[迁移] users 表 masking_config 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] users masking_config 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

async function ensureApiKeyCrewRouterCommands() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS crewrouter_commands BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE api_keys ALTER COLUMN crewrouter_commands SET DEFAULT FALSE`);
    Logger.info('[迁移] api_keys 表 crewrouter_commands 字段已就绪（默认关闭，新建 Key 默认禁止）');
  } catch (err) {
    Logger.error(`[迁移] api_keys crewrouter_commands 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

async function ensureApiKeyPermissions() {
  try {
    const { defaultPermissions, DEFAULT_PERMISSION_IDS } = require('../../utils/api-key-permissions');
    const existing = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'api_keys' AND column_name = 'permissions'`
    );
    if (existing.rows.length === 0) {
      // 先允许 NULL，回填后再收紧；避免 ADD COLUMN DEFAULT 把旧 Key 静默清空。
      await pool.query(`ALTER TABLE api_keys ADD COLUMN permissions JSONB`);
    }
    await pool.query(
      `UPDATE api_keys SET permissions = $1::jsonb WHERE permissions IS NULL`,
      [JSON.stringify(defaultPermissions())]
    );
    await pool.query(`ALTER TABLE api_keys ALTER COLUMN permissions SET DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE api_keys ALTER COLUMN permissions SET NOT NULL`);

    // 一次性迁移：为所有历史 Key 打开网关权限（gateway.*），
    // 否则升级后所有存量 Key 都会因为权限为空而无法发起网关请求。
    const migrationKey = 'migration_open_api_key_gateway_permissions_v1';
    const migration = await pool.query('SELECT 1 FROM settings WHERE key = $1', [migrationKey]);
    if (migration.rows.length === 0) {
      const updated = await pool.query(
        `UPDATE api_keys
            SET permissions = (
              SELECT jsonb_agg(DISTINCT elem)
                FROM jsonb_array_elements_text(COALESCE(permissions, '[]'::jsonb) || $1::jsonb) AS elem
            )`,
        [JSON.stringify(DEFAULT_PERMISSION_IDS)]
      );
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        [migrationKey, JSON.stringify({ updated: updated.rowCount, at: new Date().toISOString() })]
      );
      Logger.info(`[迁移] 已为 ${updated.rowCount} 个 API Key 打开网关权限（含 gateway.messages）`);
    }

    // 增量授权：Gemini / Interactions 权限加入默认网关组后，为存量 Key 补齐。
    const migrationKeyV2 = 'migration_open_api_key_gateway_permissions_v2';
    const migrationV2 = await pool.query('SELECT 1 FROM settings WHERE key = $1', [migrationKeyV2]);
    if (migrationV2.rows.length === 0) {
      const updatedV2 = await pool.query(
        `UPDATE api_keys
            SET permissions = (
              SELECT jsonb_agg(DISTINCT elem)
                FROM jsonb_array_elements_text(COALESCE(permissions, '[]'::jsonb) || $1::jsonb) AS elem
            )`,
        [JSON.stringify(DEFAULT_PERMISSION_IDS)]
      );
      await pool.query(
        'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [migrationKeyV2, JSON.stringify({ updated: updatedV2.rowCount, at: new Date().toISOString() })]
      );
      Logger.info(`[迁移] 已为 ${updatedV2.rowCount} 个 API Key 补齐 gateway.gemini 权限`);
    }
    Logger.info('[迁移] api_keys 表 permissions 字段已就绪（网关权限默认开启）');
  } catch (err) {
    Logger.error(`[迁移] api_keys permissions 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：API Key 每用户独立排序表（Co-Key 顺序不共享） ==========
async function ensureApiKeyUserOrders() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_key_user_orders (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, api_key_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_api_key_user_orders_user ON api_key_user_orders(user_id, sort_order)`);
    // 历史数据回填：把 api_keys.sort_order（原全局排序）拷贝为各归属/成员用户的个人顺序
    await pool.query(`
      INSERT INTO api_key_user_orders (user_id, api_key_id, sort_order)
      SELECT ak.user_id, ak.id, COALESCE(ak.sort_order, 2147483647)
      FROM api_keys ak
      WHERE NOT EXISTS (
        SELECT 1 FROM api_key_user_orders o WHERE o.user_id = ak.user_id AND o.api_key_id = ak.id
      )
    `);
    await pool.query(`
      INSERT INTO api_key_user_orders (user_id, api_key_id, sort_order)
      SELECT m.user_id, m.api_key_id, COALESCE(ak.sort_order, 2147483647)
      FROM api_key_members m
      JOIN api_keys ak ON ak.id = m.api_key_id
      WHERE NOT EXISTS (
        SELECT 1 FROM api_key_user_orders o WHERE o.user_id = m.user_id AND o.api_key_id = m.api_key_id
      )
    `);
    Logger.info('[迁移] api_key_user_orders 表已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_key_user_orders 迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：为 api_keys 添加排序字段（用户自定义顺序） ==========
async function ensureApiKeySortOrder() {
  try {
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0`);
    // 历史数据：按创建时间倒序初始化，保持与旧展示顺序一致
    await pool.query(`
      UPDATE api_keys SET sort_order = sub.rn
      FROM (
        SELECT id, ROW_NUMBER() OVER (ORDER BY created_at DESC) - 1 AS rn
        FROM api_keys
        WHERE sort_order = 0 OR sort_order IS NULL
      ) sub
      WHERE api_keys.id = sub.id
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_api_keys_user_sort ON api_keys(user_id, sort_order)`);
    Logger.info('[迁移] api_keys 表 sort_order 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_keys sort_order 字段迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：注入提示词（条目表 + Key 绑定表） ==========
async function ensureInjectPromptsTable() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inject_prompts (
        id BIGSERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        content TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`ALTER TABLE inject_prompts ALTER COLUMN enabled SET DEFAULT FALSE`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_inject_prompts_user ON inject_prompts(user_id, enabled, sort_order)`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inject_prompt_key_bindings (
        prompt_id BIGINT NOT NULL REFERENCES inject_prompts(id) ON DELETE CASCADE,
        api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        PRIMARY KEY (prompt_id, api_key_id)
      )
    `);
    Logger.info('[迁移] inject_prompts 注入提示词表已就绪');
  } catch (err) {
    Logger.error(`[迁移] inject_prompts 表迁移跳过: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：api_keys.key_group 列 ==========
async function ensureApiKeyGroupsColumn() {
  await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS key_group VARCHAR(100) NOT NULL DEFAULT ''`);
}

// ========== 自动迁移：API Key 可恢复明文（AES-256-GCM 密文列） ==========
async function ensureApiKeyEncryptedSecretColumn() {
  try {
    if (!(await tableExists('api_keys'))) return;
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS key_encrypted TEXT`);
    Logger.info('[迁移] api_keys 表 key_encrypted 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] API Key 密文列迁移失败: ${err.message}`);
    throw err;
  }
}

// ========== 自动迁移：旧 API Key 明文回填哈希 ==========
// 只补 key_hash，不删除 key_value；旧 Key 在宽限期内仍可按明文鉴权。
async function ensureApiKeyHashBackfill() {
  try {
    if (!(await tableExists('api_keys'))) return;
    const { sha256Hex } = require('../../utils/key-hash');
    const rows = await pool.query(
      `SELECT id, key_value FROM api_keys
       WHERE key_value IS NOT NULL AND key_value <> ''
         AND (key_hash IS NULL OR key_hash = '')`
    );
    for (const row of rows.rows) {
      await pool.query('UPDATE api_keys SET key_hash = $1 WHERE id = $2', [sha256Hex(row.key_value), row.id]);
    }
    if (rows.rowCount > 0) Logger.info(`[迁移] 已回填 ${rows.rowCount} 条 API Key 哈希`);
  } catch (err) {
    Logger.error(`[迁移] API Key 哈希回填失败: ${err.message}`);
    throw err;
  }
}

async function tableExists(name) {
  const result = await pool.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
    [name]
  );
  return result.rows.length > 0;
}

async function ensureApiKeyGithubOidcColumns() {
  try {
    if (!(await tableExists('api_keys'))) return;
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS github_oidc_enabled BOOLEAN DEFAULT FALSE`);
    await pool.query(`ALTER TABLE api_keys ALTER COLUMN github_oidc_enabled SET DEFAULT FALSE`);
    await pool.query(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS github_oidc_repositories JSONB DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE api_keys ALTER COLUMN github_oidc_repositories SET DEFAULT '[]'::jsonb`);
    await pool.query(`UPDATE api_keys SET github_oidc_repositories = '[]'::jsonb WHERE github_oidc_repositories IS NULL`);
    Logger.info('[迁移] api_keys 表 GitHub Actions OIDC 字段已就绪');
  } catch (err) {
    Logger.error(`[迁移] api_keys GitHub OIDC 字段迁移失败: ${err.message}`);
    throw err;
  }
}

module.exports = { ensureApiKeyGithubOidcColumns, ensureApiKeyGroupsColumn, ensureApiKeyHashBackfill, ensureApiKeyEncryptedSecretColumn, ensureApiKeyModelsTable, ensureApiKeyModelRouteParametersTable, ensureApiKeyRequestModelBindingsTable, ensureApiKeyHarnessModelsTable, ensureApiKeyMembersTable, ensureOperationLogsTable, ensureKeyTagsTables, ensureApiKeyFusionConfig, ensureApiKeyFusionEnabled, ensureFusionTables, ensureApiSignatureColumns, ensureApiKeySignatureColumns, ensureApiKeyEnabledColumns, ensureApiKeySwallowImages, ensureApiKeyMaskMode, ensureUserMaskingConfig, ensureApiKeyCrewRouterCommands, ensureApiKeyPermissions, ensureApiKeyUserOrders, ensureApiKeySortOrder, ensureInjectPromptsTable };
