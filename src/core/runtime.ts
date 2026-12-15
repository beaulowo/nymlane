import type { SetupMixTunnelOpts } from '@nymproject/mix-fetch';
import { BypassMonitor, installEgressGuard, type EgressGuardHandle } from './egress-guard.js';
import { FlowError } from './errors.js';
import { MixTransport } from './mix-transport.js';
import type {
  BlockedGuardAttempt,
  EgressEvent,
  RuntimePhase,
} from './types.js';

export interface ShieldedRuntimeOptions {
  setup?: SetupMixTunnelOpts;
  onEgress?: (event: EgressEvent) => void;
}

/**
 * Owns the lifecycle that makes the routing claim true:
 *   monitor starts -> tunnel sets up -> tunnel hosts freeze -> app phase + guard.
 * Flows only ever receive `runtime.transport`, which is mixnet-only.
 */
export class ShieldedRuntime {
  readonly transport: MixTransport;
  readonly monitor: BypassMonitor;
  readonly events: EgressEvent[] = [];
  readonly blockedAttempts: BlockedGuardAttempt[] = [];
  phase: RuntimePhase = 'boot';

  private guard: EgressGuardHandle | null = null;
  private started = false;
  private closed = false;

  constructor(options: ShieldedRuntimeOptions = {}) {
    this.transport = new MixTransport({
      setup: options.setup,
      onEgress: (event) => {
        this.events.push(event);
        try {
          options.onEgress?.(event);
        } catch {
          // Telemetry/UI hooks cannot affect routing.
        }
      },
    });
    this.monitor = new BypassMonitor({ getPhase: () => this.phase });
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closed) throw new FlowError('ShieldedRuntime cannot restart after close');
    this.monitor.start();
    this.phase = 'setup';
    try {
      await this.transport.start();
    } catch (error) {
      this.phase = 'boot';
      this.monitor.stop();
      throw error;
    }
    this.monitor.freezeTunnelHosts();
    this.phase = 'app';
    this.guard = installEgressGuard({
      allowedHosts: this.monitor.tunnelHosts,
      onBlocked: (attempt) => this.blockedAttempts.push(attempt),
    });
    this.started = true;
  }

  /**
   * Call after every flow. Any native connection outside the tunnel hosts, or any
   * blocked direct attempt during a flow, means the privacy invariant was violated.
   */
  assertClean(): void {
    if (this.monitor.violations.length > 0) {
      const hosts = [...new Set(this.monitor.violations.map((v) => `${v.host}:${v.port}`))];
      throw new FlowError(`Bypass detected in app phase: ${hosts.join(', ')}`);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.guard) {
      this.guard.restore();
      this.guard = null;
    }
    this.phase = 'teardown';
    await this.transport.close();
    this.monitor.stop();
  }

  snapshot() {
    return {
      phase: this.phase,
      tunnel: this.transport.snapshot(),
      tunnelHosts: [...this.monitor.tunnelHosts],
      connections: this.monitor.connections,
      violations: this.monitor.violations,
      blockedAttempts: this.blockedAttempts,
      events: this.events,
    };
  }
}
