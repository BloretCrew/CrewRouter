'use strict';

// 管理端 子路由：provider-proxy-pool

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const proxyPool = require('../../proxy-pool');
const { validateUrl, upstreamUrl } = require('../../utils/url-validator');
const {
  getFeishuConfig,
  saveFeishuConfig,
  toPublicAdminView,
  MASKED_SECRET,
} = require('../../utils/feishu-config');
const {
  loadAgentWebConfig,
  maskAgentWebConfig,
  mergeAgentWebConfig,
  searchWeb
} = require('../../utils/web-search');

// 添加代理到供应商代理池
router.post('/providers/:id/proxy-pool/add', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) {
      return res.status(400).json({ error: '请提供代理 URL' });
    }

    const providerResult = await pool.query('SELECT proxy_pool FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }

    const proxies = proxyPool.parseProxyPool(providerResult.rows[0].proxy_pool);
    const newProxy = proxyPool.createProxyEntry(url);
    proxies.push(newProxy);

    await pool.query('UPDATE providers SET proxy_pool = $1 WHERE id = $2', [JSON.stringify(proxies), req.params.id]);

    Logger.info(`[ProxyPool] 已添加代理到供应商 ${req.params.id}: ${url}`);
    res.json({ success: true, proxy: newProxy });
  } catch (error) {
    Logger.error('[ProxyPool] 添加代理失败:', error);
    res.status(500).json({ error: '添加失败: ' + error.message });
  }
});

// 从供应商代理池删除代理
router.delete('/providers/:id/proxy-pool/:proxyId', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const providerResult = await pool.query('SELECT proxy_pool FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }

    const proxies = proxyPool.parseProxyPool(providerResult.rows[0].proxy_pool);
    const filtered = proxies.filter(p => p.id !== req.params.proxyId);

    if (filtered.length === proxies.length) {
      return res.status(404).json({ error: '代理不存在' });
    }

    await pool.query('UPDATE providers SET proxy_pool = $1 WHERE id = $2', [JSON.stringify(filtered), req.params.id]);

    Logger.info(`[ProxyPool] 已从供应商 ${req.params.id} 删除代理 ${req.params.proxyId}`);
    res.json({ success: true });
  } catch (error) {
    Logger.error('[ProxyPool] 删除代理失败:', error);
    res.status(500).json({ error: '删除失败: ' + error.message });
  }
});

// 切换代理启用状态
router.put('/providers/:id/proxy-pool/:proxyId/toggle', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const providerResult = await pool.query('SELECT proxy_pool FROM providers WHERE id = $1', [req.params.id]);
    if (providerResult.rows.length === 0) {
      return res.status(404).json({ error: '供应商不存在' });
    }

    const proxies = proxyPool.parseProxyPool(providerResult.rows[0].proxy_pool);
    const proxy = proxies.find(p => p.id === req.params.proxyId);
    if (!proxy) {
      return res.status(404).json({ error: '代理不存在' });
    }

    proxy.enabled = !proxy.enabled;
    await pool.query('UPDATE providers SET proxy_pool = $1 WHERE id = $2', [JSON.stringify(proxies), req.params.id]);

    res.json({ success: true, enabled: proxy.enabled });
  } catch (error) {
    Logger.error('[ProxyPool] 切换代理状态失败:', error);
    res.status(500).json({ error: '操作失败: ' + error.message });
  }
});

// 从 URL 导入代理列表
router.post('/fetch-proxies-url', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { url } = req.body;
    if (!url) {
      return res.status(400).json({ error: '请提供代理列表 URL' });
    }

    // SSRF 防护：代理列表必须从公网地址获取，禁止访问内网、元数据和 tailnet。
    const urlCheck = await validateUrl(url, { allowPrivate: false });
    if (!urlCheck.ok) {
      return res.status(400).json({ error: `URL 校验失败: ${urlCheck.error}` });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await proxyPool.pinnedFetchValidated(urlCheck, { signal: controller.signal, redirect: 'manual' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return res.status(502).json({ error: '获取失败: HTTP ' + response.status });
      }

      // 限制响应体最大 1MB，防止读入过大内容导致内存/性能问题
      const MAX_BODY_BYTES = 1024 * 1024;
      const contentLength = parseInt(response.headers.get('content-length') || '0', 10);
      if (contentLength > MAX_BODY_BYTES) {
        await response.body?.cancel().catch(() => {});
        return res.status(413).json({ error: `文件过大 (${(contentLength / 1024 / 1024).toFixed(1)}MB)，最大支持 1MB` });
      }

      if (!response.body) return res.status(502).json({ error: '获取失败: 响应体为空' });
      const reader = response.body.getReader();
      const chunks = [];
      let totalBytes = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          return res.status(413).json({ error: '文件过大，最大支持 1MB' });
        }
        chunks.push(value);
      }
      const text = new TextDecoder().decode(Buffer.concat(chunks));

      const MAX_PROXIES = 5000;
      const proxies = text.split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#') && l.match(/^(https?|socks[45]?h?):\/\//i))
        .slice(0, MAX_PROXIES);

      res.json({ success: true, proxies, count: proxies.length });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    Logger.error('[ProxyPool] 获取代理列表失败:', error);
    res.status(500).json({ error: '获取失败: ' + error.message });
  }
});

