'use strict';

// 管理端 子路由：settings

const express = require('express');

const router = express.Router();
const AUTOMATIC_BILLING_RATES_APPLY_LOCK_ID = 721046321;
const BILLING_RATE_SECRET_MASK = '********';

function publicBillingRateUrl(value) {
  try {
    const url = new URL(String(value || ''));
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { normalizeModelSyncInterval } = require('../../utils/provider-model-sync');
const { encryptSecret, decryptSecret } = require('../../utils/secret-crypto');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  loadAgentWebConfig,
  maskAgentWebConfig,
  mergeAgentWebConfig,
  searchWeb
} = require('../../utils/web-search');

async function readBillingRateSecrets() {
  const result = await pool.query(`SELECT key,value FROM settings WHERE key = ANY($1::text[])`, [[
    'billing_rates_official_bearer_token', 'billing_rates_channel_bearer_token',
    'billing_rates_official_api_key', 'billing_rates_channel_api_key',
  ]]);
  const values = Object.fromEntries(result.rows.map(row => [row.key, row.value]));
  const isSet = key => {
    const value = values[key];
    if (!value) return false;
    return Boolean(decryptSecret(value));
  };
  return {
    official_bearer_token_set: isSet('billing_rates_official_bearer_token'),
    channel_bearer_token_set: isSet('billing_rates_channel_bearer_token'),
    official_api_key_set: isSet('billing_rates_official_api_key'),
    channel_api_key_set: isSet('billing_rates_channel_api_key'),
  };
}

// 统计上报开关更新后立即失效缓存，避免 60s TTL 延迟
function invalidateStatsReporter(keys) {
  const list = typeof keys === 'string' ? [keys] : keys;
  if (list && list.some(k => k === 'stats_report_enabled')) {
    try {
      require('../../utils/stats-reporter').invalidateEnabledCache();
    } catch { /* 上报模块可选 */ }
  }
}

// 更新系统设置（支持单个或批量）
router.put('/settings', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'system',
  descriptionFrom: (req) => '更新系统设置',
}), async (req, res) => {
  const body = req.body;
  try {
    // 批量更新：body 是 { key1: value1, key2: value2, ... }
    if (typeof body === 'object' && !body.key && !body.value) {
      const entries = Object.entries(body);
      if (entries.length === 0) {
        return res.status(400).json({ error: '设置不能为空' });
      }
      if (entries.some(([key]) => key === 'agent_web')) {
        return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
      }
      if (entries.some(([key]) => /^billing_rates_(official|channel)_(bearer_token|api_key)$/.test(key))) {
        return res.status(400).json({ error: '价格源认证密钥必须通过自动倍率设置接口加密保存' });
      }
      for (const [key, value] of entries) {
        if (key === 'autoAddNewModelsToFrontier') {
          return res.status(400).json({ error: '前沿 Team 自动启用不支持关闭' });
        }
        if (key === 'agent_web') {
          return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
        }
        // model_list 校验：必须保留至少一个非 fusion 模型（除非只配了 fusion）
        if (key === 'model_list' && Array.isArray(value)) {
          const nonFusionModels = value.filter(m => m !== 'fusion');
          if (value.length > 0 && nonFusionModels.length === 0) {
            return res.status(400).json({ error: '必须保留至少一个非 fusion 的模型 ID，否则将无法使用正常模型' });
          }
        }
        await pool.query(
          'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
          [key, JSON.stringify(key === 'model_sync_interval_sec' ? normalizeModelSyncInterval(value) : value)]
        );
      }
      invalidateStatsReporter(entries.map(e => e[0]));
      return res.json({ success: true });
    }

    // 单个更新：body 是 { key: 'xxx', value: 'yyy' }
    const { key, value } = body;
    if (!key) {
      return res.status(400).json({ error: '设置键不能为空' });
    }
    if (key === 'autoAddNewModelsToFrontier') {
      return res.status(400).json({ error: '前沿 Team 自动启用不支持关闭' });
    }
    if (key === 'agent_web') {
      return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
    }
    if (/^billing_rates_(official|channel)_(bearer_token|api_key)$/.test(key)) {
      return res.status(400).json({ error: '价格源认证密钥必须通过自动倍率设置接口加密保存' });
    }
    // model_list 校验：必须保留至少一个非 fusion 模型（除非只配了 fusion）
    if (key === 'model_list' && Array.isArray(value)) {
      const nonFusionModels = value.filter(m => m !== 'fusion');
      if (value.length > 0 && nonFusionModels.length === 0) {
        return res.status(400).json({ error: '必须保留至少一个非 fusion 的模型 ID，否则将无法使用正常模型' });
      }
    }
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      [key, JSON.stringify(key === 'model_sync_interval_sec' ? normalizeModelSyncInterval(value) : value)]
    );
    invalidateStatsReporter(key);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[更新系统设置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.get('/billing-rates', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rates = require('../../utils/automatic-billing-rates');
    const settings = await rates.readSettings(pool);
    const statuses = await pool.query('SELECT source,status,error,last_checked_at,quote_count FROM billing_rate_source_status ORDER BY source');
    const quotes = await pool.query(`SELECT q.model_id,m.name AS model_name,q.source,q.upstream_model_id,q.currency,q.unit,
      q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.fetched_at,
      COALESCE(s.status,'unknown') AS source_status,s.error AS source_error,
      (s.status='ok' AND q.fetched_at >= NOW()-INTERVAL '14 days') AS eligible_for_fit,
      x.cny_per_unit AS exchange_rate
      FROM billing_rate_quotes q JOIN models m ON m.id=q.model_id
      LEFT JOIN billing_rate_source_status s ON s.source=q.source
      LEFT JOIN LATERAL (SELECT cny_per_unit FROM billing_rate_exchange_rates
        WHERE currency=q.currency ORDER BY fetched_at DESC LIMIT 1) x ON TRUE
      ORDER BY m.name,q.source`);
    const pending = settings.billing_rates_pending_preview || null;
    const secrets = await readBillingRateSecrets();
    res.json({
      settings: {
        enabled: settings.billing_rates_enabled === true,
        interval_days: settings.billing_rates_interval_days,
        max_change_percent: settings.billing_rates_max_change_percent,
        window_days: settings.billing_rates_window_days,
        official_url: publicBillingRateUrl(settings.billing_rates_official_url),
        channel_url: publicBillingRateUrl(settings.billing_rates_channel_url),
        ...secrets,
      },
      sources: statuses.rows,
      quotes: quotes.rows,
      pending_preview: pending,
    });
  } catch (error) {
    Logger.error('[自动倍率] 状态读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/billing-rates/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const settings = {
      billing_rates_interval_days: Math.min(30, Math.max(1, Number(body.interval_days) || 7)),
      billing_rates_max_change_percent: Math.min(50, Math.max(1, Number(body.max_change_percent) || 10)),
      billing_rates_window_days: Math.min(90, Math.max(1, Number(body.window_days) || 30)),
      billing_rates_official_url: String(body.official_url || '').trim(),
      billing_rates_channel_url: String(body.channel_url || '').trim(),
    };
    const secretInputs = [
      ['official_bearer_token', body.official_bearer_token, 'billing_rates_official_bearer_token'],
      ['channel_bearer_token', body.channel_bearer_token, 'billing_rates_channel_bearer_token'],
      ['official_api_key', body.official_api_key, 'billing_rates_official_api_key'],
      ['channel_api_key', body.channel_api_key, 'billing_rates_channel_api_key'],
    ];
    for (const [field, input, settingKey] of secretInputs) {
      const source = field.startsWith('official_') ? 'official' : 'channel';
      const tokenWasProvided = typeof input === 'string' && input !== '' && input !== BILLING_RATE_SECRET_MASK;
      if (body['clear_' + source + '_credentials'] === true && !tokenWasProvided) {
        settings[settingKey] = '';
        continue;
      }
      if (input == null || input === '' || input === BILLING_RATE_SECRET_MASK) continue;
      if (typeof input !== 'string' || input.length > 4096) {
        return res.status(400).json({ error: '价格源认证密钥必须是 4096 字符以内的文本' });
      }
      settings[settingKey] = encryptSecret(input);
    }
    for (const [urlField, url] of [['official_url', settings.billing_rates_official_url], ['channel_url', settings.billing_rates_channel_url]]) {
      if (!url) continue;
      const parsed = new URL(url);
      if (!['https:', 'http:'].includes(parsed.protocol)) {
        return res.status(400).json({ error: '价格源地址必须使用 HTTP 或 HTTPS' });
      }
      if (parsed.username || parsed.password || parsed.search) {
        return res.status(400).json({ error: urlField + ' 不得包含用户信息或查询参数，请将凭据填入认证字段' });
      }
    }
    for (const [key, value, maximum] of [
      ['interval_days', body.interval_days, 30],
      ['max_change_percent', body.max_change_percent, 50],
      ['window_days', body.window_days, 90],
    ]) {
      if (value == null || value === '') continue;
      const number = Number(value);
      if (!Number.isFinite(number) || number < 1 || number > maximum) {
        return res.status(400).json({ error: '自动倍率 ' + key + ' 必须在 1 到 ' + maximum + ' 之间' });
      }
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [AUTOMATIC_BILLING_RATES_APPLY_LOCK_ID]);
      await client.query("SELECT value FROM settings WHERE key='billing_rates_enabled' FOR UPDATE");
      for (const [key, value] of Object.entries(settings)) {
        await client.query('INSERT INTO settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()', [key, JSON.stringify(value)]);
      }
      if (body.enabled === false) {
        await client.query('UPDATE models SET automatic_billing_rates_enabled=FALSE');
        await client.query("INSERT INTO settings(key,value) VALUES('billing_rates_pending_preview','null'::jsonb) ON CONFLICT(key) DO UPDATE SET value='null'::jsonb,updated_at=NOW()");
        await client.query("INSERT INTO settings(key,value) VALUES('billing_rates_enabled','false'::jsonb) ON CONFLICT(key) DO UPDATE SET value='false'::jsonb,updated_at=NOW()");
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    let sourceRefresh = null;
    try {
      sourceRefresh = await require('../../utils/automatic-billing-rates').refreshConfiguredPriceSources(pool);
    } catch (refreshError) {
      Logger.warn('[自动倍率] 保存设置后立即刷新来源失败: ' + refreshError.message);
      sourceRefresh = { error: refreshError.message };
    }
    res.json({ success: true, source_refresh: sourceRefresh });
  } catch (error) {
    Logger.error('[自动倍率] 设置保存失败:', error);
    res.status(400).json({ error: error.message || '设置保存失败' });
  }
});

router.post('/billing-rates/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { validateUrl } = require('../../utils/url-validator');
    const settings = await require('../../utils/automatic-billing-rates').readSettings(pool);
    for (const url of [settings.billing_rates_official_url, settings.billing_rates_channel_url].filter(Boolean)) {
      const checked = await validateUrl(url, { allowPrivate: false });
      if (!checked.ok) return res.status(400).json({ error: '价格源 URL 校验失败: ' + checked.error });
    }
    const preview = await require('../../utils/automatic-billing-rates').buildPreview(pool);
    res.json(preview);
  } catch (error) {
    Logger.error('[自动倍率] 预览生成失败:', error);
    res.status(500).json({ error: error.message || '预览生成失败' });
  }
});

