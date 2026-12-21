'use strict';

// 管理端 子路由：settings

const express = require('express');

const router = express.Router();
const AUTOMATIC_BILLING_RATES_APPLY_LOCK_ID = 721046321;


const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { normalizeModelSyncInterval } = require('../../utils/provider-model-sync');
const { attachModelSeriesIcons } = require('../../utils/model-series');

const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const {
  loadAgentWebConfig,
  maskAgentWebConfig,
  mergeAgentWebConfig,
  searchWeb
} = require('../../utils/web-search');


// 统计上报开关更新后立即失效缓存，避免 60s TTL 延迟
function invalidateStatsReporter(keys) {
  const list = typeof keys === 'string' ? [keys] : keys;
  if (list && list.some(k => k === 'stats_report_enabled')) {
    try {
      require('../../utils/stats-reporter').invalidateEnabledCache();
    } catch { /* 上报模块可选 */ }
  }
}

function rejectAutomaticBillingRateControlKey(key) {
  if (/^billing_rates_/.test(key)) {
    return { error: '自动倍率控制项请通过自动倍率设置或预览确认流程修改' };
  }
  return null;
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
      if (entries.some(([key]) => key === 'provider_private_origins')) {
        return res.status(400).json({ error: '请通过专用管理端点更新允许的私有上游地址' });
      }
      if (entries.length === 0) {
        return res.status(400).json({ error: '设置不能为空' });
      }
      if (entries.some(([key]) => key === 'agent_web')) {
        return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
      }
      if (entries.some(([key]) => key === 'benchmark_rankings')) {
        return res.status(400).json({ error: '请使用 /api/admin/benchmark-rankings 更新榜单同步配置', code: 'use_benchmark_rankings_endpoint' });
      }
      if (entries.some(([key]) => /^billing_rates_(official|channel)_(bearer_token|api_key)$/.test(key))) {
        return res.status(400).json({ error: '全局价格源配置已移除，请在供应商配置中维护价格目录 URL' });
      }
      for (const [key, value] of entries) {
        const automaticRateError = rejectAutomaticBillingRateControlKey(key);
        if (automaticRateError) return res.status(400).json(automaticRateError);
        if (key === 'autoAddNewModelsToFrontier') {
          return res.status(400).json({ error: '前沿 Team 自动启用不支持关闭' });
        }
        if (key === 'agent_web') {
          return res.status(400).json({ error: '请使用 /api/admin/agent-web 更新 Agent 资料设置', code: 'use_agent_web_endpoint' });
        }
        if (key === 'benchmark_rankings') {
          return res.status(400).json({ error: '请使用 /api/admin/benchmark-rankings 更新榜单同步配置', code: 'use_benchmark_rankings_endpoint' });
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
    if (key === 'benchmark_rankings') {
      return res.status(400).json({ error: '请使用 /api/admin/benchmark-rankings 更新榜单同步配置', code: 'use_benchmark_rankings_endpoint' });
    }
    if (key === 'provider_private_origins') {
      return res.status(400).json({ error: '请通过专用管理端点更新允许的私有上游地址' });
    }
    if (/^billing_rates_(official|channel)_(bearer_token|api_key)$/.test(key)) {
      return res.status(400).json({ error: '全局价格源配置已移除，请在供应商配置中维护价格目录 URL' });
    }
    const automaticRateError = rejectAutomaticBillingRateControlKey(key);
    if (automaticRateError) return res.status(400).json(automaticRateError);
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

function parsePagingQuery(query) {
  const rawPage = Number.parseInt(query.page, 10);
  const rawPageSize = Number.parseInt(query.page_size, 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const pageSize = Number.isFinite(rawPageSize) ? Math.min(20, Math.max(1, rawPageSize)) : 20;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function paginationMeta(page, pageSize, total) {
  return { page, page_size: pageSize, total, total_pages: Math.ceil(total / pageSize) };
}

function summarizePendingPreview(preview) {
  if (!preview || typeof preview !== 'object') return null;
  const { models, ...metadata } = preview;
  const list = Array.isArray(models) ? models : [];
  const ready = list.filter(item => item && item.status === 'ready');
  return {
    ...metadata,
    model_count: list.length,
    ready_count: ready.length,
    changed_count: ready.filter(item => {
      const proposed = Number(item.proposed_multiplier);
      const current = Number(item.current_multiplier);
      return Number.isFinite(proposed) && Number.isFinite(current) && proposed !== current;
    }).length,
    zero_preserved_count: ready.filter(item => item.zero_multiplier_requires_confirmation === true).length,
    skipped_count: list.filter(item => !item || item.status !== 'ready').length,
    missing_price_count: list.filter(item => item && item.status === 'missing_price').length,
    missing_usage_count: list.filter(item => item && item.status === 'missing_usage').length,
  };
}

function parseSettingJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

async function readAutomaticBillingSchedule(db, enabled) {
  const result = await db.query(
    "SELECT key, value FROM settings WHERE key = ANY($1::text[])",
    [['billing_rates_last_run_at', 'billing_rates_last_price_sync_at']]
  );
  const values = new Map((result.rows || []).map(row => [row.key, parseSettingJson(row.value)]));
  const toTime = value => {
    const time = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(time) ? time : null;
  };
  const lastRunAt = toTime(values.get('billing_rates_last_run_at'));
  const lastPriceSyncAt = toTime(values.get('billing_rates_last_price_sync_at'));
  return {
    last_run_at: lastRunAt == null ? null : new Date(lastRunAt).toISOString(),
    next_run_at: enabled && lastRunAt != null ? new Date(lastRunAt + 7 * 86400000).toISOString() : null,
    last_price_sync_at: lastPriceSyncAt == null ? null : new Date(lastPriceSyncAt).toISOString(),
    interval_days: 7,
  };
}

async function readAutomaticBillingCoverage(db) {
  try {
    const result = await db.query(
      "SELECT COUNT(*) FILTER (WHERE enabled)::int AS enabled_total, COUNT(*) FILTER (WHERE enabled AND automatic_billing_rates_enabled)::int AS auto_total FROM models"
    );
    const row = (result.rows || [])[0] || {};
    return { enabled_models: Number(row.enabled_total) || 0, auto_models: Number(row.auto_total) || 0 };
  } catch (_) {
    return null;
  }
}

router.get('/billing-rates', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rates = require('../../utils/automatic-billing-rates');
    const settings = await rates.readSettings(pool);
    const view = typeof req.query.view === 'string' ? req.query.view : null;
    const hasPagingQuery = view != null || req.query.page != null || req.query.page_size != null;
    const paging = parsePagingQuery(req.query);
    const rateSettings = {
      enabled: settings.billing_rates_enabled === true,
      interval_days: 7,
      max_change_percent: 10,
      window_days: 30,
    };
    const statuses = await pool.query(`SELECT s.source,p.id AS provider_id,p.name AS provider_name,s.status,s.error,s.last_checked_at,s.quote_count FROM billing_rate_source_status s LEFT JOIN providers p ON s.source='p:' || p.id ORDER BY s.source`);
    const pending = settings.billing_rates_pending_preview || null;

    const schedule = await readAutomaticBillingSchedule(pool, rateSettings.enabled);

    if (!hasPagingQuery) {
      const quotes = await pool.query(`SELECT q.model_id,m.name AS model_name,m.series,m.icon_url,m.alias,
        model_providers.name AS provider_name,model_providers.base_url AS provider_base_url,
        series_icons.icon_url AS series_icon_url,
        q.source,q.upstream_model_id,q.currency,q.unit,
      q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.fetched_at,
      COALESCE(statuses.status,'unknown') AS source_status,statuses.error AS source_error,q.provider_id,
      (statuses.status='ok' AND q.fetched_at >= NOW()-INTERVAL '14 days') AS eligible_for_fit,
      x.cny_per_unit AS exchange_rate
      FROM billing_rate_quotes q JOIN models m ON m.id=q.model_id
      LEFT JOIN providers model_providers ON model_providers.id=m.provider
      LEFT JOIN series series_icons ON LOWER(TRIM(series_icons.name)) = LOWER(TRIM(m.series))
      LEFT JOIN billing_rate_source_status statuses ON statuses.source=q.source
      LEFT JOIN providers p ON p.id=q.provider_id
      LEFT JOIN LATERAL (SELECT cny_per_unit FROM billing_rate_exchange_rates
        WHERE currency=q.currency ORDER BY fetched_at DESC LIMIT 1) x ON TRUE
      ORDER BY m.name,q.source`);
      await attachModelSeriesIcons(pool, quotes.rows);
      return res.json({
        settings: rateSettings,
        sources: statuses.rows,
        quotes: quotes.rows,
        pending_preview: pending,
        schedule,
      });
    }

    if (view === 'summary') {
      const quoteCount = await pool.query('SELECT COUNT(*)::int AS count FROM billing_rate_quotes');
      const coverage = await readAutomaticBillingCoverage(pool);
      return res.json({
        settings: rateSettings,
        sources: statuses.rows,
        pending_preview: summarizePendingPreview(pending),
        quote_count: quoteCount.rows[0]?.count || 0,
        schedule,
        coverage,
      });
    }

    if (view === 'quotes') {
      const totalResult = await pool.query('SELECT COUNT(*)::int AS count FROM billing_rate_quotes');
      const total = totalResult.rows[0]?.count || 0;
      const quotes = await pool.query(`SELECT q.model_id,m.name AS model_name,m.series,m.icon_url,m.alias,
        model_providers.name AS provider_name,model_providers.base_url AS provider_base_url,
        series_icons.icon_url AS series_icon_url,
        q.source,q.upstream_model_id,q.currency,q.unit,
        q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.fetched_at,
        COALESCE(statuses.status,'unknown') AS source_status,statuses.error AS source_error,q.provider_id,
        (statuses.status='ok' AND q.fetched_at >= NOW()-INTERVAL '14 days') AS eligible_for_fit,
        x.cny_per_unit AS exchange_rate
        FROM billing_rate_quotes q JOIN models m ON m.id=q.model_id
        LEFT JOIN providers model_providers ON model_providers.id=m.provider
        LEFT JOIN series series_icons ON LOWER(TRIM(series_icons.name)) = LOWER(TRIM(m.series))
        LEFT JOIN billing_rate_source_status statuses ON statuses.source=q.source
        LEFT JOIN providers p ON p.id=q.provider_id
        LEFT JOIN LATERAL (SELECT cny_per_unit FROM billing_rate_exchange_rates
          WHERE currency=q.currency ORDER BY fetched_at DESC LIMIT 1) x ON TRUE
        ORDER BY m.name, q.source, q.id LIMIT $1 OFFSET $2`, [paging.pageSize, paging.offset]);
      await attachModelSeriesIcons(pool, quotes.rows);
      return res.json({
        settings: rateSettings,
        quotes: quotes.rows,
        pagination: paginationMeta(paging.page, paging.pageSize, total),
      });
    }

    if (view === 'preview') {
      if (!pending || typeof pending !== 'object') {
        return res.json({ pending_preview: null, pagination: paginationMeta(paging.page, paging.pageSize, 0) });
      }
      const models = Array.isArray(pending.models) ? pending.models : [];
      const { models: _models, ...metadata } = pending;
      return res.json({
        pending_preview: {
          ...metadata,
          models: models.slice(paging.offset, paging.offset + paging.pageSize),
        },
        pagination: paginationMeta(paging.page, paging.pageSize, models.length),
      });
    }

    return res.status(400).json({ error: '不支持的自动倍率视图' });
  } catch (error) {
    Logger.error('[自动倍率] 状态读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/billing-rates/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    if (body.enabled === true) {
      return res.status(409).json({ error: '请先生成并确认倍率预览，确认后会启用自动倍率' });
    }
    if (typeof body.enabled === 'boolean') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [AUTOMATIC_BILLING_RATES_APPLY_LOCK_ID]);
        await client.query("INSERT INTO settings(key,value) VALUES('billing_rates_enabled',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()", [JSON.stringify(body.enabled)]);
        if (body.enabled === false) {
          await client.query('UPDATE models SET automatic_billing_rates_enabled=FALSE');
          await client.query("INSERT INTO settings(key,value) VALUES('billing_rates_pending_preview','null'::jsonb) ON CONFLICT(key) DO UPDATE SET value='null'::jsonb,updated_at=NOW()");
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }
    const sourceRefresh = await require('../../utils/automatic-billing-rates').refreshConfiguredPriceSources(pool);
    res.json({ success: true, source_refresh: sourceRefresh });
  } catch (error) {
    Logger.error('[自动倍率] 设置保存失败:', error);
    res.status(400).json({ error: error.message || '设置保存失败' });
  }
});

router.post('/billing-rates/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    await require('../../utils/automatic-billing-rates').refreshConfiguredPriceSources(pool);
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

router.put('/provider-private-origins', requireAuth, requireAdmin, async (req, res) => {
  const raw = req.body?.origins;
  const entries = Array.isArray(raw)
    ? raw.map(value => typeof value === 'string' ? value.trim() : '').filter(Boolean)
    : typeof raw === 'string'
      ? raw.split(',').map(value => value.trim()).filter(Boolean)
      : null;
  if (!req.is('application/json') || !entries || entries.length > 200 || entries.some(value => value.length > 500)) {
    return res.status(400).json({ error: '允许的 origin 格式无效' });
  }
  const { normalizeAllowlistOrigin } = require('../../utils/url-validator');
  if (entries.some(entry => !normalizeAllowlistOrigin(entry))) {
    return res.status(400).json({ error: '每项必须是完整 HTTP(S) origin，不能包含路径、通配符、CIDR 或用户名密码' });
  }
  try {
    const effective = entries.join(',');
    await require('../../utils/provider-private-origins-store').saveOriginValue(effective);
    return res.json({ success: true, restart_required: false });
  } catch (error) {
    Logger.error('[供应商私有上游] 保存设置失败:', error);
    return res.status(500).json({ error: '保存私有上游地址失败' });
  }
});

module.exports = router;
