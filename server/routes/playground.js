const express = require('express');
const { createRequestLifecycle, waitForResponseDrain } = require('../utils/request-lifecycle');
const router = express.Router();
const { requestMiddleware: quotaRequestMiddleware } = require('../utils/quota-request-context');
router.use(quotaRequestMiddleware);
const { pool } = require('../models/database');
const { requireAuth } = require('../middleware/auth');
const Logger = require('../logger');
const { calculateCost } = require('../utils/billing');
const { redactMediaForStorage } = require('../utils/media-redact');
const { recordQuotaData } = require('../utils/quota-data');
const { recordModelCall } = require('../utils/model-uptime');
const { recordLiveCallTest } = require('../utils/model-test');
const { canConsumePoints } = require('../utils/points-deduct');
const { recordUsageAndDeduct } = require('../utils/balance');
const { adjustBillingCost } = require('./gateway/billing-hook');
const { clientMetaFromReq } = require('../utils/request-source');
const { notifyUser, NOTIFICATION_TYPES } = require('../utils/notifications');
const { resolveModelConfig } = require('../utils/resolved-model-access');
const { recordPlaygroundUsageIfCompleted } = require('../utils/playground-stream-state');
const { streamChatReply } = require('../utils/playground-chat-core');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  usageMetricPlaceholders,
  usageMetricValues
} = require('../utils/request-metrics');

// 判断模型是否支持思考模式
function supportsThinking(model, providerId) {
  // DeepSeek 模型支持思考切换
  if (providerId === 'deepseek' && model.startsWith('deepseek-')) return true;
  // Anthropic Claude 模型支持思考
  if (providerId === 'anthropic') return true;
  // OpenAI o1/o3 系列支持 reasoning_effort
  if (providerId === 'openai' && /^(o1|o3|o4)/.test(model)) return true;
  return false;
}

// 判断模型是否支持思考强度调节
function supportsThinkingBudget(model, providerId) {
  // Anthropic 支持 budget_tokens
  if (providerId === 'anthropic') return true;
  // OpenAI o1/o3 支持 reasoning_effort
  if (providerId === 'openai' && /^(o1|o3|o4)/.test(model)) return true;
  return false;
}

