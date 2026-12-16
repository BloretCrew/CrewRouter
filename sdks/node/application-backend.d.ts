import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentOptions, EventEnvelope, RunOutcome } from "./index.js";

type Awaitable<T> = T | Promise<T>;

export interface ApplicationAgent {
  listSessions(): Awaitable<ReadonlyArray<{ sessionId: string; title?: string | null }>>;
  createSession(options: { title?: string | undefined }): Awaitable<ApplicationSession>;
  openSession(sessionId: string): Awaitable<ApplicationSession>;
  close(): Awaitable<void>;
}

export interface ApplicationSession {
  readonly id: string;
  project(): Awaitable<{
    last_sequence: number;
    transcript: ReadonlyArray<{
      User?: { text: string };
      Assistant?: { text: string };
      [kind: string]: unknown;
    }>;
  }>;
  /** Returns consecutive canonical events in ascending order after the exclusive cursor. */
  events(afterSequence: number, options: { limit: number }): Awaitable<readonly EventEnvelope[]>;
  run(prompt: string): Awaitable<ApplicationRun>;
}

export interface ApplicationRun {
  readonly id: string;
  events(): AsyncIterable<EventEnvelope> | Iterable<EventEnvelope>;
  wait(): Awaitable<RunOutcome>;
  /** Cancels only this run, even if a newer run is active in the session. */
  cancel(): Awaitable<void>;
}

export interface ApplicationAgentCallbacks {
  onApproval(request: {
    sessionId: string;
    runId: string;
    approvalId: string;
    capability?: string;
    [key: string]: unknown;
  }): Awaitable<boolean | null>;
  onQuestion(request: {
    sessionId: string;
    runId: string;
    requestId: string;
    question?: string;
    options?: readonly string[];
    questions?: readonly unknown[];
    [key: string]: unknown;
  }): Awaitable<string | null>;
}

export type ApplicationBackendOptions = {
  origin: string;
  dataDirectory: string;
  prefix?: string;
  decisionTimeoutMs?: number;
  authenticate(request: IncomingMessage): string | null | Promise<string | null>;
  authorizeApproval?(principal: string, request: Record<string, unknown>): boolean | Promise<boolean>;
} & (
  | {
      agentOptions(principal: string): AgentOptions | Promise<AgentOptions>;
      createAgent?: never;
    }
  | {
      agentOptions?: never;
      createAgent(principal: string, callbacks: ApplicationAgentCallbacks): Awaitable<ApplicationAgent>;
    }
);

export function createApplicationBackend(options: ApplicationBackendOptions): {
  handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
  close(): Promise<void>;
};
