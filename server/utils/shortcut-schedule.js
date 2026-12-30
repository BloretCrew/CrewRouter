'use strict';

// 快捷指令定时触发：把规范化后的 schedule 配置换算为下一次运行时间（支持 IANA 时区、cron、单次、抖动）。

const crypto = require('crypto');

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function zonedParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || 'UTC',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    weekday: 'short', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    second: Number(parts.second || 0),
    weekday: String(parts.weekday || '').toLowerCase().slice(0, 3),
  };
}

function offsetMs(date, timeZone) {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - date.getTime();
}

/** 把指定时区的本地时间转换为 UTC Date。 */
function zonedTimeToUtc(year, month, day, hour, minute, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 3; i += 1) {
    const off = offsetMs(new Date(guess), timeZone);
    const next = Date.UTC(year, month - 1, day, hour, minute, 0) - off;
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

function parseHHMM(value) {
  const [h, m] = String(value || '00:00').split(':').map(Number);
  return [Number.isFinite(h) ? h : 0, Number.isFinite(m) ? m : 0];
}

function weekdayIndex(name) {
  const idx = WEEKDAYS.indexOf(String(name || '').toLowerCase());
  return idx < 0 ? 0 : idx;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseCronField(field, min, max) {
  const text = String(field || '*').trim();
  if (text === '*' || text === '?') return () => true;
  const values = new Set();
  for (const part of text.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = Math.max(1, Math.floor(Number(stepPart) || 1));
    let start;
    let end;
    if (rangePart === '*' || rangePart === '?') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number);
      start = Number.isFinite(a) ? a : min;
      end = Number.isFinite(b) ? b : max;
    } else {
      start = Number(rangePart);
      end = start;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    for (let v = start; v <= end; v += step) {
      if (v >= min && v <= max) values.add(v);
    }
  }
  return (v) => values.has(v);
}

function parseCronExpression(cron) {
  const fields = String(cron || '').trim().split(/\s+/).filter(Boolean);
  if (fields.length < 5) return null;
  const list = fields.length >= 6 ? fields.slice(-5) : fields;
  const minute = parseCronField(list[0], 0, 59);
  const hour = parseCronField(list[1], 0, 23);
  const dom = parseCronField(list[2], 1, 31);
  const month = parseCronField(list[3], 1, 12);
  const dowRaw = parseCronField(list[4], 0, 7);
  const dow = (v) => dowRaw(v) || (v === 0 && dowRaw(7));
  return { minute, hour, dom, month, dow };
}

function nextCronAt(cron, tz, now) {
  const parsed = parseCronExpression(cron);
  if (!parsed) return new Date(now.getTime() + 86400000);
  const local = zonedParts(now, tz);
  let cursor = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, 0) + 60000;
  const maxIterations = 366 * 24 * 60 * 2;
  for (let i = 0; i < maxIterations; i += 1) {
    const d = new Date(cursor);
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const hh = d.getUTCHours();
    const mi = d.getUTCMinutes();
    const weekday = d.getUTCDay();
    if (parsed.month(mo) && parsed.dom(day) && parsed.dow(weekday) && parsed.hour(hh) && parsed.minute(mi)) {
      const candidate = zonedTimeToUtc(y, mo, day, hh, mi, tz);
      if (candidate.getTime() > now.getTime()) return candidate;
    }
    cursor += 60000;
  }
  return new Date(now.getTime() + 86400000);
}

function applyJitter(candidate, cfg, now) {
  const jitter = Math.max(0, Math.min(3600, Math.floor(Number(cfg.jitter_seconds) || 0)));
  if (!jitter) return candidate;
  const seed = `${cfg.type || ''}|${cfg.cron || cfg.time || cfg.at || cfg.minutes || ''}|${now.toISOString()}`;
  const hash = crypto.createHash('sha1').update(seed).digest();
  const offsetSeconds = hash.readUInt32BE(0) % (jitter + 1);
  return new Date(candidate.getTime() + offsetSeconds * 1000);
}

/** 根据 schedule 配置计算严格晚于 from 的下一次运行时间。 */
function nextRunAt(config, from = new Date()) {
  const cfg = config && typeof config === 'object' ? config : {};
  const tz = cfg.timezone || 'Asia/Shanghai';
  const now = from instanceof Date ? from : new Date(from);
  let candidate;
  if (cfg.type === 'once') {
    const at = new Date(cfg.at);
    return Number.isNaN(at.getTime()) ? new Date(now.getTime() + 86400000) : at;
  }
  if (cfg.type === 'cron') {
    return applyJitter(nextCronAt(cfg.cron, tz, now), cfg, now);
  }
  if (cfg.type === 'interval') {
    const minutes = Math.max(1, Math.floor(Number(cfg.minutes) || 60));
    return applyJitter(new Date(now.getTime() + minutes * 60 * 1000), cfg, now);
  }
  const [hh, mm] = parseHHMM(cfg.time || '09:00');
  const local = zonedParts(now, tz);

  if (cfg.type === 'daily') {
    candidate = zonedTimeToUtc(local.year, local.month, local.day, hh, mm, tz);
    if (candidate.getTime() <= now.getTime()) {
      const p = zonedParts(new Date(Date.UTC(local.year, local.month - 1, local.day + 1, 12)), tz);
      candidate = zonedTimeToUtc(p.year, p.month, p.day, hh, mm, tz);
    }
    return applyJitter(candidate, cfg, now);
  }

  if (cfg.type === 'weekly') {
    const days = Array.isArray(cfg.days) && cfg.days.length ? cfg.days : ['mon'];
    const wanted = new Set(days.map(d => String(d).toLowerCase().slice(0, 3)));
    for (let add = 0; add <= 14; add += 1) {
      const base = new Date(Date.UTC(local.year, local.month - 1, local.day + add, 12));
      const p = zonedParts(base, tz);
      if (!wanted.has(p.weekday)) continue;
      candidate = zonedTimeToUtc(p.year, p.month, p.day, hh, mm, tz);
      if (candidate.getTime() > now.getTime()) return applyJitter(candidate, cfg, now);
    }
    return new Date(now.getTime() + 7 * 86400000);
  }

  if (cfg.type === 'monthly') {
    const targetDay = Math.max(1, Math.min(31, Math.floor(Number(cfg.day_of_month) || 1)));
    for (let add = 0; add <= 24; add += 1) {
      const base = new Date(Date.UTC(local.year, local.month - 1 + add, 1, 12));
      const p = zonedParts(base, tz);
      const maxDay = daysInMonth(p.year, p.month);
      if (targetDay > maxDay) continue;
      candidate = zonedTimeToUtc(p.year, p.month, targetDay, hh, mm, tz);
      if (candidate.getTime() > now.getTime()) return applyJitter(candidate, cfg, now);
    }
    return new Date(now.getTime() + 30 * 86400000);
  }

  return new Date(now.getTime() + 86400000);
}

module.exports = { nextRunAt, nextCronAt, parseCronExpression, zonedParts, zonedTimeToUtc };
