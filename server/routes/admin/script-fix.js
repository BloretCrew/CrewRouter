'use strict';

// 管理端 子路由：script-fix

const express = require('express');

const router = express.Router();

const { pool } = require('../../models/database');
const { requireAuth, requireAdmin, requireProviderManager } = require('../../middleware/auth');
const Logger = require('../../logger');
const proxyPool = require('../../proxy-pool');
const { validateUrl, upstreamUrl } = require('../../utils/url-validator');
const {
  normalizeProviderKeyEntries,
  getPrimaryApiKey,
  getApiKeySelectMode,
  normalizeKeysInput,
  toStorageFields,
  countProviderApiKeys
} = require('../../utils/provider-keys');
const { encryptSecret, decryptSecret } = require('../../utils/secret-crypto');

// ==================== AI 脚本分析与修复 ====================
// 清理 base_url：去掉尾部已知端点路径，避免重复拼接。
// 保留 /v1、/api/v1 版本前缀，由 upstreamUrl() 智能补全
function cleanBaseUrl(base) {
  return base
    .replace(/\/$/, '')
    .replace(/\/v1\/chat\/completions$/i, '')
    .replace(/\/v1\/messages$/i, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/anthropic$/i, '')
    .replace(/\/openai$/i, '');
}

// 查找系统中可用的模型及其供应商列表（用于内部 AI 调用，优先 OpenAI 格式）
async function findAvailableProviders() {
  try {
    const result = await pool.query(`
      SELECT m.id AS model_id, m.name AS model_name, m.upstream_model_id,
             p.id AS provider_id, p.name AS provider_name, p.base_url, p.api_key, p.api_keys, p.format
      FROM models m
      JOIN providers p ON m.provider = p.id
      WHERE m.enabled = TRUE AND p.enabled = TRUE AND p.api_key IS NOT NULL AND p.api_key != ''
      ORDER BY CASE WHEN p.format = 'openai' THEN 0 ELSE 1 END, m.created_at ASC
    `);
    return result.rows.map(r => ({
      modelId: r.model_id,
      modelName: r.model_name || r.model_id,
      model: r.upstream_model_id || r.model_id,
      provider: {
        id: r.provider_id,
        name: r.provider_name || r.provider_id,
        base_url: r.base_url,
        api_key: getPrimaryApiKey({ api_key: decryptSecret(r.api_key), api_keys: r.api_keys }),
        format: r.format || 'openai'
      }
    }));
  } catch (e) {
    Logger.warn('[AI脚本分析] 查找可用模型失败:', e.message);
    return [];
  }
}

// 根据供应商格式构建正确的 API URL
function buildProviderApiUrl(provider) {
  const base = cleanBaseUrl(provider.base_url);
  if (['gemini', 'google'].includes(String(provider.format || '').toLowerCase())) {
    const error = new Error('AI 脚本分析暂不支持 Gemini 供应商');
    error.code = 'unsupported_provider_format';
    throw error;
  }
  if (provider.format === 'anthropic') {
    return { url: upstreamUrl(base, '/messages'), isAnthropic: true };
  }
  return { url: upstreamUrl(base, '/chat/completions'), isAnthropic: false };
}

// 构建 Anthropic 格式请求体
function buildAnthropicBody(model, messages, stream, maxTokens, temperature) {
  const systemMsg = messages.find(m => m.role === 'system');
  const userMsgs = messages.filter(m => m.role !== 'system');
  const body = {
    model,
    messages: userMsgs,
    max_tokens: maxTokens || 4096,
    stream: !!stream
  };
  if (systemMsg) body.system = systemMsg.content;
  if (temperature !== undefined) body.temperature = temperature;
  return body;
}

// 解析上游 SSE 流，提取 content 文本（兼容 OpenAI 和 Anthropic 格式）
function createStreamParser(isAnthropic) {
  let toolUseState = null;
  let thinkingContent = '';

  return {
    parseLine(line) {
      if (!line.startsWith('data: ')) return null;
      const data = line.slice(6).trim();
      if (data === '[DONE]') return { done: true };

      try {
        const parsed = JSON.parse(data);

        // OpenAI 格式
        if (!isAnthropic) {
          const content = parsed.choices?.[0]?.delta?.content;
          if (content) return { content };
          return null;
        }

        // Anthropic 格式
        const evt = parsed.type;
        if (evt === 'content_block_start') {
          const block = parsed.content_block;
          if (block?.type === 'tool_use') {
            toolUseState = { id: block.id, name: block.name, input: '' };
          }
          return null;
        }
        if (evt === 'content_block_delta') {
          const delta = parsed.delta;
          if (delta?.type === 'text_delta' && delta.text) return { content: delta.text };
          if (delta?.type === 'thinking_delta' && delta.thinking) {
            thinkingContent += delta.thinking;
            return null;
          }
          if (delta?.type === 'input_json_delta' && toolUseState) {
            toolUseState.input += delta.partial_json || '';
            return null;
          }
          return null;
        }
        if (evt === 'content_block_stop') {
          toolUseState = null;
          return null;
        }
        if (evt === 'message_stop') return { done: true };
        return null;
      } catch (e) {
        return null;
      }
    }
  };
}

