'use strict';

const { ensureSudo } = require('../utils/step-up');

// 敏感操作统一入口：会话必须有效；有效 sudo 直接放行；否则接受旧版 {totp}
// 并换取 sudo，或在没有可用因子时返回结构化 step_up_required。
function requireSudo(scope, { before, allowLegacyTotp = true } = {}) {
  return async (req, res, next) => {
    try {
      if (before && before(req, res) === false) return;
      const result = await ensureSudo(req, scope, {
        legacyTotp: allowLegacyTotp ? req.body?.totp : undefined,
        db: req.app?.locals?.db,
      });
      if (!result.ok) {
        const payload = { error: result.error, code: result.code };
        if (result.methods) payload.methods = result.methods;
        if (result.reasons) payload.reasons = result.reasons;
        if (result.totp) payload.totp = result.totp;
        if (result.passkey) payload.passkey = result.passkey;
        if (result.sudo) payload.sudo = result.sudo;
        if (result.retryAfterMs) res.setHeader('Retry-After', Math.ceil(result.retryAfterMs / 1000));
        return res.status(result.status || 401).json(payload);
      }
      req.sudo = result;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { requireSudo };
