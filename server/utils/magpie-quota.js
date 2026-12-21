'use strict';

const proxyPool = require('../proxy-pool');
const { validateProviderUrl } = require('./url-validator');

const DEFAULT_PATH = '/v1/magpie/quotas?kept=1&holds=0';

function parseTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

function amount(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeMagpieQuotas(payload, providerName = 'Magpie') {
  const cards = Array.isArray(payload?.data) ? payload.data : [];
  if (!Array.isArray(payload?.data)) throw new Error('Magpie 额度响应缺少 data 列表');
  const rows = cards.filter(card => card && typeof card === 'object' && !Array.isArray(card));
  if (!rows.length) throw new Error('Magpie 网关没有可用额度卡片');
  const periods = [];
  let remaining = 0;
  let hasBalance = false;
  const details = [];
  for (const card of rows) {
    const label = [card.provider, card.name, card.user].filter(Boolean).join(' · ');
    if (card.error) details.push(`${label || '额度卡片'}：查询失败`);
    for (const window of Array.isArray(card.windows) ? card.windows : []) {
      if (!window || window.text || window.lane || window.aside || window.unlimited) continue;
      const percent = amount(window.used);
      if (percent === null) continue;
      periods.push({
        key: `${card.pin || card.provider || 'account'}:${window.name || 'window'}`,
        label: `${label || card.provider || '账号'} · ${window.name || '额度窗口'}`,
        percent: Math.min(100, Math.max(0, percent)),
        resetsAt: parseTimestamp(window.resetsAt),
      });
    }
    if (card.kind === 'balance' && typeof card.balance === 'string') {
      // Magpie serializes money with a currency prefix (for example $12.00 or ¥20.00).
      const match = card.balance.trim().match(/^([¥$€£])\s*(-?\d+(?:\.\d+)?)/);
      if (match) {
        const value = Number(match[2]);
        if (Number.isFinite(value)) {
          hasBalance = true;
          remaining += value;
          details.push(`${label || card.provider || '账号'} ${match[1]}${value.toFixed(2)} 剩余`);
        }
      }
    }
  }
  if (!periods.length && !hasBalance) throw new Error('Magpie 额度卡片没有可识别的余额或额度窗口');
  if (periods.length && !hasBalance) {
    const primary = periods[0];
    const percent = primary.percent;
    return { planName: providerName, unit: 'percent', total: 100, used: percent, remaining: Math.max(0, 100 - percent), currentPercent: percent,
      periods, extra: `${periods.length} 个额度窗口${details.length ? ` · ${details.join('；')}` : ''}` };
  }
  if (periods.length) details.push(`${periods.length} 个订阅额度窗口已读取`);
  return { planName: providerName, unit: 'balance', total: hasBalance ? remaining : null, used: null, remaining: hasBalance ? remaining : null, periods, extra: details.join('；') };
}

function resolveEndpoint(provider) {
  const raw = String(provider.magpie_gateway_url || provider.base_url || '').trim();
  let url;
  try { url = new URL(raw); } catch { throw new Error('请填写 Magpie 网关地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Magpie 网关地址必须是不带凭据、查询或片段的 HTTP(S) 地址');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1\/magpie\/quotas(?:\/.*)?$/i, '').replace(/\/v1\/?$/i, '');
  return url;
}

async function fetchMagpieQuota(provider) {
  const url = resolveEndpoint(provider);
  const path = DEFAULT_PATH;
  const key = String(provider.magpie_gateway_key || '').trim();
  const target = new URL(`${url.pathname.replace(/\/$/, '')}${path}`, url.origin).toString();
  const checked = await validateProviderUrl(target);
  if (!checked.ok) throw new Error(`Magpie 网关地址安全校验失败: ${checked.error}`);
  const response = await proxyPool.pinnedFetchValidated(checked, {
    method: 'GET',
    headers: { Accept: 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}), 'User-Agent': 'crewrouter-quota/1.0' },
    signal: AbortSignal.timeout(15000), redirect: 'manual'
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { throw new Error(`Magpie 响应不是 JSON（HTTP ${response.status}）`); }
  if (!response.ok) throw new Error(`Magpie 额度查询失败（HTTP ${response.status}）`);
  if (data?.error) throw new Error('Magpie 网关拒绝了额度查询，请检查共享设置和网关 Key 权限');
  return normalizeMagpieQuotas(data, provider.name || 'Magpie');
}

module.exports = { DEFAULT_PATH, normalizeMagpieQuotas, resolveEndpoint, fetchMagpieQuota };
