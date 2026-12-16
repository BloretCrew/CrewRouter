// SPDX-License-Identifier: GPL-3.0-or-later

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { resolveWorkerPath } from "./worker-platform.js";

const MAX_FRAME = 1024 * 1024;
const MAX_HISTORY_BYTES = 4 * MAX_FRAME;
const MAX_EVENTS = 512;
const MAX_SESSIONS = 64;
const MAX_RUNS = 128;
const namePattern = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const constructionKey = Symbol("embedded worker verified");

export class EmbeddedError extends Error {
  constructor(message) {
    super(message);
    this.name = "EmbeddedError";
  }
}

function encode(value) {
  const line = Buffer.from(JSON.stringify(value) + "\n");
  if (line.length > MAX_FRAME) throw new EmbeddedError("Worker request exceeds frame limit");
  return line;
}

async function* readFrames(stream) {
  let pending = Buffer.alloc(0);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      if (pending.length + part.length >= MAX_FRAME) throw new EmbeddedError("Worker response exceeds frame limit");
      pending = pending.length ? Buffer.concat([pending, part]) : part;
      if (end < 0) break;
      let frame;
      try { frame = JSON.parse(decoder.decode(pending)); }
      catch { throw new EmbeddedError("Invalid worker response"); }
      pending = Buffer.alloc(0);
      start = end + 1;
      yield frame;
    }
  }
  if (pending.length) throw new EmbeddedError("Truncated worker response");
}

