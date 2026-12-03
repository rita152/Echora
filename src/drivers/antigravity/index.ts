import type { DriverCallbacks } from '../../agent-driver.js';
import type { DriverRegistry } from '../registry.js';
import { AntigravitySessionDriver, type AntigravityDriverOptions } from './antigravity-driver.js';
import {
  antigravityHarnessProbe,
  createAntigravityHarnessProbe,
  type AntigravityProbeOptions,
} from './antigravity-probe.js';

export * from './acp-mapper.js';
export {
  AntigravitySessionDriver,
  type AntigravityDriverOptions,
} from './antigravity-driver.js';
export {
  antigravityHarnessProbe,
  buildAgySearchDirectories,
  buildAugmentedPath,
  createAntigravityHarnessProbe,
  inspectAntigravityAuth,
  resolveAgyBinary,
  type AntigravityAuthInspection,
  type AntigravityAuthMethod,
  type AntigravityCommandOutput,
  type AntigravityProbeOptions,
} from './antigravity-probe.js';

export function createAntigravityDriver(
  callbacks: DriverCallbacks,
  options?: AntigravityDriverOptions,
): AntigravitySessionDriver {
  return new AntigravitySessionDriver(callbacks, options);
}

export function registerAntigravityDriver(
  registry: DriverRegistry,
  options?: {
    driverOptions?: AntigravityDriverOptions;
    probeOptions?: AntigravityProbeOptions;
  },
): void {
  registry.registerDriver(
    'antigravity',
    callbacks => new AntigravitySessionDriver(callbacks, options?.driverOptions),
  );
  registry.registerProbe(
    'antigravity',
    options?.probeOptions
      ? createAntigravityHarnessProbe(options.probeOptions)
      : antigravityHarnessProbe,
  );
}
