// SPDX-License-Identifier: GPL-3.0-or-later

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { Agent as HttpAgent, request as requestHttp } from "node:http";
import { Agent as HttpsAgent, request as requestHttps } from "node:https";
import { isIP } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const REQUIRED = ["sessions.read", "sessions.create", "runs.status", "events.history"];
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const MAX_FRAME = 8 * 1024 * 1024;

export class DaemonError extends Error {
  constructor(message, status, cause, kind) {
    super(message, { cause });
    this.name = "DaemonError";
    this.status = status;
    this.kind = kind;
  }
}

// Derive a stable error kind from the server's `prefix: kind` text or a JSON
// `{error}` body. Unknown bodies fall back to the status class.
function failureKind(status, detail) {
  let text = detail.trim();
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.error === "string") text = parsed.error;
  } catch {}
  const stable = /^[a-z_]+:\s*([a-z0-9_]+)$/i.exec(text);
  if (stable) return stable[1].toLowerCase();
  return { 401: "unauthorized", 403: "forbidden", 404: "not_found",
    409: "conflict", 413: "payload_too_large", 429: "capacity_exhausted",
    503: "unavailable" }[status] ?? "request_failed";
}

function localOrigin(endpoint) {
  if (typeof endpoint !== "string") throw new DaemonError("A loopback endpoint is required");
  const match = /^http:\/\/(127(?:\.\d{1,3}){3}|\[::1\]):(\d{1,5})\/?$/.exec(endpoint);
  if (!match || (match[1] !== "[::1]" && isIP(match[1]) !== 4) || +match[2] < 1 || +match[2] > 65535) {
    throw new DaemonError("Daemon endpoint must be HTTP on an explicit numeric loopback address and port");
  }
  return new URL(endpoint).origin;
}

function remoteOrigin(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { throw new DaemonError("Invalid remote gateway URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new DaemonError("Remote gateway must be an HTTPS origin without credentials, path, query, or fragment");
  }
  return url.origin;
}

async function readPrivate(home, name) {
  const file = await open(join(home, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 || stat.size > 4096) {
      throw new DaemonError(`Invalid private daemon file: ${name}`);
    }
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > 4096) throw new DaemonError(`Daemon file is too large: ${name}`);
    return bytes.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

function segment(value) {
  if (typeof value !== "string" || !value || value === "." || value === ".." || /[/\\\p{Cc}]/u.test(value)) {
    throw new DaemonError("Invalid daemon path identifier");
  }
  return encodeURIComponent(value);
}

function validateSequence(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new DaemonError("Invalid daemon event sequence");
  return value;
}

async function* frames(body) {
  let buffer = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        if (boundary.index > MAX_FRAME) throw new DaemonError("Daemon event frame exceeds limit");
        const data = buffer.slice(0, boundary.index).split(/\r?\n/)
          .filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).replace(/^ /, "")).join("\n");
        buffer = buffer.slice(boundary.index + boundary[0].length);
        if (data) {
          try { yield JSON.parse(data); }
          catch (error) {
            if (error instanceof SyntaxError) throw new DaemonError("Invalid daemon event JSON");
            throw error;
          }
        }
      }
      if (buffer.length > MAX_FRAME) throw new DaemonError("Daemon event frame exceeds limit");
    }
  } finally {
    body.destroy();
  }
}

export class DaemonAgent {
  #origin;
  #token;
  #abort = new AbortController();
  #http;
  #remote;
  #prefix;
  #capabilities;

