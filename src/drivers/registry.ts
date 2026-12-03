import type { AgentHarnessId, HarnessDescriptor } from '../domain.js';
import type { AgentSessionDriver, DriverCallbacks } from '../agent-driver.js';
import { HttpError } from '../errors.js';

export type DriverFactory = (callbacks: DriverCallbacks) => AgentSessionDriver;

export interface HarnessProbeContext {
  customExecutablePath?: string;
  agentDir: string;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
}

export type HarnessProbe = (context: HarnessProbeContext) => Promise<HarnessDescriptor>;

export class DriverRegistry {
  private readonly drivers = new Map<AgentHarnessId, DriverFactory>();
  private readonly probes = new Map<AgentHarnessId, HarnessProbe>();

  registerDriver(harness: AgentHarnessId, factory: DriverFactory): void {
    this.drivers.set(harness, factory);
  }

  hasDriver(harness: AgentHarnessId): boolean {
    return this.drivers.has(harness);
  }

  registeredHarnesses(): AgentHarnessId[] {
    return [...this.drivers.keys()];
  }

  createDriver(harness: AgentHarnessId, callbacks: DriverCallbacks): AgentSessionDriver {
    const factory = this.drivers.get(harness);
    if (!factory) {
      throw new HttpError(501, `Harness driver "${harness}" is not registered on this server`);
    }
    return factory(callbacks);
  }

  registerProbe(harness: AgentHarnessId, probe: HarnessProbe): void {
    this.probes.set(harness, probe);
  }

  getProbe(harness: AgentHarnessId): HarnessProbe | undefined {
    return this.probes.get(harness);
  }
}
