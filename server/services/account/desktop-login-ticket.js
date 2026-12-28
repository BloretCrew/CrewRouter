'use strict';

const crypto = require('crypto');

const TICKET_TTL_MS = 60 * 1000;
const MAX_TICKETS = 1000;

// 进程内一次性登录票据：只存 SHA-256 哈希，不存明文；进程重启即全部失效。
const tickets = new Map();

function hashTicket(ticket) {
  return crypto.createHash('sha256').update(ticket, 'utf8').digest('hex');
}

function isValidTicketFormat(ticket) {
  return typeof ticket === 'string' && ticket.length >= 32 && ticket.length <= 128;
}

function issueTicket(userId, now = Date.now()) {
  for (const [key, pending] of tickets) {
    if (pending.expiresAt <= now) tickets.delete(key);
  }
  if (tickets.size >= MAX_TICKETS) {
    throw new Error('Desktop 登录票据数量已达上限');
  }
  const ticket = crypto.randomBytes(32).toString('base64url');
  tickets.set(hashTicket(ticket), { userId, expiresAt: now + TICKET_TTL_MS });
  return ticket;
}

function consumeTicket(ticket, now = Date.now()) {
  if (!isValidTicketFormat(ticket)) return null;
  const key = hashTicket(ticket);
  const pending = tickets.get(key);
  if (!pending) return null;
  // 原子消费：先删后验，过期或异常也不得重放。
  tickets.delete(key);
  if (pending.expiresAt <= now) return null;
  const userId = Number(pending.userId);
  return Number.isFinite(userId) ? userId : null;
}

function _clearTicketsForTests() {
  tickets.clear();
}

module.exports = { issueTicket, consumeTicket, _clearTicketsForTests };
