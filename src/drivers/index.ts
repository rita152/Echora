import type { AgentHarnessId } from '../domain.js';
import { PiSessionDriver, type PiSessionDriverOptions } from '../pi-driver.js';
import { registerAntigravityDriver, type AntigravityDriverOptions, type AntigravityProbeOptions } from './antigravity/index.js';
import { registerClaudeDriver, type RegisterClaudeDriverOptions } from './claude/index.js';
import { registerCodexDriver, type RegisterCodexDriverOptions } from './codex/index.js';
import { DriverRegistry } from './registry.js';

export { DriverRegistry, type DriverFactory, type HarnessProbe, type HarnessProbeContext } from './registry.js';
export { PiSessionDriver, type PiSessionDriverOptions } from '../pi-driver.js';
export { registerCodexDriver, type RegisterCodexDriverOptions } from './codex/index.js';
export { registerClaudeDriver, type RegisterClaudeDriverOptions } from './claude/index.js';
export { registerAntigravityDriver } from './antigravity/index.js';

export interface RegisterDefaultDriversOptions {
  include?: ReadonlyArray<AgentHarnessId>;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
  pi?: PiSessionDriverOptions;
  codex?: RegisterCodexDriverOptions;
  claude?: RegisterClaudeDriverOptions;
  antigravity?: {
    driverOptions?: AntigravityDriverOptions;
    probeOptions?: AntigravityProbeOptions;
  };
}

function buildIsolatedEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  homedir: string | undefined,
): NodeJS.ProcessEnv | undefined {
  const explicitHome = homedir ?? baseEnv?.HOME;
  if (!baseEnv && !explicitHome) return undefined;
  const merged: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
  if (homedir) {
    merged.HOME = homedir;
  }
  if (explicitHome && !baseEnv?.CODEX_HOME) {
    delete merged.CODEX_HOME;
  }
  return merged;
}

export function registerDefaultDrivers(
  registry: DriverRegistry,
  options: RegisterDefaultDriversOptions = {},
): DriverRegistry {
  const included = options.include ? new Set<AgentHarnessId>(options.include) : null;
  const shouldRegister = (id: AgentHarnessId) => !included || included.has(id);
  const sharedEnv = buildIsolatedEnv(options.env, options.homedir);

  if (shouldRegister('pi')) {
    registry.registerDriver('pi', (callbacks) => new PiSessionDriver(callbacks, options.pi));
  }

  if (shouldRegister('codex')) {
    const driverHome = options.codex?.driver?.homedir ?? options.homedir;
    const probeHome = options.codex?.probe?.homedir ?? options.homedir;
    const codexEnv = buildIsolatedEnv(options.codex?.driver?.env ?? options.env, driverHome) ?? sharedEnv;
    const probeEnv = buildIsolatedEnv(options.codex?.probe?.env ?? options.env, probeHome) ?? sharedEnv;
    registerCodexDriver(registry, {
      driver: {
        ...options.codex?.driver,
        ...(driverHome ? { homedir: driverHome } : {}),
        ...(codexEnv ? { env: codexEnv } : {}),
      },
      probe: {
        ...options.codex?.probe,
        ...(probeHome ? { homedir: probeHome } : {}),
        ...(probeEnv ? { env: probeEnv } : {}),
      },
    });
  }

  if (shouldRegister('claude-code')) {
    const driverHome = options.claude?.driver?.homedir ?? options.homedir;
    const probeHome = options.claude?.probe?.homedir ?? options.homedir;
    const driverEnv = buildIsolatedEnv(options.claude?.driver?.env ?? options.env, driverHome) ?? sharedEnv;
    const probeEnv = buildIsolatedEnv(options.claude?.probe?.env ?? options.env, probeHome) ?? sharedEnv;
    registerClaudeDriver(registry, {
      driver: {
        ...options.claude?.driver,
        ...(driverHome ? { homedir: driverHome } : {}),
        ...(driverEnv ? { env: driverEnv } : {}),
      },
      probe: {
        ...options.claude?.probe,
        ...(probeHome ? { homedir: probeHome } : {}),
        ...(probeEnv ? { env: probeEnv } : {}),
      },
    });
  }

  if (shouldRegister('antigravity')) {
    const driverHome = options.antigravity?.driverOptions?.homedir ?? options.homedir;
    const probeHome = options.antigravity?.probeOptions?.homedir ?? options.homedir;
    const driverEnv = buildIsolatedEnv(options.antigravity?.driverOptions?.env ?? options.env, driverHome) ?? sharedEnv;
    const probeEnv = buildIsolatedEnv(options.antigravity?.probeOptions?.env ?? options.env, probeHome) ?? sharedEnv;
    registerAntigravityDriver(registry, {
      driverOptions: {
        ...options.antigravity?.driverOptions,
        ...(driverHome ? { homedir: driverHome } : {}),
        ...(driverEnv ? { env: driverEnv } : {}),
      },
      probeOptions: {
        ...options.antigravity?.probeOptions,
        ...(probeHome ? { homedir: probeHome } : {}),
        ...(probeEnv ? { env: probeEnv } : {}),
      },
    });
  }

  return registry;
}