function abortable(signal, callback) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return callback();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function launch(binary, signal) {
  signal.throwIfAborted();
  const child = spawn(binary, [], { cwd: "/", env: {}, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  const exited = new Promise(resolve => {
    child.once("error", () => resolve(false));
    child.once("exit", code => resolve(code === 0));
  });
  child.stdin.on("error", () => {});
  const terminate = () => child.kill("SIGKILL");
  signal.addEventListener("abort", terminate, { once: true });
  return { child, exited, dispose() {
    signal.removeEventListener("abort", terminate);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (child.exitCode === null && child.signalCode === null) terminate();
    return exited;
  } };
}

function checkReady(frame) {
  if (frame?.type !== "ready" || frame.protocol !== 1) {
    throw new EmbeddedError("Restricted worker did not establish sandbox protocol v1");
  }
}

function send(child, frame) {
  const data = encode(frame);
  return new Promise((resolve, reject) => child.stdin.write(data, error => error ? reject(error) : resolve()));
}

function prepareTools(tools) {
  if (!Array.isArray(tools) || tools.length > 32) throw new EmbeddedError("Expected at most 32 host tools");
  const entries = new Map();
  for (const tool of tools) {
    if (!tool || !namePattern.test(tool.name ?? "") || entries.has(tool.name) || typeof tool.validate !== "function"
      || typeof tool.execute !== "function" || (tool.authorize !== undefined && typeof tool.authorize !== "function")
      || tool.inputSchema?.type !== "object") throw new EmbeddedError("Invalid embedded host tool declaration");
    const definition = { name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema };
    entries.set(tool.name, { ...tool, definition: JSON.parse(encode(definition).toString()) });
  }
  return entries;
}

function assertPositiveInteger(value, max, name) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new EmbeddedError(`Invalid ${name}`);
}

export class EmbeddedAgent {
  #binary;
  #options;
  #tools;
  #sessions = new Map();
  #active = new Set();
  #closed = false;

  static async start(options) {
    if (options?.mode !== "embedded" || typeof options.provider !== "function" || typeof options.model !== "string"
      || !options.model.trim() || (options.systemPrompt !== undefined && typeof options.systemPrompt !== "string")) {
      throw new EmbeddedError("Embedded mode requires a model and a host provider callback");
    }
    if (typeof AbortSignal.any !== "function") throw new EmbeddedError("Embedded mode requires Node.js 18.17 or newer");
    const config = { ...options, maxTurns: options.maxTurns ?? 8, timeoutMs: options.timeoutMs ?? 120_000 };
    assertPositiveInteger(config.maxTurns, 16, "maxTurns");
    assertPositiveInteger(config.timeoutMs, 600_000, "timeoutMs");
    const tools = prepareTools(options.tools ?? []);
    const binary = resolveWorkerPath();
    const process = launch(binary, AbortSignal.timeout(5000));
    try {
      const frames = readFrames(process.child.stdout);
      checkReady((await frames.next()).value);
    } finally { await process.dispose(); }
    return new EmbeddedAgent(constructionKey, binary, config, tools);
  }

  constructor(key, binary, options, tools) {
    if (key !== constructionKey) throw new EmbeddedError("Use EmbeddedAgent.start()");
    this.#binary = binary;
    this.#options = options;
    this.#tools = tools;
  }

  get capabilities() { return Object.freeze(["sessions.memory", "runs.cancel", "events.history", "tools.host"]); }

  #requireOpen() {
    if (this.#closed) throw new EmbeddedError("Embedded agent is closed");
  }

  async createSession({ title = null } = {}) {
    this.#requireOpen();
    if (this.#sessions.size >= MAX_SESSIONS) throw new EmbeddedError("Embedded session limit reached");
    if (title !== null && (typeof title !== "string" || title.length > 1024)) throw new EmbeddedError("Invalid session title");
    const state = { id: `ses_${randomUUID()}`, title, messages: [], events: [], bytes: 0, sequence: 0,
      runs: new Map(), active: null, notify: new EventEmitter() };
    this.#sessions.set(state.id, state);
    return this.#session(state);
  }

  async listSessions() {
    this.#requireOpen();
    return [...this.#sessions.values()].map(state => this.#summary(state));
  }

  async openSession(id) {
    this.#requireOpen();
    const state = this.#sessions.get(id);
    if (!state) throw new EmbeddedError("Embedded session not found");
    return this.#session(state);
  }

  #summary(state) {
    return { id: state.id, title: state.title, status: state.active ? "running" : "idle", last_sequence: state.sequence };
  }

  #emit(state, run, event) {
    const entry = { ...structuredClone(event), sequence: ++state.sequence, run_id: run.runId };
    const size = Buffer.byteLength(JSON.stringify(entry));
    state.events.push({ entry, size });
    state.bytes += size;
    while (state.events.length > MAX_EVENTS || state.bytes > MAX_HISTORY_BYTES) state.bytes -= state.events.shift().size;
    state.notify.emit("change");
  }

  #session(state) {
    return Object.freeze({
      id: state.id,
      snapshot: async () => ({ ...this.#summary(state), transcript: structuredClone(state.messages) }),
      run: async (prompt, options) => this.#startRun(state, prompt, options),
      runByRequestId: requestId => {
        const run = state.runs.get(requestId);
        if (!run) throw new EmbeddedError("Embedded run not found");
        return run.handle;
      },
      cancelActiveRun: async () => state.active?.cancel(),
      events: options => this.#events(state, options),
    });
  }

  async *#events(state, { after = 0, signal } = {}) {
    if (!Number.isSafeInteger(after) || after < 0 || after > state.sequence) throw new EmbeddedError("Invalid embedded event cursor");
    while (!this.#closed) {
      signal?.throwIfAborted();
      if (after < (state.events[0]?.entry.sequence ?? state.sequence + 1) - 1) throw new EmbeddedError("Embedded event cursor expired");
      const next = state.events.find(item => item.entry.sequence > after);
      if (next) {
        after = next.entry.sequence;
        yield structuredClone(next.entry);
      } else await once(state.notify, "change", { signal });
    }
  }

  #startRun(state, prompt, { requestId = randomUUID() } = {}) {
    this.#requireOpen();
    if (typeof prompt !== "string" || !prompt.trim() || typeof requestId !== "string" || !requestId || requestId.length > 200) {
      throw new EmbeddedError("Invalid embedded run request");
    }
    if (Buffer.byteLength(prompt) >= MAX_FRAME) throw new EmbeddedError("Prompt exceeds frame limit");
    const fingerprint = createHash("sha256").update(prompt).digest("hex");
    const previous = state.runs.get(requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new EmbeddedError("Request ID already used for another prompt");
      return previous.handle;
    }
    if (state.active || this.#active.size >= 4 || state.runs.size >= MAX_RUNS) throw new EmbeddedError("Embedded run limit reached");
    const start = { type: "start", protocol: 1, model: this.#options.model, systemPrompt: this.#options.systemPrompt ?? "",
      maxTurns: this.#options.maxTurns, tools: [...this.#tools.values()].map(tool => tool.definition), messages: state.messages, prompt };
    encode(start);
    const controller = new AbortController();
    const run = { runId: `run_${randomUUID()}`, fingerprint, status: "running", controller, result: {} };
    const status = () => ({ session_id: state.id, request_id: requestId, run_id: run.runId, status: run.status, ...run.result });
    const cancel = () => { if (run.status === "running") controller.abort(); };
    run.handle = Object.freeze({ requestId, status: async () => status(), wait: async () => { await run.done; return status(); }, cancel: async () => cancel() });
    state.active = { cancel };
    this.#active.add(run);
    this.#emit(state, run, { type: "run.started", payload: { requestId } });
    run.done = this.#execute(state, run, start).finally(() => {
      state.active = null;
      this.#active.delete(run);
      const kind = run.status === "succeeded" ? "completed" : run.status;
      this.#emit(state, run, { type: `run.${kind}`, payload: run.result });
    });
    state.runs.set(requestId, run);
    return run.handle;
  }

  async #execute(state, run, start) {
    const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(this.#options.timeoutMs)]);
    let process;
    try {
      process = launch(this.#binary, signal);
      const { child } = process;
      const frames = readFrames(child.stdout);
      checkReady((await frames.next()).value);
      await send(child, start);
      let id = 0;
      for await (const frame of frames) {
        signal.throwIfAborted();
        switch (frame?.type) {
          case "event":
            if (typeof frame.event?.type !== "string") throw new EmbeddedError("Invalid worker event");
            this.#emit(state, run, frame.event);
            break;
          case "model_request":
          case "tool_request":
            if (frame.id !== ++id) throw new EmbeddedError("Invalid worker callback ID");
            await send(child, await this.#callback(frame, signal));
            break;
          case "done":
            if (typeof frame.text !== "string" || !Array.isArray(frame.messages)) throw new EmbeddedError("Invalid worker outcome");
            child.stdin.end();
            if (!(await process.exited)) throw new EmbeddedError("Restricted worker exited unsuccessfully");
            signal.throwIfAborted();
            state.messages = frame.messages;
            run.status = "succeeded";
            run.result = { finalText: frame.text };
            return;
          case "error": throw new EmbeddedError("Restricted worker rejected the run");
          default: throw new EmbeddedError("Unexpected restricted worker message");
        }
      }
      throw new EmbeddedError("Restricted worker exited without an outcome");
    } catch (error) {
      if (run.controller.signal.aborted) run.status = "cancelled";
      else {
        run.status = "failed";
        run.result = { error: signal.aborted ? "Embedded run timed out" : error instanceof EmbeddedError ? error.message : "Embedded worker I/O failed" };
      }
    } finally { await process?.dispose(); }
  }

  async #callback(frame, signal) {
    const { id } = frame;
    try {
      if (frame.type === "model_request") {
        const { text = "", toolCalls = [] } = await abortable(signal, () => this.#options.provider({
          model: frame.model, messages: frame.messages, tools: frame.tools, signal,
        }));
        const result = { type: "model_result", id, text, toolCalls };
        encode(result);
        return result;
      }
      const tool = this.#tools.get(frame.name);
      if (!tool) throw new EmbeddedError("Undeclared host tool");
      const result = await abortable(signal, async () => {
        const input = structuredClone(frame.input);
        if (tool.validate(structuredClone(input)) !== true) throw new EmbeddedError("Invalid host tool input");
        if (tool.authorize && await tool.authorize(structuredClone(input), { signal }) !== true) {
          throw new EmbeddedError("Host tool authorization denied");
        }
        signal.throwIfAborted();
        const output = await tool.execute(input, { signal });
        if (typeof output !== "string") throw new EmbeddedError("Host tool must return text");
        return { type: "tool_result", id, output, isError: false };
      });
      encode(result);
      return result;
    } catch {
      signal.throwIfAborted();
      return { type: "callback_error", id, message: "Host callback denied or failed" };
    }
  }

  async close() {
    this.#closed = true;
    for (const state of this.#sessions.values()) state.notify.emit("change");
    const active = [...this.#active];
    for (const run of active) run.controller.abort();
    await Promise.all(active.map(run => run.done));
    this.#sessions.clear();
  }
}
