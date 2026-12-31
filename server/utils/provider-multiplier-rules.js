'use strict';

/**
 * 供应商临时倍率调整。
 *
 * 规则存于 providers.multiplier_rules (JSONB 数组)，不修改模型的原倍率：
 *   { id?, start_date: 'YYYY-MM-DD', end_date: 'YYYY-MM-DD', factor: 0.5, note?: '可选说明' }
 *
 * 语义：指定自然日区间（含首尾两天，Asia/Shanghai 时区）内，
 * 该供应商下所有模型的实际计费倍率 = 原模型倍率 × factor（如 0.5 即打五折）。
 * 多条规则同时生效时取开始日期最晚的一条（同日取数组靠后的一条）。
 * 计费侧通过 modelConfig.provider_multiplier_factor 传入（见 withProviderMultiplier），
 * 只有设置该字段时才参与 calculateCost，未设置时完全保持原有计费行为。
 */

const SHANGHAI_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const MAX_RULES = 50;
const MIN_FACTOR = 0.01;
const MAX_FACTOR = 100;
const MAX_NOTE_LENGTH = 120;

function toShanghaiDateKey(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return SHANGHAI_DATE_FORMATTER.format(date);
}

function isValidDateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function roundFactor(value) {
  return Math.round(value * 1e4) / 1e4;
}

/**
 * 读取供应商行/对象上的规则数组（容忍数据库 JSONB 或旧行缺字段）。
 */
function normalizeStoredRules(raw) {
  if (raw == null || raw === '') return [];
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch (_) { return []; }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const startDate = String(item.start_date || '').trim().slice(0, 10);
    const endDate = String(item.end_date || '').trim().slice(0, 10);
    const factor = Number(item.factor);
    if (!isValidDateKey(startDate) || !isValidDateKey(endDate) || startDate > endDate) continue;
    if (!Number.isFinite(factor) || factor < MIN_FACTOR || factor > MAX_FACTOR) continue;
    out.push({
      id: typeof item.id === 'string' && item.id ? item.id : `provider-multiplier-${startDate}-${endDate}-${factor}`,
      start_date: startDate,
      end_date: endDate,
      factor: roundFactor(factor),
      note: String(item.note || '').trim().slice(0, MAX_NOTE_LENGTH),
    });
  }
  return out.slice(0, MAX_RULES);
}

/**
 * 校验并规范化外部提交的规则数组。返回 { ok: true, rules } 或 { ok: false, error, errors }。
 */
function normalizeMultiplierRulesInput(input) {
  if (input === null || input === undefined || input === '') return { ok: true, rules: [] };
  let raw = input;
  if (typeof input === 'string') {
    try { raw = JSON.parse(input); } catch (_) {
      return { ok: false, error: '临时倍率规则必须是 JSON 数组' };
    }
  }
  if (!Array.isArray(raw)) return { ok: false, error: '临时倍率规则必须是数组' };
  if (raw.length > MAX_RULES) return { ok: false, error: `临时倍率规则最多 ${MAX_RULES} 条` };

  const errors = [];
  const rules = [];
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`第 ${index + 1} 条临时倍率规则格式无效`);
      return;
    }
    const factor = Number(entry.factor);
    if (entry.factor === '' || entry.factor === null || !Number.isFinite(factor)
      || factor < MIN_FACTOR || factor > MAX_FACTOR) {
      errors.push(`第 ${index + 1} 条临时倍率系数须在 ${MIN_FACTOR}–${MAX_FACTOR} 之间`);
      return;
    }
    const startDate = String(entry.start_date || '').trim().slice(0, 10);
    const endDate = String(entry.end_date || '').trim().slice(0, 10);
    if (!isValidDateKey(startDate) || !isValidDateKey(endDate)) {
      errors.push(`第 ${index + 1} 条临时倍率的开始或结束日期无效，请使用 YYYY-MM-DD 格式`);
      return;
    }
    if (startDate > endDate) {
      errors.push(`第 ${index + 1} 条临时倍率的开始日期不能晚于结束日期`);
      return;
    }
    const note = entry.note == null ? '' : String(entry.note).trim();
    if (note.length > MAX_NOTE_LENGTH) {
      errors.push(`第 ${index + 1} 条临时倍率备注最多 ${MAX_NOTE_LENGTH} 个字符`);
      return;
    }
    rules.push({
      id: typeof entry.id === 'string' && entry.id.trim()
        ? entry.id.trim().slice(0, 80)
        : `provider-multiplier-${startDate}-${endDate}-${factor}`,
      start_date: startDate,
      end_date: endDate,
      factor: roundFactor(factor),
      note,
    });
  });

  if (errors.length) return { ok: false, error: errors[0], errors };
  rules.sort((a, b) => a.start_date.localeCompare(b.start_date) || a.end_date.localeCompare(b.end_date));
  return { ok: true, rules };
}

/**
 * 求供应商在指定时刻生效的临时倍率规则。
 * @param {object|Array} providerOrRules - 供应商行（含 multiplier_rules）或规则数组
 * @param {number|Date} [now]
 * @returns {{ id: string, start_date: string, end_date: string, factor: number, note: string } | null}
 */
function getActiveMultiplierRule(providerOrRules, now = Date.now()) {
  const rules = Array.isArray(providerOrRules) ? normalizeStoredRules(providerOrRules) : normalizeStoredRules(providerOrRules?.multiplier_rules);
  const today = toShanghaiDateKey(now);
  if (!today) return null;
  let best = null;
  for (const rule of rules) {
    if (rule.start_date <= today && today <= rule.end_date) {
      // 开始日期更晚者优先；同日时保留数组中靠后的规则
      if (!best || rule.start_date >= best.start_date) best = rule;
    }
  }
  return best;
}

/**
 * 给模型配置附加供应商临时倍率系数（仅供 calculateCost 读取）。
 */
function withProviderMultiplier(modelConfig, provider, now = Date.now()) {
  if (!modelConfig || typeof modelConfig !== 'object') return modelConfig;
  const active = getActiveMultiplierRule(provider, now);
  if (!active) return modelConfig;
  return { ...modelConfig, provider_multiplier_factor: active.factor };
}

module.exports = {
  MAX_RULES,
  MIN_FACTOR,
  MAX_FACTOR,
  toShanghaiDateKey,
  normalizeStoredRules,
  normalizeMultiplierRulesInput,
  getActiveMultiplierRule,
  withProviderMultiplier,
};
