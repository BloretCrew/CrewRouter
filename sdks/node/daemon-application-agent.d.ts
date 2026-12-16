import type {
  ApplicationAgent,
  ApplicationAgentCallbacks,
  ApplicationRun,
  ApplicationSession,
} from "./application-backend.js";
import type { RunOutcome } from "./index.js";
import type { DaemonAgent, LocalDaemonOptions, RemoteGatewayOptions } from "./local.js";

export interface DaemonApplicationAgentOptions {
  /** Poll interval used by run event iteration. Defaults to 250 ms. */
  pollMs?: number;
  /** Total wait budget for a run outcome. Defaults to 24 hours. */
  runTimeoutMs?: number;
}

/**
 * Wraps one connected DaemonAgent as the structural agent accepted by
 * `createApplicationBackend({ createAgent })`. Construct one instance per
 * principal; never derive the principal from a request body.
 *
 * Pass the `callbacks` supplied to `createAgent` so daemon approvals and
 * questions are bridged to `onApproval`/`onQuestion` for each active run.
 * Approvals without a run ID (parent-session decisions) stay on the daemon's
 * native API and are skipped.
 */
export class DaemonApplicationAgent implements ApplicationAgent {
  readonly callbacks: ApplicationAgentCallbacks;
  readonly capabilities: readonly string[];
  constructor(
    daemon: DaemonAgent,
    callbacks?: ApplicationAgentCallbacks,
    options?: DaemonApplicationAgentOptions,
  );
  static connect(
    options: LocalDaemonOptions | RemoteGatewayOptions,
    callbacks?: ApplicationAgentCallbacks,
    adapterOptions?: DaemonApplicationAgentOptions,
  ): Promise<DaemonApplicationAgent>;
  listSessions(): Promise<Array<{ sessionId: string; title: string | null }>>;
  createSession(options?: { title?: string | undefined }): Promise<ApplicationSession>;
  openSession(sessionId: string): Promise<ApplicationSession>;
  close(): Promise<void>;
}

export function createDaemonApplicationAgent(
  daemon: DaemonAgent,
  callbacks?: ApplicationAgentCallbacks,
  options?: DaemonApplicationAgentOptions,
): DaemonApplicationAgent;

export function connectDaemonApplicationAgent(
  options: LocalDaemonOptions | RemoteGatewayOptions,
  callbacks?: ApplicationAgentCallbacks,
  adapterOptions?: DaemonApplicationAgentOptions,
): Promise<DaemonApplicationAgent>;

/** ApplicationRun.cancel() requires the daemon capability `runs.cancel_by_request`. */
export type { ApplicationAgent, ApplicationAgentCallbacks, ApplicationRun, ApplicationSession, RunOutcome };