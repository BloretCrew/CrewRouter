'use strict';

// 用户端 子路由：balance

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const { compareMoney } = require('../../utils/money');
const { normalizeEmail, isUniqueViolation } = require('../../utils/user-identity');
const { invalidateApiKeyCacheByKeyId, invalidateUserApiKeyCache } = require('../api');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  DEFAULT_TEMPLATE,
  SIGNATURE_VARIABLES,
  normalizeSignatureTemplate,
  resolveSignatureConfig,
  validateSignatureEnabled,
  validateSignatureTemplate,
  validateSignatureTriState,
} = require('../../utils/api-signature');

const { validateSignatureSettings } = require('./shared');

// 验证全部字段后仅执行一次 UPDATE；自动提交成功后才更新会话对象和缓存。
async function saveUserSettings(req, body, signature) {
  const updates = {};
  if (body.email !== undefined) updates.email = normalizeEmail(body.email);
  if (body.avatar !== undefined) updates.avatar = body.avatar;
  for (const field of ['enabled', 'template']) {
    if (Object.prototype.hasOwnProperty.call(signature, field)) updates[`api_signature_${field}`] = signature[field];
  }
  const entries = Object.entries(updates);
  if (!entries.length) return;
  await pool.query(
    `UPDATE users SET ${entries.map(([field], i) => `${field} = $${i + 2}`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [req.authUser.id, ...entries.map(([, value]) => value)]
  );
  Object.assign(req.authUser, updates);
  if (Object.keys(signature).length) {
    try { await invalidateUserApiKeyCache(req.authUser.id); }
    catch (error) { Logger.warn('[用户签名缓存失效] 写入已提交:', error.message); }
  }
}

// 获取用户余额
router.get('/balance', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT balance, team_id, rate_limit_rpm, rate_limit_tpm FROM users WHERE id = $1',
      [req.authUser.id]
    );
    const row = result.rows[0] || {};
    // 计算可退款余额：扣除手续费后的实际可退款金额
    const refundResult = await pool.query(
      `SELECT COALESCE(SUM(amount / (1 + fee_rate)), 0) AS net_refundable
       FROM user_code_balances
       WHERE user_id = $1 AND amount > 0`,
      [req.authUser.id]
    );

    // 获取用户所属 Team 的限额规则和当前用量
    let group = null;
    if (row.team_id) {
      const teamResult = await pool.query(
        'SELECT id, name, description, quota_rules AS rules FROM teams WHERE id = $1',
        [row.team_id]
      );
      if (teamResult.rows.length > 0) {
        let teamRules = teamResult.rows[0].rules || [];
        if (typeof teamRules === 'string') teamRules = JSON.parse(teamRules || '[]');
        const rulesResult = { rows: Array.isArray(teamRules) ? teamRules : [] };

        // 计算每个规则的当前用量
        const rulesWithUsage = await Promise.all(rulesResult.rows.map(async (rule) => {
          let current = 0;
          try {
            const hours = rule.duration_hours || 24;
            if (rule.rule_type === 'requests') {
              const r = await pool.query(
                `SELECT COUNT(*)::int AS cnt FROM usage_records WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour' * $2`,
                [req.authUser.id, hours]
              );
              current = r.rows[0]?.cnt || 0;
            } else if (rule.rule_type === 'tokens') {
              const r = await pool.query(
                `SELECT COALESCE(SUM(weighted_tokens), 0)::bigint AS cnt FROM usage_records WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour' * $2`,
                [req.authUser.id, hours]
              );
              current = parseInt(r.rows[0]?.cnt || 0);
            }
          } catch (e) {
            Logger.warn(`[用量查询] ${rule.rule_type} 失败: ${e.message}`);
          }
          return { ...rule, current };
        }));

        group = {
          ...teamResult.rows[0],
          rules: rulesWithUsage
        };
      }
    }

    res.json({
      balance: parseFloat(row.balance || 0),
      refund_balance: parseFloat(refundResult.rows[0]?.net_refundable || 0),
      rate_limit_rpm: row.rate_limit_rpm || 0,
      rate_limit_tpm: parseInt(row.rate_limit_tpm || 0),
      group
    });
  } catch (error) {
    Logger.error('[获取余额] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// cc-switch 用量查询（会话或 API Key 鉴权）
router.post('/usage', requireAuth, async (req, res) => {
  try {
    const userResult = await pool.query(
      'SELECT id, username, balance, team_id FROM users WHERE id = $1',
      [req.authUser.id]
    );
    if (userResult.rows.length === 0) {
      return res.status(401).json({ error: '用户不存在' });
    }
    const user = userResult.rows[0];

    // 获取用户 Team 规则和当前用量
    let groupInfo = null;
    if (user.team_id) {
      const teamResult = await pool.query(
        'SELECT id, name, description, quota_rules FROM teams WHERE id = $1',
        [user.team_id]
      );
      if (teamResult.rows.length > 0) {
        let teamRules = teamResult.rows[0].quota_rules || [];
        if (typeof teamRules === 'string') teamRules = JSON.parse(teamRules || '[]');
        const rules = await Promise.all((Array.isArray(teamRules) ? teamRules : []).map(async (rule) => {
          const hours = rule.duration_hours || 24;
          let used = 0;
          try {
            if (rule.rule_type === 'requests') {
              const r = await pool.query(
                'SELECT COUNT(*)::int AS cnt FROM usage_records WHERE user_id = $1 AND created_at > NOW() - INTERVAL \'1 hour\' * $2',
                [user.id, hours]
              );
              used = r.rows[0]?.cnt || 0;
            } else if (rule.rule_type === 'tokens') {
              const r = await pool.query(
                'SELECT COALESCE(SUM(weighted_tokens), 0)::bigint AS cnt FROM usage_records WHERE user_id = $1 AND created_at > NOW() - INTERVAL \'1 hour\' * $2',
                [user.id, hours]
              );
              used = parseInt(r.rows[0]?.cnt || 0);
            }
          } catch (e) { /* ignore */ }

          const label = hours >= 24 ? `${hours / 24}天` : `${hours}小时`;
          return {
            type: rule.rule_type,
            limit: parseInt(rule.rule_value),
            used,
            remaining: Math.max(0, parseInt(rule.rule_value) - used),
            window: label
          };
        }));

        groupInfo = { id: teamResult.rows[0].id, name: teamResult.rows[0].name, rules };
      }
    }

    // 总使用统计
    const usageResult = await pool.query(
      `SELECT
        COALESCE(SUM(tokens_used), 0)::bigint AS total_tokens,
        COALESCE(SUM(cost), 0)::numeric AS total_cost,
        COUNT(*)::int AS total_requests
       FROM usage_records WHERE user_id = $1`,
      [user.id]
    );
    const usage = usageResult.rows[0];

    res.json({
      username: user.username,
      balance: parseFloat(user.balance || 0),
      total_requests: usage.total_requests,
      total_tokens: parseInt(usage.total_tokens),
      total_cost: parseFloat(usage.total_cost),
      group: groupInfo
    });
  } catch (error) {
    Logger.error('[cc-switch用量查询] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取用户可退款兑换码余额明细
router.get('/code-balances', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT ucb.amount, ucb.fee_rate, rc.code, rc.amount AS code_amount,
              ucb.amount / (1 + ucb.fee_rate) AS net_amount
       FROM user_code_balances ucb
       JOIN redemption_codes rc ON rc.id = ucb.code_id
       WHERE ucb.user_id = $1 AND ucb.amount > 0
       ORDER BY ucb.fee_rate DESC`,
      [req.authUser.id]
    );
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取兑换码余额明细] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取商品列表（仅上架商品）
router.get('/products', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, description, image_url, link, sort_order FROM products WHERE is_active = true ORDER BY sort_order ASC, created_at DESC'
    );
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取商品列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 上传头像（代理到图床）
router.post('/avatar', requireAuth, auditMiddleware(ACTIONS.USER_AVATAR, {
  resourceType: 'user',
  descriptionFrom: (req) => '更新头像',
}), require('../../utils/avatar-upload').createAvatarUploadHandler({ pool, logger: Logger }));

// 获取用户级签名配置
router.get('/signature', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT api_signature_enabled, api_signature_template FROM users WHERE id = $1',
      [req.authUser.id]
    );
    const user = result.rows[0] || {};
    res.json({
      enabled: user.api_signature_enabled === true,
      template: normalizeSignatureTemplate(user.api_signature_template),
      api_signature_enabled: user.api_signature_enabled === true,
      api_signature_template: normalizeSignatureTemplate(user.api_signature_template),
      defaults: {
        template: DEFAULT_TEMPLATE,
        variables: SIGNATURE_VARIABLES
      }
    });
  } catch (error) {
    Logger.error('[获取用户签名配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新用户级签名配置
router.put('/signature', requireAuth, auditMiddleware(ACTIONS.USER_SETTINGS, {
  resourceType: 'user',
  descriptionFrom: (req) => `更新用户签名设置（${req.signatureSettings?.enabled ? '开启' : '关闭'}）`,
  detailsFrom: (req) => ({ api_signature_enabled: req.signatureSettings?.enabled }),
}), async (req, res) => {
  try {
    const settings = validateSignatureSettings(req.body);
    req.signatureSettings = settings;
    await saveUserSettings(req, {}, settings);
    res.json({ success: true, ...settings, api_signature_enabled: settings.enabled, api_signature_template: settings.template });
  } catch (error) {
    if (error.status === 400) {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    Logger.error('[更新用户签名配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新用户设置
router.put('/settings', requireAuth, auditMiddleware(ACTIONS.USER_SETTINGS, {
  resourceType: 'user',
  descriptionFrom: (req) => '更新用户设置',
  detailsFrom: (req) => ({ email: req.body?.email, api_signature_enabled: req.body?.api_signature_enabled }),
}), async (req, res) => {
  try {
    const body = req.body || {};
    // 旧 /settings 只识别 api_signature_*，保留部分更新语义。
    const legacy = Object.fromEntries(['api_signature_enabled', 'api_signature_template']
      .filter(name => Object.prototype.hasOwnProperty.call(body, name)).map(name => [name, body[name]]));
    const signature = validateSignatureSettings(legacy, { partial: true });
    req.signatureSettings = signature;
    await saveUserSettings(req, body, signature);

    res.json({ success: true });
  } catch (error) {
    if (error.status === 400) {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    Logger.error('[更新用户设置] 错误:', error);
    if (isUniqueViolation(error)) return res.status(409).json({ error: '该邮箱已被其他用户使用' });
    res.status(500).json({ error: '服务器错误' });
  }
});

// ========== 兑换码 ==========
// 使用兑换码
router.post('/redeem', requireAuth, auditMiddleware(ACTIONS.USER_REDEEM, {
  resourceType: 'user',
  descriptionFrom: (req) => `兑换码「${String(req.body?.code || '').slice(0, 8)}…」`,
  detailsFrom: (req) => ({ code: req.body?.code }),
}), async (req, res) => {
  const { code } = req.body;
  if (!code || typeof code !== 'string') {
    return res.status(400).json({ error: '请输入兑换码' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 与余额扣款/退款保持 user → 余额明细的锁顺序，避免并发兑换与退款形成死锁。
    const userLock = await client.query('SELECT id, refund_balance FROM users WHERE id = $1 FOR UPDATE', [req.authUser.id]);
    if (userLock.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(401).json({ error: '用户不存在，请重新登录' });
    }

    // 查找兑换码并加行锁
    const result = await client.query(
      'SELECT * FROM redemption_codes WHERE code = $1 FOR UPDATE',
      [code.trim().toUpperCase()]
    );

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '兑换码不存在' });
    }

    const rc = result.rows[0];
    if (compareMoney(rc.amount, 0) <= 0 || Number(rc.max_uses) < 0 || Number(rc.used_count) < 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '兑换码金额或次数配置异常，已暂停兑换' });
    }

    const actualUses = await client.query(
      'SELECT COUNT(*)::text AS total, COUNT(DISTINCT user_id)::text AS unique_users FROM redemption_code_uses WHERE code_id = $1',
      [rc.id]
    );
    if (!Number.isInteger(rc.used_count) || !Number.isInteger(rc.max_uses)
        || String(rc.used_count) !== actualUses.rows[0].total
        || actualUses.rows[0].total !== actualUses.rows[0].unique_users) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '兑换码使用历史与计数不一致，已暂停兑换；请先完成对账' });
    }

    if (rc.refundable) {
      if (compareMoney(rc.fee_rate || 0, 0) < 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '兑换码手续费配置异常，已暂停兑换' });
      }
      const detailState = await client.query(
        `SELECT COALESCE(SUM(amount), 0)::text AS total,
                COUNT(*) FILTER (WHERE amount < 0 OR fee_rate < 0)::int AS invalid_count
         FROM user_code_balances WHERE user_id = $1`,
        [req.authUser.id]
      );
      if (Number(detailState.rows[0].invalid_count || 0) > 0
          || compareMoney(detailState.rows[0].total, userLock.rows[0].refund_balance || 0) !== 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '可退款余额汇总与明细不一致，已暂停兑换；请先完成余额对账' });
      }
    }

    // 检查是否过期
    if (rc.expires_at && new Date(rc.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '兑换码已过期' });
    }

    // 检查使用次数
    if (rc.max_uses > 0 && rc.used_count >= rc.max_uses) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '兑换码使用次数已达上限' });
    }

    // 检查该用户是否已兑换过此码
    const usedCheck = await client.query(
      'SELECT 1 FROM redemption_code_uses WHERE code_id = $1 AND user_id = $2',
      [rc.id, req.authUser.id]
    );
    if (usedCheck.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '您已使用过此兑换码' });
    }

    // 根据是否可退款，分入不同余额
    if (rc.refundable) {
      // 记录该兑换码的余额明细
      await client.query(
        `INSERT INTO user_code_balances (user_id, code_id, amount, fee_rate)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, code_id) DO UPDATE SET
           amount = user_code_balances.amount + EXCLUDED.amount,
           updated_at = CURRENT_TIMESTAMP`,
        [req.authUser.id, rc.id, rc.amount, rc.fee_rate || 0]
      );
      // 同步 users.refund_balance
      const refundSum = await client.query(
        'SELECT COALESCE(SUM(amount), 0)::text AS total FROM user_code_balances WHERE user_id = $1',
        [req.authUser.id]
      );
      await client.query(
        'UPDATE users SET refund_balance = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [refundSum.rows[0].total, req.authUser.id]
      );
    } else {
      await client.query(
        'UPDATE users SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [rc.amount, req.authUser.id]
      );
    }

    // 增加已使用次数
    await client.query(
      'UPDATE redemption_codes SET used_count = used_count + 1 WHERE id = $1',
      [rc.id]
    );

    // 记录该用户已使用此码
    await client.query(
      'INSERT INTO redemption_code_uses (code_id, user_id) VALUES ($1, $2)',
      [rc.id, req.authUser.id]
    );

    await client.query('COMMIT');

    // 获取新余额
    const balanceResult = await pool.query('SELECT balance, refund_balance FROM users WHERE id = $1', [req.authUser.id]);
    const newBalance = parseFloat(balanceResult.rows[0]?.balance || 0);
    const newRefundBalance = parseFloat(balanceResult.rows[0]?.refund_balance || 0);

    // 同步 session
    req.authUser.balance = newBalance;
    req.authUser.refund_balance = newRefundBalance;

    Logger.info(`[兑换码] 用户 ${req.authUser.username} 使用了兑换码 ${rc.code}，面额 ¥${rc.amount}${rc.refundable ? ' (可退款)' : ''}`);
    res.json({
      success: true,
      amount: parseFloat(rc.amount),
      balance: newBalance,
      refund_balance: newRefundBalance,
      refundable: rc.refundable
    });
  } catch (error) {
    await client.query('ROLLBACK');
    Logger.error('[使用兑换码] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  } finally {
    client.release();
  }
});

module.exports = router;
