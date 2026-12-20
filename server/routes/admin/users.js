'use strict';

// 管理端 子路由：users

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { attachBenchmarkRankings, normalizeExternalRankings } = require('../../utils/benchmark-rankings');
const { attachModelSeriesIcons } = require('../../utils/model-series');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { normalizeEmail, isUniqueViolation } = require('../../utils/user-identity');
const { MONEY_FACTOR, addMoney, compareMoney, moneyMicrosToString, moneyToString, toMoneyMicros } = require('../../utils/money');

const { USER_BALANCE_DB_UNIT, requireTeamAdminEdition } = require('./shared');
const cloudWorkers = require('../../utils/cloud-agent-workers');
const { loadCloudAgentHostConfig } = require('../../utils/cloud-agent-host-config');

function ceilDivide(numerator, denominator) {
  return (numerator + denominator - 1n) / denominator;
}

function netRefundableMicros(grossAmount, feeRate) {
  const grossMicros = toMoneyMicros(grossAmount);
  const feeMicros = toMoneyMicros(feeRate);
  const denominator = MONEY_FACTOR + feeMicros;
  if (grossMicros < 0n || feeMicros < 0n || denominator <= 0n) {
    throw new Error('兑换码余额或手续费数据无效');
  }
  return (grossMicros * MONEY_FACTOR) / denominator;
}

// 获取数据库运行信息，仅向管理员公开统计指标，不包含连接凭据。
router.get('/database-stats', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [databaseResult, tablesResult, connectionsResult] = await Promise.all([
      pool.query(`
        SELECT current_database() AS name, pg_database_size(current_database()) AS size_bytes,
               current_setting('server_version') AS version, pg_postmaster_start_time() AS started_at,
               blks_hit, blks_read, xact_commit, xact_rollback, deadlocks, stats_reset
        FROM pg_stat_database WHERE datname = current_database()
      `),
      pool.query(`
        SELECT schemaname, relname AS name, pg_total_relation_size(relid) AS size_bytes,
               pg_indexes_size(relid) AS index_bytes, n_live_tup AS estimated_rows,
               n_dead_tup AS estimated_dead_rows, last_autovacuum, last_vacuum
        FROM pg_stat_user_tables
        ORDER BY size_bytes DESC NULLS LAST, schemaname, relname
        LIMIT 10
      `),
      pool.query(`
        WITH activity AS (
          SELECT datname = current_database() AS local, backend_type = 'client backend' AS client,
                 state, wait_event_type
          FROM pg_stat_activity
        )
        SELECT count(*) FILTER (WHERE local)::int AS active,
               count(*) FILTER (WHERE local AND client)::int AS database_total,
               count(*) FILTER (WHERE client)::int AS instance_total,
               count(*) FILTER (WHERE local AND client AND state = 'active')::int AS running,
               count(*) FILTER (WHERE local AND client AND state = 'idle')::int AS idle,
               count(*) FILTER (WHERE local AND client AND state IN ('idle in transaction', 'idle in transaction (aborted)'))::int AS idle_in_transaction,
               count(*) FILTER (WHERE local AND client AND wait_event_type = 'Lock')::int AS waiting_on_lock,
               count(*) FILTER (WHERE local AND client AND state IS NULL)::int AS unknown,
               current_setting('max_connections')::int AS max
        FROM activity
      `),
    ]);
    const database = databaseResult.rows[0];
    const blocksHit = Number(database.blks_hit);
    const blocksRead = Number(database.blks_read);
    res.set('Cache-Control', 'no-store').json({
      name: database.name,
      size_bytes: Number(database.size_bytes),
      version: database.version,
      started_at: database.started_at,
      activity: {
        cache_hit_ratio: blocksHit + blocksRead > 0 ? blocksHit / (blocksHit + blocksRead) : null,
        commits: Number(database.xact_commit),
        rollbacks: Number(database.xact_rollback),
        deadlocks: Number(database.deadlocks),
        stats_reset: database.stats_reset,
      },
      tables: tablesResult.rows.filter(row => row.size_bytes !== null).map(row => ({
        schema: row.schemaname,
        name: row.name,
        size_bytes: Number(row.size_bytes),
        index_bytes: Number(row.index_bytes),
        estimated_rows: Number(row.estimated_rows),
        estimated_dead_rows: Number(row.estimated_dead_rows),
        last_vacuum_at: [row.last_autovacuum, row.last_vacuum].filter(Boolean).sort((a, b) => b - a)[0] ?? null,
      })),
      connections: connectionsResult.rows[0],
      updated_at: new Date().toISOString(),
    });
  } catch (error) {
    Logger.error('[数据库信息] 获取失败:', error);
    res.status(500).json({ error: '数据库信息获取失败' });
  }
});

