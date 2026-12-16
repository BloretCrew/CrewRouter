import type { EventEnvelope } from "./index.js";
import type { DaemonAgent } from "./local.js";

export const CONNECTOR_PROTOCOL_VERSION: "1.0";

export interface ConnectorTransport {
  send(message: unknown): void;
  onMessage(handler: (message: unknown) => void): void | (() => void);
  onClose(handler: (reason?: unknown) => void): void | (() => void);
  close?(): void | Promise<void>;
}

export interface ConnectorInfo {
  id: string;
  name: string;
  version?: string;
}

export interface ConnectorLimits {
  maxPromptBytes?: number;
  maxEventBatch?: number;
  heartbeatMs?: number;
  requestTimeoutMs?: number;
  pollMs?: number;
}

export interface ConnectorHostOptions {
  daemon: DaemonAgent;
  transport: ConnectorTransport;
  connector: ConnectorInfo;
  limits?: ConnectorLimits;
}

export interface ConnectorRunEventPayload {
  sessionId: string;
  runId: string | null;
  requestId: string | null;
  sequence: number;
  event: EventEnvelope;
}

export class ConnectorHost {
  constructor(options: ConnectorHostOptions);
  readonly closed: boolean;
  readonly capabilities: readonly string[];
  start(): Promise<void>;
  close(): Promise<void>;
}

export function createConnectorHost(options: ConnectorHostOptions): ConnectorHost;
