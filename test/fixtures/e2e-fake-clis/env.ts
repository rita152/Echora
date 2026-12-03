import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { isolatedEnvironment } from '../local-model.js';

const execFileAsync = promisify(execFile);

export interface IsolatedE2eEnvResult {
  env: Record<string, string>;
  homeDir: string;
  fakeStateDir: string;
}

/**
 * Builds an isolated process environment for Echora Electron/server/CLI E2E runs:
 * - Wraps `isolatedEnvironment(...)` (strips provider keys & `ELECTRON_RUN_AS_NODE`)
 * - Points `HOME` to `<root>/home` so `~/.codex`, `~/.claude`, `~/.gemini` are never touched
 * - Prepends `fakeBinDir` to `PATH`
 * - Disables OS notifications and sets `ECHORA_FAKE_CLI_STATE_DIR`
 */
export async function createIsolatedE2eEnv(
  root: string,
  fakeBinDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<IsolatedE2eEnvResult> {
  const homeDir = join(root, 'home');
  const fakeStateDir = join(root, 'fake-cli-state');
  await mkdir(homeDir, { recursive: true });
  await writeFile(join(homeDir, '.zshrc'), '# isolated e2e\n', 'utf8');
  await mkdir(fakeStateDir, { recursive: true });

  const baseEnv = isolatedEnvironment({});
  const sanitizedSystemPath = process.platform === 'win32'
    ? (baseEnv.PATH ?? process.env.PATH ?? '')
    : '/usr/bin:/bin:/usr/sbin:/sbin';

  const merged: Record<string, string> = {
    ...baseEnv,
    HOME: homeDir,
    PATH: sanitizedSystemPath ? `${fakeBinDir}:${sanitizedSystemPath}` : fakeBinDir,
    ECHORA_PROBE_ISOLATED_PATH: '1',
    ECHORA_DISABLE_OS_NOTIFICATIONS: '1',
    ECHORA_FAKE_CLI_STATE_DIR: fakeStateDir,
    ECHORA_FAKE_CODEX_STATE_DIR: join(fakeStateDir, 'codex'),
    ECHORA_FAKE_CLAUDE_STATE_DIR: join(fakeStateDir, 'claude'),
    ECHORA_FAKE_AGY_STATE_DIR: join(fakeStateDir, 'agy'),
  };

  for (const [key, value] of Object.entries(extraEnv)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }

  return { env: merged, homeDir, fakeStateDir };
}

/**
 * Initializes a Git repository with explicit `-c user.name` / `-c user.email`
 * so commits succeed even with an isolated `HOME` (no `~/.gitconfig`).
 */
export async function gitInitRepo(
  cwd: string,
  initialFiles: Record<string, string> = { 'README.md': '# Echora E2E Repo\n' },
): Promise<void> {
  await mkdir(cwd, { recursive: true });
  for (const [relPath, content] of Object.entries(initialFiles)) {
    const absPath = join(cwd, relPath);
    const parent = join(absPath, '..');
    await mkdir(parent, { recursive: true });
    await writeFile(absPath, content, 'utf8');
  }
  await execFileAsync('git', ['init', '-b', 'main', cwd]).catch(async () => {
    await execFileAsync('git', ['init', cwd]);
    await execFileAsync('git', ['-C', cwd, 'checkout', '-B', 'main']);
  });
  await gitCommitAll(cwd, 'initial commit');
}

export async function gitCommitAll(cwd: string, message: string): Promise<void> {
  await execFileAsync('git', ['-C', cwd, 'add', '.']);
  await execFileAsync('git', [
    '-C',
    cwd,
    '-c',
    'user.name=Echora E2E',
    '-c',
    'user.email=e2e@echora.local',
    'commit',
    '--allow-empty',
    '-m',
    message,
  ]);
}

export interface GlobalConfigEntrySnapshot {
  path: string;
  exists: boolean;
  kind: 'missing' | 'file' | 'dir';
  sha256: string | null;
  entries: string[] | null;
  mtimeMs: number | null;
}

export type GlobalConfigSnapshot = Record<string, GlobalConfigEntrySnapshot>;

const GLOBAL_TARGETS_RELATIVE = [
  '.codex',
  '.codex/config.toml',
  '.codex/auth.json',
  '.codex/skills',
  '.claude',
  '.claude.json',
  '.claude/settings.json',
  '.claude/skills',
  '.gemini',
  '.gemini/config/mcp_config.json',
  '.gemini/antigravity/skills',
];

async function probePathSnapshot(targetPath: string): Promise<GlobalConfigEntrySnapshot> {
  try {
    const info = await stat(targetPath);
    if (info.isDirectory()) {
      const entries = (await readdir(targetPath)).sort();
      return {
        path: targetPath,
        exists: true,
        kind: 'dir',
        sha256: null,
        entries,
        mtimeMs: info.mtimeMs,
      };
    }
    const content = await readFile(targetPath);
    const sha256 = createHash('sha256').update(content).digest('hex');
    return {
      path: targetPath,
      exists: true,
      kind: 'file',
      sha256,
      entries: null,
      mtimeMs: info.mtimeMs,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        path: targetPath,
        exists: false,
        kind: 'missing',
        sha256: null,
        entries: null,
        mtimeMs: null,
      };
    }
    throw error;
  }
}

/**
 * Captures read-only SHA-256 / mtime / directory snapshots of the host user's
 * global CLI configs (`~/.codex`, `~/.claude`, `~/.gemini`). Never writes or creates files.
 */
export async function snapshotGlobalConfigs(realHome: string = homedir()): Promise<GlobalConfigSnapshot> {
  const result: GlobalConfigSnapshot = {};
  for (const rel of GLOBAL_TARGETS_RELATIVE) {
    const abs = join(realHome, rel);
    result[rel] = await probePathSnapshot(abs);
  }
  return result;
}

/**
 * Verifies that none of the host user's global CLI config files or directories
 * were created, deleted, or modified during offline tests.
 */
export async function assertGlobalConfigsUntouched(
  before: GlobalConfigSnapshot,
  realHome: string = homedir(),
): Promise<void> {
  const after = await snapshotGlobalConfigs(realHome);
  for (const rel of GLOBAL_TARGETS_RELATIVE) {
    const b = before[rel];
    const a = after[rel];
    if (!b || !a) {
      throw new Error(`Missing snapshot entry for ${rel}`);
    }
    if (b.exists !== a.exists || b.kind !== a.kind || b.sha256 !== a.sha256) {
      throw new Error(
        `Global CLI config mutated at ${a.path}: before=${JSON.stringify(b)} after=${JSON.stringify(a)}`,
      );
    }
    if (JSON.stringify(b.entries) !== JSON.stringify(a.entries)) {
      throw new Error(
        `Global CLI directory entries changed at ${a.path}: before=${JSON.stringify(b.entries)} after=${JSON.stringify(a.entries)}`,
      );
    }
  }
}
