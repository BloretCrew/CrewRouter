'use strict';

// 管理端 子路由：redemption

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { MONEY_FACTOR, addMoney, compareMoney, moneyMicrosToString, moneyToString, toMoneyMicros } = require('../../utils/money');
const { createCodes, deleteUnusedCodes } = require('../../utils/redemption-code-security');

const { normalizeRedemptionMoney } = require('./shared');

const MAX_REDEMPTION_FEE_RATE_MICROS = toMoneyMicros('9.9999');

function redemptionCreateHandler(mode) {
  return async (req, res) => {
    try {
      const codes = await createCodes(pool, req.body, req.authUser.id, { manual: mode === 'manual' });
      if (mode === 'manual') return res.json(codes[0]);
      if (mode === 'batch') return res.json({ success: true, count: codes.length });
      return res.json({ success: true, codes });
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: '兑换码已存在或随机冲突，请重试' });
      if (error.status) return res.status(error.status).json({ error: error.message });
      Logger.error('[创建兑换码] 错误:', error);
      return res.status(500).json({ error: '服务器错误' });
    }
  };
}

async function redemptionDeleteHandler(req, res) {
  try {
    await deleteUnusedCodes(pool, req.params.id === undefined ? req.body.ids : [req.params.id]);
    return res.json({ success: true });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    Logger.error('[删除兑换码] 错误:', error);
    return res.status(500).json({ error: '服务器错误' });
  }
}

router.post('/redemption-codes', requireAuth, requireAdmin, redemptionCreateHandler('manual'));

router.post('/redemption-codes/batch', requireAuth, requireAdmin, redemptionCreateHandler('batch'));

router.post('/redemption-codes/generate', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_REDEMPTION_CODE, {
  resourceType: 'redemption_code',
  descriptionFrom: () => '生成兑换码',
  detailsFrom: (req) => ({ count: req.body?.count, amount: req.body?.amount, batch_name: req.body?.batch_name }),
}), redemptionCreateHandler('generate'));

router.delete('/redemption-codes/:id', requireAuth, requireAdmin, redemptionDeleteHandler);

router.post('/redemption-codes/batch-delete', requireAuth, requireAdmin, redemptionDeleteHandler);

// 批量设置兑换码可退款属性
router.post('/redemption-codes/batch-set-refundable', requireAuth, requireAdmin, async (req, res) => {
  const { ids, refundable, feeRate } = req.body;
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '请选择要设置的兑换码' });
  }
  if (ids.length > 1000 || ids.some(id => !Number.isInteger(Number(id)) || Number(id) <= 0)) {
    return res.status(400).json({ error: '兑换码 ID 列表无效' });
  }
  if (typeof refundable !== 'boolean') {
    return res.status(400).json({ error: '可退款属性必须为布尔值' });
  }
  const normalizedFeeRate = normalizeRedemptionMoney(feeRate === undefined || feeRate === null ? 0 : feeRate, {
    allowZero: true,
    maxMicros: MAX_REDEMPTION_FEE_RATE_MICROS,
  });
  if (normalizedFeeRate === null) {
    return res.status(400).json({ error: '手续费率必须为 0 到 9.9999 之间且最多 4 位小数' });
  }
  try {
    const result = await pool.query(
      'UPDATE redemption_codes SET refundable = $1, fee_rate = $2 WHERE id = ANY($3::int[]) RETURNING id',
      [refundable, refundable ? normalizedFeeRate : '0.000000', ids.map(Number)]
    );
    res.json({ success: true, updatedCount: result.rowCount });
  } catch (error) {
    Logger.error('[批量设置兑换码属性] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// ========== 商品管理 ==========
// 获取商品列表
router.get('/products', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM products ORDER BY sort_order ASC, created_at DESC'
    );
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取商品列表] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
