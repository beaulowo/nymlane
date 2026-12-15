export type Route = 'mixnet' | 'clearnet';

export type RuntimePhase =
  | 'boot'
  | 'baseline'
  | 'setup'
  | 'app'
  | 'guard-selftest'
  | 'teardown';

export interface TransportRequestInit {
  method: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface TransportRequestMeta {
  flowId: string;
  step: string;
  rpcMethods?: string[];
}

export interface HttpResult {
  status: number;
  statusText: string;
  headers: Headers;
  bodyText: string;
}

export interface EgressEvent {
  flowId: string;
  step: string;
  route: Route;
  method: string;
  url: string;
  host: string;
  startedAt: string;
  durationMs: number;
  status: number | null;
  ok: boolean;
  rpcMethods?: string[];
  error?: string;
}

export interface Transport {
  readonly route: Route;
  request(
    url: string,
    init: TransportRequestInit,
    meta: TransportRequestMeta,
  ): Promise<HttpResult>;
}

export interface TcpConnectionRecord {
  phase: string;
  host: string;
  port: number;
  at: string;
}

export interface BypassViolation extends TcpConnectionRecord {
  /** The monitor is detection-only; enforcement lives in the egress guard. */
  action: 'recorded';
}

export interface BlockedGuardAttempt {
  api: string;
  destination: string;
  at: string;
}

export interface FlowProgressEvent {
  flowId: string;
  step: string;
  status: 'started' | 'done' | 'failed' | 'info';
  message?: string;
  durationMs?: number;
}

export interface FlowContext {
  transport: Transport;
  progress?: (event: FlowProgressEvent) => void;
}
