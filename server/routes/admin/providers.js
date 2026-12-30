'use strict';

// 管理端 子路由：providers

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const { lookupProvider, searchProviders, fetchProvidersIndex } = require('../../provider-lookup');
const keyRefresher = require('../../key-refresher');
const { ACTIONS, logAction, auditMiddleware } = require('../../utils/audit-log');
const { quickAddSystemProvider, QuickAddError } = require('../../utils/quick-add-provider');

// 获取 models.dev 供应商索引（用于向导式添加）
router.get('/providers/lookup-index', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const [index, existingResult] = await Promise.all([
      fetchProvidersIndex(),
      pool.query('SELECT id FROM providers')
    ]);
    const existingIds = new Set(existingResult.rows.map(r => r.id));
    const providers = Object.entries(index).map(([id, entry]) => ({
      id: entry.id || id,
      name: entry.name || id,
      base_url: entry.api || '',
      format: (entry.npm && entry.npm.includes('anthropic')) ? 'anthropic' : 'openai'
    })).filter(p => p.base_url); // 过滤掉没有 API 地址的供应商
    providers.sort((a, b) => a.name.localeCompare(b.name));
    res.json({ providers, existingIds: [...existingIds] });
  } catch (error) {
    Logger.error('[获取供应商索引] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 用当前管理员的 CrewRouter Key 绑定模型解析粘贴内容，并创建系统供应商
const quickAddAudit = auditMiddleware(ACTIONS.ADMIN_PROVIDER_CREATE, {
  resourceType: 'provider',
  resourceIdFrom: (req) => req.quickAddProviderId || null,
  descriptionFrom: (req) => `快速添加供应商「${req.quickAddProviderName || '-'}」`,
  detailsFrom: (req) => req.quickAddProviderDetails || null,
});
router.post('/providers/quick-add', requireAuth, requireProviderManager, (req, res, next) => {
  if (req.body?.previewOnly === true) return next();
  return quickAddAudit(req, res, next);
}, async (req, res) => {
  const abortController = new AbortController();
  const onClose = () => { if (!res.writableFinished) abortController.abort(); };
  req.on('close', onClose);
  const previewOnly = req.body?.previewOnly === true;
  try {
    const result = await quickAddSystemProvider({
      userId: req.authUser.id,
      text: req.body?.text,
      signal: abortController.signal,
      previewOnly,
    });
    if (previewOnly) {
      res.set('Cache-Control', 'no-store');
      return res.json(result);
    }
    req.quickAddProviderId = result.id;
    req.quickAddProviderName = result.name;
    req.quickAddProviderDetails = {
      name: result.name,
      base_url: result.base_url,
      format: result.format,
      has_api_key: result.has_api_key,
    };
    keyRefresher.registerProvider({ id: result.id, key_mode: 'fixed', key_refresh_interval: 3600 });
    res.json(result);
  } catch (error) {
    const status = error instanceof QuickAddError ? error.status : 500;
    if (!(error instanceof QuickAddError) || status >= 500) {
      Logger.error('[快速添加供应商] 失败:', error instanceof QuickAddError ? error.message : (error.code || 'insert_failed'));
    }
    const message = error instanceof QuickAddError && error.expose
      ? error.message
      : '添加供应商失败';
    res.status(status).json({ error: message });
  } finally {
    req.removeListener('close', onClose);
  }
});

// 未保存的 CPA 连接也可加载账号；凭据只在服务端使用。
router.post('/providers/cpa/accounts', requireAuth, requireProviderManager, async (req, res) => {
  const { id, cpa_management_url, cpa_management_key } = req.body;
  if (typeof cpa_management_url !== 'string' || !cpa_management_url.trim()
      || (cpa_management_key !== undefined && typeof cpa_management_key !== 'string')) {
    return res.status(400).json({ error: '请填写有效的 CPA 管理地址和密钥' });
  }
  try {
    let key = cpa_management_key?.trim() || '';
    if (!key && id) {
      const result = await pool.query('SELECT cpa_management_key FROM providers WHERE id = $1', [id]);
      if (!result.rows.length) return res.status(404).json({ error: '供应商不存在' });
      key = result.rows[0].cpa_management_key || '';
    }
    if (!key) return res.status(400).json({ error: '请填写 CPA 管理密钥' });
    const accounts = await require('../../utils/cpa-usage').listCpaAccounts({ cpa_management_url: cpa_management_url.trim(), cpa_management_key: key });
    res.json({ accounts });
  } catch (_) {
    res.status(502).json({ error: '加载 CPA 账号失败，请检查管理地址、密钥和 CPA 服务状态' });
  }
});

module.exports = router;
