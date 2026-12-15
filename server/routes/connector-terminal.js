'use strict';

const { pool } = require('../models/database');
const { requireSudo } = require('../middleware/sudo');
const { SCOPE_CONNECTOR_TERMINAL, getSudoState } = require('../utils/step-up');
const { isSafeId } = require('../utils/agent-connector-protocol');
const { logAction, ACTIONS } = require('../utils/audit-log');

// On by default; set CR_CONNECTOR_PTY=0 to opt out entirely.
const terminalEnabled = () => process.env.CR_CONNECTOR_PTY !== '0';
const BUFFER_LIMIT = 512 * 1024;
const ATTACH_MS = 15_000;
const IDLE_MS = 5 * 60_000;

function sameOrigin(req) {
  const expected = `${req.protocol}://${req.get('host')}`;
  const site = req.get('sec-fetch-site');
  if (site && site !== 'same-origin') return false;
  if (req.get('origin')) return req.get('origin') === expected;
  if (req.method !== 'GET') return false;
  if (!req.get('referer')) return site === 'same-origin';
  try { return new URL(req.get('referer')).origin === expected; } catch { return false; }
}

async function authorized(session, userId) {
  if (!session || Number(session.user?.id) !== userId) return false;
  const { rows } = await pool.query('SELECT id, security_epoch FROM users WHERE id = $1', [userId]);
  return getSudoState({ session }, rows[0], Date.now(), SCOPE_CONNECTOR_TERMINAL).active;
}

function validSize({ cols, rows }) {
  return Number.isInteger(cols) && cols >= 20 && cols <= 240
    && Number.isInteger(rows) && rows >= 5 && rows <= 100;
}

// A lease lives on exactly one WS connection. Reserve before open so even a
// prompt/exit sent ahead of its RPC reply is delivered to the first SSE reader.
class Terminal {
  constructor(hub, connection, thread, req) {
    this.hub = hub;
    this.connection = connection;
    this.sessionId = thread.daemon_session_id;
    this.threadId = thread.id;
    this.browser = req.sessionID;
    this.userId = Number(req.session.user.id);
    this.expires = req.sudo.sudo.expiresAt;
    this.metadata = { userId: this.userId, username: req.session.user.username, ip: req.ip,
      userAgent: req.get('user-agent'), resourceType: 'agent_connector', resourceId: thread.connector_id,
      action: ACTIONS.CONNECTOR_TERMINAL };
    this.queue = [];
    this.bytes = 0;
    this.connection.terminals.set(this.sessionId, this);
  }

  audit(reason) {
    logAction({ ...this.metadata, description: '交互式终端', details: { threadId: this.threadId, reason } }).catch(() => {});
  }

  async rpc(action, extra = {}) {
    const id = this.connection.connector.id;
    if (this.connection.closed || this.hub.connections.get(id) !== this.connection) throw new Error('offline');
    const result = await this.hub.request(id, `terminal.${action}`, { sessionId: this.sessionId,
      ...(this.id ? { terminalId: this.id } : {}), ...extra });
    if (action !== 'open' && result?.ok !== true) throw new Error('terminal RPC failed');
    return result;
  }

  schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.finish('timeout'), Math.min(ms, this.expires - Date.now()));
    this.timer.unref();
  }

  async open(size) {
    try {
      const result = await this.rpc('open', size);
      if (this.done || !isSafeId(result?.terminalId)) throw new Error('invalid terminal');
      this.id = result.terminalId;
      if (this.overflow || this.expires <= Date.now()) throw new Error('unavailable');
      this.schedule(ATTACH_MS);
      this.audit('open');
    } catch (err) {
      this.finish('open_failed');
      throw err;
    }
  }

  receive(kind, { terminalId, data, exitCode }) {
    if (this.done || !isSafeId(terminalId) || (this.id && this.id !== terminalId)) return;
    if (kind === 'terminal.output') {
      if (typeof data !== 'string' || !data.length || data.length > BUFFER_LIMIT || data.length % 4
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
    } else if (!Number.isSafeInteger(exitCode)) return;
    const event = kind === 'terminal.output' ? { kind, data } : { kind, exitCode };
    if (this.stream) return this.write(event);
    this.bytes += (event.data?.length || 0) + 128;
    if (this.bytes > BUFFER_LIMIT) {
      this.overflow = true;
      if (this.id) this.finish('buffer_limit');
      return;
    }
    this.queue.push({ terminalId, event });
  }

  write(event) {
    if (event.kind === 'terminal.exit') return this.finish('exit', event.exitCode);
    if (this.stream.writableLength > BUFFER_LIMIT) return this.finish('slow_reader');
    this.stream.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  attach(req, res) {
    this.stream = res;
    this.schedule(IDLE_MS);
    res.once('close', () => this.finish('disconnect'));
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    this.heartbeat = setInterval(() => {
      if (this.checking) return this.finish('session_timeout');
      this.checking = true;
      req.sessionStore.get(this.browser, async (err, session) => {
        try {
          if (err || !terminalEnabled() || !await authorized(session, this.userId)) return this.finish('revoked');
          if (!this.done) res.write(': keepalive\n\n');
        } catch { this.finish('revoked'); }
        finally { this.checking = false; }
      });
    }, 15_000);
    this.heartbeat.unref();
    for (const { terminalId, event } of this.queue) {
      if (this.done) break;
      if (terminalId === this.id) this.write(event);
    }
    this.queue.length = 0;
  }

  finish(reason, exitCode = -1) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    this.connection.terminals.delete(this.sessionId);
    this.queue.length = 0;
    this.audit(reason);
    if (this.stream && !this.stream.destroyed) {
      this.stream.end(`data: ${JSON.stringify({ kind: 'terminal.exit', exitCode })}\n\n`);
    }
    if (this.id && reason !== 'exit' && reason !== 'offline') {
      const closing = this.rpc('close');
      closing.catch(() => this.audit('close_failed'));
      return closing;
    }
  }
}