// 获取所有用户列表（支持可选分页：?page=&limit=&q=）
router.get('/users', requireAuth, requireAdmin, requireTeamAdminEdition, async (req, res) => {
  try {
    const baseFrom = `
       FROM users u
       LEFT JOIN teams t ON u.team_id = t.id`;
    const selectCols = `
       SELECT u.id, u.username, u.email, u.email_verified, u.avatar, u.balance, u.refund_balance,
              u.is_admin, u.tags, u.rate_limit_rpm, u.rate_limit_tpm, u.created_at,
              u.cloud_agent_enabled, u.cloud_agent_mode, u.cloud_agent_workspace_quota_mb,
              u.team_id, t.name AS team_name`;

    // 无 page 参数时保持旧行为（全量数组），兼容成员选择等场景
    if (req.query.page === undefined) {
      const result = await pool.query(`${selectCols} ${baseFrom} ORDER BY u.created_at DESC`);
      return res.json(result.rows);
    }

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
    const offset = (page - 1) * limit;
    const q = (req.query.q || '').trim();

    let where = '';
    const params = [];
    if (q) {
      where = ` WHERE (u.username ILIKE $1 OR u.email ILIKE $1)`;
      params.push(`%${q}%`);
    }

    const countResult = await pool.query(`SELECT COUNT(*)::int AS count ${baseFrom} ${where}`, params);
    const total = countResult.rows[0].count;

    const statsResult = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE u.is_admin)::int AS admin_count,
         COUNT(*) FILTER (WHERE u.email_verified)::int AS verified_count,
         COALESCE(SUM(u.balance), 0)::float AS total_balance
       ${baseFrom} ${where}`,
      params
    );

    const listParams = [...params, limit, offset];
    const limIdx = params.length + 1;
    const offIdx = params.length + 2;
    const result = await pool.query(
      `${selectCols} ${baseFrom} ${where} ORDER BY u.created_at DESC LIMIT $${limIdx} OFFSET $${offIdx}`,
      listParams
    );

    const s = statsResult.rows[0] || {};
    res.json({
      items: result.rows,
      total,
      page,
      limit,
      stats: {
        adminCount: s.admin_count || 0,
        verifiedCount: s.verified_count || 0,
        totalBalance: parseFloat(s.total_balance || 0)
      }
    });
  } catch (error) {
    Logger.error('[获取用户列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新用户状态（仅更新请求体中显式提供的字段，避免部分更新覆盖 is_admin 等关键属性）
router.put('/users/:id', requireAuth, requireAdmin, requireTeamAdminEdition, auditMiddleware(ACTIONS.ADMIN_USER_UPDATE, {
  resourceType: 'user',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新用户 #${req.params.id}`,
  detailsFrom: (req) => ({
    username: req.body?.username, is_admin: req.body?.is_admin, balance: req.body?.balance, team_id: req.body?.team_id,
    cloudAgentEnabled: req.body?.cloudAgentEnabled, cloudAgentMode: req.body?.cloudAgentMode,
    cloudAgentWorkspaceQuotaMb: req.body?.cloudAgentWorkspaceQuotaMb,
  }),
}), async (req, res) => {
  const {
    email, email_verified, isAdmin, balance, tags, rate_limit_rpm, rate_limit_tpm, team_id,
    cloudAgentEnabled, cloudAgentMode, cloudAgentWorkspaceQuotaMb,
  } = req.body;
  if (Object.prototype.hasOwnProperty.call(req.body, 'group_id')) return res.status(400).json({ error: '请使用 team_id 设置唯一 Team 归属' });
  if (Object.prototype.hasOwnProperty.call(req.body, 'refundBalance')) {
    return res.status(400).json({ error: '可退款余额由兑换码余额明细维护，请使用退款功能调整' });
  }
  const userId = req.params.id;

  if (balance !== undefined && (typeof balance !== 'number' || isNaN(balance) || balance < 0 || balance >= 1000000)) {
    return res.status(400).json({ error: '余额必须是 0 到 999999.9999 之间的数字' });
  }
  try {
    const hostConfig = await loadCloudAgentHostConfig();
    const rootlessHost = hostConfig?.rootless === true;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (isAdmin !== undefined && !isAdmin) {
        // CRWR / ADMN: every future operation that reduces the administrator
        // set must share this transaction lock, before any Team or User locks.
        const adminLockNamespace = 0x43525752;
        const adminMembershipLock = 0x41444d4e;
        await client.query('SELECT pg_advisory_xact_lock($1, $2)', [adminLockNamespace, adminMembershipLock]);
      }
      if (team_id !== undefined && team_id !== null && team_id !== '') {
        const team = await client.query('SELECT id FROM teams WHERE id = $1 FOR SHARE', [team_id]);
        if (!team.rows.length) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Team 不存在' });
        }
      }
      const target = await client.query(
        'SELECT id, is_admin, cloud_agent_enabled, cloud_agent_mode, cloud_agent_workspace_quota_mb FROM users WHERE id = $1 FOR UPDATE',
        [userId]
      );
      if (target.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: '用户不存在' });
      }
      const effectiveEnabled = cloudAgentEnabled !== undefined
        ? cloudAgentEnabled
        : target.rows[0].cloud_agent_enabled === true;
      const effectiveQuota = cloudAgentWorkspaceQuotaMb !== undefined
        ? Number(cloudAgentWorkspaceQuotaMb)
        : Number(target.rows[0].cloud_agent_workspace_quota_mb ?? 512);
      if (effectiveEnabled && rootlessHost && effectiveQuota > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: '当前云端 Worker 宿主使用 rootless Podman，不支持磁盘配额。请将工作区配额设为 0（不限制），或先切换到支持 XFS prjquota 的 rootful 宿主。',
          code: 'cloud_agent_quota_unsupported',
        });
      }
      let normalizedEmail;
      if (email !== undefined) {
        try { normalizedEmail = normalizeEmail(email); } catch (error) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: error.message });
        }
      }
      const sets = [];
      const params = [userId];
      let idx = 2;

      if (email !== undefined) {
        sets.push(`email = $${idx++}`);
        params.push(normalizedEmail);
      }
      if (email_verified !== undefined) {
        sets.push(`email_verified = $${idx++}`);
        params.push(!!email_verified);
      }
    if (isAdmin !== undefined) {
      // 取消管理员前，确保系统至少保留一名管理员
      if (!isAdmin) {
        const target = await client.query('SELECT is_admin FROM users WHERE id = $1', [userId]);
        if (target.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: '用户不存在' });
        }
        if (target.rows[0].is_admin) {
          const adminCount = await client.query(
            'SELECT COUNT(*)::int AS count FROM users WHERE is_admin = TRUE AND id != $1',
            [userId]
          );
          if ((adminCount.rows[0].count || 0) === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: '系统至少需要保留一名管理员，无法取消该用户的管理员权限' });
          }
        }
      }
      sets.push(`is_admin = $${idx++}`);
      params.push(!!isAdmin);
    }
    if (balance !== undefined) {
      sets.push(`balance = $${idx++}`);
      params.push(balance);
    }
    if (tags !== undefined) {
      sets.push(`tags = $${idx++}`);
      params.push(Array.isArray(tags) ? tags : []);
    }
    if (rate_limit_rpm !== undefined) {
      sets.push(`rate_limit_rpm = $${idx++}`);
      params.push(rate_limit_rpm || 0);
    }
    if (rate_limit_tpm !== undefined) {
      sets.push(`rate_limit_tpm = $${idx++}`);
      params.push(rate_limit_tpm || 0);
    }
    if (team_id !== undefined) {
      sets.push(`team_id = $${idx++}`);
      params.push(team_id === null || team_id === '' ? null : Number(team_id));
    }
    // 云端 Agent 授权：开启后由系统自动为该用户创建专属云端 Worker；关闭时
    // 停止并回收其 Worker。授权本身不授予用户任何本机权限。
    if (cloudAgentEnabled !== undefined) {
      if (typeof cloudAgentEnabled !== 'boolean') {
        return res.status(400).json({ error: 'cloudAgentEnabled 必须是布尔值' });
      }
      sets.push(`cloud_agent_enabled = $${idx++}`);
      params.push(cloudAgentEnabled);
    }
    if (cloudAgentMode !== undefined) {
      if (cloudAgentMode !== 'light' && cloudAgentMode !== 'sandbox') {
        return res.status(400).json({ error: 'cloudAgentMode 只能是 light 或 sandbox' });
      }
      sets.push(`cloud_agent_mode = $${idx++}`);
      params.push(cloudAgentMode);
    }
    if (cloudAgentWorkspaceQuotaMb !== undefined) {
      const quota = Number(cloudAgentWorkspaceQuotaMb);
      if (!Number.isInteger(quota) || quota < 0 || quota > 65536) {
        return res.status(400).json({ error: 'cloudAgentWorkspaceQuotaMb 必须是 0 到 65536 的整数（MB）' });
      }
      sets.push(`cloud_agent_workspace_quota_mb = $${idx++}`);
      params.push(quota);
    }

    if (sets.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '未提供任何可更新字段' });
    }

    sets.push('updated_at = CURRENT_TIMESTAMP');
    const result = await client.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $1`,
      params
    );
    if (team_id !== undefined) {
      await require('../../utils/team-membership').setUserTeam(client, userId, team_id);
    }
    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '用户不存在' });
    }
    await client.query('COMMIT');
    require('../api').invalidateUserApiKeyCache(Number(userId));

    // 云端 Worker 生命周期与授权状态同步：开启即创建专属 Worker，关闭即回收；
    // 已开通时修改模式或工作区配额也会重建 Worker 使配置生效。
    const wasEnabled = target.rows[0].cloud_agent_enabled === true;
    const prevMode = target.rows[0].cloud_agent_mode || 'light';
    const prevQuota = target.rows[0].cloud_agent_workspace_quota_mb ?? 512;
    const nextEnabled = cloudAgentEnabled !== undefined ? cloudAgentEnabled : wasEnabled;
    const mode = cloudAgentMode || prevMode;
    const quotaMb = cloudAgentWorkspaceQuotaMb ?? prevQuota;
    const workerConfigChanged = mode !== prevMode || Number(quotaMb) !== Number(prevQuota);
    if (nextEnabled && (!wasEnabled || workerConfigChanged)) {
      cloudWorkers.provisionCloudWorker(Number(userId), { mode, quotaMb })
        .catch(error => Logger.error(`[云端 Worker] 开通异常 user=${userId}: ${error.message}`));
    } else if (!nextEnabled && wasEnabled) {
      cloudWorkers.teardownCloudWorker(Number(userId))
        .catch(error => Logger.error(`[云端 Worker] 回收异常 user=${userId}: ${error.message}`));
    }
    res.json({ success: true });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    if (isUniqueViolation(error)) return res.status(409).json({ error: '邮箱或用户标识已被其他用户使用' });
    Logger.error('[更新用户状态] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 云端 Worker 状态：管理员在用户设置里查看该用户的 Worker 是否就绪
router.get('/users/:id/cloud-agent', requireAuth, requireAdmin, async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) return fail(res, 400, 'invalid_user', '用户标识无效');
  try {
    const status = await cloudWorkers.cloudWorkerStatus(userId);
    return res.json({ status: status || null, enabled: !!status && status.status !== 'disabled' });
  } catch (error) {
    Logger.error('[云端 Worker 状态] 错误:', error);
    return res.status(500).json({ error: '服务器错误' });
  }
});

// 立即开通/重建云端 Worker：授权已开启但 Worker 未就绪时使用
router.post('/users/:id/cloud-agent/provision', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_USER_UPDATE, {
  resourceType: 'user',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `开通用户 #${req.params.id} 的云端 Worker`,
}), async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) return fail(res, 400, 'invalid_user', '用户标识无效');
  const user = await pool.query('SELECT id, cloud_agent_enabled, cloud_agent_mode, cloud_agent_workspace_quota_mb FROM users WHERE id = $1', [userId]);
  if (!user.rows[0]) return fail(res, 404, 'user_not_found', '用户不存在');
  if (user.rows[0].cloud_agent_enabled !== true) {
    return fail(res, 409, 'cloud_agent_disabled', '请先为该用户开通云端 Agent 授权');
  }
  const mode = req.body?.mode === 'sandbox' ? 'sandbox' : (user.rows[0].cloud_agent_mode || 'light');
  const quotaMb = Number.isInteger(Number(req.body?.quotaMb))
    ? Number(req.body.quotaMb)
    : (user.rows[0].cloud_agent_workspace_quota_mb ?? 512);
  const result = await cloudWorkers.provisionCloudWorker(userId, { mode, quotaMb });
  if (!result.ok) return fail(res, 502, 'cloud_agent_provision_failed', result.error || '云端 Worker 开通失败');
  return res.json({ success: true, ...result });
});

