'use strict';

// 用户端 子路由：keys-signature

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireProviderAccessContext } = require('../../middleware/auth');
const Logger = require('../../logger');
const config = require('../../config-loader');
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

const { getApiKeyAccess, validateSignatureSettings, withApiKeyWrite } = require('./shared');
const { revealApiKeySecret } = require('../../utils/api-key-secret');

function keySignatureResponse(key) {
  const config = resolveSignatureConfig({ key, user: key });
  return {
    enabled: config.keyEnabled,
    template: config.keyTemplate,
    key_signature_enabled: config.keyEnabled,
    key_signature_template: config.keyTemplate,
    user_signature_enabled: config.userEnabled,
    user_signature_template: config.userTemplate,
    inherited: { enabled: config.userEnabled, template: config.userTemplate },
    effective: { enabled: config.enabled, template: config.template, source: config.source }
  };
}

// 获取 API Key 的签名配置
router.get('/api-keys/:id/signature', requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    const keyResult = await pool.query(
      `SELECT ak.signature_enabled, ak.signature_template,
              owner.api_signature_enabled, owner.api_signature_template
       FROM api_keys ak
       JOIN users owner ON owner.id = ak.user_id
       WHERE ak.id = $1`,
      [req.params.id]
    );
    if (keyResult.rows.length === 0) {
      return res.status(404).json({ error: '密钥不存在' });
    }

    res.json(keySignatureResponse(keyResult.rows[0]));
  } catch (error) {
    Logger.error('[获取签名配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新 API Key 的签名配置
router.put('/api-keys/:id/signature', requireAuth, auditMiddleware(ACTIONS.API_KEY_SIGNATURE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新 API Key #${req.params.id} 签名配置`,
  detailsFrom: (req) => ({ signature_enabled: req.signatureSettings?.enabled }),
}), async (req, res) => {
  try {
    const settings = validateSignatureSettings(req.body, { key: true });
    req.signatureSettings = settings;
    const signatureEnabled = settings.enabled;
    const signatureTemplate = settings.template || null;

    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit) => {
      const keyResult = await db.query(
        `SELECT ak.id, ak.signature_enabled, ak.signature_template,
                owner.api_signature_enabled, owner.api_signature_template
         FROM api_keys ak
         JOIN users owner ON owner.id = ak.user_id
         WHERE ak.id = $1`,
        [req.params.id]
      );
      await db.query(
        `UPDATE api_keys SET signature_enabled = $1, signature_template = $2 WHERE id = $3`,
        [signatureEnabled, signatureTemplate, req.params.id]
      );

      // 失效缓存，使签名配置立即生效
      invalidateAfterCommit(parseInt(req.params.id, 10), { action: 'updated', payload: { field: 'signature' } });

      res.json({
        success: true,
        ...keySignatureResponse({ ...keyResult.rows[0], signature_enabled: signatureEnabled, signature_template: signatureTemplate })
      });
    });
  } catch (error) {
    if (error.status === 400) {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    Logger.error('[更新签名配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 切换 API Key 启用/禁用状态
router.put('/api-keys/:id/enabled', requireAuth, auditMiddleware(ACTIONS.API_KEY_TOGGLE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `${req.body?.enabled ? '启用' : '禁用'} API Key #${req.params.id}`,
  detailsFrom: (req) => ({ enabled: !!req.body?.enabled }),
}), async (req, res) => {
  const { enabled } = req.body;
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit) => {
      // CrewRouter 内部密钥受保护：禁止启停
      const nameCheck = await db.query('SELECT name FROM api_keys WHERE id = $1', [req.params.id]);
      if (/^crewrouter$/i.test(String(nameCheck.rows[0]?.name || ''))) {
        return res.status(403).json({ error: 'CrewRouter 密钥为系统依赖，禁止禁用或启用' });
      }
      const result = await db.query(
        'UPDATE api_keys SET enabled = $1 WHERE id = $2 RETURNING id, enabled',
        [!!enabled, req.params.id]
      );
      invalidateAfterCommit(parseInt(req.params.id), {
        action: enabled ? 'updated' : 'revoked',
        payload: { enabled: !!enabled, name: nameCheck.rows[0]?.name || '' },
      });
      res.json({ success: true, enabled: result.rows[0].enabled });
    });
  } catch (error) {
    Logger.error('[更新密钥启用状态] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 切换 API Key 吞图（不转发客户端图片到上游）
router.put('/api-keys/:id/swallow-images', requireAuth, auditMiddleware(ACTIONS.API_KEY_SWALLOW_IMAGES, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `${req.body?.swallow_images ? '启用' : '禁用'} API Key #${req.params.id} 吞图`,
  detailsFrom: (req) => ({ swallow_images: !!req.body?.swallow_images }),
}), async (req, res) => {
  const { swallow_images } = req.body || {};
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit) => {
      const result = await db.query(
        'UPDATE api_keys SET swallow_images = $1 WHERE id = $2 RETURNING id, swallow_images',
        [!!swallow_images, req.params.id]
      );
      invalidateAfterCommit(parseInt(req.params.id, 10), { action: 'updated', payload: { field: 'swallow_images', value: !!swallow_images } });
      Logger.info(`[吞图] 更新 API Key ${req.params.id}: swallow_images=${!!swallow_images}`);
      res.json({ success: true, swallow_images: result.rows[0].swallow_images });
    });
  } catch (error) {
    Logger.error('[更新密钥吞图状态] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 当前用户默认的隐私脱敏状态（个人设置优先，否则管理员全局设置），供用户端说明单 Key 覆盖模式的生效结果
router.get('/masking-status', requireAuth, async (req, res) => {
  try {
    const { getMaskingConfig, parseUserConfig } = require('../../utils/masking/config');
    const [{ config: globalConfig }, result] = await Promise.all([
      getMaskingConfig(),
      pool.query('SELECT masking_config FROM users WHERE id = $1', [req.authUser.id]),
    ]);
    let userConfig = null;
    try { userConfig = parseUserConfig(result.rows[0]?.masking_config); } catch { userConfig = null; }
    const enabled = userConfig ? userConfig.enabled === true : globalConfig.enabled === true;
    res.json({
      enabled,
      global_enabled: globalConfig.enabled === true,
      personalized: userConfig != null,
      user_enabled: userConfig ? userConfig.enabled === true : null,
    });
  } catch (error) {
    Logger.warn('[隐私脱敏] 读取用户默认状态失败:', error.message);
    res.json({ enabled: false, global_enabled: false, personalized: false, user_enabled: null });
  }
});

// 切换 API Key 隐私脱敏模式：inherit（继承用户/全局设置）/ on（强制启用）/ off（强制关闭）
router.put('/api-keys/:id/mask-mode', requireAuth, auditMiddleware(ACTIONS.API_KEY_MASK_MODE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新 API Key #${req.params.id} 隐私脱敏模式`,
  detailsFrom: (req) => ({ mask_mode: req.body?.mask_mode }),
}), async (req, res) => {
  const raw = String(req.body?.mask_mode || '').toLowerCase();
  const mode = raw === 'on' || raw === 'off' || raw === 'inherit' ? raw : null;
  if (!mode) return res.status(400).json({ error: 'mask_mode 必须是 inherit、on 或 off' });
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit) => {
      const result = await db.query(
        'UPDATE api_keys SET mask_mode = $1 WHERE id = $2 RETURNING id, mask_mode',
        [mode, req.params.id]
      );
      invalidateAfterCommit(parseInt(req.params.id, 10), { action: 'updated', payload: { field: 'mask_mode', value: mode } });
      Logger.info(`[隐私脱敏] 更新 API Key ${req.params.id}: mask_mode=${mode}`);
      res.json({ success: true, mask_mode: result.rows[0].mask_mode });
    });
  } catch (error) {
    Logger.error('[更新密钥隐私脱敏模式] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/api-keys/:id/crewrouter-commands', requireAuth, auditMiddleware(ACTIONS.API_KEY_CREWROUTER_COMMANDS, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `${req.body?.crewrouter_commands ? '允许' : '禁止'} API Key #${req.params.id} 使用 @CrewRouter 指令`,
  detailsFrom: (req) => ({ crewrouter_commands: !!req.body?.crewrouter_commands }),
}), async (req, res) => {
  const { crewrouter_commands } = req.body || {};
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit) => {
      const result = await db.query(
        'UPDATE api_keys SET crewrouter_commands = $1 WHERE id = $2 RETURNING id, crewrouter_commands',
        [!!crewrouter_commands, req.params.id]
      );
      invalidateAfterCommit(parseInt(req.params.id, 10), { action: 'updated', payload: { field: 'crewrouter_commands', value: !!crewrouter_commands } });
      Logger.info(`[CrewRouter指令] 更新 API Key ${req.params.id}: crewrouter_commands=${!!crewrouter_commands}`);
      res.json({ success: true, crewrouter_commands: result.rows[0].crewrouter_commands });
    });
  } catch (error) {
    Logger.error('[更新密钥 CrewRouter 指令开关] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取 API Key 定时配置
router.get('/api-keys/:id/schedule', requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    const result = await pool.query(
      `SELECT schedule_enabled, schedule_on_time, schedule_off_time, schedule_days, schedule_timezone
       FROM api_keys WHERE id = $1`,
      [req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: '密钥不存在' });
    }
    const s = result.rows[0];
    res.json({
      schedule_enabled: s.schedule_enabled || false,
      schedule_on_time: s.schedule_on_time || null,
      schedule_off_time: s.schedule_off_time || null,
      schedule_days: s.schedule_days || [0, 1, 2, 3, 4, 5, 6],
      schedule_timezone: s.schedule_timezone || 'Asia/Shanghai'
    });
  } catch (error) {
    Logger.error('[获取密钥调度] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 更新 API Key 定时配置
router.put('/api-keys/:id/schedule', requireAuth, auditMiddleware(ACTIONS.API_KEY_SCHEDULE, {
  resourceType: 'api_key',
  resourceIdFrom: (req) => req.params.id,
  descriptionFrom: (req) => `更新 API Key #${req.params.id} 定时配置`,
  detailsFrom: (req) => ({
    schedule_enabled: req.body?.schedule_enabled,
    schedule_on_time: req.body?.schedule_on_time,
    schedule_off_time: req.body?.schedule_off_time,
  }),
}), async (req, res) => {
  const { schedule_enabled, schedule_on_time, schedule_off_time, schedule_days, schedule_timezone } = req.body;
  try {
    return await withApiKeyWrite(req, res, {}, async (db, res, invalidateAfterCommit) => {

      if (schedule_enabled && (!schedule_on_time || !schedule_off_time)) {
        return res.status(400).json({ error: '启用调度时必须设置开启和关闭时间' });
      }

      await db.query(
        `UPDATE api_keys SET
          schedule_enabled = $1,
          schedule_on_time = $2,
          schedule_off_time = $3,
          schedule_days = $4,
          schedule_timezone = $5
         WHERE id = $6`,
        [
          !!schedule_enabled,
          schedule_on_time || null,
          schedule_off_time || null,
          schedule_days || [0, 1, 2, 3, 4, 5, 6],
          schedule_timezone || 'Asia/Shanghai',
          req.params.id
        ]
      );

      invalidateAfterCommit(parseInt(req.params.id), { action: 'updated', payload: { field: 'schedule' } });
      res.json({ success: true });
    });
  } catch (error) {
    Logger.error('[更新密钥调度] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 生成 Claude Code 配置
router.get('/api-keys/:id/config', requireAuth, async (req, res) => {
  try {
    const access = await getApiKeyAccess(pool, req.params.id, req.authUser.id);
    if (!access) return res.status(404).json({ error: '密钥不存在' });
    if (access.is_owner !== true) return res.status(403).json({ error: '仅发起者可查看密钥明文' });
    const keyResult = await pool.query(
      'SELECT key_value, key_encrypted, current_model_id FROM api_keys WHERE id = $1',
      [req.params.id]
    );
    if (keyResult.rows.length === 0) {
      return res.status(404).json({ error: '密钥不存在' });
    }
    const key_value = revealApiKeySecret(keyResult.rows[0]);
    if (!key_value) {
      return res.status(410).json({ error: '该 Key 未保存可恢复的密钥明文（旧版哈希 Key 或主密钥不匹配），请重新创建 Key' });
    }

    // 构建服务器 URL
    const host = config.app?.host;
    const baseUrl = (host === 'localhost' || !host)
      ? `http://localhost:${config.app?.port || 20003}`
      : `https://${host}`;

    // Claude Code 固定使用 claude-fable-5 作为模型名，服务器端根据 Key 的 current_model_id 做路由
    const modelName = 'claude-fable-5';

    const claudeConfig = {
      env: {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: key_value,
        ANTHROPIC_MODEL: modelName,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: modelName,
        ANTHROPIC_DEFAULT_SONNET_MODEL: modelName,
        ANTHROPIC_DEFAULT_OPUS_MODEL: modelName
      },
      model: modelName,
      effortLevel: 'high',
      includeCoAuthoredBy: false,
      attribution: { commit: '', pr: '', sessionUrl: false }
    };

    res.json(claudeConfig);

  } catch (error) {
    Logger.error('[生成Claude配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
