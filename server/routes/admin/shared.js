'use strict';

// 管理端 跨域公用辅助函数与常量：只依赖工具模块，不接触 router。

const { clearDisabledModelBindings, invalidateModelKeyCaches } = require('../../utils/model-access-cleanup');
const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { requireTeamEdition, loadPersistedEdition } = require('../../utils/instance-edition');
const { MONEY_FACTOR, addMoney, compareMoney, moneyMicrosToString, moneyToString, toMoneyMicros } = require('../../utils/money');
const { addModelsToFrontierTeams: addModelsToFrontierTeamsIfEnabled } = require('../../utils/frontier-auto-add');

const requireTeamAdminEdition = requireTeamEdition(() => loadPersistedEdition(pool));

const USER_BALANCE_DB_UNIT = MONEY_FACTOR / 10000n;

function normalizeRedemptionMoney(value, { allowZero = false, maxMicros }) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  try {
    const micros = toMoneyMicros(value);
    if ((allowZero ? micros < 0n : micros <= 0n)
        || micros > maxMicros
        || micros % USER_BALANCE_DB_UNIT !== 0n) return null;
    return moneyMicrosToString(micros);
  } catch (_) {
    return null;
  }
}

/**
 * 按系统开关将模型挂载到所有前沿 Team；仅补缺失映射。
 * @param {string|string[]} modelIds
 * @returns {Promise<number>} 新插入的映射行数
 */
async function addModelsToFrontierTeams(modelIds) {
  const added = await addModelsToFrontierTeamsIfEnabled(pool, modelIds);
  if (added > 0) Logger.info(`[前沿Team] 自动新增 ${added} 条模型映射`);
  return added;
}

// 确保 key_mode 列存在（兼容迁移未完成的情况）
let _keyModeColumnExists = null;