// 尝试用第一个可用的供应商发起 AI 请求（带 fallback，最多尝试 3 个）
// preferredModelId：管理后台 AI 辅助显式选择的模型 id
async function tryAiRequest(bodyBuilder, { stream = false, excludeProviderId = null, preferredModelId = null } = {}) {
  const providers = await findAvailableProviders();

  // 优先使用请求中显式指定的模型
  if (preferredModelId) {
    try {
      const preferredIdx = providers.findIndex(p =>
        p.provider.id !== excludeProviderId
        && (String(p.modelId) === String(preferredModelId)
          || String(p.model) === String(preferredModelId))
      );
      if (preferredIdx >= 0) {
        const [preferred] = providers.splice(preferredIdx, 1);
        providers.unshift(preferred);
        Logger.info(`[AI调用] 优先使用指定模型: ${preferredModelId} (${preferred.modelName || preferred.model})`);
      } else {
        // 再按 models 表解析一次（兼容只传了库内 id 的情况）
        const modelResult = await pool.query(
          `SELECT id, upstream_model_id FROM models WHERE id = $1 AND enabled = TRUE`,
          [preferredModelId]
        );
        const upstreamId = modelResult.rows[0]?.upstream_model_id || preferredModelId;
        const fallbackIdx = providers.findIndex(p =>
          p.provider.id !== excludeProviderId
          && (String(p.model) === String(upstreamId) || String(p.modelId) === String(preferredModelId))
        );
        if (fallbackIdx >= 0) {
          const [preferred] = providers.splice(fallbackIdx, 1);
          providers.unshift(preferred);
          Logger.info(`[AI调用] 优先使用指定模型(解析后): ${preferredModelId} → ${preferred.model}`);
        } else {
          Logger.warn(`[AI调用] 指定模型不可用，将回退自动选择: ${preferredModelId}`);
        }
      }
    } catch (e) {
      Logger.warn('[AI调用] 解析指定模型失败:', e.message);
    }
  }

  const candidates = providers.filter(p => p.provider.id !== excludeProviderId);
  if (candidates.length === 0) {
    throw new Error('系统中没有可用的 AI 模型，请先配置供应商和模型');
  }

  const MAX_ATTEMPTS = 3;
  const TIMEOUT_MS = 60000;
  let lastError = null;

  for (let i = 0; i < Math.min(candidates.length, MAX_ATTEMPTS); i++) {
    const { model, provider } = candidates[i];
    const { url, isAnthropic } = buildProviderApiUrl(provider);
    const urlCheck = await validateUrl(url, { allowPrivate: false });
    if (!urlCheck.ok) {
      lastError = `provider=${provider.id}, URL 校验失败`;
      Logger.warn(`[AI调用] 拒绝不安全的供应商 URL: provider=${provider.id}, reason=${urlCheck.error}`);
      continue;
    }
    const reqBody = bodyBuilder(model, isAnthropic);
    const headers = { 'Content-Type': 'application/json' };
    if (provider.api_key) {
      headers['Authorization'] = isAnthropic ? `${provider.api_key}` : `Bearer ${provider.api_key}`;
      headers['x-api-key'] = provider.api_key;
    }
    if (isAnthropic) {
      headers['anthropic-version'] = '2023-06-01';
    }

    Logger.info(`[AI调用] 尝试 (${i + 1}/${MAX_ATTEMPTS}): provider=${provider.id}, model=${model}, format=${provider.format}, url=${url}`);

    try {
      const res = await proxyPool.pinnedFetchValidated(urlCheck, {
        method: 'POST',
        headers,
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual'
      });
      if (res.ok) {
        Logger.info(`[AI调用] 成功: provider=${provider.id}, model=${model}`);
        return { response: res, isAnthropic, provider, model };
      }
      const errText = await res.text().catch(() => '');
      Logger.warn(`[AI调用] 失败: provider=${provider.id}, status=${res.status}, body=${errText.substring(0, 200)}`);
      lastError = `provider=${provider.id}, status=${res.status}`;
    } catch (fetchErr) {
      Logger.warn(`[AI调用] 请求异常: provider=${provider.id}, error=${fetchErr.message}`);
      lastError = `provider=${provider.id}, error=${fetchErr.message}`;
    }
  }
  throw new Error(`AI 供应商调用失败 (${lastError})`);
}

