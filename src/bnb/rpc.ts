import type { ChainConfig } from './chains.js';
import { RpcError } from '../core/errors.js';
import type { Transport } from '../core/types.js';

export interface RpcCall {
  method: string;
  params?: readonly unknown[];
}

interface JsonRpcErrorShape {
  code?: number;
  message?: string;
  data?: unknown;
}

interface JsonRpcResponseItem {
  id?: number | string;
  result?: unknown;
  error?: JsonRpcErrorShape;
}

export interface RpcClientOptions {
  transport: Transport;
  chain: ChainConfig;
  flowId: string;
  timeoutMs?: number;
}

export class BnbRpcClient {
  private readonly transport: Transport;
  private readonly chain: ChainConfig;
  private readonly flowId: string;
  private readonly timeoutMs: number;

  constructor(options: RpcClientOptions) {
    this.transport = options.transport;
    this.chain = options.chain;
    this.flowId = options.flowId;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  async batch<T extends unknown[] = unknown[]>(
    calls: readonly RpcCall[],
    step: string,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    if (calls.length === 0) return [] as unknown as T;
    const payload = calls.map((call, index) => ({
      jsonrpc: '2.0',
      id: index + 1,
      method: call.method,
      params: call.params ?? [],
    }));

    const response = await this.transport.request(
      this.chain.rpcUrl,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
        timeoutMs,
      },
      {
        flowId: this.flowId,
        step,
        rpcMethods: calls.map((call) => call.method),
      },
    );

    if (response.status < 200 || response.status >= 300) {
      throw new RpcError(
        `batch(${step})`,
        `RPC endpoint ${this.chain.rpcUrl} returned HTTP ${response.status}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(response.bodyText);
    } catch (error) {
      throw new RpcError(
        `batch(${step})`,
        `RPC endpoint returned non-JSON body: ${response.bodyText.slice(0, 160)}`,
        undefined,
        undefined,
      );
    }

    const items = Array.isArray(parsed) ? (parsed as JsonRpcResponseItem[]) : [parsed as JsonRpcResponseItem];
    const byId = new Map<number | string, JsonRpcResponseItem>();
    for (const item of items) {
      if (item && (typeof item.id === 'number' || typeof item.id === 'string')) {
        byId.set(item.id, item);
      }
    }

    const results: unknown[] = [];
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i]!;
      const item = byId.get(i + 1);
      if (!item) {
        throw new RpcError(call.method, `missing JSON-RPC response item for id ${i + 1}`);
      }
      if (item.error) {
        throw new RpcError(
          call.method,
          item.error.message ?? 'unknown JSON-RPC error',
          item.error.code,
          item.error.data,
        );
      }
      if (!('result' in item)) {
        throw new RpcError(call.method, 'JSON-RPC response has neither result nor error');
      }
      results.push(item.result);
    }
    return results as T;
  }

  async call<T = unknown>(
    method: string,
    params: readonly unknown[] = [],
    step = method,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const [result] = await this.batch<[T]>([{ method, params }], step, timeoutMs);
    return result;
  }
}