router.post('/chat', requireAuth, async (req, res) => {
  const userId = req.authUser.id;
  let { model, messages, temperature, max_tokens, top_p, stream, thinking, thinking_budget, reasoning_effort } = req.body;

  if (!model || !messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: '缺少必要参数' });
  }

  const requestedModel = model;
  let trackedModel = null;
  const lifecycle = createRequestLifecycle(req, res);
  try {
    const userResult = await pool.query('SELECT balance, team_id FROM users WHERE id = $1', [userId]);
    const account = userResult.rows[0];
    if (!account || !await canConsumePoints({ userId, teamId: account.team_id, balance: account.balance })) {
      notifyUser(userId, NOTIFICATION_TYPES.QUOTA_INSUFFICIENT, '配额已用尽且积分不足，请及时充值或调整额度。', { source: 'playground' }).catch(() => {});
      return res.status(402).json({ error: '配额已用尽且积分不足' });
    }

    const modelConfig = await resolveModelConfig(pool, model);
    if (!modelConfig) {
      return res.status(404).json({ error: `模型 '${model}' 不存在或已禁用` });
    }
    // 使用 upstream_model_id 作为发给上游的模型名
    model = modelConfig.upstream_model_id || modelConfig.id;
    trackedModel = model;

    // TestModel 特殊处理：直接返回固定文本，不调用外部 API
    if (modelConfig.id === 'test-model' || model === 'test-model') {
      Logger.info(`[Playground] TestModel: 直接返回固定文本, stream=${!!stream}`);
      const testModelText = '这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！这是一个测试模型。这里只会返回这段文字。当然了，如果你看到了这段文字，那么应该是 All Done 了。祝你生活愉快！';
      const testModelThinking = '用户想要测试一个模型。这是一个测试模型，它只会返回固定的文本内容。我应该先思考一下如何回复，然后返回预设的文本。这个测试模型主要用于验证系统的流式传输功能是否正常工作，包括思考过程的流式输出和正文的流式输出。思考过程应该先输出，然后再输出正文内容。';
      
      if (stream !== false) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const chunkSize = 5;
        const delayMs = 30;
        let phase = 'thinking'; // 'thinking' -> 'content'
        let index = 0;

        const sendChunk = () => {
          if (phase === 'thinking') {
            if (index >= testModelThinking.length) {
              phase = 'content';
              index = 0;
              setTimeout(sendChunk, delayMs);
              return;
            }

            const chunk = testModelThinking.slice(index, index + chunkSize);
            index += chunkSize;

            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: chunk }, index: 0 }] })}\n\n`);
            setTimeout(sendChunk, delayMs);
          } else {
            if (index >= testModelText.length) {
              res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }

            const chunk = testModelText.slice(index, index + chunkSize);
            index += chunkSize;

            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, index: 0 }] })}\n\n`);
            setTimeout(sendChunk, delayMs);
          }
        };

        sendChunk();
      } else {
        res.json({
          id: 'chatcmpl-test-' + Date.now(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: model,
          choices: [{ index: 0, message: { role: 'assistant', content: testModelText, reasoning_content: testModelThinking }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
        });
      }
      return;
    }


    const isStream = stream !== false;
    const effectiveThinking = thinking !== false;

    const outcome = await streamChatReply({
      modelConfig,
      model,
      requestedModel,
      requestBody: { messages, temperature, max_tokens, top_p, thinking, thinking_budget, reasoning_effort, stream: isStream },
      signal: lifecycle.signal,
      onStreamStart: isStream ? () => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();
      } : null,
      onDelta: isStream ? async (delta) => {
        const frame = `data: ${JSON.stringify({ choices: [{ delta, index: 0 }] })}\n\n`;
        if (res.write(frame) === false) await waitForResponseDrain(res, lifecycle.signal);
      } : null
    });

    if (isStream) {
      if (outcome.status !== 'completed') {
        // aborted = 客户端断开；其余情况已发送 SSE 头，补一条终止错误帧。
        if (outcome.status !== 'aborted' && !res.writableEnded) {
          res.end(playgroundStreamError('上游流式响应失败', 'upstream_stream_error'));
        }
        return;
      }

      const normalized = outcome.normalized;
      const totalTokens = (normalized.promptTokens || 0) + (normalized.completionTokens || 0);
      let weightedTokens = 0;
      let equivalentRequests = 0;
      let imageTokens = 0;
      let pointsCost = 0;
      if (totalTokens > 0) {
        const calculated = calculateCost(modelConfig, normalized, req.body);
        weightedTokens = calculated.weightedTokens;
        equivalentRequests = calculated.equivalentRequests;
        imageTokens = calculated.imageTokens;
        pointsCost = calculated.pointsCost;
      }
      Logger.info(`[Playground] 流式完成: model=${model}, promptTokens=${normalized.promptTokens}, completionTokens=${normalized.completionTokens}, totalTokens=${totalTokens}, points=${pointsCost}`);
      const requestParams = { temperature, max_tokens, top_p, thinking: effectiveThinking, thinking_budget, reasoning_effort };
      await recordPlaygroundUsageIfCompleted(
        { streamCompleted: true, clientDisconnected: false, timeoutAborted: false, streamFailed: false },
        recordUsage,
        [userId, modelConfig.id, totalTokens, weightedTokens, equivalentRequests, imageTokens, pointsCost, messages, outcome.content, normalized, outcome.reasoning, requestParams, outcome.finishReason, req, outcome.identity, lifecycle.signal]
      );
      lifecycle.signal.throwIfAborted();
      if (res.write('data: [DONE]\n\n') === false) await waitForResponseDrain(res, lifecycle.signal);
      res.end();
    } else {
      const data = outcome.data;
      let reply = data;
      if (outcome.replyFormat === 'anthropic') {
        reply = {
          id: data.id || 'chatcmpl-' + Date.now(),
          choices: [{
            message: { role: 'assistant', content: data.content?.[0]?.text || '' },
            finish_reason: data.stop_reason === 'end_turn' ? 'stop' : data.stop_reason || 'stop'
          }],
          usage: {
            prompt_tokens: outcome.normalized.promptTokens,
            completion_tokens: outcome.normalized.completionTokens,
            total_tokens: outcome.normalized.totalTokens
          }
        };
      }

      const normalized = outcome.normalized;
      const totalTokens = (normalized.promptTokens || 0) + (normalized.completionTokens || 0);
      let weightedTokens = 0;
      let equivalentRequests = 0;
      let imageTokens = 0;
      let pointsCost = 0;
      if (totalTokens > 0) {
        const calculated = calculateCost(modelConfig, normalized, req.body);
        weightedTokens = calculated.weightedTokens;
        equivalentRequests = calculated.equivalentRequests;
        imageTokens = calculated.imageTokens;
        pointsCost = calculated.pointsCost;
      }
      Logger.info(`[Playground] 非流式完成: model=${model}, promptTokens=${normalized.promptTokens}, completionTokens=${normalized.completionTokens}, totalTokens=${totalTokens}, points=${pointsCost}`);
      const requestParams = { temperature, max_tokens, top_p, thinking: effectiveThinking, thinking_budget, reasoning_effort };
      await recordUsage(userId, modelConfig.id, totalTokens, weightedTokens, equivalentRequests, imageTokens, pointsCost, messages, outcome.content, normalized, outcome.reasoning, requestParams, outcome.finishReason, req, outcome.identity, lifecycle.signal);
      lifecycle.signal.throwIfAborted();
      res.json(reply);
    }
  } catch (error) {
    Logger.error(`[Playground] 错误: model=${trackedModel || requestedModel}, userId=${userId}, error=${error.message}, stack=${error.stack}`);
    if (error?.playgroundCore) {
      if (!res.headersSent) {
        return res.status(error.status || 500).json({
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.detail ? { detail: error.detail } : {})
        });
      }
      if (!res.writableEnded) res.end(playgroundStreamError('上游流式响应失败', 'upstream_stream_error'));
      return;
    }
    if (trackedModel && !error?.playgroundRecorded) {
      recordModelCall(trackedModel, false);
      recordLiveCallTest(trackedModel, { ok: false, error: error.message });
    }
    if (lifecycle.aborted || res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      res.status(500).json({ error: error.billingFailure ? '用量结算失败，请稍后重试' : '服务器错误: ' + error.message });
    } else {
      res.end(error.billingFailure ? playgroundStreamError('用量结算失败，请稍后重试', 'billing_error')
        : playgroundStreamError('上游流式响应失败', 'upstream_stream_error'));
    }
  } finally {
    lifecycle.dispose();
  }
});