// 获取系统设置
router.get('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('SELECT key, value FROM settings');
    const settings = {};
    result.rows.forEach(row => {
      try {
        settings[row.key] = JSON.parse(row.value);
      } catch {
        settings[row.key] = row.value;
      }
    });
    delete settings.autoAddNewModelsToFrontier;
    // 私有 origin 只允许从服务端进程环境变量读取，不能存进数据库设置或由用户接口覆盖。
    settings.provider_private_origins = await require('../../utils/provider-private-origins-store').getProviderPrivateOrigins();
    // 敏感配置脱敏：飞书密钥勿经通用设置接口泄露
    if (settings.feishu_login && typeof settings.feishu_login === 'object') {
      settings.feishu_login = {
        ...settings.feishu_login,
        appSecret: settings.feishu_login.appSecret ? MASKED_SECRET : '',
        hasAppSecret: !!settings.feishu_login.appSecret,
      };
    }
    if (settings.claude_login && typeof settings.claude_login === 'object') {
      settings.claude_login = {
        ...settings.claude_login,
        clientSecret: settings.claude_login.clientSecret ? MASKED_SECRET : '',
        hasClientSecret: !!settings.claude_login.clientSecret,
      };
    }
    if (settings.google_login && typeof settings.google_login === 'object') {
      settings.google_login = {
        ...settings.google_login,
        clientSecret: settings.google_login.clientSecret ? MASKED_SECRET : '',
        hasClientSecret: !!settings.google_login.clientSecret,
      };
    }
    if (settings.apple_login && typeof settings.apple_login === 'object') {
      settings.apple_login = {
        ...settings.apple_login,
        privateKey: settings.apple_login.privateKey ? MASKED_SECRET : '',
        hasPrivateKey: !!settings.apple_login.privateKey,
      };
    }
    if (settings.x_login && typeof settings.x_login === 'object') {
      settings.x_login = {
        ...settings.x_login,
        clientSecret: settings.x_login.clientSecret ? MASKED_SECRET : '',
        hasClientSecret: !!settings.x_login.clientSecret,
      };
    }
    if (settings.openai_login && typeof settings.openai_login === 'object') {
      settings.openai_login = {
        ...settings.openai_login,
        clientSecret: settings.openai_login.clientSecret ? MASKED_SECRET : '',
        hasClientSecret: !!settings.openai_login.clientSecret,
      };
    }
    if (settings.linuxdo_login && typeof settings.linuxdo_login === 'object') {
      settings.linuxdo_login = {
        ...settings.linuxdo_login,
        clientSecret: settings.linuxdo_login.clientSecret ? MASKED_SECRET : '',
        hasClientSecret: !!settings.linuxdo_login.clientSecret,
      };
    }
    for (const provider of ['github', 'discord', 'microsoft', 'qq', 'wechat', 'dingtalk']) {
      const key = `${provider}_login`;
      if (settings[key] && typeof settings[key] === 'object') {
        settings[key] = {
          ...settings[key],
          clientSecret: settings[key].clientSecret ? MASKED_SECRET : '',
          hasClientSecret: !!settings[key].clientSecret,
        };
      }
    }
    if (settings.agent_web) {
      settings.agent_web = maskAgentWebConfig(settings.agent_web);
    }
    if (settings.benchmark_rankings && typeof settings.benchmark_rankings === 'object') {
      settings.benchmark_rankings = {
        ...settings.benchmark_rankings,
        apiKey: settings.benchmark_rankings.apiKey ? MASKED_SECRET : '',
        hasApiKey: !!settings.benchmark_rankings.apiKey,
      };
    }
    res.json(settings);
  } catch (error) {
    Logger.error('[获取系统设置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
