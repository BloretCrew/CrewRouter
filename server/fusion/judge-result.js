'use strict';

function emptyJudgeAnalysis() {
  return { consensus: [], contradictions: [], blind_spots: [], unique_insights: [], confidence_scores: {} };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value, normalize) {
  return Array.isArray(value) ? value.map(normalize).filter(Boolean) : [];
}

function normalizeContradiction(value) {
  if (typeof value === 'string') return text(value);
  if (!isRecord(value)) return null;
  const topic = text(value.topic);
  return topic ? { topic, models: list(value.models, text), analysis: text(value.analysis) } : null;
}

function normalizeInsight(value) {
  if (typeof value === 'string') return text(value);
  if (!isRecord(value)) return null;
  const insight = text(value.insight);
  return insight ? { model: text(value.model), insight, significance: text(value.significance) } : null;
}

function parseJudgeAnalysis(content) {
  if (typeof content !== 'string') throw new Error('Judge 响应不是文本');
  const source = content.trim();
  const json = source.startsWith('[')
    ? source
    : source.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i)?.[1] ?? source.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error('无法从响应中提取 JSON 对象');
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error('Judge 响应不是有效 JSON');
  }
  if (!isRecord(data)) throw new Error('Judge 响应不是 JSON 对象');

  const scores = isRecord(data.confidence_scores) ? Object.entries(data.confidence_scores) : [];
  return {
    consensus: list(data.consensus, text),
    contradictions: list(data.contradictions, normalizeContradiction),
    blind_spots: list(data.blind_spots, text),
    unique_insights: list(data.unique_insights, normalizeInsight),
    confidence_scores: Object.fromEntries(scores.filter(([model, score]) => text(model) && Number.isFinite(score) && score >= 0 && score <= 1))
  };
}

module.exports = { emptyJudgeAnalysis, parseJudgeAnalysis };