function playgroundStreamError(message, type) {
  return `data: ${JSON.stringify({ error: { message, type, terminal: true } })}\n\n`;
}

async function recordUsage(userId, modelId, totalTokens, weightedTokens, equivalentRequests, imageTokens, pointsCost, messages, response, normalized, reasoningContent, requestParams, finishReason, req, identity, signal) {
  const pluginHooks = require('../plugins/hooks');
  const pluginContext = { userId, modelId, provider: null, requestType: 'playground' };
  const adjustedPointsCost = await adjustBillingCost(weightedTokens, pointsCost, pluginContext);
  let pluginMeta = null;
  try {
    const meta = await pluginHooks.applyStatsRecord({}, pluginContext);
    if (meta && Object.keys(meta).length) pluginMeta = meta;
  } catch (error) {
    Logger.warn(`[stats:record] 钩子异常: ${error.message}`);
  }

  const clientMeta = clientMetaFromReq(req || {});
  const promptTokens = normalized?.promptTokens || 0;
  const completionTokens = normalized?.completionTokens || 0;
  const metricsSnapshot = getRequestMetrics(req).fallbackSnapshot({ stream: req.body.stream !== false, promptTokens, completionTokens });
  const usageResult = await recordUsageAndDeduct({
    pool, userId, weightedTokens, equivalentRequests, imageTokens, pointsCost: adjustedPointsCost, signal,
    usageQuery: `INSERT INTO usage_records (user_id, model_id, tokens_used, weighted_tokens, prompt_tokens, completion_tokens,
      provider_id, request_type, messages, response, cost, reasoning_content, request_params, finish_reason, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
      VALUES ($1, $2::text, $3, $4, $5, $6, (SELECT provider FROM models WHERE id = $2::text), 'playground', $7, $8, 0,
        $9, $10, $11, $12, $13, $14, $15, $16, $17, ${usageMetricPlaceholders(18)}) RETURNING id`,
    usageValues: [userId, modelId, totalTokens, weightedTokens, promptTokens, completionTokens,
      messages ? JSON.stringify(redactMediaForStorage(messages)) : null, response || null,
      reasoningContent || null, requestParams ? JSON.stringify(requestParams) : null, finishReason || null,
      clientMeta.requestSource, clientMeta.userAgent, pluginMeta,
      identity.requested_model ?? null, identity.resolved_model ?? null, identity.response_model ?? null,
      ...usageMetricValues(metricsSnapshot)],
  });
  try {
    recordQuotaData(userId, modelId, totalTokens, weightedTokens, usageResult.pointsToDeduct);
  } catch (error) {
    Logger.warn(`[Playground计费] 统计缓冲更新失败: ${error.message}`);
  }
}

