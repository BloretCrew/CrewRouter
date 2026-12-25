'use strict';

// 管理端 子路由：imports

const express = require('express');

const router = express.Router();

const crypto = require('crypto');
const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const proxyPool = require('../../proxy-pool');
const { validateProviderUrl, upstreamUrl } = require('../../utils/url-validator');
const { encryptSecret, decryptSecret } = require('../../utils/secret-crypto');
const { fillMissingModelSeries } = require('../../utils/model-series');

const { addModelsToFrontierTeams } = require('./shared');

router.post('/import-codex', requireAuth, requireAdmin, async (req, res) => {
  const { providerId, config } = req.body;
  if (!providerId) return res.status(400).json({ error: '请选择要绑定的供应商' });
  if (!config || typeof config !== 'object') return res.status(400).json({ error: '无效的配置内容' });

  try {
    const { parseCodexAuthConfig } = require('../../utils/codex-usage');
    const tokens = parseCodexAuthConfig(config);
    if (!tokens) return res.status(400).json({ error: '未找到 tokens.access_token 或 refresh_token' });
    const existing = await pool.query('SELECT id FROM providers WHERE id = $1', [providerId]);
    if (existing.rows.length === 0) return res.status(404).json({ error: '供应商不存在' });
    await pool.query(`
      UPDATE providers SET quota_enabled = TRUE, quota_mode = 'codex_wham',
        oauth_access_token = $1,
        oauth_refresh_token = COALESCE($2, oauth_refresh_token),
        oauth_expires_at = $3,
        oauth_account_id = $4
      WHERE id = $5
    `, [tokens.accessToken || null, tokens.refreshToken || null, tokens.expiresAt, tokens.accountId || null, providerId]);
    res.json({ success: true, providerId, updated: true });
  } catch (error) {
    Logger.error('[导入 Codex 配置] 错误:', error);
    res.status(500).json({ error: '导入失败: ' + error.message });
  }
});

