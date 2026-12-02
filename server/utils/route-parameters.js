'use strict';

const { normalizeProviderEndpoints } = require('./provider-endpoints');

const EFFORT_LEVELS = ['low', 'medium', 'high'];
// Fixed values come from the Codex model catalog and the OpenAI API contract.
const OPENAI_MODELS = new Map([
  ...['gpt-6-astra', 'gpt-6-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-5.6-sol', 'gpt-5.6-terra']
    .map(model => [model, { effort: [...EFFORT_LEVELS, 'xhigh', 'max', 'ultra'], fast: true }]),
  ...['gpt-6-luna', 'gpt-5.6-luna', 'codex-auto-review']
    .map(model => [model, { effort: [...EFFORT_LEVELS, 'xhigh', 'max'], fast: true }]),
  ...['gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest']
    .map(model => [model, { effort: [...EFFORT_LEVELS, 'xhigh', 'max', 'ultra'], fast: false }]),
  ['gpt-5.5', { effort: [...EFFORT_LEVELS, 'xhigh'], fast: true }],
  ['gpt-5.4', { effort: ['none', ...EFFORT_LEVELS, 'xhigh'], fast: true }],
  ['gpt-5.1', { effort: ['none', ...EFFORT_LEVELS], fast: false }],
  ...['gpt-5', 'gpt-5-mini', 'gpt-5-nano']
    .map(model => [model, { effort: ['minimal', ...EFFORT_LEVELS], fast: false }]),
  ...['o3', 'o3-mini', 'o4-mini']
    .map(model => [model, { effort: EFFORT_LEVELS, fast: false }]),
]);

function routeParameterOptions(model, format) {
  const name = String(model || '').trim().toLowerCase();
  if (format === 'openai' || format === 'responses') {
    const supported = OPENAI_MODELS.get(name) || OPENAI_MODELS.get(name.replace(/-\d{4}-\d{2}-\d{2}$/, ''));
    if (supported) return { effort: supported.effort, fast: supported.fast ? ['standard', 'fast'] : [] };
  }
  if (format === 'anthropic') {
    if (/^claude-opus-4-6(?:-\d{8})?$/.test(name)) {
      return { effort: [...EFFORT_LEVELS, 'max'], fast: ['standard', 'fast'] };
    }
    if (/^claude-sonnet-4-6(?:-\d{8})?$/.test(name)) {
      return { effort: EFFORT_LEVELS, fast: [] };
    }
  }
  return { effort: [], fast: [] };
}

function configuredRouteParameterOptions(row) {
  const capabilities = normalizeProviderEndpoints(row).filter(endpoint => endpoint.enabled)
    .map(endpoint => routeParameterOptions(row.upstream_model_id || row.id, endpoint.format));
  return {
    effort: [...new Set(capabilities.flatMap(options => options.effort))],
    fast: [...new Set(capabilities.flatMap(options => options.fast))],
  };
}

// The PUT request replaces both modes for one model. Empty settings mean legacy behavior.
function parseRouteParameters(input, options) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const settings = {};
  for (const field of ['effort', 'fast']) {
    const choice = input[field];
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return null;
    if (choice.mode === 'inherit' && choice.value === undefined) continue;
    if (choice.mode === 'passthrough' && choice.value === undefined) {
      settings[field] = { mode: choice.mode };
    } else if (choice.mode === 'fixed' && options[field].includes(choice.value)) {
      settings[field] = { mode: choice.mode, value: choice.value };
    } else {
      return null;
    }
  }
  return settings;
}

module.exports = { routeParameterOptions, configuredRouteParameterOptions, parseRouteParameters };