// 流式分析脚本错误
router.post('/providers/:id/analyze-script-error', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { script, error, modelId } = req.body;
    if (!script || !error) {
      return res.status(400).json({ error: '缺少脚本内容或错误信息' });
    }

    const prompt = `你是一个 JavaScript/Node.js 专家。请分析以下密钥刷新脚本的错误并给出修改建议。

## 脚本代码
\`\`\`javascript
${script}
\`\`\`

## 错误信息
${error}

## 脚本上下文
这是一个用于自动刷新 API 密钥的脚本。脚本运行在一个沙箱环境中，上下文对象 ctx 包含：
- baseUrl: 供应商的基础 URL
- providerId: 供应商 ID
- providerName: 供应商名称
- currentKey: 当前密钥
- fetch: 全局 fetch 函数

脚本应返回一个字符串（新密钥）或对象 { key: string, expiresIn?: number }。

请：
1. 分析错误原因
2. 指出具体的问题代码行
3. 给出修改建议
4. 如果可以修复，给出完整的修复后代码`;

    const messages = [
      { role: 'system', content: '你是 CrewRouter 密钥脚本分析助手，专门帮助用户调试和修复密钥刷新脚本。请用中文回复。' },
      { role: 'user', content: prompt }
    ];

    const { response: upstreamRes, isAnthropic } = await tryAiRequest(
      (model, isAnthropic) => isAnthropic
        ? buildAnthropicBody(model, messages, true, 4096, 0.3)
        : { model, messages, stream: true, max_tokens: 4096, temperature: 0.3 },
      { stream: true, excludeProviderId: req.params.id, preferredModelId: modelId || null }
    );

    // 流式转发 SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const reader = upstreamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let clientDisconnected = false;

    req.on('close', () => { clientDisconnected = true; });

    const writeSSE = (data) => {
      if (clientDisconnected) return false;
      return res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const parser = createStreamParser(isAnthropic);

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const result = parser.parseLine(line);
          if (!result) continue;
          if (result.done) {
            writeSSE({ done: true });
            res.end();
            return;
          }
          if (result.content) {
            writeSSE({ content: result.content });
          }
        }
      }
    } catch (streamErr) {
      if (!clientDisconnected) {
        Logger.error('[AI脚本分析] 流式传输错误:', streamErr.message);
      }
    }

    writeSSE({ done: true });
    res.end();
  } catch (error) {
    Logger.error('[AI脚本分析] 错误:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: '服务器错误' });
    } else {
      res.end();
    }
  }
});

// AI 修复脚本（流式，实时显示修复过程）
router.post('/providers/:id/fix-script', requireAuth, requireProviderManager, async (req, res) => {
  try {
    const { script, error, analysis, modelId } = req.body;
    if (!script || !error) {
      return res.status(400).json({ error: '缺少脚本内容或错误信息' });
    }

    const prompt = `你是一个 JavaScript/Node.js 专家。请根据以下信息修复密钥刷新脚本。

## 原始脚本
\`\`\`javascript
${script}
\`\`\`

## 错误信息
${error}

${analysis ? `## AI 分析\n${analysis}\n\n` : ''}## 脚本上下文
这是一个用于自动刷新 API 密钥的脚本。脚本运行在沙箱环境中，上下文对象 ctx 包含：
- baseUrl: 供应商的基础 URL
- providerId: 供应商 ID
- providerName: 供应商名称
- currentKey: 当前密钥
- fetch: 全局 fetch 函数

脚本应返回一个字符串（新密钥）或对象 { key: string, expiresIn?: number }。

请直接返回修复后的完整脚本代码，不要包含任何解释文字，只返回纯代码。`;

    const messages = [
      { role: 'system', content: '你是 CrewRouter 密钥脚本修复助手。只返回修复后的 JavaScript 代码，不要包含 markdown 代码块标记或任何解释。' },
      { role: 'user', content: prompt }
    ];

    const { response: upstreamRes, isAnthropic } = await tryAiRequest(
      (model, isAnthropic) => isAnthropic
        ? buildAnthropicBody(model, messages, true, 4096, 0.2)
        : { model, messages, stream: true, max_tokens: 4096, temperature: 0.2 },
      { stream: true, excludeProviderId: req.params.id, preferredModelId: modelId || null }
    );

    // 流式转发 SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const reader = upstreamRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let clientDisconnected = false;

    req.on('close', () => { clientDisconnected = true; });

    const writeSSE = (data) => {
      if (clientDisconnected) return false;
      return res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const parser = createStreamParser(isAnthropic);

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const result = parser.parseLine(line);
          if (!result) continue;
          if (result.done) {
            // 清理 markdown 代码块标记
            let fixedScript = fullText.replace(/^```(?:javascript|js)?\s*\n/i, '').replace(/\n```\s*$/, '').trim();
            writeSSE({ done: true, fixedScript });
            res.end();
            return;
          }
          if (result.content) {
            fullText += result.content;
            writeSSE({ content: result.content });
          }
        }
      }
    } catch (streamErr) {
      if (!clientDisconnected) {
        Logger.error('[AI脚本修复] 流式传输错误:', streamErr.message);
      }
    }

    // 流结束但没收到 done 信号
    let fixedScript = fullText.replace(/^```(?:javascript|js)?\s*\n/i, '').replace(/\n```\s*$/, '').trim();
    writeSSE({ done: true, fixedScript });
    res.end();
  } catch (error) {
    Logger.error('[AI脚本修复] 错误:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: '服务器错误' });
    } else {
      res.end();
    }
  }
});

// ==================== Fusion 配置管理 ====================
// 获取所有 Fusion 配置
router.get('/fusion-configs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM fusion_configs ORDER BY is_default DESC, name ASC'
    );
    res.json(result.rows);
  } catch (error) {
    Logger.error('[获取Fusion配置] 错误:', error);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
