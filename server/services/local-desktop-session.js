'use strict';

const crypto = require('crypto');

const TICKET_TTL_MS = 60 * 1000;
const MAX_TICKETS = 500;

// 内存 Map：sha256(ticket) -> { origin, expiresAt }。只存哈希，不落盘、不写日志、不存明文票据。
const tickets = new Map();

function hashTicket(ticket) {
  return crypto.createHash('sha256').update(String(ticket), 'utf8').digest('hex');
}

function normalizeTicketOrigin(origin) {
  if (typeof origin !== 'string') throw new Error('Local desktop origin 无效');
  let url;
  try { url = new URL(origin); } catch (_) { throw new Error('Local desktop origin 无效'); }
  const portNum = Number(url.port);
  if (url.protocol !== 'http:'
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !url.port || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || origin !== url.origin) {
    throw new Error('Local desktop origin 无效');
  }
  return url.origin;
}

function pruneExpired(now) {
  for (const [key, entry] of tickets) {
    if (entry.expiresAt <= now) tickets.delete(key);
  }
}

function issueLocalDesktopTicket(origin, now = Date.now()) {
  const normalized = normalizeTicketOrigin(origin);
  pruneExpired(now);
  // 容量有界：超出上限时按插入顺序淘汰最旧的票据。
  while (tickets.size >= MAX_TICKETS) {
    const oldest = tickets.keys().next().value;
    if (oldest === undefined) break;
    tickets.delete(oldest);
  }
  const ticket = crypto.randomBytes(32).toString('hex');
  tickets.set(hashTicket(ticket), { origin: normalized, expiresAt: now + TICKET_TTL_MS });
  return ticket;
}

// 原子一次性消费：无论成功失败，查到即删除，拒绝重放与并发兑换。
function consumeLocalDesktopTicket(ticket, now = Date.now()) {
  if (typeof ticket !== 'string' || !ticket || ticket.length > 512) return null;
  const key = hashTicket(ticket);
  const entry = tickets.get(key);
  if (!entry) return null;
  tickets.delete(key);
  if (entry.expiresAt <= now) return null;
  return { origin: entry.origin, expiresAt: entry.expiresAt };
}

module.exports = {
  TICKET_TTL_MS,
  MAX_TICKETS,
  issueLocalDesktopTicket,
  consumeLocalDesktopTicket,
  normalizeTicketOrigin,
  // 供离线测试检查“Map 不存明文/容量/清理”的内部视图
  __tickets: tickets,
};
