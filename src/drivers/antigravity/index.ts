import type { DriverRegistry } from '../registry.js';
import { AntigravitySessionDriver, type AntigravityDriverOptions } from './antigravity-driver.js';
import {
  antigravityHarnessProbe,
  createAntigravityHarnessProbe,
  type AntigravityProbeOptions,
} from './antigravity-probe.js';

export {
  AcpTurnTracker,
  AcpUsageTracker,
  buildAcpMcpServers,
  formatUnifiedDiff,
  mapPromptToAcpBlocks,
} from './acp-mapper.js';
export {
  AntigravitySessionDriver,
  type AntigravityDriverOptions,
} from './antigravity-driver.js';
export {
  buildAgySearchDirectories,
  createAntigravityHarnessProbe,
  inspectAntigravityAuth,
  type AntigravityProbeOptions,
} from './antigravity-probe.js';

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
