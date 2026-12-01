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
    const { getModelConfig, getProviderForRequest } = options;
    const modelConfig = await getModelConfig(outerModelId);
    if (!modelConfig) {
      throw new Error(`模型 ${outerModelId} 未找到`);
    }

    const provider = await getProviderForRequest(modelConfig.provider);
    if (!provider) {
      throw new Error(`模型 ${outerModelId} 的供应商未配置`);
    }

    const upstreamProvider = { ...provider, _quotaModel: modelConfig };
    const upstreamModelId = modelConfig.upstream_model_id || modelConfig.id;
    const upstreamFormat = getFusionProviderFormat(provider);
    const synthesisMessages = buildSynthesisMessages(originalMessages, judgeResult, panelResults, options);
    return await streamSynthesis(clientFormat, upstreamFormat, provider.base_url, upstreamProvider, upstreamModelId, synthesisMessages, res, options);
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