router.post('/import-opencode', requireAuth, requireAdmin, async (req, res) => {
  const { providerId, providerName, config } = req.body;
  if (!providerName) {
    return res.status(400).json({ error: '供应商名称不能为空' });
  }
  // 支持传入已有 id 进行更新，否则自动生成
  const effectiveProviderId = providerId || crypto.randomUUID();
  if (!config || typeof config !== 'object') {
    return res.status(400).json({ error: '无效的配置内容' });
  }

  try {
    let created = 0, updated = 0, modelsCount = 0;

    // 格式一: Claude Code 配置 { env: { ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN } }
    if (config.env && typeof config.env === 'object') {
      const baseUrl = config.env.ANTHROPIC_BASE_URL;
      const apiKey = config.env.ANTHROPIC_AUTH_TOKEN;
      if (!baseUrl || !apiKey) {
        return res.status(400).json({ error: 'Claude Code 配置缺少 ANTHROPIC_BASE_URL 或 ANTHROPIC_AUTH_TOKEN' });
      }
      const modelsUrl = upstreamUrl(baseUrl, '/models');
      const urlCheck = await validateProviderUrl(modelsUrl);
      if (!urlCheck.ok) {
        return res.status(400).json({ error: `供应商 URL 校验失败: ${urlCheck.error}` });
      }

      const existing = await pool.query('SELECT id FROM providers WHERE id = $1', [effectiveProviderId]);
      await pool.query(`
        INSERT INTO providers (id, name, base_url, api_key, format, enabled)
        VALUES ($1, $2, $3, $4, 'openai', TRUE)
        ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, base_url = EXCLUDED.base_url, api_key = EXCLUDED.api_key
      `, [effectiveProviderId, providerName, baseUrl, encryptSecret(apiKey)]);

      if (existing.rows.length > 0) updated++; else created++;

      // 尝试获取模型列表
      try {
        const modelsRes = await proxyPool.pinnedFetchValidated(urlCheck, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(15000),
          redirect: 'manual'
        });
        if (modelsRes.ok) {
          const modelsData = await modelsRes.json();
          const models = modelsData.data || [];
          const importedModelIds = [];
          const importedModels = [];
          for (const m of models) {
            // 同一供应商下同名模型不重复添加
            const existingModel = await pool.query(
              'SELECT id FROM models WHERE upstream_model_id = $1 AND provider = $2',
              [m.id, effectiveProviderId]
            );
            if (existingModel.rows.length > 0) continue;

            const modelUuid = crypto.randomUUID();
            await pool.query(`
              INSERT INTO models (id, name, provider, enabled, input_price_per_1k_tokens, output_price_per_1k_tokens, upstream_model_id)
              VALUES ($1, $2, $3, TRUE, 0, 0, $4)
            `, [modelUuid, m.id, effectiveProviderId, m.id]);
            importedModelIds.push(modelUuid);
            importedModels.push({ id: modelUuid, name: m.id, upstream_model_id: m.id, series: '' });
            modelsCount++;
          }
          if (importedModels.length > 0) await fillMissingModelSeries(pool, importedModels);
          // 新模型自动挂载到前沿 Team
          if (importedModelIds.length > 0) {
            try {
              require('../../utils/automatic-billing-rates').scheduleNewModelsAutomaticBillingRates(importedModelIds, { db: pool });
            } catch (rateErr) {
              Logger.warn('[导入配置] 新模型自动倍率调度失败: ' + rateErr.message);
            }
            try {
              await addModelsToFrontierTeams(importedModelIds);
            } catch (e) {
              Logger.warn('[导入配置] 自动添加到前沿Team失败:', e.message);
            }
          }
        }
      } catch (e) {
        Logger.warn('[导入配置] 获取模型列表失败:', e.message);
      }

    } else {
      // 格式二: OpenCode auth.json { "provider": { "type": "api", "key": "sk-xxx" }, ... }
      // 收集所有 API key，合并到同一个供应商
      const keys = [];
      for (const [key, entry] of Object.entries(config)) {
        if (entry && entry.key) keys.push(entry.key);
      }

      // 尝试从已知供应商匹配 base URL
      const providerHints = {
        'openai': 'https://api.openai.com',
        'anthropic': 'https://api.anthropic.com',
        'google': 'https://generativelanguage.googleapis.com',
        'deepseek': 'https://api.deepseek.com',
        'groq': 'https://api.groq.com',
      };
      let baseUrl = '';
      let importedFormat = 'openai';
      for (const [k, url] of Object.entries(providerHints)) {
        if (config[k] && config[k].key) {
          baseUrl = url;
          importedFormat = k === 'google' ? 'gemini' : (k === 'anthropic' ? 'anthropic' : 'openai');
          break;
        }
      }

      // 插件凭据导入器：解析插件自定义凭据格式，优先提供 apiKey/baseUrl/format
      let pluginImporter = null;
      try {
        const importerName = String(req.body.credential_importer || '').trim().toLowerCase();
        if (importerName) {
          pluginImporter = require('../../utils/provider-extension-registry').getCredentialImporter(importerName);
          if (!pluginImporter) return res.status(400).json({ error: '凭据导入方式未注册或对应插件未启用' });
        }
      } catch (_) { pluginImporter = null; }
      if (pluginImporter) {
        try {
          const parsed = await pluginImporter.parse(config, { providerName }) || {};
          if (parsed.baseUrl || parsed.base_url) baseUrl = String(parsed.baseUrl || parsed.base_url).trim();
          if (parsed.format) {
            const fmt = String(parsed.format).trim().toLowerCase();
            const supported = ['openai', 'anthropic', 'responses', 'gemini'].includes(fmt)
              || require('../../utils/provider-extension-registry').isSupportedFormat(fmt);
            if (supported) importedFormat = fmt;
          }
          const parsedKey = String(parsed.apiKey || parsed.api_key || '').trim();
          if (parsedKey) keys.unshift(parsedKey);
        } catch (error) {
          return res.status(400).json({ error: `凭据导入方式 ${pluginImporter.name} 解析失败: ${error.message}` });
        }
      }

      if (keys.length === 0) {
        return res.status(400).json({ error: pluginImporter ? `凭据导入方式 ${pluginImporter.name} 未解析出 API Key` : '未找到有效的 API Key' });
      }

      const existing = await pool.query('SELECT id FROM providers WHERE id = $1', [effectiveProviderId]);
      await pool.query(`
        INSERT INTO providers (id, name, base_url, api_key, format, enabled)
        VALUES ($1, $2, $3, $4, $5, TRUE)
        ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, base_url = EXCLUDED.base_url, api_key = EXCLUDED.api_key, format = EXCLUDED.format
      `, [effectiveProviderId, providerName, baseUrl, encryptSecret(keys[0]), importedFormat]);

      if (existing.rows.length > 0) updated++; else created++;
    }

    Logger.info(`[导入配置] 完成: id=${effectiveProviderId}, 新增 ${created}, 更新 ${updated}, 模型 ${modelsCount}`);
    res.json({ id: effectiveProviderId, imported: { created, updated, models: modelsCount } });
  } catch (error) {
    Logger.error('[导入配置] 错误:', error);
    res.status(500).json({ error: '导入失败' });
  }
});

// 插件凭据导出：按供应商配置的 credential_exporter 导出（不返回原始 Key 明文，由插件决定安全格式）
router.post('/export-credentials', requireAuth, requireAdmin, async (req, res) => {
  try {
    const providerId = String(req.body?.providerId || '').trim();
    if (!providerId) return res.status(400).json({ error: '缺少 providerId' });
    const providerResult = await pool.query('SELECT * FROM providers WHERE id = $1', [providerId]);
    if (!providerResult.rows.length) return res.status(404).json({ error: '供应商不存在' });
    const provider = providerResult.rows[0];
    const exporterName = String(provider.credential_exporter || req.body?.exporter || '').trim().toLowerCase();
    if (!exporterName) return res.status(400).json({ error: '供应商未配置凭据导出方式' });
    const ext = require('../../utils/provider-extension-registry');
    const exporter = ext.getCredentialExporter(exporterName);
    if (!exporter) return res.status(400).json({ error: '凭据导出方式未注册或对应插件未启用' });
    const result = await exporter.export(provider, { includeSecrets: req.body?.includeSecrets === true });
    if (!result || typeof result !== 'object') return res.status(502).json({ error: '凭据导出返回无效结果' });
    const { getPrimaryApiKey } = require('../../utils/provider-keys');
    res.json({ ok: true, providerId, exporter: exporter.name, ...result, api_key_present: !!getPrimaryApiKey(provider) });
  } catch (error) {
    Logger.error('[凭据导出] 错误:', error);
    res.status(500).json({ error: error.message || '凭据导出失败' });
  }
});

// 旧用户组 API 返回弃用状态，避免客户端继续写入分离的用户组数据。
router.get('/user-groups', requireAuth, requireAdmin, async (req, res) => res.status(410).json({ error: '用户组已并入 Team，请使用 /api/admin/teams' }));

module.exports = router;
