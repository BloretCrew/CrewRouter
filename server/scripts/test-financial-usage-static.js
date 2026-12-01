#!/usr/bin/env node
const fs = require('fs');
const gatewaySource = require('./test-support/gateway-source');
const source = gatewaySource.source;
const handlerResponses = gatewaySource.modules.get('handler-responses');
const calls = [...handlerResponses.matchAll(/const usageResult = await recordUsageAndDeduct\(\{([\s\S]*?)\}\);/g)];
if (calls.length !== 3) throw new Error(`expected 3 handler Responses usage calls, got ${calls.length}`);
for (const [index, match] of calls.entries()) {
  const block = match[1];
  if (!/userId:\s*req\.apiUser\.userId/.test(block)) throw new Error(`call ${index + 1} missing userId`);
  if (!/pointsCost:\s*adjustedPointsCost/.test(block)) throw new Error(`call ${index + 1} missing adjusted billing cost`);
  const expanded = block.replace(/\$\{usageMetricPlaceholders\((\d+)\)\}/g, (_, start) => {
    const base = Number(start);
    return Array.from({ length: 10 }, (_, i) => `$${base + i}`).join(', ');
  });
  const placeholders = [...expanded.matchAll(/\$([0-9]+)/g)].map(m => Number(m[1]));
  const values = block.match(/usageValues:\s*\[([\s\S]*?)\],\s*userId:/);
  if (!values) throw new Error(`call ${index + 1} missing usageValues`);
  const rawValues = values[1];
  const identitySpreads = (rawValues.match(/\.\.\.modelIdentityValues\(/g) || []).length;
  const metricSpreads = (rawValues.match(/\.\.\.usageMetricValues\(/g) || []).length;
  const withoutSpreads = rawValues
    .replace(/\.\.\.modelIdentityValues\([^)]*\)/g, 'spread')
    .replace(/\.\.\.usageMetricValues\([^)]*\)/g, 'spread');
  const valueCount = withoutSpreads.split(',').length + identitySpreads * 2 + metricSpreads * 9;
  if (Math.max(...placeholders) !== valueCount) throw new Error(`call ${index + 1} SQL/value count mismatch`);
  const next = calls[index + 1]?.index ?? handlerResponses.length;
  const region = handlerResponses.slice(match.index, next);
  if (!/if \(!usageResult\.ok\)[\s\S]*?throw new Error/.test(region)) throw new Error(`call ${index + 1} does not stop on usage failure`);
  if (!/if \(err\.billingFailure\)[\s\S]*?(?:res\.status\(500\)|res\.destroy\(err\))/.test(region)) throw new Error(`call ${index + 1} catch swallows billing failure`);
}
const nativeResponses = gatewaySource.modules.get('native-responses');
const nativeCalls = [...nativeResponses.matchAll(/const usageResult = await recordUsageAndDeduct\(\{([\s\S]*?)\}\);/g)];
if (nativeCalls.length !== 1) throw new Error(`expected 1 native Responses usage call, got ${nativeCalls.length}`);
const nativeBlock = nativeCalls[0][1];
if (!/userId:\s*req\.apiUser\.userId/.test(nativeBlock)) throw new Error('native Responses usage call missing userId');
if (!/pointsCost:\s*adjustedPointsCost/.test(nativeBlock)) throw new Error('native Responses usage call missing adjusted billing cost');
if (!/if \(!usageResult\.ok\)[\s\S]*?throw new Error/.test(nativeResponses)) throw new Error('native Responses does not stop on usage failure');
if (!/if \(err\.billingFailure\)[\s\S]*?(?:res\.status\(500\)|res\.destroy\(err\))/.test(nativeResponses)) throw new Error('native Responses catch swallows billing failure');
console.log(`Financial usage static assertions passed (${calls.length} handler calls, ${nativeCalls.length} native Responses call, parameter counts and failure propagation).`);