// 诊断接口：检查 usage_records 表是否存在及字段
router.get('/diagnose', requireAuth, async (req, res) => {
  try {
    const tableCheck = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'usage_records' ORDER BY ordinal_position`);
    const columns = tableCheck.rows.map(r => r.column_name);
    const countResult = await pool.query('SELECT COUNT(*) as total FROM usage_records');
    const recentResult = await pool.query('SELECT id, user_id, model_id, tokens_used, cost, created_at FROM usage_records ORDER BY created_at DESC LIMIT 5');
    res.json({ columns, totalRecords: parseInt(countResult.rows[0].total), recentRecords: recentResult.rows });
  } catch (err) {
    res.json({ error: err.message });
  }
});

// 获取模型思考能力信息
router.get('/thinking-capabilities', requireAuth, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, provider, alias FROM models WHERE enabled = TRUE');
    const capabilities = {};
    for (const m of result.rows) {
      const modelId = m.alias || m.id;
      capabilities[modelId] = {
        supportsThinking: supportsThinking(m.id, m.provider),
        supportsThinkingBudget: supportsThinkingBudget(m.id, m.provider)
      };
    }
    res.json(capabilities);
  } catch (err) {
    res.json({ error: err.message });
  }
});

// 获取 PlayGround 历史记录
router.get('/history', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = parseInt(req.query.offset) || 0;
    const model = req.query.model || null;

    // 仅展示未从 Playground 历史隐藏的记录；用量明细仍保留全部成功行
    let where = 'WHERE user_id = $1 AND request_type = \'playground\' AND COALESCE(history_hidden, FALSE) = FALSE';
    const params = [userId];

    if (model) {
      params.push(model);
      where += ` AND model_id = $${params.length}`;
    }

    const countResult = await pool.query(`SELECT COUNT(*) as total FROM usage_records ${where}`, params);
    const total = parseInt(countResult.rows[0].total);

    const result = await pool.query(`
      SELECT id, model_id, requested_model, resolved_model, response_model, prompt_tokens, completion_tokens, tokens_used, cost,
             reasoning_content, request_params, finish_reason, response, messages,
             created_at
      FROM usage_records
      ${where}
      ORDER BY created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `, [...params, limit, offset]);

    res.json({
      total,
      limit,
      offset,
      records: result.rows.map(r => ({
        id: r.id,
        model: r.model_id,
        requested_model: r.requested_model ?? null,
        resolved_model: r.resolved_model ?? null,
        response_model: r.response_model ?? null,
        promptTokens: r.prompt_tokens,
        completionTokens: r.completion_tokens,
        totalTokens: r.tokens_used,
        cost: parseFloat(r.cost),
        reasoningContent: r.reasoning_content,
        requestParams: r.request_params ? (typeof r.request_params === 'string' ? JSON.parse(r.request_params) : r.request_params) : null,
        finishReason: r.finish_reason,
        response: r.response,
        messages: r.messages ? (typeof r.messages === 'string' ? JSON.parse(r.messages) : r.messages) : null,
        createdAt: r.created_at
      }))
    });
  } catch (err) {
    Logger.error('[获取PlayGround历史] 错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 获取单条 PlayGround 历史详情
router.get('/history/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const result = await pool.query(
      `SELECT id, model_id, requested_model, resolved_model, response_model, prompt_tokens, completion_tokens, tokens_used, cost,
              reasoning_content, request_params, finish_reason, response, messages,
              created_at
       FROM usage_records
       WHERE id = $1 AND user_id = $2 AND request_type = 'playground'
         AND COALESCE(history_hidden, FALSE) = FALSE`,
      [req.params.id, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: '记录不存在' });
    }

    const r = result.rows[0];
    res.json({
      id: r.id,
      model: r.model_id,
      requested_model: r.requested_model ?? null,
      resolved_model: r.resolved_model ?? null,
      response_model: r.response_model ?? null,
      promptTokens: r.prompt_tokens,
      completionTokens: r.completion_tokens,
      totalTokens: r.tokens_used,
      cost: parseFloat(r.cost),
      reasoningContent: r.reasoning_content,
      requestParams: r.request_params ? (typeof r.request_params === 'string' ? JSON.parse(r.request_params) : r.request_params) : null,
      finishReason: r.finish_reason,
      response: r.response,
      messages: r.messages ? (typeof r.messages === 'string' ? JSON.parse(r.messages) : r.messages) : null,
      createdAt: r.created_at
    });
  } catch (err) {
    Logger.error('[获取PlayGround历史详情] 错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

// 从 PlayGround 历史列表隐藏（软删）：不删除 usage_records，调用记录/统计仍可见
router.delete('/history/:id', requireAuth, async (req, res) => {
  try {
    const userId = req.authUser.id;
    const result = await pool.query(
      `UPDATE usage_records
       SET history_hidden = TRUE
       WHERE id = $1 AND user_id = $2 AND request_type = 'playground'
       RETURNING id`,
      [req.params.id, userId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: '记录不存在' });
    }
    res.json({ success: true });
  } catch (err) {
    Logger.error('[删除PlayGround历史] 错误:', err);
    res.status(500).json({ error: '服务器错误' });
  }
});

module.exports = router;
