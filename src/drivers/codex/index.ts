import type { DriverRegistry } from '../registry.js';
import {
  CodexSessionDriver,
  createCodexDriverFactory,
  type CodexSessionDriverOptions,
} from './codex-driver.js';
import {
  CODEX_HARNESS_CAPABILITIES,
  createCodexHarnessProbe,
  listCodexModels,
  probeCodexAuthOffline,
  probeCodexHarness,
  readCodexAccountAndLimits,
  type CodexProbeOptions,
} from './codex-probe.js';

export {
  CodexSessionDriver,
  createCodexDriverFactory,
};
export {
  CODEX_HARNESS_CAPABILITIES,
  createCodexHarnessProbe,
  listCodexModels,
  probeCodexAuthOffline,
  probeCodexHarness,
  readCodexAccountAndLimits,
};
export type * as CodexV2 from './generated/v2/index.js';

export interface RegisterCodexDriverOptions {
  driver?: CodexSessionDriverOptions;
  probe?: CodexProbeOptions;
}

export function registerCodexDriver(
  registry: DriverRegistry,
  options: RegisterCodexDriverOptions = {},
): void {
  registry.registerDriver('codex', createCodexDriverFactory(options.driver));
  registry.registerProbe('codex', createCodexHarnessProbe(options.probe));
}