async function ensureKeyModeColumn() {
  if (_keyModeColumnExists === true) return;
  try {
    const col = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'providers' AND column_name = 'key_mode'`
    );
    if (col.rows.length === 0) {
      await pool.query(`ALTER TABLE providers ADD COLUMN key_mode VARCHAR(20) DEFAULT 'fixed'`);
      await pool.query(`ALTER TABLE providers ADD COLUMN key_script TEXT DEFAULT ''`);
      await pool.query(`ALTER TABLE providers ADD COLUMN key_refresh_interval INTEGER DEFAULT 3600`);
      Logger.info('[供应商保存] 已自动添加 key_mode/key_script/key_refresh_interval 列');
    }
    _keyModeColumnExists = true;
  } catch (err) {
    Logger.warn(`[供应商保存] 检查 key_mode 列失败: ${err.message}`);
  }
}

/**
 * 彻底删除一批模型及其所有关联引用。
 * @param {import('pg').PoolClient|import('pg').Pool} db
 * @param {string[]} modelIds
 */
async function purgeModelsCompletely(db, modelIds) {
  if (!modelIds || modelIds.length === 0) return 0;

  const keyIds = await clearDisabledModelBindings(db, modelIds, invalidateModelKeyCaches);
  invalidateModelKeyCaches(keyIds);

  // 1) Team 关联
  await db.query('DELETE FROM team_models WHERE model_id = ANY($1)', [modelIds]);
  // 2) API Key 模型映射
  await db.query('DELETE FROM api_key_models WHERE model_id = ANY($1)', [modelIds]);
  // 2b) API Key 按 Harness 单独绑定
  await db.query('DELETE FROM api_key_harness_models WHERE model_id = ANY($1)', [modelIds]).catch(() => {});
  // 3) 清空或提升 Key 当前绑定模型（队列中有剩余则升为首选）
  await db.query(
    `UPDATE api_keys ak
     SET current_model_id = (
       SELECT akm.model_id FROM api_key_models akm
       WHERE akm.api_key_id = ak.id
       ORDER BY akm.sort_order ASC, akm.id ASC
       LIMIT 1
     )
     WHERE ak.current_model_id = ANY($1)`,
    [modelIds]
  );
  // 4) 清空 Fusion 相关绑定
  await db.query(
    `UPDATE api_keys SET fusion_judge_model_id = NULL
     WHERE fusion_judge_model_id = ANY($1::text[])`,
    [modelIds]
  );
  await db.query(
    `UPDATE api_keys SET fusion_outer_model_id = NULL
     WHERE fusion_outer_model_id = ANY($1::text[])`,
    [modelIds]
  );
  await db.query(
    `UPDATE api_keys
     SET fusion_panel_models = COALESCE((
       SELECT jsonb_agg(elem)
       FROM jsonb_array_elements_text(COALESCE(fusion_panel_models, '[]'::jsonb)) AS elem
       WHERE NOT (elem = ANY($1::text[]))
     ), '[]'::jsonb)
     WHERE fusion_panel_models IS NOT NULL
       AND fusion_panel_models <> '[]'::jsonb
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(fusion_panel_models) e
         WHERE e = ANY($1::text[])
       )`,
    [modelIds]
  );
  // 5) 其它模型上的思考路由引用
  await db.query(
    `UPDATE models SET thinking_model_id = '' WHERE thinking_model_id = ANY($1::text[])`,
    [modelIds]
  );
  await db.query(
    `UPDATE models SET non_thinking_model_id = '' WHERE non_thinking_model_id = ANY($1::text[])`,
    [modelIds]
  );
  // 6) Fusion 配置中的引用
  await db.query(
    `UPDATE fusion_configs SET judge_model_id = '' WHERE judge_model_id = ANY($1::text[])`,
    [modelIds]
  );
  await db.query(
    `UPDATE fusion_configs SET outer_model_id = '' WHERE outer_model_id = ANY($1::text[])`,
    [modelIds]
  );
  await db.query(
    `UPDATE fusion_configs
     SET panel_models = COALESCE((
       SELECT jsonb_agg(elem)
       FROM jsonb_array_elements_text(COALESCE(panel_models, '[]'::jsonb)) AS elem
       WHERE NOT (elem = ANY($1::text[]))
     ), '[]'::jsonb)
     WHERE panel_models IS NOT NULL
       AND panel_models <> '[]'::jsonb
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(panel_models) e
         WHERE e = ANY($1::text[])
       )`,
    [modelIds]
  );
  // 7) 模型测试结果
  try {
    await db.query('DELETE FROM model_test_results WHERE model_id = ANY($1)', [modelIds]);
  } catch (e) {
    Logger.warn(`[purgeModels] 清理 model_test_results 跳过: ${e.message}`);
  }
  // 8) 用量记录：保留历史，仅解除模型外键
  await db.query(
    'UPDATE usage_records SET model_id = NULL WHERE model_id = ANY($1)',
    [modelIds]
  );
  // 9) 删除模型（级联其余 ON DELETE CASCADE 表）
  await db.query('DELETE FROM models WHERE id = ANY($1)', [modelIds]);
  return modelIds.length;
}

/**
 * 清理供应商已不存在的孤立模型（历史数据修复）
 * @returns {Promise<number>} 删除的模型数
 */
async function cleanupOrphanedModels() {
  const result = await pool.query(`
    SELECT m.id FROM models m
    LEFT JOIN providers p ON m.provider = p.id
    WHERE p.id IS NULL
  `);
  const modelIds = result.rows.map(r => r.id);
  if (modelIds.length === 0) return 0;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const n = await purgeModelsCompletely(client, modelIds);
    await client.query('COMMIT');
    return n;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  USER_BALANCE_DB_UNIT,
  _keyModeColumnExists,
  addModelsToFrontierTeams,
  cleanupOrphanedModels,
  ensureKeyModeColumn,
  normalizeRedemptionMoney,
  purgeModelsCompletely,
  requireTeamAdminEdition,
};
