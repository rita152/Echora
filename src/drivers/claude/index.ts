import type { DriverRegistry } from '../registry.js';
import { ClaudeCodeSessionDriver, type ClaudeDriverOptions } from './claude-driver.js';
import { createClaudeProbe, type ClaudeProbeOptions } from './claude-probe.js';

export { ClaudeCodeSessionDriver } from './claude-driver.js';
export { createClaudeProbe, resolveClaudeExecutablePath } from './claude-probe.js';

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
