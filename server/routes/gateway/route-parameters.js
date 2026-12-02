'use strict';

const { routeParameterOptions } = require('../../utils/route-parameters');

function modelRouteParameters(req, modelId, source) {
  const settings = req.apiUser.modelRouteParameters;
  if (!settings || !Object.hasOwn(settings, modelId)) return null;
  return { settings: settings[modelId], source, clientBody: req.body };
}

function applyRouteParameters(payload, headers, route, format, model) {
  if (!route || !['openai', 'responses', 'anthropic'].includes(format)) return payload;
  const { settings, source, clientBody } = route;
  const supported = routeParameterOptions(model, format);
  const body = { ...payload };
  const sameFamily = (format === 'anthropic') === (source === 'anthropic');

  const clientEffort = source === 'anthropic' ? clientBody.output_config?.effort
    : source === 'responses' ? clientBody.reasoning?.effort ?? clientBody.reasoning_effort
      : clientBody.reasoning_effort;
  const effort = settings.effort?.mode === 'fixed'
    ? supported.effort.includes(settings.effort.value) ? settings.effort.value : undefined
    : settings.effort?.mode === 'passthrough' ? clientEffort : undefined;
  if (format === 'responses' && source === 'responses' && settings.effort?.mode === 'passthrough' && clientBody.reasoning) {
    body.reasoning = { ...clientBody.reasoning };
  }
  if (effort !== undefined) {
    if (format === 'anthropic') {
      body.output_config = { ...body.output_config, effort };
      if (source !== 'anthropic') delete body.thinking;
      addAnthropicBeta(headers, 'effort-2025-11-24');
    } else if (format === 'responses') {
      body.reasoning = { ...(source === 'responses' ? clientBody.reasoning : null), ...body.reasoning, effort };
      delete body.reasoning_effort;
    } else {
      body.reasoning_effort = model === 'gpt-6-luna' && body.tools?.length ? 'none' : effort;
    }
  }

  const fast = settings.fast;
  if (fast?.mode === 'fixed' && supported.fast.includes(fast.value)) {
    if (format === 'anthropic') {
      if (fast.value === 'fast') body.speed = 'fast';
      else delete body.speed;
    } else {
      body.service_tier = fast.value === 'fast' ? 'priority' : 'default';
      delete body.speed;
    }
  } else if (fast?.mode === 'passthrough') {
    const { speed, service_tier: tier } = clientBody;
    if (format === 'anthropic') {
      if (speed !== undefined) body.speed = speed;
      else if (!sameFamily && tier === 'priority') body.speed = 'fast';
    } else {
      if (sameFamily && tier !== undefined) body.service_tier = tier;
      else if (speed === 'fast') body.service_tier = 'priority';
      else if (speed === 'standard') body.service_tier = 'default';
      delete body.speed;
    }
  }
  if (format === 'anthropic' && fast && body.speed === 'fast') {
    addAnthropicBeta(headers, 'fast-mode-2026-02-01');
  }
  return body;
}

function addAnthropicBeta(headers, beta) {
  const betas = (headers['anthropic-beta'] || '').split(',').map(value => value.trim()).filter(Boolean);
  if (!betas.includes(beta)) headers['anthropic-beta'] = [...betas, beta].join(', ');
}

function routeServiceTier(body, format) {
  return format === 'anthropic' && body.speed === 'fast' ? 'fast' : body.service_tier;
}

module.exports = { modelRouteParameters, applyRouteParameters, routeServiceTier };