// 回收云端 Worker：停止容器并吊销该用户的连接器与模型 Key
router.post('/users/:id/cloud-agent/teardown', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_USER_UPDATE, {
  resourceType: 'user',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `回收用户 #${req.params.id} 的云端 Worker`,
}), async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) return fail(res, 400, 'invalid_user', '用户标识无效');
  try {
    const result = await cloudWorkers.teardownCloudWorker(userId);
    return res.json({ success: true, ...result });
  } catch (error) {
    Logger.error('[云端 Worker 回收] 错误:', error);
    return res.status(500).json({ error: '服务器错误' });
  }
});

// 管理员退款：从用户可退款余额中扣除（按手续费从高到低）
router.post('/users/:id/refund', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_USER_REFUND, {
  resourceType: 'user',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `退款用户 #${req.params.id}`,
  detailsFrom: (req) => ({ refund_amount: req.body?.refundAmount }),
}), async (req, res) => {
  const { refundAmount } = req.body;
  const userId = req.params.id;

  if (typeof refundAmount !== 'number' || !Number.isFinite(refundAmount) || refundAmount <= 0 || refundAmount >= 1000000
      || !/^\d+(?:\.\d{1,2})?$/.test(String(refundAmount))) {
    return res.status(400).json({ error: '退款金额必须为 0 到 999999.99 之间、最多 2 位小数的有限数字' });
  }

  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // refund_balance 是 user_code_balances.amount 的汇总；锁用户行以与扣费流程保持一致的锁顺序。
      const userResult = await client.query('SELECT refund_balance FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (userResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: '用户不存在' });
      }

      const codeBalances = await client.query(
        `SELECT ucb.id, ucb.amount::text AS amount, ucb.fee_rate::text AS fee_rate, rc.code
         FROM user_code_balances ucb
         LEFT JOIN redemption_codes rc ON rc.id = ucb.code_id
         WHERE ucb.user_id = $1
         ORDER BY ucb.fee_rate DESC, ucb.id ASC
         FOR UPDATE OF ucb`,
        [userId]
      );
      let detailBalance = '0';
      let availableNetMicros = 0n;
      for (const row of codeBalances.rows) {
        if (row.code == null) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: '兑换码余额明细关联不存在，已暂停退款；请先完成余额对账' });
        }
        if (compareMoney(row.amount, 0) < 0 || compareMoney(row.fee_rate, 0) < 0) {
          await client.query('ROLLBACK');
          return res.status(409).json({ error: '兑换码余额明细包含负数，已暂停退款；请先完成余额对账' });
        }
        detailBalance = addMoney(detailBalance, row.amount);
        availableNetMicros += netRefundableMicros(row.amount, row.fee_rate);
      }

      const userRefundBalance = moneyToString(userResult.rows[0].refund_balance || 0);
      if (compareMoney(detailBalance, userRefundBalance) !== 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '用户可退款汇总与兑换码明细不一致，已暂停退款；请先完成余额对账' });
      }

      const requestedNetMicros = toMoneyMicros(refundAmount);
      if (requestedNetMicros > availableNetMicros) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `退款金额不能超过可退金额 ¥${moneyMicrosToString(availableNetMicros)}` });
      }

      let remainingNetMicros = requestedNetMicros;
      const deductions = [];
      let totalGrossDeducted = 0n;
      for (const row of codeBalances.rows) {
        if (remainingNetMicros <= 0n) break;
        const rowGrossMicros = toMoneyMicros(row.amount);
        const rowNetMicros = netRefundableMicros(row.amount, row.fee_rate);
        if (rowNetMicros <= 0n) continue;
        const requestedFromRow = rowNetMicros < remainingNetMicros ? rowNetMicros : remainingNetMicros;
        const feeMicros = toMoneyMicros(row.fee_rate);
        const denominator = MONEY_FACTOR + feeMicros;
        let grossDeductMicros = requestedFromRow === rowNetMicros
          ? rowGrossMicros
          : ceilDivide(requestedFromRow * denominator, MONEY_FACTOR);
        grossDeductMicros = ceilDivide(grossDeductMicros, USER_BALANCE_DB_UNIT) * USER_BALANCE_DB_UNIT;
        if (grossDeductMicros > rowGrossMicros) grossDeductMicros = rowGrossMicros;

        const grossDeduct = moneyMicrosToString(grossDeductMicros);
        const update = await client.query(
          `UPDATE user_code_balances
           SET amount = amount - $1, updated_at = CURRENT_TIMESTAMP
           WHERE id = $2 AND user_id = $3 AND amount >= $1`,
          [grossDeduct, row.id, userId]
        );
        if (update.rowCount !== 1) throw new Error('兑换码余额明细在退款时发生变化');

        deductions.push({
          code: row.code,
          fee_rate: Number(row.fee_rate),
          deducted: Number(moneyMicrosToString(requestedFromRow)),
          grossDeducted: Number(grossDeduct),
        });
        totalGrossDeducted += grossDeductMicros;
        remainingNetMicros -= requestedFromRow;
      }
      if (remainingNetMicros > 0n) throw new Error('退款明细不足，事务已回滚');

      const updatedBalance = await client.query(
        'SELECT COALESCE(SUM(amount), 0)::text AS total FROM user_code_balances WHERE user_id = $1',
        [userId]
      );
      const newRefundBalance = moneyToString(updatedBalance.rows[0].total);
      await client.query(
        'UPDATE users SET refund_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [newRefundBalance, userId]
      );
      await client.query('COMMIT');
      Logger.info(`[退款] 管理员退款: userId=${userId}, actualAmount=${refundAmount}, grossDeducted=${moneyMicrosToString(totalGrossDeducted)}`);
      res.json({
        success: true,
        deductions,
        actualRefundAmount: refundAmount,
        grossDeducted: Number(moneyMicrosToString(totalGrossDeducted)),
        newRefundBalance: Number(newRefundBalance),
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    Logger.error('[退款] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取用户兑换码余额明细
router.get('/users/:id/code-balances', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT ucb.id, ucb.amount, ucb.fee_rate, rc.code,
              ucb.amount / (1 + ucb.fee_rate) AS net_amount
       FROM user_code_balances ucb
       JOIN redemption_codes rc ON rc.id = ucb.code_id
       WHERE ucb.user_id = $1 AND ucb.amount > 0
       ORDER BY ucb.fee_rate DESC, ucb.id ASC`,
      [req.params.id]
    );
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取兑换码余额] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取所有模型列表
router.get('/models', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const baseFrom = `
      FROM models m
      LEFT JOIN providers p ON m.provider = p.id
      LEFT JOIN model_test_results mtr ON mtr.model_id = m.id`;
    const selectCols = `
      SELECT m.*, p.name AS provider_name, p.base_url AS provider_base_url,
             COALESCE(p.test_user_agent, '') AS provider_test_user_agent,
             mtr.ok AS test_ok, mtr.latency_ms AS test_latency_ms,
             mtr.tokens_per_second AS test_tokens_per_second,
             mtr.total_tokens AS test_total_tokens, mtr.error AS test_error,
             mtr.tested_at AS test_tested_at`;

    if (req.query.page === undefined) {
      const result = await pool.query(`${selectCols} ${baseFrom} ORDER BY m.provider, m.name`);
      for (const row of result.rows) row.manual_benchmark_rankings = normalizeExternalRankings(row.benchmark_rankings);
      await attachBenchmarkRankings(pool, result.rows);
      await attachModelSeriesIcons(pool, result.rows);
      return res.json(result.rows.map(row => ({ ...row, benchmark_rankings: normalizeExternalRankings(row.benchmark_rankings) })));
    }

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
    const offset = (page - 1) * limit;
    const q = (req.query.q || '').trim();
    // 精确 ID 查询用于从模型库打开编辑器，避免模糊搜索分页截断目标。
    const exactId = typeof req.query.id === 'string' ? req.query.id : '';
    const provider = (req.query.provider || '').trim();
    const enabled = req.query.enabled; // 'true' | 'false' | undefined
    const series = (req.query.series || '').trim();
    const test = (req.query.test || '').trim(); // pass | fail | untested

    const whereParts = [];
    const params = [];
    let idx = 1;
    if (exactId) {
      whereParts.push(`m.id = $${idx++}`);
      params.push(exactId);
    }
    if (q) {
      whereParts.push(`(m.id ILIKE $${idx} OR m.name ILIKE $${idx} OR COALESCE(m.upstream_model_id,'') ILIKE $${idx} OR COALESCE(m.alias,'') ILIKE $${idx} OR COALESCE(m.series,'') ILIKE $${idx} OR COALESCE(m.description,'') ILIKE $${idx})`);
      params.push(`%${q}%`);
      idx++;
    }
    if (provider) {
      whereParts.push(`m.provider = $${idx++}`);
      params.push(provider);
    }
    if (enabled === 'true') {
      whereParts.push('m.enabled = TRUE');
    } else if (enabled === 'false') {
      whereParts.push('m.enabled = FALSE');
    }
    if (series) {
      whereParts.push(`LOWER(TRIM(m.series)) = LOWER(TRIM($${idx++}))`);
      params.push(series);
    }
    if (test === 'pass') {
      whereParts.push('mtr.ok IS TRUE');
    } else if (test === 'fail') {
      whereParts.push('mtr.ok IS FALSE');
    } else if (test === 'untested') {
      whereParts.push('mtr.ok IS NULL');
    }
    const where = whereParts.length ? ` WHERE ${whereParts.join(' AND ')}` : '';

    const countResult = await pool.query(`SELECT COUNT(*)::int AS count ${baseFrom} ${where}`, params);
    const total = countResult.rows[0].count;

    // 统计卡片基于筛选后的全集
    const statsResult = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE m.enabled)::int AS enabled_count,
         COUNT(DISTINCT m.provider)::int AS provider_count,
         COALESCE(AVG(m.input_price_per_1k_tokens), 0)::float AS avg_input_price
       ${baseFrom} ${where}`,
      params
    );

    // 供应商筛选项（不应用 provider 过滤，但应用搜索/状态/系列/测试，便于下拉完整）
    const providerFilterParts = [];
    const providerFilterParams = [];
    let pIdx = 1;
    if (exactId) {
      providerFilterParts.push(`m.id = $${pIdx++}`);
      providerFilterParams.push(exactId);
    }
    if (q) {
      providerFilterParts.push(`(m.id ILIKE $${pIdx} OR m.name ILIKE $${pIdx} OR COALESCE(m.upstream_model_id,'') ILIKE $${pIdx} OR COALESCE(m.alias,'') ILIKE $${pIdx} OR COALESCE(m.series,'') ILIKE $${pIdx} OR COALESCE(m.description,'') ILIKE $${pIdx})`);
      providerFilterParams.push(`%${q}%`);
      pIdx++;
    }
    if (enabled === 'true') providerFilterParts.push('m.enabled = TRUE');
    else if (enabled === 'false') providerFilterParts.push('m.enabled = FALSE');
    if (series) {
      providerFilterParts.push(`LOWER(TRIM(m.series)) = LOWER(TRIM($${pIdx++}))`);
      providerFilterParams.push(series);
    }
    if (test === 'pass') providerFilterParts.push('mtr.ok IS TRUE');
    else if (test === 'fail') providerFilterParts.push('mtr.ok IS FALSE');
    else if (test === 'untested') providerFilterParts.push('mtr.ok IS NULL');
    const providerWhere = providerFilterParts.length ? ` WHERE ${providerFilterParts.join(' AND ')}` : '';
    // 供应商列表带模型数（展开懒加载用；不应用 provider 过滤）
    const providersResult = await pool.query(
      `SELECT m.provider,
              p.name AS provider_name,
              COUNT(*)::int AS model_count,
              COUNT(*) FILTER (WHERE m.enabled)::int AS enabled_count
       FROM models m
       LEFT JOIN providers p ON m.provider = p.id
       LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
       ${providerWhere}
       GROUP BY m.provider, p.name
       ORDER BY p.name NULLS LAST, m.provider`,
      providerFilterParams
    );

    // 系列筛选项（不应用 series 过滤）
    const seriesFilterParts = [];
    const seriesFilterParams = [];
    let sIdx = 1;
    if (exactId) {
      seriesFilterParts.push(`m.id = $${sIdx++}`);
      seriesFilterParams.push(exactId);
    }
    if (q) {
      seriesFilterParts.push(`(m.id ILIKE $${sIdx} OR m.name ILIKE $${sIdx} OR COALESCE(m.upstream_model_id,'') ILIKE $${sIdx} OR COALESCE(m.alias,'') ILIKE $${sIdx} OR COALESCE(m.series,'') ILIKE $${sIdx} OR COALESCE(m.description,'') ILIKE $${sIdx})`);
      seriesFilterParams.push(`%${q}%`);
      sIdx++;
    }
    if (provider) {
      seriesFilterParts.push(`m.provider = $${sIdx++}`);
      seriesFilterParams.push(provider);
    }
    if (enabled === 'true') seriesFilterParts.push('m.enabled = TRUE');
    else if (enabled === 'false') seriesFilterParts.push('m.enabled = FALSE');
    if (test === 'pass') seriesFilterParts.push('mtr.ok IS TRUE');
    else if (test === 'fail') seriesFilterParts.push('mtr.ok IS FALSE');
    else if (test === 'untested') seriesFilterParts.push('mtr.ok IS NULL');
    seriesFilterParts.push(`COALESCE(TRIM(m.series), '') <> ''`);
    const seriesWhere = ` WHERE ${seriesFilterParts.join(' AND ')}`;
    const seriesResult = await pool.query(
      `SELECT DISTINCT COALESCE(s.name, TRIM(m.series)) AS series,
              COALESCE(s.icon_url, '') AS icon_url
       FROM models m
       LEFT JOIN series s ON LOWER(TRIM(m.series)) = LOWER(TRIM(s.name))
       LEFT JOIN model_test_results mtr ON mtr.model_id = m.id
       ${seriesWhere}
       ORDER BY series`,
      seriesFilterParams
    );
    const seriesByName = new Map();
    for (const row of seriesResult.rows) {
      const name = String(row?.series ?? '').trim();
      if (!name) continue;
      const iconUrl = String(row?.icon_url ?? '').trim();
      if (!seriesByName.has(name) || (!seriesByName.get(name) && iconUrl)) {
        seriesByName.set(name, iconUrl);
      }
    }
    const seriesOptions = [...seriesByName.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))
      .map(([name, iconUrl]) => ({
        value: name,
        label: name,
        name,
        series: name,
        model_series: name,
        series_icon_url: iconUrl,
        icon_url: iconUrl
      }));
    if (seriesOptions.length) await attachModelSeriesIcons(pool, seriesOptions);

    const listParams = [...params, limit, offset];
    const result = await pool.query(
      `${selectCols} ${baseFrom} ${where} ORDER BY COALESCE(p.name, m.provider), COALESCE(NULLIF(m.upstream_model_id, ''), m.name, m.id) LIMIT $${idx++} OFFSET $${idx++}`,
      listParams
    );
    for (const row of result.rows) row.manual_benchmark_rankings = normalizeExternalRankings(row.benchmark_rankings);
    await attachBenchmarkRankings(pool, result.rows);
    await attachModelSeriesIcons(pool, result.rows);

    const s = statsResult.rows[0] || {};
    res.json({
      items: result.rows.map(row => ({ ...row, benchmark_rankings: normalizeExternalRankings(row.benchmark_rankings) })),
      total,
      page,
      limit,
      stats: {
        enabledCount: s.enabled_count || 0,
        providerCount: s.provider_count || 0,
        avgInputPrice: parseFloat(s.avg_input_price || 0)
      },
      providers: providersResult.rows.map(r => ({
        id: r.provider,
        name: r.provider_name || r.provider,
        model_count: r.model_count || 0,
        enabled_count: r.enabled_count || 0
      })),
      series: seriesOptions.map(option => option.value),
      series_options: seriesOptions
    });
  } catch (error) {
    Logger.error('[获取模型列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
