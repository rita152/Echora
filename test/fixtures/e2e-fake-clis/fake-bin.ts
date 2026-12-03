import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FakeCliInvocationLog, FakeCliScenarioRule } from './contracts.js';

export type FakeCliName = 'codex' | 'claude' | 'agy';

export interface InstallFakeCliOptions {
  include?: FakeCliName[];
  chmodOverrides?: Partial<Record<FakeCliName, number>>;
  corruptVersionFor?: FakeCliName[];
  hangVersionFor?: FakeCliName[];
  extraEnvPerCli?: Partial<Record<FakeCliName, Record<string, string>>>;
}

export interface InstalledFakeBinaries {
  binDir: string;
  stateDir: string;
  binaries: Partial<Record<FakeCliName, string>>;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

const CLI_SCRIPT_MAP: Record<FakeCliName, string> = {
  codex: resolve(THIS_DIR, 'fake-codex.ts'),
  claude: resolve(THIS_DIR, 'fake-claude.ts'),
  agy: resolve(THIS_DIR, 'fake-agy.ts'),
};

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Installs POSIX shell shims for `codex`, `claude`, and `agy` in `binDir`,
 * invoking `process.execPath` so isolated `HOME` never drops Node from `PATH`.
 */
export async function installFakeCliBinaries(
  binDir: string,
  stateDir: string,
  options: InstallFakeCliOptions = {},
): Promise<InstalledFakeBinaries> {
  await mkdir(binDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const targets: FakeCliName[] = options.include ?? ['codex', 'claude', 'agy'];
  const allNames: FakeCliName[] = ['codex', 'claude', 'agy'];

  // Remove unselected binaries if reconfiguring an existing binDir
  for (const name of allNames) {
    if (!targets.includes(name)) {
      await rm(join(binDir, name), { force: true });
    }
  }

  const binaries: Partial<Record<FakeCliName, string>> = {};
  const corruptSet = new Set(options.corruptVersionFor ?? []);
  const hangSet = new Set(options.hangVersionFor ?? []);

  for (const name of targets) {
    const shimPath = join(binDir, name);
    const scriptPath = CLI_SCRIPT_MAP[name];
    const mode = options.chmodOverrides?.[name] ?? 0o755;

    let shimBody: string;
    if (hangSet.has(name)) {
      shimBody = [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then',
        '  sleep 30',
        '  exit 0',
        'fi',
        `exec ${shellEscape(process.execPath)} ${shellEscape(scriptPath)} "$@"`,
        '',
      ].join('\n');
    } else if (corruptSet.has(name)) {
      shimBody = [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then',
        '  printf "CORRUPT_VERSION_NOT_SEMVER\\n"',
        '  exit 0',
        'fi',
        `exec ${shellEscape(process.execPath)} ${shellEscape(scriptPath)} "$@"`,
        '',
      ].join('\n');
    } else {
      const envExports = Object.entries(options.extraEnvPerCli?.[name] ?? {})
        .map(([k, v]) => `export ${k}=${shellEscape(v)}`)
        .join('\n');
      shimBody = [
        '#!/bin/sh',
        ...(envExports ? [envExports] : []),
        `export ECHORA_FAKE_CLI_STATE_DIR=\${ECHORA_FAKE_CLI_STATE_DIR:-${shellEscape(stateDir)}}`,
        `exec ${shellEscape(process.execPath)} ${shellEscape(scriptPath)} "$@"`,
        '',
      ].join('\n');
    }

    await writeFile(shimPath, shimBody, { encoding: 'utf8', mode });
    await chmod(shimPath, mode);
    binaries[name] = shimPath;
  }

  return { binDir, stateDir, binaries };
}

export async function readFakeCliLogs(
  stateDir: string,
  cli: FakeCliName,
): Promise<FakeCliInvocationLog[]> {
  const filePath = join(stateDir, cli, `${cli}-invocations.jsonl`);
  try {
    const text = await readFile(filePath, 'utf8');
    return text
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => JSON.parse(line) as FakeCliInvocationLog);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function clearFakeCliLogs(stateDir: string, cli?: FakeCliName): Promise<void> {
  const targets: FakeCliName[] = cli ? [cli] : ['codex', 'claude', 'agy'];
  for (const name of targets) {
    await rm(join(stateDir, name, `${name}-invocations.jsonl`), { force: true });
  }
}

export async function writeFakeCliScenario(
  stateDir: string,
  filename: string,
  scenario: { defaultRule?: FakeCliScenarioRule; rules?: FakeCliScenarioRule[] },
): Promise<string> {
  await mkdir(stateDir, { recursive: true });
  const filePath = join(stateDir, filename);
  await writeFile(filePath, JSON.stringify(scenario, null, 2), 'utf8');
  return filePath;
}