router.post('/billing-rates/approve', requireAuth, requireAdmin, async (req, res) => {
  try {
    const settings = await require('../../utils/automatic-billing-rates').readSettings(pool);
    const preview = settings.billing_rates_pending_preview;
    if (!preview || !Array.isArray(preview.models)) return res.status(409).json({ error: '请先生成倍率预览' });
    await require('../../utils/automatic-billing-rates').applyPreview(pool, preview, req.body?.approved === true);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[自动倍率] 预览应用失败:', error);
    res.status(400).json({ error: error.message || '预览应用失败' });
  }
});

router.post('/billing-rates/disable', requireAuth, requireAdmin, async (req, res) => {
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [AUTOMATIC_BILLING_RATES_APPLY_LOCK_ID]);
      await client.query("SELECT value FROM settings WHERE key='billing_rates_enabled' FOR UPDATE");
      await client.query("INSERT INTO settings(key,value) VALUES('billing_rates_enabled','false'::jsonb) ON CONFLICT(key) DO UPDATE SET value='false'::jsonb,updated_at=NOW()");
      await client.query('UPDATE models SET automatic_billing_rates_enabled=FALSE');
      await client.query("INSERT INTO settings(key,value) VALUES('billing_rates_pending_preview','null'::jsonb) ON CONFLICT(key) DO UPDATE SET value='null'::jsonb,updated_at=NOW()");
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    res.json({ success: true });
  } catch (error) {
    Logger.error('[自动倍率] 停用失败:', error);
    res.status(500).json({ error: '自动倍率停用失败' });
  }
});

// Blora Agent 资料获取设置（联网搜索 / 链接抓取）
router.get('/agent-web', requireAuth, requireAdmin, async (req, res) => {
  try {
    const config = await loadAgentWebConfig(pool);
    res.json(maskAgentWebConfig(config));
  } catch (error) {
    Logger.error('[Agent 资料设置] 读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