  static async connect(options) {
    if (options?.mode !== "local" && options?.mode !== "remote") throw new DaemonError("Select local or remote daemon mode explicitly");
    if (typeof AbortSignal.any !== "function") throw new DaemonError("Daemon connections require Node.js 18.17 or newer");
    const remote = options.mode === "remote";
    let { endpoint, token } = options;
    if (remote) {
      if (options.home !== undefined || token !== undefined || typeof options.getToken !== "function") {
        throw new DaemonError("Remote gateway requires its own getToken callback, not local credentials");
      }
      token = options.getToken;
    } else if (options.home !== undefined) {
      if (endpoint !== undefined || token !== undefined) throw new DaemonError("Specify home or endpoint and token, not both");
      if (!process.getuid || !constants.O_NOFOLLOW) {
        throw new DaemonError("Discovery is unavailable on this platform; provide an explicit endpoint and token");
      }
      const stat = await lstat(options.home);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
        throw new DaemonError("Daemon home must be a private, user-owned directory");
      }
      const record = JSON.parse(await readPrivate(options.home, "daemon.json"));
      if (record.protocol_version !== 1) throw new DaemonError("Unsupported daemon discovery protocol");
      endpoint = `http://${record.endpoint}`;
      token = (await readPrivate(options.home, "daemon.control")).trim();
    }
    const agent = new DaemonAgent(endpoint, token, remote);
    try {
      const health = await agent.#json(`${agent.#prefix}/health`, { authenticated: remote });
      const service = remote ? "blora-sdk-gateway" : "blora-daemon";
      if (health?.service !== service || health.protocol_version !== 1 || health.status !== "ready"
        || !Array.isArray(health.capabilities) || REQUIRED.some(item => !health.capabilities.includes(item))) {
        throw new DaemonError("Incompatible Blora daemon protocol or capabilities");
      }
      await agent.listSessions();
      agent.#capabilities = Object.freeze([...health.capabilities]);
      return agent;
    } catch (error) {
      agent.close();
      throw error;
    }
  }

  constructor(endpoint, token, remote) {
    this.#remote = remote;
    this.#origin = remote ? remoteOrigin(endpoint) : localOrigin(endpoint);
    this.#prefix = remote ? "/api/sdk/v1" : "";
    this.#token = token;
    this.#http = remote ? new HttpsAgent({ keepAlive: true, rejectUnauthorized: true }) : new HttpAgent({ keepAlive: true });
  }

  get capabilities() { return this.#capabilities; }

  supports(capability) { return Array.isArray(this.#capabilities) && this.#capabilities.includes(capability); }

  // Connector endpoints are only meaningful for a local daemon.
  connectorStatus() { return this.#json("/api/connector/status"); }
  connectorPair(server, code, name) {
    return this.#json("/api/connector/pair", { method: "POST", body: { server, code, name } });
  }
  connectorReconnect() { return this.#json("/api/connector/reconnect", { method: "POST", body: {} }); }
  connectorPause() { return this.#json("/api/connector/pause", { method: "POST", body: {} }); }
  connectorUnpair() { return this.#json("/api/connector/pair", { method: "DELETE" }); }

  async #request(path, { method = "GET", body, signal, authenticated = true } = {}) {
    this.#abort.signal.throwIfAborted();
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { accept: "application/json, text/event-stream" };
    if (authenticated) {
      const token = this.#remote ? await this.#token() : this.#token;
      if (typeof token !== "string" || token.length > 4096 || !/^[A-Za-z0-9._~-]+$/.test(token)
        || (this.#remote && !token.startsWith("blt_"))) throw new DaemonError("Invalid Blora connection credential");
      this.#abort.signal.throwIfAborted();
      headers.authorization = `Bearer ${token}`;
    }
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(payload);
    }
    const response = await new Promise((resolve, reject) => {
      const transport = this.#remote ? requestHttps : requestHttp;
      const req = transport(this.#origin + path, {
        method, headers, agent: this.#http,
        signal: AbortSignal.any([this.#abort.signal, signal ?? AbortSignal.timeout(10_000)]),
      }, resolve);
      req.on("error", error => reject(new DaemonError("Daemon connection failed", undefined, error)));
      req.end(payload);
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      let detail = "";
      try {
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > 4096) break;
          chunks.push(chunk);
        }
        detail = Buffer.concat(chunks).toString("utf8");
      } catch {}
      response.destroy();
      const text = detail.trim();
      throw new DaemonError(
        `Daemon request failed (HTTP ${response.statusCode})${text ? `: ${text}` : ""}`,
        response.statusCode, undefined, failureKind(response.statusCode, text),
      );
    }
    return response;
  }

  async #json(path, options) {
    const response = await this.#request(path, options);
    const chunks = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > 32 * 1024 * 1024) throw new DaemonError("Daemon JSON response exceeds limit");
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new DaemonError("Invalid daemon JSON response"); }
  }

  get #sessionsPath() { return this.#remote ? `${this.#prefix}/sessions` : "/api/sessions"; }

  listSessions() { return this.#json(this.#sessionsPath); }

  connectorWorkspace(method, { sessionId, path, contents, expectedRevision, processId }) {
    if (this.#remote) throw new DaemonError("Workspace access requires a local daemon", 403);
    const base = `${this.#sessionsPath}/${segment(sessionId)}`;
    switch (method) {
      case "files.list":
        return this.#json(`${base}/workspace/directory?${new URLSearchParams({ path })}`);
      case "files.read":
        return this.#json(`/api/workspace/file?${new URLSearchParams({ session: sessionId, path, editable: "true" })}`);
      case "files.write":
        return this.#json("/api/workspace/file", { method: "PUT",
          body: { session: sessionId, path, contents, expected_revision: expectedRevision } });
      case "processes.list": return this.#json(`${base}/processes`);
      case "processes.output": return this.#json(`${base}/processes/${segment(processId)}/output`);
      case "processes.kill": return this.#json(`${base}/processes/${segment(processId)}/kill`, { method: "POST", body: {} });
      default: throw new DaemonError("Unsupported workspace operation", 400);
    }
  }

  async createSession({ title, workspace, mode } = {}) {
    if (this.#remote && (workspace !== undefined || mode !== undefined)) {
      throw new DaemonError("Remote sessions use the gateway's configured workspace and mode");
    }
    const created = await this.#json(this.#sessionsPath, { method: "POST", body: { title, workspace, mode } });
    return this.#session(created.id);
  }

  async openSession(id) {
    const session = this.#session(id);
    await session.snapshot();
    return session;
  }

  #session(id) {
    const path = `${this.#sessionsPath}/${segment(id)}`;
    return Object.freeze({
      id,
      snapshot: () => this.#json(path),
      run: async (prompt, { requestId = randomUUID() } = {}) => {
        const run = this.#run(path, requestId);
        await this.#json(`${path}/runs`, { method: "POST", body: { request_id: requestId, prompt } });
        return run;
      },
      runByRequestId: requestId => this.#run(path, requestId),
      /** Legacy: cancels the run that is active now, not a historical request. */
      cancelActiveRun: () => this.#json(`${path}/cancel`, { method: "POST", body: {} }),
      /** Bounded canonical event history page, contiguous after the exclusive cursor. */
      history: ({ after = 0, limit = 100 } = {}) => {
        const cursor = validateSequence(after);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) {
          throw new DaemonError("Invalid daemon event history limit");
        }
        return this.#json(`${path}/events/history?after=${cursor}&limit=${limit}`);
      },
      pendingApprovals: async () => {
        if (this.#remote) {
          throw new DaemonError(
            "Remote SDK gateway does not expose approvals",
            undefined, undefined, "unsupported_capability",
          );
        }
        return this.#json(`/api/approvals?session=${segment(id)}`);
      },
      resolveApproval: async (approvalId, allow) => {
        if (this.#remote) {
          throw new DaemonError(
            "Remote SDK gateway does not expose approvals",
            undefined, undefined, "unsupported_capability",
          );
        }
        if (typeof allow !== "boolean") throw new DaemonError("allow must be a boolean");
        return this.#json(`/api/approvals/${segment(approvalId)}/resolve`, {
          method: "POST", body: { allow },
        });
      },
      answerInput: async (requestId, answer) => {
        if (this.#remote) {
          throw new DaemonError(
            "Remote SDK gateway does not expose questions",
            undefined, undefined, "unsupported_capability",
          );
        }
        if (typeof requestId !== "string" || !requestId) {
          throw new DaemonError("requestId must be a non-empty string");
        }
        if (answer !== null && typeof answer !== "string") {
          throw new DaemonError("answer must be a string or null");
        }
        return this.#json(`${path}/input`, { method: "POST", body: { request_id: requestId, answer } });
      },
      events: options => this.#events(path, options),
    });
  }

  #run(path, requestId) {
    const status = () => this.#json(`${path}/runs/${segment(requestId)}`);
    return Object.freeze({
      requestId, status,
      /** Cancels only this request's run; never falls back to the active run. */
      cancel: async () => {
        if (!this.#capabilities?.includes("runs.cancel_by_request")) {
          throw new DaemonError(
            "Daemon does not advertise runs.cancel_by_request; run-scoped cancellation is unavailable",
            undefined, undefined, "unsupported_capability",
          );
        }
        return this.#json(`${path}/runs/${segment(requestId)}/cancel`, { method: "POST", body: {} });
      },
      wait: async ({ timeoutMs = 300_000 } = {}) => {
        const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)]);
        while (true) {
          signal.throwIfAborted();
          const result = await this.#json(`${path}/runs/${segment(requestId)}`, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          });
          if (TERMINAL.has(result.status)) return result;
          if (result.status !== "running") throw new DaemonError("Unknown daemon run status");
          await delay(250, undefined, { signal });
        }
      },
    });
  }

  async *#events(path, { after = 0 } = {}) {
    let cursor = validateSequence(after);
    let failures = 0;
    while (!this.#abort.signal.aborted) {
      let resync = false;
      try {
        const response = await this.#request(`${path}/events?after=${cursor}`, { signal: AbortSignal.timeout(60_000) });
        if (!response.headers["content-type"]?.startsWith("text/event-stream")) {
          response.destroy();
          throw new DaemonError("Expected a daemon SSE stream");
        }
        for await (const event of frames(response)) {
          if (!event || typeof event.type !== "string") throw new DaemonError("Invalid daemon event");
          if (event.type === "snapshot") {
            if (event.payload?.cursor_reset) throw new DaemonError("Daemon no longer recognizes the event cursor");
            continue;
          }
          if (event.type === "heartbeat") { failures = 0; continue; }
          if (event.type === "resync_required") { resync = true; break; }
          const sequence = validateSequence(event.sequence);
          if (sequence <= cursor) continue;
          if (sequence !== cursor + 1) { resync = true; break; }
          cursor = sequence;
          failures = 0;
          yield event;
        }
      } catch (error) {
        if (this.#abort.signal.aborted) return;
        if ((error instanceof DaemonError && !error.cause && error.status !== 503)
          || (!(error instanceof DaemonError) && !["ECONNRESET", "ABORT_ERR", "ETIMEDOUT"].includes(error?.code))) {
          throw error;
        }
      }
      if (resync) {
        let hasMore;
        do {
          const page = await this.#json(`${path}/events/history?after=${cursor}&limit=100`);
          if (!Array.isArray(page.events) || (page.has_more && page.events.length === 0)) {
            throw new DaemonError("Invalid daemon event history page");
          }
          for (const event of page.events) {
            if (validateSequence(event.sequence) !== cursor + 1) throw new DaemonError("Gap in daemon event history");
            cursor = event.sequence;
            failures = 0;
            yield event;
          }
          hasMore = page.has_more;
        } while (hasMore && !this.#abort.signal.aborted);
      }
      if (++failures > 5) throw new DaemonError("Unable to resume daemon event stream");
      try { await delay(250 * failures, undefined, { signal: this.#abort.signal }); }
      catch (error) { if (!this.#abort.signal.aborted) throw error; }
    }
  }

  close() {
    this.#abort.abort();
    this.#http.destroy();
    this.#token = undefined;
  }
}
