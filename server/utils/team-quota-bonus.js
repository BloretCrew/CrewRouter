'use strict';

/**
 * Team 临时额度福利：指定自然日区间（含首尾两天，按 Asia/Shanghai 时区）内，
 * 该 Team 的限额规则可用上限乘以 bonus.multiplier（例如 2 表示翻倍，2.5 表示 2.5 倍）。
 * 多段福利同时生效时取最高倍率；倍率为 1 等同于无福利。
 */

const SHANGHAI_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const MAX_BONUSES_PER_TEAM = 50;
const MAX_BONUS_MULTIPLIER = 100;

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

function normalizeQuotaBonuses(raw) {
  const list = typeof raw === 'string' ? safeParseArray(raw) : raw;
  if (!Array.isArray(list)) return [];
  const result = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const startDate = String(item.start_date || '').slice(0, 10);
    const endDate = String(item.end_date || '').slice(0, 10);
    const multiplier = Number(item.multiplier);
    if (!isValidDateKey(startDate) || !isValidDateKey(endDate) || startDate > endDate) continue;
    if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > MAX_BONUS_MULTIPLIER) continue;
    result.push({
      id: typeof item.id === 'string' && item.id ? item.id : `team-bonus-${startDate}-${endDate}-${multiplier}`,
      start_date: startDate,
      end_date: endDate,
      multiplier: Math.round(multiplier * 10000) / 10000,
    });
  }
  return result.slice(0, MAX_BONUSES_PER_TEAM);
}

function safeParseArray(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function validateQuotaBonusesInput(input) {
  if (!Array.isArray(input)) {
    return { error: '额度福利必须为数组' };
  }
  if (input.length > MAX_BONUSES_PER_TEAM) {
    return { error: `每个 Team 最多配置 ${MAX_BONUSES_PER_TEAM} 段福利` };
  }
  const normalized = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') return { error: '福利配置格式不正确' };
    const startDate = String(item.start_date || '').trim().slice(0, 10);
    const endDate = String(item.end_date || '').trim().slice(0, 10);
    const multiplier = Number(item.multiplier);
    if (!isValidDateKey(startDate) || !isValidDateKey(endDate)) {
      return { error: '福利开始/结束日期无效，请使用 YYYY-MM-DD 格式' };
    }
    if (startDate > endDate) {
      return { error: '福利开始日期不能晚于结束日期' };
    }
    if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > MAX_BONUS_MULTIPLIER) {
      return { error: `福利倍率需大于 0 且不超过 ${MAX_BONUS_MULTIPLIER}` };
    }
    normalized.push({
      id: typeof item.id === 'string' && item.id.trim()
        ? item.id.trim().slice(0, 80)
        : `team-bonus-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      start_date: startDate,
      end_date: endDate,
      multiplier: Math.round(multiplier * 10000) / 10000,
    });
  }
  return { bonuses: normalized };
}

/**
 * 返回当前生效的福利信息；无生效福利时返回 { active: false, multiplier: 1 }。
 */
function getActiveQuotaBonus(rawBonuses, now = new Date()) {
  const today = toShanghaiDateKey(now);
  const active = normalizeQuotaBonuses(rawBonuses)
    .filter(item => item.multiplier > 1 && item.start_date <= today && today <= item.end_date);
  if (!active.length) return { active: false, multiplier: 1, bonuses: [] };
  const multiplier = Math.max(...active.map(item => item.multiplier));
  return { active: true, multiplier, bonuses: active.filter(item => item.multiplier === multiplier) };
}

module.exports = {
  normalizeQuotaBonuses,
  validateQuotaBonusesInput,
  getActiveQuotaBonus,
  toShanghaiDateKey,
};
