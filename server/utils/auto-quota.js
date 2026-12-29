'use strict';

// 自动组的配额感知策略：把 CR 供应商套餐类型、额度快照与额度观测整理为成员排序信号。
// 排序失败或没有可用额度数据时返回 null，交由调用方回退到用量策略。

const QUOTA_ROUTINGS = Object.freeze(['smart', 'pace']);

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

function parseSnapshot(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_) { return null; }
  }
  return typeof raw === 'object' ? raw : null;
}

function quotaObjectSignal(quota, now = Date.now()) {
  if (!quota || typeof quota !== 'object') return null;
  const total = toNumber(quota.total);
  const remaining = toNumber(quota.remaining);
  const used = toNumber(quota.used);
  let percent = null;
  if (total != null && total > 0 && remaining != null) percent = Math.max(0, Math.min(100, (remaining / total) * 100));
  else if (total != null && total > 0 && used != null) percent = Math.max(0, Math.min(100, 100 - (used / total) * 100));
  else if (quota.currentPercent != null) percent = Math.max(0, Math.min(100, 100 - Number(quota.currentPercent)));
  else if (total === 100 && remaining != null) percent = Math.max(0, Math.min(100, remaining));
  if (percent == null) return null;
  let resetsAt = null;
  const periods = Array.isArray(quota.periods) ? quota.periods : [];
  for (const period of periods) {
    const at = parseDate(period?.resetsAt || period?.resets_at);
    if (at && at.getTime() > now && (!resetsAt || at.getTime() < resetsAt.getTime())) resetsAt = at;
  }
  if (!resetsAt) {
    const at = parseDate(quota.resetsAt || quota.resets_at);
    if (at && at.getTime() > now) resetsAt = at;
  }
  return { percent, resetsAt, exhausted: remaining != null && remaining <= 0 || percent <= 1 };
}

function combineSignals(signals, now = Date.now()) {
  const list = (signals || []).filter(Boolean);
  if (!list.length) return null;
  let sumTotal = 0;
  let sumRemaining = 0;
  let hasWeight = false;
  let percentSum = 0;
  let exhaustedCount = 0;
  let resetsAt = null;
  for (const s of list) {
    if (s.total != null && s.total > 0 && s.remaining != null) {
      sumTotal += s.total;
      sumRemaining += s.remaining;
      hasWeight = true;
    }
    percentSum += s.percent;
    if (s.exhausted) exhaustedCount += 1;
    if (s.resetsAt && s.resetsAt.getTime() > now && (!resetsAt || s.resetsAt.getTime() < resetsAt.getTime())) resetsAt = s.resetsAt;
  }
  const percent = hasWeight && sumTotal > 0
    ? Math.max(0, Math.min(100, (sumRemaining / sumTotal) * 100))
    : percentSum / list.length;
  return {
    percent,
    resetsAt,
    exhausted: hasWeight ? sumRemaining <= 0 : exhaustedCount === list.length,
  };
}

function signalFromSnapshot(snapshotRaw, now = Date.now()) {
  const snapshot = parseSnapshot(snapshotRaw);
  if (!snapshot) return null;
  const entries = [];
  const pushQuota = (quota) => {
    if (!quota || typeof quota !== 'object') return;
    const total = toNumber(quota.total);
    const remaining = toNumber(quota.remaining);
    const base = quotaObjectSignal(quota, now);
    if (base) entries.push({ ...base, total, remaining });
  };
  if (snapshot.aggregated) pushQuota(snapshot.aggregated);
  if (Array.isArray(snapshot.keys)) {
    for (const key of snapshot.keys) {
      if (!key || key.ok === false) continue;
      pushQuota(key.quota);
    }
  }
  if (!entries.length) pushQuota(snapshot.quota || snapshot);
  if (!entries.length) return null;
  return combineSignals(entries, now);
}

function signalFromObservations(items, now = Date.now()) {
  if (!Array.isArray(items) || !items.length) return null;
  const entries = [];
  for (const item of items) {
    const total = toNumber(item.total);
    const remaining = toNumber(item.remaining);
    const usedPercent = toNumber(item.used_percent);
    let percent = null;
    if (total != null && total > 0 && remaining != null) percent = Math.max(0, Math.min(100, (remaining / total) * 100));
    else if (usedPercent != null) percent = Math.max(0, Math.min(100, 100 - usedPercent));
    else if (remaining != null) percent = Math.max(0, Math.min(100, remaining));
    if (percent == null) continue;
    const resetsAt = parseDate(item.resets_at);
    entries.push({
      percent,
      total,
      remaining,
      resetsAt: resetsAt && resetsAt.getTime() > now ? resetsAt : null,
      exhausted: remaining != null && remaining <= 0 || percent <= 1,
    });
  }
  return combineSignals(entries, now);
}

