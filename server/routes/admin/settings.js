'use strict';

// 管理端 子路由：settings

const express = require('express');

const router = express.Router();
const AUTOMATIC_BILLING_RATES_APPLY_LOCK_ID = 721046321;


const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const config = require('../../config-loader');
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

const ALIAS_TOKEN_UNITS = new Set(['per_million_tokens', 'per_1k_tokens', 'per_token']);
const ALIAS_FIXED_UNITS = new Set(['call', 'second', '10k_chars', 'image']);

function aliasNonNegativeNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizeAliasInput(body = {}, fixedModelId = null) {
  const modelId = String(fixedModelId || body.model_id || '').trim();
  if (!modelId) return { error: '模型 ID 不能为空' };
  if (modelId.length > 100) return { error: '模型 ID 过长' };
  const mode = String(body.mode || 'reference').trim().toLowerCase();
  if (!['reference', 'fixed'].includes(mode)) return { error: '映射模式只能是 reference 或 fixed' };
  const enabled = body.enabled === undefined ? true : body.enabled === true;
  const note = String(body.note || '').slice(0, 500);
  if (mode === 'reference') {
    const referenceModelId = String(body.reference_model_id || '').trim();
    if (!referenceModelId) return { error: '引用模式需要填写参考模型 ID 或上游模型 ID' };
    if (referenceModelId.length > 255) return { error: '参考模型 ID 过长' };
    return {
      value: {
        model_id: modelId,
        mode,
        reference_source: String(body.reference_source || '').trim().slice(0, 120),
        reference_model_id: referenceModelId,
        currency: 'USD',
        unit: 'per_million_tokens',
        input_price: null,
        output_price: null,
        cached_input_price: null,
        image_input_price: null,
        pricing_mode: 'token',
        fixed_unit: '',
        fixed_price: null,
        enabled,
        note,
      },
    };
  }
  const pricingMode = String(body.pricing_mode || 'token').trim().toLowerCase();
  if (!['token', 'fixed'].includes(pricingMode)) return { error: '价格类型只能是 token 或 fixed' };
  const currency = String(body.currency || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { error: '币种必须是三位大写字母代码' };
  if (pricingMode === 'fixed') {
    const fixedUnit = String(body.fixed_unit || '').trim().toLowerCase();
    const fixedPrice = aliasNonNegativeNumber(body.fixed_price);
    if (!ALIAS_FIXED_UNITS.has(fixedUnit)) return { error: '固定单价单位必须是 call / second / 10k_chars / image' };
    if (fixedPrice == null) return { error: '固定单价必须是非负数字' };
    return {
      value: {
        model_id: modelId,
        mode,
        reference_source: '',
        reference_model_id: '',
        currency,
        unit: 'per_' + fixedUnit,
        input_price: null,
        output_price: null,
        cached_input_price: null,
        image_input_price: null,
        pricing_mode: 'fixed',
        fixed_unit: fixedUnit,
        fixed_price: fixedPrice,
        enabled,
        note,
      },
    };
  }
  const unit = String(body.unit || 'per_million_tokens').trim().toLowerCase();
  if (!ALIAS_TOKEN_UNITS.has(unit)) return { error: 'token 价格单位必须是 per_million_tokens / per_1k_tokens / per_token' };
  const input = aliasNonNegativeNumber(body.input_price ?? body.input);
  const output = aliasNonNegativeNumber(body.output_price ?? body.output);
  const cachedRaw = body.cached_input_price ?? body.cached_input;
  const imageRaw = body.image_input_price ?? body.image_input;
  const cachedInput = cachedRaw == null || cachedRaw === '' ? null : aliasNonNegativeNumber(cachedRaw);
  const imageInput = imageRaw == null || imageRaw === '' ? null : aliasNonNegativeNumber(imageRaw);
  if (input == null || output == null) return { error: '输入价和输出价必须是非负数字' };
  if ((cachedRaw != null && cachedRaw !== '' && cachedInput == null)
    || (imageRaw != null && imageRaw !== '' && imageInput == null)) return { error: '缓存价或图片价格式无效' };
  return {
    value: {
      model_id: modelId,
      mode,
      reference_source: '',
      reference_model_id: '',
      currency,
      unit,
      input_price: input,
      output_price: output,
      cached_input_price: cachedInput,
      image_input_price: imageInput,
      pricing_mode: 'token',
      fixed_unit: '',
      fixed_price: null,
      enabled,
      note,
    },
  };
}

async function upsertModelAlias(db, value) {
  const result = await db.query(`INSERT INTO billing_rate_model_aliases
    (model_id,mode,reference_source,reference_model_id,currency,unit,input_price,output_price,cached_input_price,image_input_price,pricing_mode,fixed_unit,fixed_price,enabled,note,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW())
    ON CONFLICT (model_id) DO UPDATE SET
      mode=EXCLUDED.mode,reference_source=EXCLUDED.reference_source,reference_model_id=EXCLUDED.reference_model_id,
      currency=EXCLUDED.currency,unit=EXCLUDED.unit,input_price=EXCLUDED.input_price,output_price=EXCLUDED.output_price,
      cached_input_price=EXCLUDED.cached_input_price,image_input_price=EXCLUDED.image_input_price,
      pricing_mode=EXCLUDED.pricing_mode,fixed_unit=EXCLUDED.fixed_unit,fixed_price=EXCLUDED.fixed_price,
      enabled=EXCLUDED.enabled,note=EXCLUDED.note,updated_at=NOW()
    RETURNING *`, [
    value.model_id, value.mode, value.reference_source, value.reference_model_id, value.currency, value.unit,
    value.input_price, value.output_price, value.cached_input_price, value.image_input_price,
    value.pricing_mode, value.fixed_unit, value.fixed_price, value.enabled, value.note,
  ]);
  return result.rows[0];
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
      if (entries.some(([key]) => key === 'model_trace_bank_sync' || key === 'model_trace_bank_sync_status')) {
        return res.status(400).json({ error: '请使用 /api/admin/model-trace/bank 更新模型指纹库配置', code: 'use_model_trace_bank_endpoint' });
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
        if (key === 'model_trace_bank_sync' || key === 'model_trace_bank_sync_status') {
          return res.status(400).json({ error: '请使用 /api/admin/model-trace/bank 更新模型指纹库配置', code: 'use_model_trace_bank_endpoint' });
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
    if (key === 'model_trace_bank_sync' || key === 'model_trace_bank_sync_status') {
      return res.status(400).json({ error: '请使用 /api/admin/model-trace/bank 更新模型指纹库配置', code: 'use_model_trace_bank_endpoint' });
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

// GitHub Actions OIDC 策略配置（后台系统设置页在线编辑，保存即生效）
router.get('/github-actions-oidc', requireAuth, requireAdmin, async (req, res) => {
  try {
    const view = await require('../../utils/github-actions-oidc-config').getAdminView();
    res.json(view);
  } catch (error) {
    Logger.error('[GitHub Actions OIDC] 读取失败:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

router.put('/github-actions-oidc', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'system',
  descriptionFrom: (req) => '更新 GitHub Actions OIDC 配置',
}), async (req, res) => {
  try {
    const oidc = require('../../utils/github-oidc');
    const store = require('../../utils/github-actions-oidc-config');
    const { value, error } = oidc.buildValidatedPolicyConfig(req.body, config.app?.publicOrigin);
    if (error) return res.status(400).json({ error });
    await store.saveStoredPolicy(value);
    Logger.info(`[GitHub Actions OIDC] 管理员 ${req.authUser?.username} 保存配置: enabled=${value.enabled}, userId=${value.userId}, events=${value.eventNames.join(',')}, repos=${value.repositories.length}`);
    res.json({ success: true, ...await store.getAdminView() });
  } catch (error) {
    Logger.error('[GitHub Actions OIDC] 保存失败:', error);
    res.status(500).json({ error: '保存失败' });
  }
});

router.delete('/github-actions-oidc', requireAuth, requireAdmin, auditMiddleware(ACTIONS.ADMIN_SETTINGS, {
  resourceType: 'system',
  descriptionFrom: (req) => '恢复 GitHub Actions OIDC 配置文件设置',
}), async (req, res) => {
  try {
    const store = require('../../utils/github-actions-oidc-config');
    await store.deleteStoredPolicy();
    Logger.info(`[GitHub Actions OIDC] 管理员 ${req.authUser?.username} 清除数据库覆盖，恢复 config.json / 环境变量`);
    res.json({ success: true, ...await store.getAdminView() });
  } catch (error) {
    Logger.error('[GitHub Actions OIDC] 恢复配置失败:', error);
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
      q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.pricing_mode,q.fixed_unit,q.fixed_price,q.fetched_at,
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
        q.input_price,q.output_price,q.cached_input_price,q.image_input_price,q.pricing_mode,q.fixed_unit,q.fixed_price,q.fetched_at,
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

// 立即手动执行一次自动倍率（跳过周期间隔，保留启用与锁校验）
router.post('/billing-rates/run-now', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await require('../../utils/automatic-billing-rates').runScheduledUpdate(pool, { force: true });
    if (result.skipped === 'disabled') {
      return res.status(409).json({ error: '自动倍率尚未启用，请先在系统设置中生成预览并确认启用后再手动执行', skipped: 'disabled' });
    }
    const skippedMessages = {
      locked: '自动倍率任务正在运行中，请稍后再试',
      price_sync_locked: '价格来源同步正在运行中，请稍后再试'
    };
    if (result.skipped) {
      return res.status(409).json({ error: skippedMessages[result.skipped] || '本次自动倍率调整未执行，请稍后再试', skipped: result.skipped });
    }
    Logger.info(`[自动倍率] 管理员手动执行一次自动倍率，更新 ${result.updated || 0} 个模型`);
    res.json({ success: true, updated: result.updated || 0 });
  } catch (error) {
    Logger.error('[自动倍率] 手动执行失败:', error.message || error);
    res.status(400).json({ error: error.message || '自动倍率执行失败' });
  }
});

router.get('/billing-rates/aliases', requireAuth, requireAdmin, async (req, res) => {
  try {
    await require('../../db/migrations/billing-rates').ensureBillingRatesSchema(pool);
    const aliases = await pool.query(`SELECT a.*,m.name AS model_name,m.upstream_model_id,p.name AS provider_name
      FROM billing_rate_model_aliases a
      JOIN models m ON m.id=a.model_id
      LEFT JOIN providers p ON p.id=m.provider
      ORDER BY m.name`);
    const unpriced = await pool.query(`SELECT m.id,m.name,m.upstream_model_id,p.name AS provider_name,m.model_multiplier,m.billing_mode,m.model_price,m.fixed_billing_unit
      FROM models m LEFT JOIN providers p ON p.id=m.provider
      WHERE m.enabled=TRUE AND NOT EXISTS (
        SELECT 1 FROM billing_rate_quotes q WHERE q.model_id=m.id AND q.fetched_at >= NOW()-INTERVAL '14 days'
      )
      ORDER BY m.name LIMIT 200`);
    const modelOptions = await pool.query(`SELECT m.id,m.name,m.upstream_model_id,p.name AS provider_name
      FROM models m LEFT JOIN providers p ON p.id=m.provider WHERE m.enabled=TRUE ORDER BY m.name LIMIT 1000`);
    res.json({ aliases: aliases.rows, unpriced_models: unpriced.rows, models: modelOptions.rows });
  } catch (error) {
    Logger.error('[价格映射] 读取失败:', error);
    res.status(500).json({ error: '价格映射读取失败' });
  }
});

router.post('/billing-rates/aliases', requireAuth, requireAdmin, async (req, res) => {
  try {
    await require('../../db/migrations/billing-rates').ensureBillingRatesSchema(pool);
    const normalized = normalizeAliasInput(req.body || {});
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    const model = await pool.query('SELECT id FROM models WHERE id=$1', [normalized.value.model_id]);
    if (!model.rows.length) return res.status(404).json({ error: '模型不存在' });
    const alias = await upsertModelAlias(pool, normalized.value);
    const rates = require('../../utils/automatic-billing-rates');
    const sourceRefresh = await rates.refreshModelAliases(pool);
    res.json({ success: true, alias, source_refresh: sourceRefresh });
  } catch (error) {
    Logger.error('[价格映射] 保存失败:', error);
    res.status(400).json({ error: error.message || '价格映射保存失败' });
  }
});

router.patch('/billing-rates/aliases/:modelId', requireAuth, requireAdmin, async (req, res) => {
  try {
    await require('../../db/migrations/billing-rates').ensureBillingRatesSchema(pool);
    const modelId = String(req.params.modelId || '').trim();
    const existing = await pool.query('SELECT * FROM billing_rate_model_aliases WHERE model_id=$1', [modelId]);
    if (!existing.rows.length) return res.status(404).json({ error: '价格映射不存在' });
    const merged = { ...existing.rows[0], ...(req.body || {}), model_id: modelId };
    const normalized = normalizeAliasInput(merged, modelId);
    if (normalized.error) return res.status(400).json({ error: normalized.error });
    const alias = await upsertModelAlias(pool, normalized.value);
    const rates = require('../../utils/automatic-billing-rates');
    const sourceRefresh = await rates.refreshModelAliases(pool);
    res.json({ success: true, alias, source_refresh: sourceRefresh });
  } catch (error) {
    Logger.error('[价格映射] 更新失败:', error);
    res.status(400).json({ error: error.message || '价格映射更新失败' });
  }
});

router.delete('/billing-rates/aliases/:modelId', requireAuth, requireAdmin, async (req, res) => {
  try {
    const modelId = String(req.params.modelId || '').trim();
    await pool.query('DELETE FROM billing_rate_model_aliases WHERE model_id=$1', [modelId]);
    const rates = require('../../utils/automatic-billing-rates');
    const sourceRefresh = await rates.refreshModelAliases(pool);
    res.json({ success: true, source_refresh: sourceRefresh });
  } catch (error) {
    Logger.error('[价格映射] 删除失败:', error);
    res.status(500).json({ error: '价格映射删除失败' });
  }
});

router.get('/billing-rates/model-suggestion', requireAuth, requireAdmin, async (req, res) => {
  try {
    const modelId = String(req.query.model_id || '').trim();
    if (!modelId) return res.status(400).json({ error: '缺少 model_id' });
    await require('../../db/migrations/billing-rates').ensureBillingRatesSchema(pool);
    const modelResult = await pool.query(`SELECT m.id,m.name,m.upstream_model_id,m.model_multiplier,m.billing_mode,m.model_price,m.fixed_billing_unit,
        m.automatic_billing_rates_enabled,m.automatic_billing_rates_managed,COALESCE(p.models_dev_provider_id,'') AS models_dev_provider_id
      FROM models m LEFT JOIN providers p ON p.id=m.provider WHERE m.id=$1`, [modelId]);
    if (!modelResult.rows.length) return res.status(404).json({ error: '模型不存在' });
    const model = modelResult.rows[0];
    const quoteResult = await pool.query(`SELECT q.source,q.upstream_model_id,q.currency,q.unit,q.input_price,q.output_price,q.cached_input_price,
        q.pricing_mode,q.fixed_unit,q.fixed_price,q.fetched_at
      FROM billing_rate_quotes q WHERE q.model_id=$1 AND q.fetched_at >= NOW()-INTERVAL '14 days'
      ORDER BY q.source,q.fetched_at DESC LIMIT 10`, [modelId]);
    let suggestion = null;
    let candidates = [];
    try {
      const lookup = require('../../provider-lookup');
      const index = await lookup.fetchProvidersIndex();
      const target = model.upstream_model_id || model.name || model.id;
      const metadata = lookup.resolveModelMetadata(index, {
        models_dev_provider_id: model.models_dev_provider_id || '',
      }, target);
      const cost = metadata?.model?.cost;
      if (cost && (cost.input != null || cost.output != null)) {
        suggestion = {
          source: 'models_dev',
          provider_id: metadata.provider_id,
          model_id: target,
          currency: 'USD',
          unit: 'per_million_tokens',
          input: Number(cost.input) || 0,
          output: Number(cost.output) || 0,
          cached_input: cost.cache_read == null ? null : Number(cost.cache_read),
          confidence: metadata.confidence || 'global',
        };
      }
      candidates = lookup.findSimilarModelCandidates(index, target).map(candidate => ({
        source: 'models_dev',
        provider_id: candidate.provider_id,
        model_id: candidate.model_id,
        match: candidate.match,
        currency: 'USD',
        input: Number(candidate.cost.input) || 0,
        output: Number(candidate.cost.output) || 0,
        cached_input: candidate.cost.cache_read == null ? null : Number(candidate.cost.cache_read),
      }));
    } catch (lookupError) {
      Logger.warn('[价格建议] models.dev 查询失败: ' + lookupError.message);
    }
    res.json({
      model_id: model.id,
      model_name: model.name,
      has_quote: quoteResult.rows.length > 0,
      quotes: quoteResult.rows,
      suggestion,
      candidates,
    });
  } catch (error) {
    Logger.error('[价格建议] 查询失败:', error);
    res.status(500).json({ error: '价格建议查询失败' });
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
