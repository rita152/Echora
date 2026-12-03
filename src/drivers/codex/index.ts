import type { DriverRegistry } from '../registry.js';
import {
  CodexSessionDriver,
  createCodexDriverFactory,
  type CodexSessionDriverOptions,
} from './codex-driver.js';
import {
  CODEX_HARNESS_CAPABILITIES,
  buildAugmentedCodexPath,
  createCodexHarnessProbe,
  extractCodexCliVersion,
  listCodexModels,
  probeCodexAuthOffline,
  probeCodexHarness,
  readCodexAccountAndLimits,
  resolveCodexExecutable,
  type CodexProbeOptions,
  type CodexRpcHelperOptions,
  type CodexVersionExecResult,
} from './codex-probe.js';

export {
  CodexSessionDriver,
  createCodexDriverFactory,
  type CodexSessionDriverOptions,
};
export {
  CODEX_HARNESS_CAPABILITIES,
  buildAugmentedCodexPath,
  createCodexHarnessProbe,
  extractCodexCliVersion,
  listCodexModels,
  probeCodexAuthOffline,
  probeCodexHarness,
  readCodexAccountAndLimits,
  resolveCodexExecutable,
  type CodexProbeOptions,
  type CodexRpcHelperOptions,
  type CodexVersionExecResult,
};
export type * as CodexProtocol from './generated/index.js';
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
