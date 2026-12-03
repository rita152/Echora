import type { DriverRegistry } from '../registry.js';
import { ClaudeCodeSessionDriver, type ClaudeDriverOptions } from './claude-driver.js';
import {
  CLAUDE_CAPABILITIES,
  createClaudeProbe,
  resolveClaudeExecutablePath,
  type ClaudeExecResult,
  type ClaudeExecutableResolution,
  type ClaudeExecutableSearchOptions,
  type ClaudeProbeOptions,
} from './claude-probe.js';

export {
  ClaudeCodeSessionDriver,
  type ClaudeDriverOptions,
} from './claude-driver.js';
export {
  CLAUDE_CAPABILITIES,
  createClaudeProbe,
  resolveClaudeExecutablePath,
  type ClaudeExecResult,
  type ClaudeExecutableResolution,
  type ClaudeExecutableSearchOptions,
  type ClaudeProbeOptions,
} from './claude-probe.js';

export interface RegisterClaudeDriverOptions {
  driver?: ClaudeDriverOptions;
  probe?: ClaudeProbeOptions;
}

export function registerClaudeDriver(
  registry: DriverRegistry,
  options: RegisterClaudeDriverOptions = {},
): void {
  registry.registerDriver('claude-code', (callbacks) => new ClaudeCodeSessionDriver(callbacks, options.driver));
  registry.registerProbe('claude-code', createClaudeProbe(options.probe));
}
