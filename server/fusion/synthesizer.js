/**
 * Synthesizer - 基于 Judge 分析生成最终回答
 *
 * 职责：
 * - 接收 Judge 分析结果和 Panel 输出
 * - 使用外层模型生成最终高质量回答
 * - 支持流式和非流式输出
 */

const Logger = require('../logger');
const { buildSynthesisMessages } = require('./synthesis-prompt');
const { streamSynthesis } = require('./synthesis-relay');
const { getFusionProviderFormat } = require('./upstream-transport');
const { billingModel, billingAttempt } = require('./billing');

async function synthesizeNonStream(fusionConfig, originalMessages, judgeResult, panelResults, options = {}) {
  const { callModel, temperature, max_tokens, tools, tool_choice, response_format } = options;
  const outerModelId = fusionConfig.outer_model_id;

  if (!outerModelId) {
    throw new Error('未配置外层合成模型');
  }

  Logger.info(`[Synthesizer] 开始合成: 使用模型 ${outerModelId}`);

  try {
    // 构建合成请求
    const synthesisMessages = buildSynthesisMessages(originalMessages, judgeResult, panelResults, options);

    // 调用外层模型
    const result = await callModel(outerModelId, synthesisMessages, {
      temperature: temperature || fusionConfig.temperature,
      max_tokens: max_tokens || fusionConfig.max_tokens,
      tools,
      tool_choice,
      response_format
    });

    Logger.info(`[Synthesizer] 合成完成: content_length=${result.content?.length || 0}`);

    return {
      content: result.content,
      usage: result.usage,
      [billingModel]: result[billingModel],
      [billingAttempt]: result[billingAttempt],
      model_id: outerModelId
    };
  } catch (err) {
    Logger.error(`[Synthesizer] 合成失败: ${err.message}`);
    throw err;
  }
}

// 运行合成（流式）
async function synthesizeStream(fusionConfig, originalMessages, judgeResult, panelResults, res, options = {}) {
  const outerModelId = fusionConfig.outer_model_id;

  if (!outerModelId) {
    throw new Error('未配置外层合成模型');
  }

  const clientFormat = options.format || 'openai';

  Logger.info(`[Synthesizer] 开始流式合成: 使用模型 ${outerModelId}, clientFormat=${clientFormat}`);

  try {
    // 获取模型和供应商配置
    const { getModelConfig, getProviderForRequest, synthesisTarget, signal } = options;
    signal?.throwIfAborted();
    const modelConfig = await getModelConfig(outerModelId);
    signal?.throwIfAborted();
    if (!modelConfig) {
      throw new Error(`模型 ${outerModelId} 未找到`);
    }

    const upstreamModelId = modelConfig.upstream_model_id || modelConfig.id;
    if (synthesisTarget) {
      const preflightModel = synthesisTarget.model;
      if (modelConfig.id !== preflightModel.id || modelConfig.provider !== preflightModel.provider
        || upstreamModelId !== (preflightModel.upstream_model_id || preflightModel.id)) {
        throw Object.assign(new Error('Fusion 外层合成模型配置已变更，请重试'), { code: 'fusion_synthesis_target_changed' });
      }
    }

    const preflightProvider = synthesisTarget?.provider;
    const provider = preflightProvider
      ? await getProviderForRequest(preflightProvider.id, { selectGroup: false })
      : await getProviderForRequest(modelConfig.provider);
    signal?.throwIfAborted();
    if (!provider) {
      throw new Error(`模型 ${outerModelId} 的供应商未配置`);
    }

    const upstreamProvider = { ...provider, _quotaModel: modelConfig };
    const upstreamFormat = getFusionProviderFormat(provider);
    if (preflightProvider && (provider.grp !== preflightProvider.grp || provider.base_url !== preflightProvider.base_url
      || upstreamFormat !== preflightProvider.format)) {
      throw Object.assign(new Error('Fusion 外层合成供应商配置已变更，请重试'), { code: 'fusion_synthesis_target_changed' });
    }
    const synthesisMessages = buildSynthesisMessages(originalMessages, judgeResult, panelResults, options);
    const attachBilling = result => ({ ...result, [billingModel]: modelConfig });
    const relayOptions = options.beforeSuccess ? {
      ...options, beforeSuccess: result => options.beforeSuccess(attachBilling(result))
    } : options;
    const result = await streamSynthesis(clientFormat, upstreamFormat, provider.base_url, upstreamProvider, upstreamModelId, synthesisMessages, res, relayOptions);
    return attachBilling(result);
  } catch (err) {
    Logger.error(`[Synthesizer] 流式合成失败: ${err.message}`);
    throw err;
  }
}

async function synthesize(fusionConfig, originalMessages, judgeResult, panelResults, options = {}) {
  if (options.stream && options.res) {
    return synthesizeStream(fusionConfig, originalMessages, judgeResult, panelResults, options.res, options);
  }
  return synthesizeNonStream(fusionConfig, originalMessages, judgeResult, panelResults, options);
}

module.exports = {
  synthesize,
  synthesizeNonStream,
  synthesizeStream
};
