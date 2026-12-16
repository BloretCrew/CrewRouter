// SPDX-License-Identifier: GPL-3.0-or-later

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class BrowserAgentError extends Error {
  constructor(message, status, options) {
    super(message, options);
    this.name = "BrowserAgentError";
    this.status = status;
  }
}

function identifier(value, label) {
  if (typeof value !== "string" || !value || value === "." || value === ".."
    || /[/\\\p{Cc}]/u.test(value)) throw new BrowserAgentError(`invalid ${label}`);
  return encodeURIComponent(value);
}

export class BrowserAgent {
  #base;
  #fetch;
  #headers;
  #closed = false;
  #lifetime = new AbortController();

  static connect({ baseUrl = "/api/blora", fetch = globalThis.fetch?.bind(globalThis), headers = {} } = {}) {
    if (typeof fetch !== "function") throw new BrowserAgentError("Fetch API is unavailable");
    const url = new URL(baseUrl, globalThis.location?.origin ?? "http://localhost");
    if (globalThis.location && url.origin !== globalThis.location.origin) {
      throw new BrowserAgentError("browser agent API must be same-origin");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new BrowserAgentError("application agent API must use HTTP or HTTPS");
    }
    const appHeaders = new Headers(headers);
    if (url.username || url.password || url.search || url.hash || appHeaders.has("Authorization")
        || appHeaders.has("X-Blora-Daemon-Control") || appHeaders.has("Proxy-Authorization")) {
      throw new BrowserAgentError("application API does not accept URL credentials or bearer/control headers");
    }
    return new BrowserAgent(url, fetch, Object.fromEntries(appHeaders));
  }

  constructor(base, fetch, headers) {
    this.#base = base.href.replace(/\/$/, "");
    this.#fetch = fetch;
    this.#headers = Object.freeze({ ...headers });
  }

