import type { EventEnvelope } from "./index.js";

export type LocalDaemonOptions = { mode: "local" } & (
  | { home: string; endpoint?: never; token?: never }
  | { endpoint: string; token: string; home?: never }
);

export interface RemoteGatewayOptions {
  mode: "remote";
  /** HTTPS origin of a dedicated SDK gateway. */
  endpoint: string;
  getToken(): string | Promise<string>;
}

export interface DaemonSessionSummary {
  id: string;
  title: string | null;
  workspace_path: string;
  mode: string;
  status: string;
  last_sequence: number;
  run_status?: string | null;
}

export interface DaemonPendingInput {
  request_id: string;
  question: string;
  options?: string[];
  questions?: unknown[];
  /** Canonical run that asked; older daemons omit it. */
  run_id?: string | null;
}

export interface DaemonSessionSnapshot extends DaemonSessionSummary {
  transcript: unknown[];
  pending_input?: DaemonPendingInput | null;
}

export interface DaemonApproval {
  id: string;
  summary: string;
  status: string;
  session_id: string;
  run_id: string | null;
  capability: string;
}

export interface DaemonEvent {
  sequence: number;
  type: string;
  payload: unknown;
  /** Present on SSE frames, not necessarily on history frames. */
  status?: string | null;
  /** Canonical history frames may also carry these fields. */
  event_id?: string;
  schema_version?: number;
  session_id?: string;
  run_id?: string | null;
  visibility?: string;
}

export interface DaemonRunStatus {
  session_id: string;
  request_id: string;
  run_id: string | null;
  status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  recovery_guidance?: unknown;
}

export interface DaemonEventHistoryPage {
  events: EventEnvelope[];
  after: number;
  next_after: number;
  has_more: boolean;
}

export interface DaemonRunCancelResult {
  cancelled: true;
  session_id: string;
  request_id: string;
  run_id: string | null;
}

export interface DaemonRun {
  readonly requestId: string;
  status(): Promise<DaemonRunStatus>;
  wait(options?: { timeoutMs?: number }): Promise<DaemonRunStatus>;
  /**
   * Cancels only this request's run. Requires the daemon capability
   * `runs.cancel_by_request`; otherwise the promise rejects without touching
   * whichever run is active. A terminal request rejects with status 409.
   */
  cancel(): Promise<DaemonRunCancelResult>;
}

export interface DaemonSession {
  readonly id: string;
  snapshot(): Promise<DaemonSessionSnapshot>;
  run(prompt: string, options?: { requestId?: string }): Promise<DaemonRun>;
  runByRequestId(requestId: string): DaemonRun;
  /** Legacy: cancels the session's current run, not a specific historical run. */
  cancelActiveRun(): Promise<{ cancelled: string }>;
  /** Bounded canonical event history; sequences are contiguous after `after`. */
  history(options?: { after?: number; limit?: number }): Promise<DaemonEventHistoryPage>;
  /** Pending approvals for this session, including their canonical run IDs. */
  pendingApprovals(): Promise<DaemonApproval[]>;
  /** Resolves one daemon approval. A 409 means the run already ended. */
  resolveApproval(id: string, allow: boolean): Promise<{ resolved: string; allow: boolean }>;
  /** Answers or dismisses (`null`) an open question. A 409 means the run already ended. */
  answerInput(requestId: string, answer: string | null): Promise<{ answered: true }>;
  /** Session-wide stream. Resume after the last sequence you processed. */
  events(options?: { after?: number }): AsyncIterableIterator<DaemonEvent>;
}

export class DaemonError extends Error {
  readonly status?: number;
  /** Stable machine-readable kind when the server error body provides one. */
  readonly kind?: string;
}

export class DaemonAgent {
  private constructor();
  static connect(options: LocalDaemonOptions | RemoteGatewayOptions): Promise<DaemonAgent>;
  readonly capabilities: readonly string[];
  connectorWorkspace(method: "files.list" | "files.read" | "files.write" | "processes.list" | "processes.output" | "processes.kill",
    params: { sessionId: string; path?: string; contents?: string; expectedRevision?: string; processId?: string }): Promise<unknown>;
  listSessions(): Promise<DaemonSessionSummary[]>;
  createSession(options?: { title?: string; workspace?: string; mode?: string }): Promise<DaemonSession>;
  openSession(id: string): Promise<DaemonSession>;
  /** Disconnects this client; does not stop the daemon or cancel runs. */
  close(): void;
}
