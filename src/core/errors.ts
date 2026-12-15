export class BypassBlockedError extends Error {
  readonly destination: string;
  readonly api: string;

  constructor(api: string, destination: string) {
    super(`Direct egress blocked by Nymlane guard: ${api} -> ${destination}`);
    this.name = 'BypassBlockedError';
    this.api = api;
    this.destination = destination;
  }
}

export class RoutePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoutePolicyError';
  }
}

export class TransportError extends Error {
  readonly destination: string;

  constructor(message: string, destination: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'TransportError';
    this.destination = destination;
  }
}

export class RpcError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;
  readonly method: string;

  constructor(method: string, message: string, code?: number, data?: unknown) {
    super(`${method}: ${message}`);
    this.name = 'RpcError';
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

export class FlowError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'FlowError';
  }
}