function registerTerminals(router, { hub, requireAuth, ownedThread, ownedConnector, rateLimit, fail }) {
  const path = '/threads/:threadId/terminal';
  function guard(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (!terminalEnabled()) return fail(res, 404, 'terminal_disabled', '未开放终端');
    if (!req.sessionID || !req.session?.user || (req.authActor && req.authActor.type !== 'session')
        || !sameOrigin(req) || (req.method !== 'GET' && (!req.is('application/json')
          || !req.session.csrfToken || req.get('x-csrf-token') !== req.session.csrfToken))) {
      return fail(res, 403, 'csrf_failed', '需要同源浏览器会话');
    }
    next();
  }

  function handle(action) {
    return async (req, res) => {
      try {
        const userId = Number(req.session.user.id);
        const thread = await ownedThread(userId, req.params.threadId);
        const connector = thread?.mode === 'local' && isSafeId(thread.daemon_session_id)
          && await ownedConnector(userId, thread.connector_id);
        if (connector?.status !== 'active') return fail(res, 404, 'thread_not_found', '本地会话不存在');
        if (!hub.isOnline(connector.id)) return fail(res, 409, 'connector_offline', '连接器离线');
        if (!hub.supportsCapability(connector.id, 'terminal.pty')) return fail(res, 409, 'unsupported_capability', '连接器不支持终端');
        const connection = hub.connections.get(connector.id);
        if (connection.connector.userId !== userId) return fail(res, 403, 'forbidden', '无权访问');
        const lease = connection.terminals.get(thread.daemon_session_id);
        // Only opening records sudo usage. Active terminal operations still
        // require an unexpired terminal-scoped grant.
        if (action !== 'open' && !await authorized(req.session, userId)) {
          if (lease?.browser === req.sessionID && lease.userId === userId) await lease.finish('authorization_expired');
          return fail(res, 401, 'step_up_required', '请重新验证');
        }
        const { cols, rows, data } = req.body || {};
        if (['open', 'resize'].includes(action) && !validSize({ cols, rows })) return fail(res, 400, 'invalid_size', '终端尺寸无效');
        if (action === 'open') {
          if (!rateLimit(req, res, 'terminal.open', 10, 60_000)) return;
          if (lease || connection.terminals.size >= 8) return fail(res, 409, 'terminal_busy', '终端已被占用');
          const terminal = new Terminal(hub, connection, thread, req);
          await terminal.open({ cols, rows });
          if (res.destroyed) return void terminal.finish('disconnect');
          return res.json({ terminalId: terminal.id });
        }
        if (!lease || lease.id !== req.params.terminalId || lease.browser !== req.sessionID || lease.userId !== userId
            || lease.threadId !== thread.id || lease.expires <= Date.now()) return fail(res, 404, 'terminal_not_found', '终端不存在');
        if (action === 'events') {
          if (lease.stream) return fail(res, 409, 'terminal_busy', '终端已连接');
          if (!res.destroyed) lease.attach(req, res);
          return;
        }
        if (action === 'close') await lease.finish('close');
        else {
          if (!lease.stream) return fail(res, 409, 'terminal_detached', '请先连接终端');
          if (action === 'input') {
            if (typeof data !== 'string' || !data || Buffer.byteLength(data) > 4096) return fail(res, 400, 'invalid_input', '终端输入无效');
            lease.schedule(IDLE_MS);
          }
          await lease.rpc(action, action === 'input' ? { data } : { cols, rows });
        }
        return res.json({ ok: true });
      } catch {
        if (!res.headersSent) return fail(res, 502, 'terminal_failed', '终端请求失败');
        res.end();
      }
    };
  }

  const auth = [requireAuth, guard];
  const stepUp = requireSudo(SCOPE_CONNECTOR_TERMINAL, { allowLegacyTotp: false });
  router.post(`${path}/open`, ...auth, stepUp, handle('open'));
  router.get(`${path}/:terminalId/events`, ...auth, handle('events'));
  for (const action of ['input', 'resize', 'close']) router.post(`${path}/:terminalId/${action}`, ...auth, handle(action));
}

module.exports = { registerTerminals, terminalEnabled };