function normalizeSignal(row, observations, now = Date.now()) {
  if (!row) return null;
  const billingKind = String(row.billing_kind || '').trim().toLowerCase();
  let signal = signalFromSnapshot(row.quota_last_result, now);
  if (!signal && observations) signal = signalFromObservations(observations, now);
  if (!signal) return { known: false, plan: billingKind === 'plan', percent: null, resetsAt: null, exhausted: false };
  return {
    known: true,
    plan: billingKind === 'plan',
    percent: signal.percent,
    resetsAt: signal.resetsAt,
    exhausted: signal.exhausted,
  };
}

function hoursUntil(resetsAt, now = Date.now()) {
  if (!resetsAt) return Math.max(1, 24 * 30);
  return Math.max(1, (resetsAt.getTime() - now) / 3600000);
}

/** 纯排序：对已解析的成员/信号排序；无任何已知额度数据时返回 null。 */
function rankMembersByQuota({ ids, members, signals, mode = 'smart', now = Date.now() }) {
  if (!Array.isArray(ids) || ids.length <= 1) return ids ? ids.slice() : [];
  if (!signals || typeof signals.get !== 'function') return null;
  const anyKnown = ids.some(id => signals.get(id)?.known);
  if (!anyKnown) return null;
  const baseIndex = new Map(ids.map((id, idx) => [id, idx]));
  const weightOf = id => Math.max(1, Number((members || []).find(m => m.model_id === id)?.weight) || 1);
  const scoreOf = (id) => {
    const s = signals.get(id) || { known: false, plan: false, percent: null, resetsAt: null, exhausted: false };
    if (mode === 'pace') {
      if (s.known && !s.exhausted) return 1000 + (s.percent / hoursUntil(s.resetsAt, now));
      if (s.known && s.exhausted) return -100;
      return -50 + weightOf(id) / 1e6;
    }
    // smart：有余额套餐优先 → 有余额其他 → 未知 → 耗尽；同档先看最快重置
    let tier;
    if (s.known && !s.exhausted) tier = s.plan ? 4 : 3;
    else if (!s.known) tier = 2;
    else tier = 1;
    const resetScore = s.known && !s.exhausted && s.resetsAt ? 1 / Math.max(1, hoursUntil(s.resetsAt, now)) : 0;
    return tier * 1e6 + resetScore * 1e4 + weightOf(id) / 1e6;
  };
  return ids.slice().sort((a, b) => {
    if (mode === 'smart' || mode === 'pace') {
      const diff = scoreOf(b) - scoreOf(a);
      if (diff !== 0) return diff;
    }
    const idxDiff = (baseIndex.get(a) || 0) - (baseIndex.get(b) || 0);
    if (idxDiff !== 0) return idxDiff;
    return String(a).localeCompare(String(b));
  });
}

async function loadQuotaSignals(db, modelIds, now = Date.now()) {
  const signals = new Map();
  if (!Array.isArray(modelIds) || modelIds.length === 0) return signals;
  let rows = [];
  try {
    const r = await db.query(
      `SELECT m.id AS model_id, p.id AS provider_id, p.billing_kind, p.quota_enabled,
              p.quota_last_ok, p.quota_last_result
         FROM models m JOIN providers p ON p.id = m.provider
        WHERE m.id = ANY($1::text[])`,
      [modelIds]
    );
    rows = r.rows || [];
  } catch (_) {
    return signals;
  }
  const providerIds = [...new Set(rows.map(r => r.provider_id).filter(Boolean))];
  const obsByProvider = new Map();
  if (providerIds.length) {
    try {
      const obs = await db.query(
        `SELECT DISTINCT ON (i.provider_id, i.account_id, i.kind, i.unit, i.window_key)
                i.provider_id, i.kind, i.unit, i.window_key, i.total, i.used, i.remaining,
                i.used_percent, i.resets_at, i.observed_at
           FROM provider_quota_observation_items i
          WHERE i.provider_id = ANY($1::text[])
            AND i.observed_at > NOW() - INTERVAL '7 days'
            AND i.kind <> 'status'
          ORDER BY i.provider_id, i.account_id, i.kind, i.unit, i.window_key, i.observed_at DESC, i.id DESC`,
        [providerIds]
      );
      for (const item of obs.rows || []) {
        if (!obsByProvider.has(item.provider_id)) obsByProvider.set(item.provider_id, []);
        obsByProvider.get(item.provider_id).push(item);
      }
    } catch (_) { /* 额度观测表可缺省，使用快照/未知 */ }
  }
  for (const row of rows) {
    const signal = normalizeSignal(row, obsByProvider.get(row.provider_id), now);
    if (signal) signals.set(row.model_id, signal);
  }
  return signals;
}

module.exports = {
  QUOTA_ROUTINGS,
  parseSnapshot,
  quotaObjectSignal,
  signalFromSnapshot,
  signalFromObservations,
  normalizeSignal,
  rankMembersByQuota,
  loadQuotaSignals,
};
