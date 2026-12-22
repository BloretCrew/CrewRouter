'use strict';

// 路由组（Routing Groups）：命名模型组合（请求名 group/<id>），带成员顺序、
// 路由策略（order / fastest / rotate / weighted）、条件规则与模板自动跟随。
// 表结构集中在此，init-db.js 与测试共用。

async function ensureRoutingGroupSchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS routing_groups (
      id VARCHAR(100) PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      routing VARCHAR(32) NOT NULL DEFAULT 'order',
      members JSONB NOT NULL DEFAULT '[]'::jsonb,
      rules JSONB NOT NULL DEFAULT '[]'::jsonb,
      classifier_model_id VARCHAR(100) NOT NULL DEFAULT '',
      template VARCHAR(32) NOT NULL DEFAULT '',
      rotate_cursor INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_routing_groups_user ON routing_groups(user_id);
  `);
  // 供应商计费方式：'' 自动 / 'plan' 订阅或 Token 套餐 / 'payg' 按量付费（plan 模板与卡片标识）
  await db.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_kind VARCHAR(16) NOT NULL DEFAULT ''`);
  // 模型目录元数据（模板按价格/发布日期/能力推导强弱与便宜模型）
  await db.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS release_date DATE`);
  await db.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS reasoning BOOLEAN`);
  await db.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS supports_images BOOLEAN`);
  // API Key 的模型队列 / Harness 绑定 / 请求名映射可指向路由组引用（group/<id>），
  // 这些引用不是 models 表中的行，因此移除对 models 的外键约束（清理由删除逻辑负责）。
  for (const [table, constraint] of [
    ['api_key_models', 'api_key_models_model_id_fkey'],
    ['api_key_harness_models', 'api_key_harness_models_model_id_fkey'],
    ['api_key_request_model_bindings', 'api_key_request_model_bindings_model_id_fkey'],
  ]) {
    await db.query(`ALTER TABLE IF EXISTS ${table} DROP CONSTRAINT IF EXISTS ${constraint}`);
  }
}

module.exports = { ensureRoutingGroupSchema };