  async #request(path, { method = "GET", body, signal } = {}) {
    if (this.#closed) throw new BrowserAgentError("browser agent is closed");
    const base = new URL(this.#base);
    const endpoint = new URL(`${this.#base}${path}`);
    if (!path.startsWith("/") || endpoint.origin !== base.origin
        || !endpoint.pathname.startsWith(`${base.pathname.replace(/\/$/, "")}/`)) {
      throw new BrowserAgentError("invalid application API path");
    }
    const response = await this.#fetch(endpoint.href, {
      method,
      credentials: "same-origin",
      redirect: "error",
      headers: { ...this.#headers, accept: "application/json, text/event-stream", "x-blora-app-request": "1",
        ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: combinedSignal(signal, this.#lifetime.signal),
    });
    if (!response.ok) throw new BrowserAgentError(`application agent API failed (HTTP ${response.status})`, response.status);
    return response;
  }

  async requestJson(path, options) {
    try { return await (await this.#request(path, options)).json(); }
    catch (error) {
      if (options?.signal?.aborted) throw options.signal.reason;
      if (error instanceof BrowserAgentError) throw error;
      throw new BrowserAgentError("invalid application agent API response", undefined, { cause: error });
    }
  }

  async *stream(path, { signal } = {}) {
    const response = await this.#request(path, { signal });
    if (response.headers.get("content-type")?.split(";", 1)[0].trim() !== "text/event-stream" || !response.body) {
      throw new BrowserAgentError("expected an application SSE stream");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
          if (boundary.index > 8 * 1024 * 1024) throw new BrowserAgentError("application SSE frame exceeds size limit");
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
            .map(line => line.slice(5).replace(/^ /, "")).join("\n");
          if (data) yield JSON.parse(data);
        }
        if (buffer.length > 8 * 1024 * 1024) throw new BrowserAgentError("application SSE frame exceeds size limit");
        if (done) break;
      }
      if (buffer.trim()) throw new BrowserAgentError("truncated application SSE frame");
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  listSessions() { return this.requestJson("/sessions"); }

  async createSession({ title } = {}) {
    const result = await this.requestJson("/sessions", { method: "POST", body: { title } });
    if (typeof result.id !== "string") throw new BrowserAgentError("invalid session response");
    return this.openSession(result.id);
  }

  async openSession(id) {
    if (this.#closed) throw new BrowserAgentError("browser agent is closed");
    const session = new BrowserSession(this, id);
    await session.snapshot();
    return session;
  }

  get closed() { return this.#closed; }

  close() { this.#closed = true; this.#lifetime.abort(); }
}

function combinedSignal(signal, lifetime) {
  return signal ? AbortSignal.any([signal, lifetime]) : lifetime;
}

export class BrowserSession {
  constructor(agent, id) {
    this.agent = agent;
    this.id = id;
    this.path = `/sessions/${identifier(id, "session id")}`;
  }

  snapshot() { return this.agent.requestJson(this.path); }

  run(prompt, { requestId = crypto.randomUUID() } = {}) {
    identifier(requestId, "request id");
    return this.agent.requestJson(`${this.path}/runs`, {
      method: "POST",
      body: { prompt, request_id: requestId },
    }).then(() => new BrowserRun(this.agent, this.path, requestId));
  }

  runByRequestId(requestId) {
    return new BrowserRun(this.agent, this.path, requestId);
  }

  listPending() { return this.agent.requestJson(`${this.path}/pending`); }

  resolveApproval(id, allow) {
    return this.agent.requestJson(`${this.path}/pending/${identifier(id, "approval id")}/approval`, {
      method: "POST", body: { allow },
    });
  }

  answerInput(id, answer) {
    return this.agent.requestJson(`${this.path}/pending/${identifier(id, "input id")}/input`, {
      method: "POST", body: { answer },
    });
  }

  async *events({ after = 0, signal, reconnect = false } = {}) {
    if (!Number.isSafeInteger(after) || after < 0) throw new BrowserAgentError("invalid event cursor");
    let failures = 0;
    do {
      try {
        for await (const event of this.agent.stream(`${this.path}/events?after=${after}`, { signal })) {
          if (!event || event.sequence !== after + 1) throw new BrowserAgentError("gap in application events");
          after = event.sequence;
          failures = 0;
          yield event;
        }
      } catch (error) {
        if (!reconnect || signal?.aborted || this.agent.closed || error.status || failures >= 5) throw error;
      }
      if (reconnect) {
        if (++failures > 5) throw new BrowserAgentError("unable to resume application events");
        await pause(250 * failures, signal);
      }
    } while (reconnect);
  }

  async cancelActiveRun() {
    return this.agent.requestJson(`${this.path}/cancel`, { method: "POST", body: {} });
  }
}

export class BrowserRun {
  constructor(agent, sessionPath, requestId) {
    this.agent = agent;
    this.sessionPath = sessionPath;
    this.requestId = requestId;
  }

  status({ signal } = {}) {
    return this.agent.requestJson(`${this.sessionPath}/runs/${identifier(this.requestId, "request id")}`, { signal });
  }

  cancel() {
    return this.agent.requestJson(`${this.sessionPath}/runs/${identifier(this.requestId, "request id")}/cancel`, {
      method: "POST", body: {},
    });
  }

  acknowledgeInterruption() {
    return this.agent.requestJson(`${this.sessionPath}/runs/${identifier(this.requestId, "request id")}/review`, {
      method: "POST", body: { reviewed: true },
    });
  }

  async wait({ timeoutMs = 300_000, signal } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), timeoutMs);
    const combined = combinedSignal(signal, controller.signal);
    try {
      while (true) {
        if (combined.aborted) throw combined.reason;
        const result = await this.status({ signal: combined });
        if (TERMINAL.has(result.status)) return result;
        if (result.status !== "running") throw new BrowserAgentError("unknown application run status");
        await pause(250, combined);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
