export interface BrowserAgentOptions {
  /** Same-origin application backend prefix; this is not the local daemon API. */
  baseUrl?: string;
  /** Injectable Fetch-compatible function for tests or application middleware. */
  fetch?: typeof fetch;
  /** Application-specific same-origin session headers; never place daemon credentials here. */
  headers?: Record<string, string>;
}

export class BrowserAgentError extends Error {
  readonly status?: number;
}

export class BrowserAgent {
  readonly closed: boolean;
  static connect(options?: BrowserAgentOptions): BrowserAgent;
  listSessions(): Promise<unknown[]>;
  createSession(options?: { title?: string }): Promise<BrowserSession>;
  openSession(id: string): Promise<BrowserSession>;
  stream(path: string, options?: { signal?: AbortSignal }): AsyncIterable<unknown>;
  close(): void;
}

export interface BrowserEvent {
  sequence: number;
  type: string;
  run_id?: string | null;
  payload: unknown;
}

export interface BrowserRunStatus {
  request_id: string;
  run_id?: string;
  status: "running" | "succeeded" | "cancelled" | "failed" | "interrupted";
  reviewed?: boolean;
}

export interface BrowserDecision {
  kind: "approval" | "input";
  id: string;
  details: Record<string, unknown>;
}

export class BrowserSession {
  readonly id: string;
  snapshot(): Promise<unknown>;
  run(prompt: string, options?: { requestId?: string }): Promise<BrowserRun>;
  runByRequestId(requestId: string): BrowserRun;
  cancelActiveRun(): Promise<{ cancelled: true }>;
  listPending(): Promise<BrowserDecision[]>;
  resolveApproval(id: string, allow: boolean): Promise<{ resolved: true }>;
  answerInput(id: string, answer: string | null): Promise<{ resolved: true }>;
  events(options?: { after?: number; signal?: AbortSignal; reconnect?: boolean }): AsyncIterable<BrowserEvent>;
}

export class BrowserRun {
  readonly requestId: string;
  status(options?: { signal?: AbortSignal }): Promise<BrowserRunStatus>;
  wait(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<BrowserRunStatus>;
  cancel(): Promise<{ cancelled: true }>;
  acknowledgeInterruption(): Promise<{ reviewed: true }>;
}
