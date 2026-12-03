import { join } from 'node:path';
import type { AgentHarnessId, HarnessCapabilities, HarnessDescriptor } from '../../src/domain.js';
import type { DriverRegistry, HarnessProbe } from '../../src/drivers/index.js';
import { HarnessRegistry } from '../../src/harness-registry.js';
import { isolatedEnvironment } from './local-model.js';

const DEFAULT_OFFLINE_CAPABILITIES: Record<AgentHarnessId, HarnessCapabilities> = {
  pi: {
    streaming: true,
    resume: true,
    fork: true,
    images: true,
    embeddedResources: false,
    reasoningEffort: true,
    mcp: true,
    subagents: false,
    interactiveApprovals: false,
    userInput: false,
  },
  codex: {
    streaming: true,
    resume: true,
    fork: true,
    images: true,
    embeddedResources: false,
    reasoningEffort: true,
    mcp: true,
    subagents: false,
    interactiveApprovals: true,
    userInput: true,
  },
  'claude-code': {
    streaming: true,
    resume: true,
    fork: true,
    images: true,
    embeddedResources: false,
    reasoningEffort: true,
    mcp: true,
    subagents: true,
    interactiveApprovals: true,
    userInput: true,
  },
  antigravity: {
    streaming: true,
    resume: true,
    fork: false,
    images: true,
    embeddedResources: true,
    reasoningEffort: true,
    mcp: true,
    subagents: false,
    interactiveApprovals: true,
    userInput: true,
  },
};

const DISPLAY_NAMES: Record<AgentHarnessId, string> = {
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  antigravity: 'Antigravity',
};

export function createOfflineTestEnv(
  homeDir: string,
  extra?: NodeJS.ProcessEnv,
): Record<string, string> {
  return isolatedEnvironment({
    ...extra,
    PATH: extra?.PATH ?? '',
    HOME: homeDir,
    CODEX_HOME: extra?.CODEX_HOME ?? join(homeDir, '.codex'),
    ECHORA_OFFLINE_PROBE_ONLY: extra?.ECHORA_OFFLINE_PROBE_ONLY ?? '1',
  });
}

export function createOfflineHarnessRegistry(
  agentDir: string,
  homeDir: string,
  driverRegistry?: DriverRegistry,
  extraEnv?: NodeJS.ProcessEnv,
): HarnessRegistry {
  return new HarnessRegistry({
    agentDir,
    driverRegistry,
    homedir: homeDir,
    env: createOfflineTestEnv(homeDir, extraEnv),
    systemBinDirs: [],
    execPath: join(homeDir, 'nonexistent', 'node'),
  });
}

export function createOfflineMockProbe(
  id: AgentHarnessId,
  overrides: Partial<HarnessDescriptor> = {},
): HarnessProbe {
  return async () => ({
    id,
    displayName: DISPLAY_NAMES[id],
    installed: false,
    version: null,
    executablePath: null,
    authStatus: 'unavailable',
    capabilities: { ...DEFAULT_OFFLINE_CAPABILITIES[id] },
    healthMessage: `${DISPLAY_NAMES[id]} offline test stub (not installed)`,
    checkedAt: new Date().toISOString(),
    account: null,
    rateLimits: null,
    ...overrides,
  });
}
