'use strict';

const { randomUUID, timingSafeEqual, createHash } = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { pool } = require('../models/database');
const Logger = require('../logger');
const { suspensionState } = require('./policy/suspension');
const {
  MAX_CONNECTOR_FRAME_BYTES,
  CONNECTOR_PROTOCOL_VERSION,
  CONNECTOR_METHODS,
  CONNECTOR_RELAY_METHODS,
  isPlainObject,
  isSafeId,
  isSafeImagePath,
  hasCapabilities,
} = require('./agent-connector-protocol');

const WS_PATH = '/api/connectors/ws';
const REQUEST_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 90_000;
const HEARTBEAT_MS = 15_000;
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
// Transient socket loss (deploy, network blip) must not immediately turn a
// still-running daemon run into a manual-review requirement. Wait for a
// reconnect and reconcile with runs.status first.
const OFFLINE_GRACE_MS = 30_000;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function rejectUpgrade(socket, status, message) {
  if (!socket || socket.destroyed) return;
  const body = `${message || 'Forbidden'}\n`;
  socket.write(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Forbidden'}\r\n`
    + 'Connection: close\r\nContent-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  socket.destroy();
}

function bearerToken(req) {
  const header = String(req.headers.authorization || '').trim();
  if (!/^Bearer\s+crc_[A-Za-z0-9_-]{20,}$/.test(header)) return null;
  return header.slice(7);
}

function emitConnectorSynced(payload) {
  try {
    const hooks = require('../plugins/hooks');
    if (!hooks.hasSubscribers('connector:synced')) return;
    hooks.apply('connector:synced', payload, { connectorId: payload.connectorId, threadId: payload.threadId }).catch(() => {});
  } catch (_) { /* 钩子不可用忽略 */ }
}

class ConnectorHub {
  constructor(db = pool, { reconcileOnHello = true, offlineGraceMs = OFFLINE_GRACE_MS } = {}) {
    this.db = db;
    this.reconcileOnHello = reconcileOnHello !== false;
    this.offlineGraceMs = Math.max(0, Number(offlineGraceMs) || 0);
    this.wss = null;
    this.httpServer = null;
    this.connections = new Map();
    this.subscribers = new Map();
    this.heartbeatTimer = null;
    this.notifiedApprovals = new Set();
    this.notifiedInputs = new Set();
    this.notifiedToolFailures = new Set();
    this.notifiedRunTerminals = new Set();
    this.notifiedRecaps = new Set();
    // Latest completion-review result per thread+run. A recap notification is
    // authoritative, so the later generic run-terminal notification is muted.
    this.recapByRun = new Map();
    this.offlineTimers = new Map();
    // Server-side event subscriptions for runs that are in flight. They keep
    // persisting events and firing notifications even when no browser tab is
    // open; the browser SSE subscription is independent.
    this.runWatchers = new Map();
    this.threadWatchers = new Map();
  }

  attach(httpServer) {
    if (!httpServer || this.wss) return;
    this.httpServer = httpServer;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CONNECTOR_FRAME_BYTES });
    httpServer.on('upgrade', this._onUpgrade);
    this.heartbeatTimer = setInterval(() => this._heartbeat(), HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  _onUpgrade = (req, socket, head) => {
    // Connector credentials are only accepted in the Authorization header.
    // Reject every query/fragment instead of trying to enumerate token names,
    // so credentials can never enter proxy or application logs.
    if (String(req.url || '').includes('?')) return rejectUpgrade(socket, 401, 'Query credentials are not allowed');
    const pathname = (() => {
      try { return new URL(req.url, 'http://localhost').pathname; } catch (_) { return ''; }
    })();
    if (pathname !== WS_PATH) return;
    const token = bearerToken(req);
    if (!token) return rejectUpgrade(socket, 401, 'Connector token required');
    void this._authenticateAndUpgrade(req, socket, head, token);
  };

  async _authenticateAndUpgrade(req, socket, head, token) {
    let connector;
    try { connector = await this._authenticateToken(token); }
    catch (_) { return rejectUpgrade(socket, 403, 'Authentication unavailable'); }
    if (!connector) return rejectUpgrade(socket, 403, 'Invalid connector token');
    if (socket.destroyed) return;
    this.wss.handleUpgrade(req, socket, head, (ws) => void this._handleConnection(ws, req, connector));
  }

  async _handleConnection(ws, req, connector) {
    const existing = this.connections.get(connector.id);
    const connection = {
      connector,
      ws,
      hello: false,
      lastActivity: Date.now(),
      pending: new Map(),
      subscriptions: new Map(),
      terminals: new Map(),
      messageChain: Promise.resolve(),
      closed: false,
      alive: true,
    };
    this.connections.set(connector.id, connection);
    if (existing && existing.ws !== ws) {
      existing.closed = true;
      for (const terminal of existing.terminals?.values() || []) terminal.finish('offline');
      try { existing.ws.close(1000, 'replaced by a newer connector connection'); } catch (_) {}
    }

    ws.on('message', (data) => {
      connection.lastActivity = Date.now();
      connection.alive = true;
      // WebSocket frames for one connector must be handled in arrival order.
      // In particular, assistant deltas are applied relative to the previous
      // cursor, so parallel database transactions could otherwise persist a
      // later delta before an earlier one and leave an incomplete transcript.
      connection.messageChain = connection.messageChain.then(() => this._onMessage(connection, data)).catch((error) => {
        Logger.warn(`[连接器] 消息处理失败 connector=${connector.id}: ${error.message}`);
      });
    });
    ws.on('pong', () => { connection.alive = true; connection.lastActivity = Date.now(); });
    ws.on('close', (code, reason) => {
      Logger.info(`[连接器] 连接关闭 connector=${connector.id} code=${code} reason=${String(reason || '').slice(0, 200)}`);
      void this._onClose(connection);
    });
    ws.on('error', (error) => Logger.warn(`[连接器] WebSocket 错误 connector=${connector.id}: ${error.message}`));
    const helloTimeout = setTimeout(() => {
      if (!connection.hello && this.connections.get(connector.id) === connection) {
        // Cap the lifetime of pre-hello sockets. A late upgrade callback must
        // not leave a closed placeholder registered in the connection map.
        this.connections.delete(connector.id);
        try { ws.close(1008, 'hello timeout'); } catch (_) {}
      }
    }, REQUEST_TIMEOUT_MS);
    helloTimeout.unref?.();
    ws.once('close', () => clearTimeout(helloTimeout));
    await this.db.query('UPDATE agent_connectors SET last_seen_at = now() WHERE id = $1 AND status = \'active\'', [connector.id]).catch(() => {});
  }

  async _authenticateToken(token) {
    const tokenHash = sha256(token);
    const result = await this.db.query(
      `SELECT c.id, c.user_id, c.name, c.status, c.authorization_id, u.username,
              u.suspended_at, u.suspended_until, u.suspended_reason, u.suspended_scope
       FROM agent_connectors c JOIN users u ON u.id = c.user_id
       WHERE c.token_hash = $1`,
      [tokenHash]
    );
    const row = result.rows[0];
    if (!row || row.status !== 'active') return null;
    // OAuth 自助注册的连接器随授权撤销一起失效；授权行缺失同样视为失效。
    if (row.authorization_id != null) {
      let authorization;
      try {
        authorization = await this.db.query(
          'SELECT revoked_at FROM oauth_authorizations WHERE id = $1',
          [row.authorization_id]
        );
      } catch (error) {
        // OAuth 表在首次授权前懒建；结构性缺失说明该授权已不可验证。
        if (error && error.code === '42P01') return null;
        throw error;
      }
      const authorizationRow = authorization.rows[0];
      if (!authorizationRow || authorizationRow.revoked_at != null) return null;
    }
    const suspension = suspensionState(row);
    if (suspension.suspended && suspension.scope !== 'api') return null;
    return {
      id: row.id,
      userId: Number(row.user_id),
      name: row.name,
      username: row.username,
    };
  }

  _send(connection, frame) {
    if (!connection || connection.closed) return false;
    if (connection.ws.readyState !== WebSocket.OPEN) return false;
    try {
      const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
      if (Buffer.byteLength(data) > MAX_CONNECTOR_FRAME_BYTES) return false;
      connection.ws.send(data);
      return true;
    } catch (_) { return false; }
  }

  _respond(connection, id, ok, value) {
    if (!isSafeId(id)) return;
    if (ok) this._send(connection, { type: 'response', id, ok: true, result: value ?? {} });
    else {
      const error = value && typeof value === 'object' ? value : { code: 'internal_error', message: 'Request failed' };
      this._send(connection, { type: 'response', id, ok: false, error: {
        code: isSafeId(error.code) ? error.code : 'internal_error',
        message: String(error.message || 'Request failed').slice(0, 500),
      } });
    }
  }

  async _onMessage(connection, data) {
    let message;
    try { message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); }
    catch (_) {
      this._send(connection, { type: 'event', event: 'error', payload: { code: 'invalid_request', message: 'Invalid JSON frame' } });
      return;
    }
    if (!isPlainObject(message) || !['request', 'response', 'event'].includes(message.type)) {
      this._send(connection, { type: 'event', event: 'error', payload: { code: 'invalid_request', message: 'Unsupported frame type' } });
      return;
    }
    if (message.type === 'response') return this._onResponse(connection, message);
    if (message.type === 'event') return this._onEvent(connection, message);
    return this._onRequest(connection, message);
  }

  _onResponse(connection, message) {
    if (!isSafeId(message.id)) return;
    const pending = connection.pending.get(message.id);
    if (!pending) {
      // Support the protocol's pong envelope, which may be sent as a top-level
      // message or a response depending on the connector transport.
      if (message.type === 'response' && message.result?.pong === true) {
        connection.lastActivity = Date.now();
      }
      return;
    }
    if (message.ok !== true) {
      clearTimeout(pending.timer);
      connection.pending.delete(message.id);
      const error = new Error(String(message.error?.message || 'Connector request failed'));
      error.code = isSafeId(message.error?.code) ? message.error.code : 'request_failed';
      Logger.warn(`[连接器] 请求失败 connector=${connection.connector.id} method=${pending.method || '?'} code=${error.code}: ${error.message}`);
      pending.reject(error);
      return;
    }
    clearTimeout(pending.timer);
    connection.pending.delete(message.id);
    pending.resolve(message.result ?? {});
  }

  async _onRequest(connection, message) {
    const id = message.id;
    if (!isSafeId(id) || !CONNECTOR_METHODS.has(message.method)) {
      this._respond(connection, id, false, { code: 'unsupported_capability', message: 'Unsupported request' });
      return;
    }
    const params = message.params === undefined ? {} : message.params;
    if (!isPlainObject(params)) {
      this._respond(connection, id, false, { code: 'invalid_request', message: 'params must be an object' });
      return;
    }
    if (!connection.hello && message.method !== 'hello') {
      this._respond(connection, id, false, { code: 'invalid_request', message: 'hello must be sent first' });
      return;
    }
    if (message.method === 'hello') {
      if (connection.hello) {
        this._respond(connection, id, false, { code: 'invalid_request', message: 'hello already completed' });
        return;
      }
      if (params.protocolVersion !== CONNECTOR_PROTOCOL_VERSION || params.connector?.id !== connection.connector.id
        || !hasCapabilities(params.capabilities)) {
        this._respond(connection, id, false, { code: 'unsupported_capability', message: 'Incompatible connector protocol or capabilities' });
        try { connection.ws.close(1008, 'handshake rejected'); } catch (_) {}
        return;
      }
      connection.hello = true;
      // Only a completed handshake counts as a reconnect; a half-open socket
      // must not keep runs in the running state past the offline grace.
      this._clearOfflineTimer(connection.connector.id);
      connection.remoteCapabilities = new Set(params.capabilities);
      connection.connectorVersion = typeof params.connector?.version === 'string'
        ? params.connector.version.slice(0, 40)
        : null;
      Logger.info(`[连接器] 握手完成 connector=${connection.connector.id} version=${connection.connectorVersion || '?'} capabilities=${params.capabilities.join(',')}`);
      if (typeof params.limits?.maxPromptBytes === 'number' && Number.isSafeInteger(params.limits.maxPromptBytes)) {
        connection.maxPromptBytes = Math.max(1, Math.min(params.limits.maxPromptBytes, 1024 * 1024));
      }
      this._respond(connection, id, true, { protocolVersion: CONNECTOR_PROTOCOL_VERSION });
      if (this.reconcileOnHello) {
        this._reconcileConnectorRuns(connection).catch((error) => {
          Logger.warn(`[连接器] 运行状态核对失败 connector=${connection.connector.id}: ${error.message}`);
        });
      }
      return;
    }
    if (message.method === 'ping') {
      this._respond(connection, id, true, { pong: true, ts: Date.now() });
      return;
    }
    if (message.method === 'pong') {
      this._respond(connection, id, true, { ok: true });
      return;
    }
    this._respond(connection, id, false, { code: 'unsupported_capability', message: 'Server does not accept this request' });
  }

  async _onEvent(connection, message) {
    if (!connection.hello || typeof message.event !== 'string' || !isPlainObject(message.payload)) {
      this._send(connection, { type: 'event', event: 'error', payload: { code: 'invalid_request', message: 'Invalid event' } });
      return;
    }
    const payload = message.payload;
    if (message.event === 'terminal.output' || message.event === 'terminal.exit') {
      return connection.terminals?.get(payload.sessionId)?.receive(message.event, payload);
    }
    if (message.event === 'run.event') return this._ingestRunEvent(connection, payload);
    if (message.event === 'run.status') return this._ingestRunStatus(connection, payload);
    if (message.event === 'approval.requested') return this._ingestApproval(connection, payload);
    if (message.event === 'input.requested') return this._ingestInput(connection, payload);
    if (message.event === 'error') return;
    this._send(connection, { type: 'event', event: 'error', payload: { code: 'invalid_request', message: 'Unsupported event' } });
  }

  async _loadThreadForConnector(connection, daemonSessionId) {
    if (!isSafeId(daemonSessionId)) return null;
    const result = await this.db.query(
      `SELECT id, user_id, connector_id, connector_sequence, daemon_session_id, title
       FROM agent_threads WHERE connector_id = $1 AND daemon_session_id = $2 AND user_id = $3`,
      [connection.connector.id, daemonSessionId, connection.connector.userId]
    );
    return result.rows[0] || null;
  }

  async _loadRun(connection, thread, requestId) {
    if (!thread || !isSafeId(requestId)) return null;
    const result = await this.db.query(
      `SELECT * FROM agent_connector_runs
       WHERE thread_id = $1 AND request_id = $2 AND connector_id = $3 AND user_id = $4`,
      [thread.id, requestId, connection.connector.id, connection.connector.userId]
    );
    return result.rows[0] || null;
  }

  // Older connectors relay events without requestId. The run id is still
  // stable and scoped to this connector/thread, so correlate by it rather than
  // dropping the transcript.
  async _loadRunByRunId(connection, thread, runId) {
    if (!thread || !isSafeId(runId)) return null;
    const result = await this.db.query(
      `SELECT * FROM agent_connector_runs
       WHERE thread_id = $1 AND run_id = $2 AND connector_id = $3 AND user_id = $4`,
      [thread.id, runId, connection.connector.id, connection.connector.userId]
    );
    return result.rows[0] || null;
  }

  _loadRunForPayload(connection, thread, payload) {
    return isSafeId(payload.requestId)
      ? this._loadRun(connection, thread, payload.requestId)
      : this._loadRunByRunId(connection, thread, payload.runId);
  }

  async _ingestRunEvent(connection, payload) {
    const thread = await this._loadThreadForConnector(connection, payload.sessionId);
    if (!thread) return;
    this._touchThreadWatcher(thread.id);
    const sequence = Number(payload.sequence ?? payload.event?.sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 1) return this._send(connection, {
      type: 'event', event: 'error', payload: { code: 'invalid_request', message: 'Invalid event sequence' },
    });
    const canonical = payload.event && typeof payload.event === 'object' ? payload.event : {};
    const type = typeof canonical.type === 'string' ? canonical.type : 'run.event';
    const eventPayload = canonical.payload && typeof canonical.payload === 'object' ? canonical.payload : {};
    if (type === 'run.started' && payload.runId) {
      // A resume starts a new execution segment under the same run id; a stale
      // recap entry must not mute its eventual terminal notification.
      this.recapByRun.delete(`${thread.id}:${payload.runId}`);
    }
    // Runs started from the local TUI have no CrewRouter ledger row. They must
    // still be persisted and relayed so CR mirrors the same session in real
    // time; the run ledger is only updated when it exists.
    const run = await this._loadRunForPayload(connection, thread, payload);
    if (run?.run_id && payload.runId !== run.run_id) return;
    const relay = {
      ...payload,
      // Keep the browser's SSE event kind stable even though the wire protocol
      // reserves `event` for the canonical daemon event object.
      kind: 'run.event',
      // SSE consumers use a uniform top-level sequence cursor. Canonical
      // events also retain their original sequence inside `event`.
      sequence,
      threadId: thread.id,
      requestId: payload.requestId,
      event: type === 'recap.failed' ? { sequence, type, payload: { cycle: eventPayload.cycle } }
        : { ...canonical, sequence, type },
    };
    const client = await this.db.connect();
    let appended = null;
    try {
      await client.query('BEGIN');
      const locked = await client.query(`SELECT id, connector_sequence FROM agent_threads
        WHERE id = $1 AND connector_id = $2 AND user_id = $3 FOR UPDATE`, [thread.id, connection.connector.id, connection.connector.userId]);
      if (!locked.rows[0]) {
        await client.query('ROLLBACK');
        return;
      }
      if (sequence <= Number(locked.rows[0].connector_sequence)) {
        // A reconnect can backfill events that are already persisted. They
        // must still reach an SSE client whose cursor predates the event.
        // The transaction is rolled back so the thread and run cursors remain
        // unchanged, while subscribers apply their own `after` filter.
        await client.query('ROLLBACK');
        return this._publish(thread.id, relay);
      }
      if (run) {
        const lockedRun = await client.query(`SELECT id, run_id FROM agent_connector_runs
          WHERE id = $1 FOR UPDATE`, [run.id]);
        if (!lockedRun.rows[0]) { await client.query('ROLLBACK'); return; }
      }
      await this._persistCanonicalEvent(client, thread.id, type, eventPayload, sequence, payload.runId);
      await client.query(`UPDATE agent_threads SET connector_sequence = $1, updated_at = now() WHERE id = $2`, [sequence, thread.id]);
      if (run) {
        await client.query(`UPDATE agent_connector_runs SET last_sequence = GREATEST(last_sequence, $1), run_id = COALESCE($2, run_id), updated_at = now()
          WHERE id = $3`, [sequence, isSafeId(payload.runId) ? payload.runId : null, run.id]);
      }
      await client.query('COMMIT');
      appended = relay;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      Logger.warn(`[连接器] 事件持久化失败 connector=${connection.connector.id}: ${error.message}`);
      return;
    } finally { client.release(); }
    if (appended) this._publish(thread.id, appended);
    // Keep the CR permission selector aligned with the daemon session.
    const permissionMode = type === 'permission.changed'
      ? (typeof eventPayload.to === 'string' ? eventPayload.to : '')
      : (type === 'run.created' && typeof eventPayload.permission_mode === 'string'
        ? eventPayload.permission_mode
        : '');
    if (permissionMode) {
      await this.db.query('UPDATE agent_threads SET permission_mode = $1 WHERE id = $2 AND permission_mode <> $1',
        [permissionMode, thread.id]).catch(() => {});
      this._publish(thread.id, { kind: 'permission.changed', threadId: thread.id,
        permissionMode, source: type === 'permission.changed' ? 'ba' : 'run' });
    }
    // Decisions made in the local TUI must dismiss the same cards in CR.
    if (type === 'approval.resolved') {
      const approvalId = eventPayload.approval_id || eventPayload.approvalId;
      if (isSafeId(approvalId)) {
        this._publish(thread.id, { kind: 'approval.resolved', threadId: thread.id,
          runId: payload.runId || null, approvalId, decision: String(eventPayload.decision || '') });
      }
    } else if (type === 'input.provided') {
      const inputRequestId = eventPayload.request_id || eventPayload.inputRequestId;
      if (isSafeId(inputRequestId)) {
        this._publish(thread.id, { kind: 'input.resolved', threadId: thread.id,
          runId: payload.runId || null, inputRequestId, answer: eventPayload.answer ?? null });
      }
    } else if (type === 'approval.requested') {
      const approvalId = eventPayload.approval_id || eventPayload.approvalId;
      if (isSafeId(approvalId)) {
        this._publish(thread.id, { kind: 'approval.requested', threadId: thread.id,
          runId: payload.runId || null, approvalId,
          capability: String(eventPayload.capability || ''),
          summary: String(eventPayload.summary || ''), external: !run });
        if (this._rememberOnce(this.notifiedApprovals, `${thread.id}:${approvalId}`)) {
          this._notifyHook({
            userId: thread.user_id,
            harness: 'blora_agent',
            event: 'notification',
            sessionId: thread.daemon_session_id,
            sessionTitle: thread.title,
            toolName: eventPayload.capability || null,
            detail: { notificationType: 'permission_request', message: String(eventPayload.summary || '') },
          });
        }
      }
    } else if (type === 'input.requested') {
      const inputRequestId = eventPayload.request_id || eventPayload.inputRequestId;
      if (isSafeId(inputRequestId)) {
        this._publish(thread.id, { kind: 'input.requested', threadId: thread.id,
          runId: payload.runId || null, inputRequestId,
          question: String(eventPayload.question || ''),
          options: Array.isArray(eventPayload.options)
            ? eventPayload.options.filter(item => typeof item === 'string').slice(0, 20)
            : [],
          questions: Array.isArray(eventPayload.questions)
            ? eventPayload.questions.filter(isPlainObject).slice(0, 6)
            : [],
          external: !run });
        if (this._rememberOnce(this.notifiedInputs, `${thread.id}:${inputRequestId}`)) {
          this._notifyHook({
            userId: thread.user_id,
            harness: 'blora_agent',
            event: 'notification',
            sessionId: thread.daemon_session_id,
            sessionTitle: thread.title,
            detail: { notificationType: 'elicitation_dialog', message: String(eventPayload.question || '') },
          });
        }
      }
    } else if (type === 'recap.started') {
      this._publish(thread.id, { kind: 'recap.started', threadId: thread.id,
        runId: payload.runId || null, cycle: Number(eventPayload.cycle) || 0 });
    } else if (type === 'recap.feedback') {
      this._publish(thread.id, { kind: 'recap.feedback', threadId: thread.id,
        runId: payload.runId || null, cycle: Number(eventPayload.cycle) || 0,
        summary: String(eventPayload.summary || ''),
        remaining: Array.isArray(eventPayload.remaining)
          ? eventPayload.remaining.filter(item => typeof item === 'string').slice(0, 20)
          : [] });
    } else if (type === 'recap.failed') {
      this._publish(thread.id, { kind: 'recap.failed', threadId: thread.id,
        runId: payload.runId || null, cycle: Number(eventPayload.cycle) || 0,
        error: '复核失败，未确认任务完成' });
    } else if (type === 'recap.completed') {
      const recapStatus = String(eventPayload.status || '').toLowerCase();
      const summary = String(eventPayload.summary || '');
      const runId = payload.runId || null;
      if (['completed', 'paused', 'impossible'].includes(recapStatus)) {
        this._rememberRecap(thread.id, runId, recapStatus, summary);
        this._publish(thread.id, { kind: 'recap.completed', threadId: thread.id,
          runId, requestId: payload.requestId || null, status: recapStatus,
          summary,
          reasons: Array.isArray(eventPayload.reasons)
            ? eventPayload.reasons.filter(item => typeof item === 'string').slice(0, 10)
            : [],
          neededFromUser: String(eventPayload.needed_from_user || '') });
        if (runId && this._rememberOnce(this.notifiedRecaps, `${thread.id}:${runId}:${recapStatus}:${sequence}`)) {
          const event = recapStatus === 'impossible'
            ? 'response_stop_failure'
            : recapStatus === 'paused'
              ? 'notification'
              : 'response_stop';
          this._notifyHook({
            userId: thread.user_id,
            harness: 'blora_agent',
            event,
            sessionId: thread.daemon_session_id,
            sessionTitle: thread.title,
            detail: {
              recapStatus,
              summary,
              message: summary,
              ...(recapStatus === 'paused' ? { notificationType: 'recap_paused' } : {}),
            },
          });
        }
      }
    }
    if (!run) {
      // External (TUI) runs have no ledger row; canonical lifecycle events are
      // the authoritative signal for CR's live state.
      const externalStatus = type === 'run.completed'
        ? 'succeeded'
        : type === 'run.failed'
          ? 'failed'
          : type === 'run.cancelled' || type === 'run.paused'
            ? 'cancelled'
            : type === 'run.started'
              ? 'running'
              : null;
      if (externalStatus) {
        this._publish(thread.id, {
          kind: 'run.status', threadId: thread.id,
          requestId: payload.requestId || null, runId: payload.runId || null,
          status: externalStatus, lastSequence: sequence, external: true,
        });
        if (externalStatus === 'running') {
          this.watchRun(connection.connector.id, thread.id, thread.daemon_session_id, payload.runId || null).catch(() => {});
        } else {
          this.unwatchRun(connection.connector.id, thread.id, payload.runId || null).catch(() => {});
          this._notifyRunTerminal(thread, externalStatus, payload.runId, payload.requestId);
        }
      }
    }
    if (run) {
      // Canonical lifecycle events are authoritative even when the connector
      // does not send a separate run.status frame (for example, while the
      // browser is closed but a TUI session subscription is active).
      const lifecycleStatus = type === 'run.completed'
        ? 'succeeded'
        : type === 'run.failed'
          ? 'failed'
          : type === 'run.cancelled' || type === 'run.paused'
            ? 'cancelled'
            : null;
      if (lifecycleStatus) {
        const updated = await this.db.query(`UPDATE agent_connector_runs
          SET status = $1, last_sequence = GREATEST(last_sequence, $2), updated_at = now()
          WHERE id = $3 AND status = 'running' RETURNING status`,
        [lifecycleStatus, sequence, run.id]);
        if (updated.rowCount) {
          this.unwatchRun(connection.connector.id, thread.id, payload.runId || run.run_id).catch(() => {});
          this.unwatchRun(connection.connector.id, thread.id, null).catch(() => {});
          this._publish(thread.id, { kind: 'run.status', threadId: thread.id,
            requestId: payload.requestId || null, runId: payload.runId || run.run_id,
            status: lifecycleStatus, lastSequence: sequence });
          this._notifyRunTerminal(thread, lifecycleStatus, payload.runId || run.run_id, payload.requestId);
        }
      }
    }
    if (type === 'tool.failed' || (type === 'tool.completed' && eventPayload.ok === false)) {
      this._notifyToolFailure(thread, eventPayload, sequence);
    }
  
    try { emitConnectorSynced({ connectorId: connection?.connector?.id || connection?.connectorId || null, threadId: payload?.threadId || null, sessionId: payload?.sessionId || null, eventType: String(payload?.event?.type || payload?.type || 'run.event').slice(0, 64) }); } catch (_) {}
  }

  _notifyHook(event) {
    try {
      // Lazy require keeps the hub import graph free of notification modules
      // during schema/bootstrap tests.
      const { notifyHookEvent } = require('./hook-notify');
      Promise.resolve(notifyHookEvent(event)).catch(() => {});
    } catch (_) {}
  }

  _rememberOnce(set, key) {
    if (!key) return true;
    if (set.has(key)) return false;
    set.add(key);
    if (set.size > 2000) set.delete(set.values().next().value);
    return true;
  }

  _rememberRecap(threadId, runId, status, summary) {
    if (!threadId || !runId) return;
    const key = `${threadId}:${runId}`;
    this.recapByRun.set(key, { status, summary, at: Date.now() });
    if (this.recapByRun.size > 2000) {
      this.recapByRun.delete(this.recapByRun.keys().next().value);
    }
  }

  _notifyToolFailure(thread, payload, sequence) {
    const callId = payload.call_id || `seq_${sequence}`;
    if (!this._rememberOnce(this.notifiedToolFailures, `${thread.id}:${callId}`)) return;
    this._notifyHook({
      userId: thread.user_id,
      harness: 'blora_agent',
      event: 'tool_use_failure',
      sessionId: thread.daemon_session_id,
      sessionTitle: thread.title,
      toolName: payload.tool || null,
      detail: { error: String(payload.error || '工具执行失败') },
    });
  }

  _notifyRunTerminal(thread, status, runId, requestId) {
    if (!this._rememberOnce(this.notifiedRunTerminals, `${thread.id}:${runId || requestId}:${status}`)) return;
    // The completion review sends its own notification with the summary. Do not
    // follow it with the generic "任务完成/任务出错" copy for the same run. The
    // entry is cleared when the run starts again, so a later resume/failure
    // still produces the normal terminal notification.
    if (runId && this.recapByRun.has(`${thread.id}:${runId}`)) return;
    const failed = status !== 'succeeded';
    this._notifyHook({
      userId: thread.user_id,
      harness: 'blora_agent',
      event: failed ? 'response_stop_failure' : 'response_stop',
      sessionId: thread.daemon_session_id,
      sessionTitle: thread.title,
      detail: failed ? {
        message: status === 'interrupted' ? '运行已中断，需要人工核查' : status === 'cancelled' ? '运行已取消' : '运行失败',
      } : {},
    });
  }

  async _persistCanonicalEvent(client, threadId, type, payload, sequence, runId = null) {
    if (['recap.feedback', 'recap.completed', 'recap.failed'].includes(type)) {
      const status = type === 'recap.failed' ? 'failed' : type === 'recap.feedback' ? 'incomplete' : payload.status;
      if (!['completed', 'paused', 'impossible', 'incomplete', 'failed'].includes(status)) return;
      const list = values => Array.isArray(values) ? values.filter(v => typeof v === 'string').slice(0, 20) : [];
      const meta = { runId, status, cycle: Number(payload.cycle) || 1,
        reasons: list(payload.reasons), remaining: list(payload.remaining), evidence: list(payload.evidence),
        neededFromUser: String(payload.needed_from_user || '') };
      await client.query(`INSERT INTO agent_messages (thread_id, role, content, tool_calls, connector_sequence)
        VALUES ($1, 'recap', $2, $3::jsonb, $4)`,
      [threadId, String(payload.summary || ''), JSON.stringify(meta), sequence]);
      return;
    }
    if (type === 'user.input' && typeof payload.text === 'string') {
      // Ledger runs already inserted their prompt when the CR route received
      // it; matching content only gains the event cursor. TUI-origin runs have
      // no such row, so this is where their prompt enters the transcript.
      await this._persistHistoryUserInput(client, threadId, payload.text, sequence,
        this._normalizeRuntimeAttachments(payload.attachments));
    } else if (type === 'assistant.delta' && typeof payload.text === 'string') {
      // Only consecutive deltas share one row. A tool call or thinking block
      // ends the segment, so the next text starts a new assistant row after it.
      const last = await client.query(`SELECT id, role FROM agent_messages
        WHERE thread_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE`, [threadId]);
      if (last.rows[0]?.role === 'assistant') {
        await client.query(`UPDATE agent_messages SET content = COALESCE(content, '') || $1, connector_sequence = $2 WHERE id = $3`,
          [payload.text, sequence, last.rows[0].id]);
      } else if (payload.text.trim() !== '') {
        await client.query(`INSERT INTO agent_messages (thread_id, role, content, connector_sequence) VALUES ($1, 'assistant', $2, $3)`, [threadId, payload.text, sequence]);
      }
    } else if (type === 'assistant.message.completed' && typeof payload.text === 'string') {
      const last = await client.query(`SELECT id, role FROM agent_messages
        WHERE thread_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE`, [threadId]);
      if (last.rows[0]?.role === 'assistant') {
        await client.query(`UPDATE agent_messages SET content = $1, connector_sequence = $2 WHERE id = $3`, [payload.text, sequence, last.rows[0].id]);
      } else if (payload.text.trim() !== '') {
        await client.query(`INSERT INTO agent_messages (thread_id, role, content, connector_sequence) VALUES ($1, 'assistant', $2, $3)`, [threadId, payload.text, sequence]);
      }
    } else if (type === 'plan.updated') {
      // The latest plan replaces the whole checklist and is not part of the
      // transcript, so store it on the thread for reloads and live rendering.
      await client.query(`UPDATE agent_threads SET plan = $1::jsonb WHERE id = $2`,
        [JSON.stringify(payload), threadId]);
    } else if (type === 'tool.requested') {
      const toolName = typeof payload.tool === 'string' && payload.tool
        ? payload.tool.slice(0, 200)
        : 'tool';
      const callId = typeof payload.call_id === 'string' && isSafeId(payload.call_id) ? payload.call_id : null;
      const meta = JSON.stringify({ arguments: payload.arguments ?? null, status: 'running' });
      const existing = callId
        ? await client.query(`SELECT id FROM agent_messages
            WHERE thread_id = $1 AND role = 'tool' AND tool_call_id = $2 ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [threadId, callId])
        : null;
      if (existing?.rows[0]) {
        await client.query(`UPDATE agent_messages
            SET tool_name = $1, tool_calls = $2, content = '', connector_sequence = $3 WHERE id = $4`,
          [toolName, meta, sequence, existing.rows[0].id]);
      } else {
        await client.query(
          `INSERT INTO agent_messages (thread_id, role, content, tool_call_id, tool_name, tool_calls, connector_sequence)
           VALUES ($1, 'tool', '', $2, $3, $4, $5)`,
          [threadId, callId, toolName, meta, sequence]
        );
      }
    } else if (type === 'tool.output' && (typeof payload.text === 'string' || Array.isArray(payload.attachments))) {
      const callId = typeof payload.call_id === 'string' && isSafeId(payload.call_id) ? payload.call_id : null;
      const existing = callId
        ? await client.query(`SELECT id, content, attachments FROM agent_messages
            WHERE thread_id = $1 AND role = 'tool' AND tool_call_id = $2 ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [threadId, callId])
        : await client.query(`SELECT id, content, attachments FROM agent_messages
            WHERE thread_id = $1 AND role = 'tool' ORDER BY id DESC LIMIT 1 FOR UPDATE`, [threadId]);
      if (existing.rows[0]) {
        const content = `${existing.rows[0].content || ''}${payload.text || ''}`.slice(0, 200_000);
        const incoming = this._normalizeRuntimeAttachments(payload.attachments);
        const prevRaw = existing.rows[0].attachments;
        const prev = Array.isArray(prevRaw) ? prevRaw : [];
        const merged = [...prev];
        for (const item of incoming || []) {
          if (!merged.some(entry => (item.id && entry.id === item.id) || (item.path && entry.path === item.path))) {
            merged.push(item);
          }
        }
        await client.query(`UPDATE agent_messages SET content = $1, attachments = $2::jsonb, connector_sequence = $3 WHERE id = $4`,
          [content, merged.length ? JSON.stringify(merged.slice(0, 20)) : null, sequence, existing.rows[0].id]);
      }
    } else if (type === 'tool.completed' || type === 'tool.failed') {
      const callId = typeof payload.call_id === 'string' && isSafeId(payload.call_id) ? payload.call_id : null;
      const existing = callId
        ? await client.query(`SELECT id, tool_calls FROM agent_messages
            WHERE thread_id = $1 AND role = 'tool' AND tool_call_id = $2 ORDER BY id DESC LIMIT 1 FOR UPDATE`,
          [threadId, callId])
        : await client.query(`SELECT id, tool_calls FROM agent_messages
            WHERE thread_id = $1 AND role = 'tool' ORDER BY id DESC LIMIT 1 FOR UPDATE`, [threadId]);
      if (existing.rows[0]) {
        const raw = existing.rows[0].tool_calls;
        const meta = raw && typeof raw === 'object' ? { ...raw } : {};
        meta.status = type === 'tool.completed'
          ? (payload.ok === false ? 'failed' : 'succeeded')
          : 'failed';
        if (type === 'tool.failed' && typeof payload.error === 'string') {
          meta.error = payload.error.slice(0, 4000);
        }
        await client.query(`UPDATE agent_messages SET tool_calls = $1, connector_sequence = $2 WHERE id = $3`,
          [JSON.stringify(meta), sequence, existing.rows[0].id]);
      }
    } else if (type === 'assistant.reasoning' && typeof payload.text === 'string' && payload.text) {
      // Models may emit an empty text delta before their thinking. That empty
      // assistant row would otherwise sit above the reasoning and make replay
      // show the answer before the thoughts. Drop it and start the answer row
      // after the thinking instead.
      await client.query(`DELETE FROM agent_messages
        WHERE thread_id = $1 AND role = 'assistant' AND btrim(COALESCE(content, '')) = ''
          AND id > COALESCE((SELECT MAX(id) FROM agent_messages WHERE thread_id = $1 AND role = 'user'), 0)`,
      [threadId]);
      const last = await client.query(`SELECT id, role FROM agent_messages
        WHERE thread_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE`, [threadId]);
      if (last.rows[0]?.role === 'reasoning') {
        await client.query(`UPDATE agent_messages SET content = COALESCE(content, '') || $1, connector_sequence = $2 WHERE id = $3`,
          [payload.text, sequence, last.rows[0].id]);
      } else {
        await client.query(
          `INSERT INTO agent_messages (thread_id, role, content, connector_sequence) VALUES ($1, 'reasoning', $2, $3)`,
          [threadId, payload.text, sequence]
        );
      }
    }
  }

  _normalizeRuntimeAttachments(attachments) {
    if (!Array.isArray(attachments) || !attachments.length) return null;
    const list = [];
    for (const item of attachments.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const iso = String(item.mime || '').slice(0, 128);
      const kind = ['image', 'file', 'audio', 'video'].includes(item.kind) ? item.kind : 'file';
      const out = {
        id: item.id != null ? String(item.id).slice(0, 128) : null,
        kind,
        filename: String(item.filename || item.name || '').slice(0, 255),
        mime: iso,
        byte_size: Math.max(0, Number(item.byte_size ?? item.bytes ?? 0) || 0),
      };
      if (Number.isInteger(item.width) && item.width > 0) out.width = item.width;
      if (Number.isInteger(item.height) && item.height > 0) out.height = item.height;
      if (kind === 'image' && isSafeImagePath(item.path)) out.path = item.path;
      list.push(out);
    }
    return list.length ? list : null;
  }

  async _persistHistoryUserInput(client, threadId, text, sequence, attachments = null) {
    const last = await client.query(`SELECT id, content, connector_sequence FROM agent_messages
      WHERE thread_id = $1 AND role = 'user' ORDER BY id DESC LIMIT 1 FOR UPDATE`, [threadId]);
    const row = last.rows[0];
    const meta = Array.isArray(attachments) && attachments.length ? JSON.stringify(attachments) : null;
    if (row && row.content === text && row.connector_sequence == null) {
      await client.query('UPDATE agent_messages SET connector_sequence = $1, attachments = COALESCE($2::jsonb, attachments) WHERE id = $3',
        [sequence, meta, row.id]);
      return;
    }
    if (row && row.content === text && Number(row.connector_sequence) === sequence) {
      if (meta) await client.query('UPDATE agent_messages SET attachments = COALESCE(attachments, $1::jsonb) WHERE id = $2', [meta, row.id]);
      return;
    }
    await client.query(`INSERT INTO agent_messages (thread_id, role, content, connector_sequence, attachments)
      VALUES ($1, 'user', $2, $3, $4::jsonb)`,
    [threadId, text, sequence, meta]);
  }

  /**
   * Backfill transcript rows from a connector session. Used when binding an
   * existing local session or when a thread was also used outside CR. Events at
   * or below the thread cursor are already persisted and skipped.
   */
  async importSessionHistory(connectorId, threadId, { sessionId, after = 0, maxPages = 20, timeoutMs = 0 } = {}) {
    const connection = this.connections.get(connectorId);
    if (!connection || !connection.hello || connection.closed) return { imported: 0, offline: true };
    if (!isSafeId(sessionId)) throw Object.assign(new Error('Invalid session id'), { code: 'invalid_request', status: 400 });
    let cursor = Math.max(0, Number(after) || 0);
    let imported = 0;
    let latest = cursor;
    for (let page = 0; page < maxPages; page++) {
      const result = await this.request(connectorId, 'events.history', { sessionId, after: cursor, limit: 1000 }, timeoutMs > 0 ? { timeoutMs } : {});
      const events = Array.isArray(result?.events) ? result.events : [];
      latest = Number.isSafeInteger(result?.lastSequence) ? result.lastSequence : latest;
      if (!events.length) {
        cursor = Math.max(cursor, latest);
        break;
      }
      const client = await this.db.connect();
      let pageCursor = cursor;
      try {
        await client.query('BEGIN');
        // Live ingestion may advance the thread cursor after the page was
        // requested. Lock the row and skip everything already persisted so a
        // concurrent run never duplicates streamed text.
        const locked = await client.query('SELECT connector_sequence FROM agent_threads WHERE id = $1 FOR UPDATE', [threadId]);
        if (!locked.rows[0]) {
          await client.query('ROLLBACK');
          break;
        }
        pageCursor = Math.max(pageCursor, Number(locked.rows[0].connector_sequence) || 0);
        for (const event of events) {
          const sequence = Number(event?.sequence);
          if (!Number.isSafeInteger(sequence) || sequence <= pageCursor) continue;
          const type = typeof event?.type === 'string' ? event.type : '';
          const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {};
          if (type === 'user.input' && typeof payload.text === 'string') {
            await this._persistHistoryUserInput(client, threadId, payload.text, sequence,
              this._normalizeRuntimeAttachments(payload.attachments));
          } else {
            await this._persistCanonicalEvent(client, threadId, type, payload, sequence, event.runId);
          }
          pageCursor = sequence;
          imported += 1;
        }
        await client.query(`UPDATE agent_threads SET connector_sequence = GREATEST(connector_sequence, $1), updated_at = now() WHERE id = $2`,
          [pageCursor, threadId]);
        await client.query('COMMIT');
        cursor = pageCursor;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        Logger.warn(`[连接器] 历史回填失败 connector=${connectorId} thread=${threadId}: ${error.message}`);
        break;
      } finally { client.release(); }
      if (cursor >= latest) break;
      if (events.length < 1000) break;
    }
    return { imported, cursor, lastSequence: latest };
  }

  async _ingestRunStatus(connection, payload) {
    const thread = await this._loadThreadForConnector(connection, payload.sessionId);
    if (!thread) return;
    this._touchThreadWatcher(thread.id);
    const run = await this._loadRunForPayload(connection, thread, payload);
    const status = payload.status;
    if (status === 'running' && payload.runId) {
      this.recapByRun.delete(`${thread.id}:${payload.runId}`);
    }
    if (!run) {
      this._publish(thread.id, {
        kind: 'run.status', threadId: thread.id,
        requestId: payload.requestId || null, runId: payload.runId || null,
        status, lastSequence: Number(payload.lastSequence) || 0, external: true,
      });
      if (status === 'running') {
        this.watchRun(connection.connector.id, thread.id, thread.daemon_session_id, payload.runId || null).catch(() => {});
      } else {
        this.unwatchRun(connection.connector.id, thread.id, payload.runId || null).catch(() => {});
      }
      if (TERMINAL_RUN_STATUSES.has(status)) {
        this._notifyRunTerminal(thread, status, payload.runId, payload.requestId);
      }
      return;
    }
    if (run.run_id && payload.runId !== run.run_id) return;
    if (!TERMINAL_RUN_STATUSES.has(status) && status !== 'running') return;
    const lastSequence = Number.isSafeInteger(payload.lastSequence) ? payload.lastSequence : Number(run.last_sequence || 0);
    const updated = await this.db.query(`UPDATE agent_connector_runs
      SET run_id = COALESCE($1, run_id),
          status = CASE WHEN status = 'running' THEN $2::VARCHAR ELSE status END,
          last_sequence = GREATEST(last_sequence, $3), updated_at = now()
      WHERE id = $4 RETURNING status, run_id, last_sequence`,
    [isSafeId(payload.runId) ? payload.runId : null, status, lastSequence, run.id]);
    if (!updated.rows[0]) return;
    this._publish(thread.id, { kind: 'run.status', threadId: thread.id, requestId: payload.requestId,
      status: updated.rows[0].status, runId: updated.rows[0].run_id || run.run_id,
      lastSequence: Number(updated.rows[0].last_sequence) });
    const next = updated.rows[0].status;
    if (next !== 'running') {
      this.unwatchRun(connection.connector.id, thread.id, payload.runId || run.run_id).catch(() => {});
      this.unwatchRun(connection.connector.id, thread.id, null).catch(() => {});
    }
    if (next !== 'running' && next !== run.status) {
      this._notifyRunTerminal(thread, next, payload.runId || run.run_id, payload.requestId);
    }
  }

  async _ingestApproval(connection, payload) {
    const thread = await this._loadThreadForConnector(connection, payload.sessionId);
    if (!thread || !isSafeId(payload.runId) || !isSafeId(payload.approvalId)) return;
    this._touchThreadWatcher(thread.id);
    const run = await this.db.query(`SELECT id FROM agent_connector_runs
      WHERE thread_id = $1 AND connector_id = $2 AND run_id = $3 AND status = 'running'`, [thread.id, connection.connector.id, payload.runId]);
    this._publish(thread.id, { kind: 'approval.requested', threadId: thread.id, runId: payload.runId,
      approvalId: payload.approvalId, capability: String(payload.capability || ''), summary: String(payload.summary || ''), external: !run.rows[0] });
    if (this._rememberOnce(this.notifiedApprovals, `${thread.id}:${payload.approvalId}`)) {
      this._notifyHook({
        userId: thread.user_id,
        harness: 'blora_agent',
        event: 'notification',
        sessionId: thread.daemon_session_id,
        sessionTitle: thread.title,
        toolName: payload.capability || null,
        detail: { notificationType: 'permission_request', message: String(payload.summary || '') },
      });
    }
  }

  async _ingestInput(connection, payload) {
    const thread = await this._loadThreadForConnector(connection, payload.sessionId);
    if (!thread || !isSafeId(payload.runId) || !isSafeId(payload.inputRequestId)) return;
    this._touchThreadWatcher(thread.id);
    const run = await this.db.query(`SELECT id FROM agent_connector_runs
      WHERE thread_id = $1 AND connector_id = $2 AND run_id = $3 AND status = 'running'`, [thread.id, connection.connector.id, payload.runId]);
    this._publish(thread.id, { kind: 'input.requested', threadId: thread.id, runId: payload.runId,
      inputRequestId: payload.inputRequestId, question: String(payload.question || ''),
      options: Array.isArray(payload.options) ? payload.options.filter(item => typeof item === 'string').slice(0, 20) : [],
      questions: Array.isArray(payload.questions) ? payload.questions.filter(isPlainObject).slice(0, 6) : [],
      external: !run.rows[0] });
    if (this._rememberOnce(this.notifiedInputs, `${thread.id}:${payload.inputRequestId}`)) {
      this._notifyHook({
        userId: thread.user_id,
        harness: 'blora_agent',
        event: 'notification',
        sessionId: thread.daemon_session_id,
        sessionTitle: thread.title,
        detail: { notificationType: 'elicitation_dialog', message: String(payload.question || '') },
      });
    }
  }

  subscribe(threadId, listener) {
    let set = this.subscribers.get(threadId);
    if (!set) { set = new Set(); this.subscribers.set(threadId, set); }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size && this.subscribers.get(threadId) === set) this.subscribers.delete(threadId);
    };
  }

  _publish(threadId, payload) {
    const set = this.subscribers.get(Number(threadId));
    if (!set) return;
    for (const listener of set) { try { listener(payload); } catch (_) {} }
  }

  publish(threadId, payload) {
    this._publish(threadId, payload);
  }

  isOnline(connectorId) {
    const connection = this.connections.get(connectorId);
    return !!connection && connection.hello && !connection.closed && connection.ws.readyState === WebSocket.OPEN;
  }

  connectorVersion(connectorId) {
    const connection = this.connections.get(connectorId);
    return connection?.hello && !connection.closed ? connection.connectorVersion || null : null;
  }

  connectorCapabilities(connectorId) {
    return this.isOnline(connectorId) ? Array.from(this.connections.get(connectorId).remoteCapabilities || []) : [];
  }

  supportsCapability(connectorId, capability) {
    const connection = this.connections.get(connectorId);
    return !!connection?.hello && !connection.closed
      && connection.remoteCapabilities?.has(capability) === true;
  }

  async request(connectorId, method, params = {}, options = {}) {
    const connection = this.connections.get(connectorId);
    if (!connection || !connection.hello || connection.closed || connection.ws.readyState !== WebSocket.OPEN) {
      const error = new Error('连接器当前离线');
      error.code = 'connector_offline';
      error.status = 409;
      throw error;
    }
    if (!CONNECTOR_RELAY_METHODS.includes(method)) {
      throw Object.assign(new Error('Unsupported connector method'), { code: 'unsupported_capability', status: 400 });
    }
    const id = options.id || `req_${randomUUID()}`;
    if (!isSafeId(id)) throw Object.assign(new Error('Invalid request id'), { code: 'invalid_request', status: 400 });
    const frame = JSON.stringify({ type: 'request', id, method, params });
    if (Buffer.byteLength(frame) > MAX_CONNECTOR_FRAME_BYTES) {
      throw Object.assign(new Error('连接器请求过大'), { code: 'frame_too_large', status: 413 });
    }
    const timeoutMs = Math.max(1, Math.min(Number(options.timeoutMs) || REQUEST_TIMEOUT_MS, REQUEST_TIMEOUT_MS));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = connection.pending.get(id);
        if (!pending || pending.method !== method) return;
        connection.pending.delete(id);
        const error = new Error('连接器请求超时');
        error.code = 'request_timeout';
        error.status = 504;
        reject(error);
      }, timeoutMs);
      // A connector can echo a stale response id from an earlier connection
      // attempt. Never let that satisfy a new relay RPC.
      if (connection.pending.has(id)) {
        clearTimeout(timer);
        const error = new Error('连接器请求标识冲突');
        error.code = 'request_conflict';
        error.status = 409;
        reject(error);
        return;
      }
      timer.unref?.();
      connection.pending.set(id, { resolve, reject, timer, method });
      if (!this._send(connection, frame)) {
        clearTimeout(timer);
        connection.pending.delete(id);
        const error = new Error('连接器当前离线');
        error.code = 'connector_offline';
        error.status = 409;
        reject(error);
      }
    });
  }

  async disconnect(connectorId, reason = 'connector revoked') {
    const connection = this.connections.get(connectorId);
    if (!connection) return;
    connection.closed = true;
    for (const terminal of connection.terminals?.values() || []) terminal.finish('offline');
    try { connection.ws.close(1008, reason); } catch (_) {}
  }

  async _heartbeat() {
    const now = Date.now();
    for (const [connectorId, connection] of this.connections) {
      if (connection.closed) continue;
      if (!connection.hello && now - connection.lastActivity > REQUEST_TIMEOUT_MS) {
        try { connection.ws.close(1008, 'hello timeout'); } catch (_) {}
        continue;
      }
      if (now - connection.lastActivity > IDLE_TIMEOUT_MS) {
        try { connection.ws.terminate(); } catch (_) {}
        continue;
      }
      if (connection.hello) {
        if (now - (connection.lastServerPing || 0) < HEARTBEAT_MS - 1000) continue;
        if ([...connection.pending.values()].some(item => item.method === 'ping')) continue;
        connection.lastServerPing = now;
        const id = `req_ping_${randomUUID()}`;
        connection.pending.set(id, {
          resolve() {}, reject() {}, method: 'ping', timer: setTimeout(() => {
            connection.pending.delete(id);
            try { connection.ws.terminate(); } catch (_) {}
          }, REQUEST_TIMEOUT_MS),
        });
        if (!this._send(connection, { type: 'request', id, method: 'ping', params: { ts: now } })) {
          const pending = connection.pending.get(id);
          if (pending) clearTimeout(pending.timer);
          connection.pending.delete(id);
        }
      }
    }
  }

  async _onClose(connection) {
    if (connection.cleanupDone) return;
    connection.cleanupDone = true;
    for (const terminal of connection.terminals?.values() || []) terminal.finish('offline');
    connection.closed = true;
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Object.assign(new Error('连接器连接已断开'), { code: 'connector_offline', status: 409 }));
    }
    connection.pending.clear();
    const wasCurrent = this.connections.get(connection.connector.id) === connection;
    if (wasCurrent) this.connections.delete(connection.connector.id);
    // A replacement deliberately closes the old socket. Its close must not
    // interrupt runs that the new live connection is about to own.
    if (!wasCurrent) return;
    const connectorId = connection.connector.id;
    const userId = connection.connector.userId;
    this._clearOfflineTimer(connectorId);
    const timer = setTimeout(() => {
      this.offlineTimers.delete(connectorId);
      if (!this.connections.has(connectorId)) {
        void this._handleOffline(connectorId, userId);
      }
    }, this.offlineGraceMs);
    timer.unref?.();
    this.offlineTimers.set(connectorId, timer);
  }

  _clearOfflineTimer(connectorId) {
    const timer = this.offlineTimers.get(connectorId);
    if (!timer) return;
    clearTimeout(timer);
    this.offlineTimers.delete(connectorId);
  }

  async watchThread(connectorId, threadId, sessionId, ttlMs = 2 * 60 * 60 * 1000) {
    if (!this.isOnline(connectorId) || !isSafeId(sessionId)) return null;
    const key = `thread:${connectorId}:${threadId}`;
    const existing = this.threadWatchers.get(key);
    if (existing) {
      this._armThreadWatcher(existing, ttlMs);
      return existing;
    }
    const thread = await this.db.query('SELECT connector_sequence FROM agent_threads WHERE id = $1', [threadId]);
    const after = Number(thread.rows[0]?.connector_sequence) || 0;
    const watcher = { connectorId, threadId, subscriptionId: null, timer: null };
    this.threadWatchers.set(key, watcher);
    try {
      const subscribed = await this.request(connectorId, 'events.subscribe', { sessionId, after });
      if (!subscribed?.subscriptionId || !isSafeId(subscribed.subscriptionId)) {
        this.threadWatchers.delete(key);
        return null;
      }
      watcher.subscriptionId = subscribed.subscriptionId;
      this._armThreadWatcher(watcher, ttlMs);
      return watcher;
    } catch (_) {
      this.threadWatchers.delete(key);
      return null;
    }
  }

  _armThreadWatcher(watcher, ttlMs = 2 * 60 * 60 * 1000) {
    if (watcher.timer) clearTimeout(watcher.timer);
    watcher.timer = setTimeout(() => { void this.unwatchThread(watcher.connectorId, watcher.threadId); }, ttlMs);
    watcher.timer.unref?.();
  }

  _touchThreadWatcher(threadId) {
    for (const watcher of this.threadWatchers.values()) {
      if (watcher.threadId === threadId) this._armThreadWatcher(watcher);
    }
  }

  async unwatchThread(connectorId, threadId) {
    const key = `thread:${connectorId}:${threadId}`;
    const watcher = this.threadWatchers.get(key);
    if (!watcher) return;
    this.threadWatchers.delete(key);
    if (watcher.timer) clearTimeout(watcher.timer);
    if (watcher.subscriptionId && this.isOnline(connectorId)) {
      await this.request(connectorId, 'events.unsubscribe', { subscriptionId: watcher.subscriptionId }).catch(() => {});
    }
  }

  _clearThreadWatchers(connectorId) {
    for (const [key, watcher] of this.threadWatchers) {
      if (!key.startsWith(`thread:${connectorId}:`)) continue;
      if (watcher.timer) clearTimeout(watcher.timer);
      this.threadWatchers.delete(key);
    }
  }

  async watchRun(connectorId, threadId, sessionId, runId) {
    if (!this.isOnline(connectorId) || !isSafeId(sessionId)) return null;
    const key = `${connectorId}:${threadId}:${runId || 'session'}`;
    if (this.runWatchers.has(key)) return this.runWatchers.get(key);
    const thread = await this.db.query('SELECT connector_sequence FROM agent_threads WHERE id = $1', [threadId]);
    const after = Number(thread.rows[0]?.connector_sequence) || 0;
    const watcher = { subscriptionId: null, timer: null };
    this.runWatchers.set(key, watcher);
    try {
      const subscribed = await this.request(connectorId, 'events.subscribe', {
        sessionId,
        ...(runId ? { runId } : {}),
        after,
      });
      if (!subscribed?.subscriptionId || !isSafeId(subscribed.subscriptionId)) {
        this.runWatchers.delete(key);
        return null;
      }
      watcher.subscriptionId = subscribed.subscriptionId;
      // Safety valve for a connector that never reports a terminal status.
      watcher.timer = setTimeout(() => { void this.unwatchRun(connectorId, threadId, runId); }, 6 * 60 * 60 * 1000);
      watcher.timer.unref?.();
      return watcher;
    } catch (_) {
      this.runWatchers.delete(key);
      return null;
    }
  }

  async unwatchRun(connectorId, threadId, runId) {
    const key = `${connectorId}:${threadId}:${runId || 'session'}`;
    const watcher = this.runWatchers.get(key);
    if (!watcher) return;
    this.runWatchers.delete(key);
    if (watcher.timer) clearTimeout(watcher.timer);
    if (watcher.subscriptionId && this.isOnline(connectorId)) {
      await this.request(connectorId, 'events.unsubscribe', { subscriptionId: watcher.subscriptionId }).catch(() => {});
    }
  }

  _clearRunWatchers(connectorId) {
    for (const [key, watcher] of this.runWatchers) {
      if (!key.startsWith(`${connectorId}:`)) continue;
      if (watcher.timer) clearTimeout(watcher.timer);
      this.runWatchers.delete(key);
    }
  }

  async _reconcileConnectorRuns(connection) {
    const connectorId = connection.connector.id;
    const userId = connection.connector.userId;
    const rows = (await this.db.query(
      `SELECT r.id, r.thread_id, r.request_id, r.run_id, r.status,
              t.daemon_session_id, t.connector_sequence
         FROM agent_connector_runs r
         JOIN agent_threads t ON t.id = r.thread_id
        WHERE r.connector_id = $1 AND r.user_id = $2
          AND r.status IN ('running', 'interrupted') AND r.reviewed_at IS NULL
        ORDER BY r.id DESC LIMIT 50`,
      [connectorId, userId]
    )).rows;
    for (const row of rows) {
      if (this.connections.get(connectorId) !== connection) return;
      let remote;
      try {
        remote = await this.request(connectorId, 'runs.status', {
          sessionId: row.daemon_session_id,
          requestId: row.request_id,
        });
      } catch (error) {
        if (['run_not_found', 'request_not_found', 'session_not_found'].includes(error?.code)
          || error?.status === 404) {
          // The daemon no longer knows this run. A running row is genuinely
          // unconfirmable; ask for review instead of staying "running" forever.
          if (row.status === 'running') {
            await this.db.query(`UPDATE agent_connector_runs SET status = 'interrupted', updated_at = now()
              WHERE id = $1 AND status = 'running'`, [row.id]);
            this._publish(row.thread_id, { kind: 'run.status', threadId: row.thread_id,
              requestId: row.request_id, runId: row.run_id, status: 'interrupted',
              reason: 'run_not_found', recovered: true });
          }
        }
        continue;
      }
      const status = remote?.status;
      if (!TERMINAL_RUN_STATUSES.has(status) && status !== 'running') continue;
      let updated = 0;
      if (status === 'running' && row.status === 'interrupted') {
        const restored = await this.db.query(
          `UPDATE agent_connector_runs SET status = 'running', updated_at = now()
            WHERE id = $1 AND status = 'interrupted'
              AND NOT EXISTS (SELECT 1 FROM agent_connector_runs o
                               WHERE o.thread_id = $2 AND o.status = 'running')`,
          [row.id, row.thread_id]
        );
        updated = restored.rowCount;
      } else if (status !== 'running' && row.status !== status) {
        const finished = await this.db.query(
          `UPDATE agent_connector_runs SET status = $1, updated_at = now()
            WHERE id = $2 AND status IN ('running', 'interrupted')`,
          [status, row.id]
        );
        updated = finished.rowCount;
      }
      if (status === 'running' && row.status === 'interrupted' && !updated) continue;
      if (updated || row.status === 'running') {
        try {
          await this.importSessionHistory(connectorId, row.thread_id, {
            sessionId: row.daemon_session_id,
            after: Number(row.connector_sequence) || 0,
            maxPages: 10,
          });
        } catch (_) {}
        const effectiveRunId = remote?.runId || row.run_id;
        if (status === 'running') {
          await this.watchRun(connectorId, row.thread_id, row.daemon_session_id, effectiveRunId);
        } else {
          await this.unwatchRun(connectorId, row.thread_id, effectiveRunId);
        }
        this._publish(row.thread_id, { kind: 'run.status', threadId: row.thread_id,
          requestId: row.request_id, runId: effectiveRunId, status,
          lastSequence: Number(remote?.lastSequence) || 0, recovered: true });
      }
    }
  }

  async _handleOffline(connectorId, userId) {
    this._clearRunWatchers(connectorId);
    this._clearThreadWatchers(connectorId);
    const closedAt = new Date();
    await this._markConnectorInterrupted(connectorId, userId).catch((error) => {
      Logger.warn(`[连接器] 断线状态更新失败 connector=${connectorId}: ${error.message}`);
    });
    await this.db.query('UPDATE agent_connectors SET last_seen_at = $1 WHERE id = $2',
      [closedAt, connectorId]).catch(() => {});
  }

  async _markConnectorInterrupted(connectorId, userId) {
    const result = await this.db.query(`UPDATE agent_connector_runs SET status = 'interrupted', updated_at = now()
      WHERE connector_id = $1 AND user_id = $2 AND status = 'running'
      RETURNING thread_id, request_id, run_id`, [connectorId, userId]);
    for (const row of result.rows) this._publish(row.thread_id, { kind: 'run.status', threadId: row.thread_id,
      requestId: row.request_id, runId: row.run_id, status: 'interrupted', reason: 'connector_offline' });
  }

  async close() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
    this.offlineTimers.clear();
    for (const watcher of this.threadWatchers.values()) {
      if (watcher.timer) clearTimeout(watcher.timer);
    }
    this.threadWatchers.clear();
    if (this.httpServer) this.httpServer.off('upgrade', this._onUpgrade);
    for (const connection of this.connections.values()) {
      if (!connection.cleanupDone) {
        await this._handleOffline(connection.connector.id, connection.connector.userId);
      }
      connection.closed = true;
      try { connection.ws.close(1001, 'server stopped'); } catch (_) {}
    }
    this.connections.clear();
    this.subscribers.clear();
    if (this.wss) await new Promise((resolve) => this.wss.close(() => resolve()));
    this.wss = null;
    this.httpServer = null;
  }
}

const hub = new ConnectorHub();

module.exports = {
  hub,
  ConnectorHub,
  WS_PATH,
  REQUEST_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  sha256,
  safeEqualHex,
};
