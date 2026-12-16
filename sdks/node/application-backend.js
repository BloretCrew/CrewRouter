import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "./index.js";

const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
const publicText = new Set(["assistant.delta", "assistant.message.completed"]);

function browserEvent(event) {
  const { sequence, type, run_id } = event;
  let payload = null;
  if (event.visibility === "user" && publicText.has(type)) payload = { text: event.payload.text };
  if (type === "tool.completed") payload = { tool: event.payload.tool, ok: event.payload.ok };
  return { sequence, type, run_id, payload };
}

function snapshotView(sessionId, projection) {
  return { id: sessionId, last_sequence: projection.last_sequence,
    transcript: projection.transcript.flatMap(item => ["User", "Assistant"].flatMap(kind => (
      item[kind] ? [{ role: kind.toLowerCase(), text: item[kind].text }] : []
    ))),
  };
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new HttpError(415, "expected JSON");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, "request too large");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error();
    return value;
  } catch { throw new HttpError(400, "invalid JSON body"); }
}

async function loadLedger(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return {}; }
}

export function createApplicationBackend({ origin, authenticate, dataDirectory, agentOptions, createAgent,
  authorizeApproval = () => false, prefix = "/api/blora", decisionTimeoutMs = 30_000 }) {
  if (!/^https?:$/.test(new URL(origin).protocol) || new URL(origin).origin !== origin
      || typeof authenticate !== "function" || !dataDirectory
      || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(prefix)) {
    throw new TypeError("expected an application origin, API prefix, auth and data directory");
  }
  if (!(typeof agentOptions === "function" && createAgent === undefined)
      && !(typeof createAgent === "function" && agentOptions === undefined)) {
    throw new TypeError("expected exactly one of agentOptions or createAgent");
  }
  const tenants = new Map();
  const shutdown = new AbortController();
  const directory = resolve(dataDirectory);
  let closing;

  function tenantFor(principal) {
    if (!tenants.has(principal)) {
      const opening = (async () => {
        const folder = join(directory, createHash("sha256").update(principal).digest("hex"));
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const path = join(folder, "requests.json");
        const ledger = await loadLedger(path);
        const tenant = { ledger, pending: new Map(), queue: Promise.resolve() };
        tenant.serial = work => {
          const result = tenant.queue.then(work);
          tenant.queue = result.catch(() => {});
          return result;
        };
        tenant.save = async () => {
          await writeFile(`${path}.tmp`, JSON.stringify(ledger), { mode: 0o600 });
          await rename(`${path}.tmp`, path);
        };
        let changed = false;
        for (const runs of Object.values(ledger)) {
          for (const record of Object.values(runs)) {
            if (record.status === "running") { record.status = "interrupted"; changed = true; }
          }
        }
        if (changed) await tenant.save();
        function decision(kind, details) {
          const id = kind === "approval" ? details.approvalId : details.requestId;
          if (shutdown.signal.aborted || typeof id !== "string" || !identifier.test(id)) return null;
          const key = `${details.sessionId}:${kind}:${id}`;
          if (tenant.pending.has(key)) return null;
          return new Promise(resolve => {
            const finish = answer => {
              clearTimeout(timer);
              tenant.pending.delete(key);
              resolve(answer);
            };
            const timer = setTimeout(() => finish(null), decisionTimeoutMs);
            tenant.pending.set(key, { kind, id, details, finish });
          });
        }
        const callbacks = {
          onApproval: details => decision("approval", details),
          onQuestion: details => decision("input", details),
        };
        if (createAgent) {
          tenant.agent = await createAgent(principal, callbacks);
        } else {
          const options = await agentOptions(principal);
          if (!options?.provider || (options.profile && options.profile !== "web"
              && (typeof options.workspace !== "string" || !isAbsolute(options.workspace)))) {
            throw new Error("configure a provider and an absolute dedicated workspace for workspace profiles");
          }
          tenant.agent = await Agent.start({ ...options, profile: options.profile ?? "web",
            persistence: { kind: "file", path: join(folder, "sessions.sqlite") },
            callbacks: { approval: "manual", question: "manual" }, ...callbacks,
          });
        }
        tenant.active = new Map();
        return tenant;
      })();
      tenants.set(principal, opening);
      opening.catch(() => tenants.delete(principal));
    }
    return tenants.get(principal);
  }

  async function handle(request, response) {
    try {
      if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
      const url = new URL(request.url, origin);
      if (url.origin !== origin || !url.pathname.startsWith(`${prefix}/`)) throw new HttpError(404, "not found");
      if (request.headers.authorization || request.headers["x-blora-daemon-control"]) {
        throw new HttpError(400, "bearer and daemon control headers are not accepted");
      }
      if (request.headers.origin && request.headers.origin !== origin) throw new HttpError(403, "invalid Origin");
      const post = request.method === "POST";
      if (post && (request.headers.origin !== origin || request.headers["x-blora-app-request"] !== "1")) {
        throw new HttpError(403, "invalid application request");
      }
      if (!post && request.method !== "GET") throw new HttpError(405, "method not allowed");
      const principal = await authenticate(request);
      if (typeof principal !== "string" || !principal) throw new HttpError(401, "authentication required");
      if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
      const [resource, sessionId, action, requestId, extra, ...rest] = url.pathname.slice(prefix.length + 1).split("/");
      if (resource !== "sessions" || rest.length || [sessionId, requestId].some(id => id !== undefined && !identifier.test(id))) {
        throw new HttpError(404, "not found");
      }
      const tenant = await tenantFor(principal);
      if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
      if (!sessionId) {
        if (!post) {
          const sessions = await tenant.agent.listSessions();
          if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
          return json(response, 200, sessions.map(session => ({ id: session.sessionId, title: session.title })));
        }
        const body = await readJson(request);
        if (Object.keys(body).some(key => key !== "title") || (body.title !== undefined && typeof body.title !== "string")) {
          throw new HttpError(400, "only title is accepted; workspace and permissions are server configured");
        }
        if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
        const created = await tenant.agent.createSession({ title: body.title });
        if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
        return json(response, 201, { id: created.id });
      }
      let session;
      try {
        session = await tenant.agent.openSession(sessionId);
      } catch (error) {
        if (error?.data?.kind === "session_not_found" || error?.data?.kind === "not_found") throw new HttpError(404, "session not found");
        throw error;
      }
      if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
      const keyOf = id => `request:${id}`;
      const sessionKey = `session:${sessionId}`;
      const runs = () => tenant.ledger[sessionKey] ?? {};
      if (!post && !action) {
        const projection = await session.project();
        if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
        return json(response, 200, snapshotView(sessionId, projection));
      }
      if (!post && action === "events" && !requestId) {
        let cursor = Number(url.searchParams.get("after") ?? 0);
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new HttpError(400, "invalid cursor");
        const disconnected = new AbortController();
        response.once("close", () => disconnected.abort());
        const signal = AbortSignal.any([disconnected.signal, shutdown.signal]);
        response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
        response.flushHeaders();
        while (!signal.aborted) {
          const events = await session.events(cursor, { limit: 100 });
          for (const event of events) {
            if (signal.aborted) break;
            if (event.sequence !== cursor + 1) throw new Error("non-contiguous event log");
            cursor = event.sequence;
            await new Promise((resolve, reject) => response.write(`id: ${cursor}\ndata: ${JSON.stringify(browserEvent(event))}\n\n`, error => error ? reject(error) : resolve()));
          }
          if (events.length < 100) await delay(250, undefined, { signal }).catch(() => {});
        }
        return response.end();
      }
      if (!post && action === "pending" && !requestId) {
        return json(response, 200, [...tenant.pending.values()].filter(item => item.details.sessionId === sessionId)
          .map(({ kind, id, details }) => ({ kind, id, details: kind === "approval" ? { capability: details.capability }
            : { question: details.question, options: details.options, questions: details.questions } })));
      }
      if (post && action === "pending" && requestId && ["approval", "input"].includes(extra)) {
        const body = await readJson(request);
        const key = `${sessionId}:${extra}:${requestId}`;
        const item = tenant.pending.get(key);
        if (!item) throw new HttpError(404, "no pending decision");
        if (extra === "approval" && typeof body.allow !== "boolean") throw new HttpError(400, "expected allow boolean");
        if (extra === "input" && body.answer !== null && typeof body.answer !== "string") throw new HttpError(400, "expected answer or null");
        const answer = extra === "approval" ? body.allow && await Promise.resolve()
          .then(() => authorizeApproval(principal, item.details)).catch(() => false) : body.answer;
        if (shutdown.signal.aborted || tenant.pending.get(key) !== item) throw new HttpError(409, "decision expired");
        item.finish(extra === "approval" ? answer === true : answer);
        return json(response, 200, { resolved: true });
      }
      if (post && action === "cancel" && !requestId) {
        await tenant.serial(async () => {
          const active = tenant.active.get(sessionId);
          if (!active) throw new HttpError(409, "session has no active request");
          await active.run.cancel();
        });
        return json(response, 200, { cancelled: true });
      }
      if (action !== "runs") throw new HttpError(404, "not found");
      if (!post && requestId && !extra) {
        const record = runs()[keyOf(requestId)];
        if (!record) throw new HttpError(404, "request not found");
        const { digest, ...view } = record;
        return json(response, 200, view);
      }
      if (post && requestId && extra === "cancel") {
        await tenant.serial(async () => {
          const active = tenant.active.get(sessionId);
          if (!active || active.requestId !== requestId) throw new HttpError(409, "request is not active");
          await active.run.cancel();
        });
        return json(response, 200, { cancelled: true });
      }
      if (post && requestId && extra === "review") {
        const body = await readJson(request);
        await tenant.serial(async () => {
          const record = runs()[keyOf(requestId)];
          if (record?.status !== "interrupted" || body.reviewed !== true) throw new HttpError(409, "interruption review required");
          record.reviewed = true;
          await tenant.save();
        });
        return json(response, 200, { reviewed: true });
      }
      if (!post || requestId) throw new HttpError(404, "not found");
      const body = await readJson(request);
      if (typeof body.prompt !== "string" || !body.prompt.trim() || typeof body.request_id !== "string" || !identifier.test(body.request_id)) {
        throw new HttpError(400, "expected prompt and request_id");
      }
      const digest = createHash("sha256").update(body.prompt).digest("hex");
      await tenant.serial(async () => {
        const key = keyOf(body.request_id);
        if (shutdown.signal.aborted) throw new HttpError(503, "agent backend is closing");
        const records = tenant.ledger[sessionKey] ??= {};
        if (records[key]) {
          if (records[key].digest !== digest) throw new HttpError(409, "request ID already used for different input");
          return;
        }
        if (Object.values(records).some(item => item.status === "running" || (item.status === "interrupted" && !item.reviewed))) {
          throw new HttpError(409, "session busy or interrupted request requires review");
        }
        const record = records[key] = { request_id: body.request_id, digest, status: "running" };
        await tenant.save();
        try {
          const run = await session.run(body.prompt);
          record.run_id = run.id;
          tenant.active.set(sessionId, { run, requestId: body.request_id });
          const outcome = (async () => {
            for await (const _event of run.events()) {}
            return run.wait();
          })();
          const settled = outcome.then(result => finish(
            result.status === "completed" ? "succeeded" : result.status === "cancelled" ? "cancelled" : "failed",
          ), () => finish("interrupted"));
          tenant.active.get(sessionId).settled = settled;
          void settled.catch(() => {});
          function finish(status) {
            return tenant.serial(async () => {
              tenant.active.delete(sessionId);
              for (const item of tenant.pending.values()) {
                if (item.details.sessionId === sessionId && item.details.runId === run.id) item.finish(null);
              }
              record.status = status;
              await tenant.save();
            });
          }
          await tenant.save();
        } catch (error) {
          record.status = "interrupted";
          await tenant.save();
          throw error;
        }
      });
      return json(response, 202, { request_id: body.request_id });
    } catch (error) {
      if (response.headersSent) return response.end();
      return json(response, error.status ?? 500, { error: error.status ? error.message : "application agent failed" });
    }
  }

  return { handle, close() {
    return closing ??= (async () => {
      shutdown.abort();
      await Promise.allSettled([...tenants.values()].map(async opening => {
        const tenant = await opening;
        for (const item of tenant.pending.values()) item.finish(null);
        await tenant.queue;
        const active = [...tenant.active.values()];
        await tenant.agent.close();
        await Promise.allSettled(active.map(item => item.settled));
        await tenant.queue;
      }));
    })();
  } };
}
