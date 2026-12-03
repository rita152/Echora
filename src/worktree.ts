import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import {
  agentHarnessIdSchema,
  thinkingLevelSchema,
  type AgentHarnessId,
  type ModelSelection,
  type ParallelWorkerSummary,
  type SessionRecord,
  type TaskRecord,
  type ThinkingLevel,
  type WorktreeChangeEntry,
  WorktreeCommitResult,
  WorktreeCreateResult,
  WorktreeDeviceConfig,
  WorktreeDeviceDescriptor,
  WorktreeDiffResult,
  WorktreeDiffScope,
  WorktreeGitRef,
  WorktreeMergeResult,
  WorktreeMergeStrategy,
  WorktreeRefsSnapshot,
  WorktreeRemoveResult,
  WorktreeSessionLink,
  WorktreeSummary,
  WorktreeSyncExportPayload,
  WorktreeSyncImportResult,
  WorktreeSyncRecord,
  WorktreeSyncStrategy,
  WorktreeSyncUntrackedFile,
  WorktreeVerificationResult,
} from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import type { Runtime } from './runtime.js';
import type { Store } from './store.js';
import { assertDeviceDirectoryAccess, type ServerDevicePolicy } from './workspace.js';

const execFileAsync = promisify(execFile);

const MAX_DIFF_BYTES = 4 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 24 * 1024 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 200;
const MAX_VERIFY_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_BRANCH_PREFIX = 'echora/';

function isPathInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

function normalizeBranchPrefix(prefix: string | undefined): string {
  const trimmed = (prefix ?? DEFAULT_BRANCH_PREFIX).trim();
  if (!trimmed) return DEFAULT_BRANCH_PREFIX;
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

async function runGit(
  cwd: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execFileAsync('git', ['-C', cwd, ...args], {
      timeout: options.timeout ?? 30_000,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      encoding: 'utf8',
    });
  } catch (cause) {
    const failure = cause as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean };
    if (failure.code === 'ENOENT') throw new HttpError(503, 'Git is not installed or is not available on PATH');
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new HttpError(413, 'Git output exceeded the size limit');
    if (failure.killed) throw new HttpError(408, 'Git command timed out');
    const detail = failure.stderr?.trim() || failure.stdout?.trim() || errorMessage(cause);
    if (/not a git repository/i.test(detail)) {
      throw new HttpError(400, 'Target directory is not a Git repository');
    }
    throw new HttpError(400, detail);
  }
}

async function resolveGitRepositoryPaths(cwd: string): Promise<{
  toplevel: string;
  mainRepoRoot: string;
  commonDir: string;
} | null> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C', cwd, 'rev-parse', '--show-toplevel', '--git-common-dir',
    ], { timeout: 5_000, maxBuffer: 64 * 1024, encoding: 'utf8' });
    const lines = stdout.trim().split(/\r?\n/);
    if (lines.length < 2 || !lines[0] || !lines[1]) return null;
    const toplevel = await realpath(lines[0]).catch(() => resolve(lines[0]!));
    const commonDir = await realpath(resolve(cwd, lines[1])).catch(() => resolve(cwd, lines[1]!));
    const mainRepoRoot = basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
    return { toplevel, mainRepoRoot, commonDir };
  } catch {
    return null;
  }
}

export async function isSameGitRepository(leftCwd: string, rightCwd: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    resolveGitRepositoryPaths(leftCwd),
    resolveGitRepositoryPaths(rightCwd),
  ]);
  return Boolean(left && right && left.commonDir === right.commonDir);
}

interface PorcelainWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

async function parsePorcelainWorktrees(repoPath: string): Promise<PorcelainWorktree[]> {
  const { stdout } = await runGit(repoPath, ['worktree', 'list', '--porcelain'], { timeout: 10_000 });
  const entries: PorcelainWorktree[] = [];
  let current: Partial<PorcelainWorktree> = {};
  const flush = async () => {
    if (!current.path) {
      current = {};
      return;
    }
    const resolvedPath = await realpath(current.path).catch(() => resolve(current.path!));
    entries.push({
      path: resolvedPath,
      head: current.head ?? null,
      branch: current.branch ?? null,
      bare: Boolean(current.bare),
      detached: Boolean(current.detached),
      locked: Boolean(current.locked),
      prunable: Boolean(current.prunable),
    });
    current = {};
  };
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      await flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      await flush();
      current.path = line.slice('worktree '.length).trim();
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ')) {
      const ref = line.slice('branch '.length).trim();
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line === 'detached') {
      current.detached = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
    }
  }
  await flush();
  return entries.filter(entry => !entry.bare);
}

function parsePorcelainStatus(stdout: string): WorktreeChangeEntry[] {
  const changes: WorktreeChangeEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const x = rawLine[0]!;
    const y = rawLine[1]!;
    let path = rawLine.slice(3);
    const arrowIndex = path.indexOf(' -> ');
    if (arrowIndex >= 0) path = path.slice(arrowIndex + 4);
    const untracked = x === '?' && y === '?';
    const staged = !untracked && x !== ' ';
    const unstaged = !untracked && y !== ' ';
    const status = untracked ? '??' : `${x}${y}`.trim() || 'M';
    changes.push({ path, status, staged, unstaged, untracked });
  }
  return changes;
}

function remoteRepositoryLabel(remote: string): string | null {
  const normalized = remote.trim().replace(/^[^/@]+@([^:]+):(.+)$/, '$1/$2')
    .replace(/^[^:]+:\/\//, '').replace(/^[^@]+@/, '').split(/[?#]/, 1)[0]!.replace(/\.git$/i, '');
  const segments = normalized.split('/').filter(Boolean).slice(1);
  if (segments.length < 2) return null;
  return segments.slice(-2).join('/');
}

async function resolveRepoLabel(repoRoot: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', repoRoot, 'config', '--get', 'remote.origin.url'], {
      timeout: 5_000,
      encoding: 'utf8',
    });
    return remoteRepositoryLabel(stdout) ?? basename(repoRoot);
  } catch {
    return basename(repoRoot);
  }
}

export interface CreateWorktreeInput {
  repoPath: string;
  deviceId?: string;
  mode?: 'create' | 'reuse';
  baseRef?: string;
  branchName?: string;
  worktreePath?: string;
  reusePath?: string;
  reuseBranch?: string;
  title?: string | null;
  projectId?: string | null;
  useExistingBranch?: boolean;
}

export interface SpawnWorktreeWorkerInput {
  title?: string;
  prompt: string;
  clientId: string;
  worktreeMode?: 'create' | 'reuse';
  baseRef?: string;
  branchName?: string;
  worktreePath?: string;
  reusePath?: string;
  harness?: AgentHarnessId;
  harnessConfig?: Record<string, unknown> | null;
  model?: ModelSelection | null;
  thinkingLevel?: ThinkingLevel;
  projectId?: string | null;
}

export class WorktreeService {
  constructor(
    private readonly store: Store,
    private readonly runtime: Runtime,
    private readonly options: {
      dataDir: string;
      device: ServerDevicePolicy;
    },
  ) {}

  private get deviceDescriptor(): WorktreeDeviceDescriptor {
    return {
      id: this.options.device.id,
      name: this.options.device.name,
      platform: this.options.device.platform,
      mode: this.options.device.mode,
    };
  }

  private assertDeviceMatch(requestedDeviceId?: string): void {
    if (requestedDeviceId !== undefined && requestedDeviceId !== this.options.device.id) {
      throw new HttpError(403, `Target device "${requestedDeviceId}" does not match server device "${this.options.device.id}"`);
    }
  }

  private async assertAllowedTargetPath(targetPath: string): Promise<string> {
    if (!isAbsolute(targetPath) || targetPath.includes('\0')) {
      throw new HttpError(400, 'Worktree path must be an absolute path');
    }
    const normalized = resolve(targetPath);
    const allowedRoots = this.options.device.allowedRoots;
    if (allowedRoots && allowedRoots.length > 0) {
      const resolvedRoots: string[] = [];
      for (const root of allowedRoots) {
        try { resolvedRoots.push(await realpath(root)); } catch { /* ignore missing root */ }
      }
      // Walk up until an existing parent is found to prevent symlink escape.
      let probe = normalized;
      let resolvedExisting: string | null = null;
      while (true) {
        try {
          resolvedExisting = await realpath(probe);
          break;
        } catch {
          const parent = dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
      }
      const checkTarget = resolvedExisting
        ? resolve(resolvedExisting, relative(probe, normalized))
        : normalized;
      if (!resolvedRoots.some(root => isPathInside(root, checkTarget))) {
        throw new HttpError(403, `Target path is outside authorized roots for device "${this.options.device.id}"`);
      }
    }
    return normalized;
  }

  getConfig(requestedDeviceId?: string): WorktreeDeviceConfig {
    this.assertDeviceMatch(requestedDeviceId);
    const stored = this.store.getDeviceWorktreeConfig(this.options.device.id);
    const fallbackRoot = join(this.options.dataDir, 'worktrees');
    return {
      deviceId: this.options.device.id,
      deviceName: this.options.device.name,
      platform: this.options.device.platform,
      mode: this.options.device.mode,
      defaultRoot: stored?.defaultRoot ?? fallbackRoot,
      configuredRoot: stored?.defaultRoot ?? null,
      branchPrefix: stored?.branchPrefix ?? DEFAULT_BRANCH_PREFIX,
      updatedAt: stored?.updatedAt ?? null,
    };
  }

  async updateConfig(input: {
    deviceId?: string;
    defaultRoot?: string | null;
    branchPrefix?: string;
  }): Promise<WorktreeDeviceConfig> {
    this.assertDeviceMatch(input.deviceId);
    const existing = this.store.getDeviceWorktreeConfig(this.options.device.id);
    let nextRoot = existing?.defaultRoot ?? null;
    if (input.defaultRoot !== undefined) {
      if (input.defaultRoot === null || input.defaultRoot.trim() === '') {
        nextRoot = null;
      } else {
        nextRoot = await this.assertAllowedTargetPath(input.defaultRoot.trim());
      }
    }
    const nextPrefix = input.branchPrefix !== undefined
      ? normalizeBranchPrefix(input.branchPrefix)
      : (existing?.branchPrefix ?? DEFAULT_BRANCH_PREFIX);
    const updatedAt = new Date().toISOString();
    this.store.upsertDeviceWorktreeConfig({
      deviceId: this.options.device.id,
      defaultRoot: nextRoot,
      branchPrefix: nextPrefix,
      updatedAt,
    });
    return this.getConfig();
  }

  async listRefs(repoPath: string, requestedDeviceId?: string): Promise<WorktreeRefsSnapshot> {
    const dir = await assertDeviceDirectoryAccess(repoPath, this.options.device, requestedDeviceId);
    const repoPaths = await resolveGitRepositoryPaths(dir);
    if (!repoPaths) throw new HttpError(400, 'Selected directory is not a Git repository');
    const root = repoPaths.mainRepoRoot;
    const [headBranch, headCommit, localRefs, remoteRefs, recentCommits] = await Promise.all([
      execFileAsync('git', ['-C', dir, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 5_000, encoding: 'utf8' })
        .then(r => r.stdout.trim() || null)
        .catch(() => null),
      execFileAsync('git', ['-C', dir, 'rev-parse', '--verify', 'HEAD'], { timeout: 5_000, encoding: 'utf8' })
        .then(r => r.stdout.trim() || null)
        .catch(() => null),
      execFileAsync('git', [
        '-C', root, 'for-each-ref', '--sort=-committerdate',
        '--format=%(refname:short)\x1f%(objectname:short)\x1f%(subject)\x1f%(committerdate:iso-strict)',
        'refs/heads',
      ], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' })
        .then(r => r.stdout)
        .catch(() => ''),
      execFileAsync('git', [
        '-C', root, 'for-each-ref', '--sort=-committerdate',
        '--format=%(refname:short)\x1f%(objectname:short)\x1f%(subject)\x1f%(committerdate:iso-strict)',
        'refs/remotes',
      ], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' })
        .then(r => r.stdout)
        .catch(() => ''),
      execFileAsync('git', [
        '-C', dir, 'log', '-n', '25',
        '--format=%H\x1f%h\x1f%s\x1f%cI',
      ], { timeout: 10_000, maxBuffer: 1024 * 1024, encoding: 'utf8' })
        .then(r => r.stdout)
        .catch(() => ''),
    ]);

    const parseRefLines = (raw: string, kind: 'branch' | 'remote'): WorktreeGitRef[] => raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => {
        const [name = '', commit = '', subject = '', date = ''] = line.split('\x1f');
        return {
          name,
          kind,
          commit,
          subject: subject || undefined,
          date: date || undefined,
          isCurrent: kind === 'branch' && name === headBranch,
        };
      })
      .filter(ref => ref.name && !ref.name.endsWith('/HEAD'));

    const commits: WorktreeGitRef[] = recentCommits
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => {
        const [fullSha = '', shortSha = '', subject = '', date = ''] = line.split('\x1f');
        return {
          name: shortSha || fullSha.slice(0, 8),
          kind: 'commit' as const,
          commit: fullSha,
          subject: subject || undefined,
          date: date || undefined,
        };
      })
      .filter(item => Boolean(item.commit));

    return {
      repoRoot: root,
      currentBranch: headBranch,
      headCommit,
      branches: parseRefLines(localRefs, 'branch'),
      remoteBranches: parseRefLines(remoteRefs, 'remote'),
      commits,
    };
  }

  private buildSessionLinksByCwd(): Map<string, WorktreeSessionLink[]> {
    const sessions = this.store.listSessions();
    const tasks = this.store.listTaskSummaries();
    const latestTaskBySession = new Map<string, { status: TaskRecord['status']; title: string; activeTaskId: string | null }>();
    for (const task of tasks) {
      const existing = latestTaskBySession.get(task.sessionId);
      const isActive = task.status === 'running' || task.status === 'queued';
      if (!existing) {
        latestTaskBySession.set(task.sessionId, {
          status: task.status,
          title: task.title,
          activeTaskId: isActive ? task.id : null,
        });
      } else if (isActive && !existing.activeTaskId) {
        existing.activeTaskId = task.id;
        existing.status = task.status;
        existing.title = task.title;
      }
    }
    const byCwd = new Map<string, WorktreeSessionLink[]>();
    for (const session of sessions) {
      const latest = latestTaskBySession.get(session.id);
      const link: WorktreeSessionLink = {
        sessionId: session.id,
        title: session.title,
        kind: session.kind,
        harness: session.harness ?? 'pi',
        parentSessionId: session.parentSessionId,
        taskStatus: latest?.status ?? null,
        taskTitle: latest?.title ?? null,
        activeTaskId: latest?.activeTaskId ?? null,
        updatedAt: session.updatedAt,
      };
      const list = byCwd.get(session.cwd) ?? [];
      list.push(link);
      byCwd.set(session.cwd, list);
    }
    return byCwd;
  }

  private async inspectWorktreeEntry(
    entry: PorcelainWorktree,
    mainRepoRoot: string,
    repoLabel: string,
    isMain: boolean,
    sessionsByCwd: Map<string, WorktreeSessionLink[]>,
  ): Promise<WorktreeSummary> {
    const stored = this.store.getWorktreeByPath(entry.path);
    const baseRef = stored?.baseRef ?? null;
    const [statusOutput, headSubject, aheadBehind] = await Promise.all([
      execFileAsync('git', ['-C', entry.path, 'status', '--porcelain=v1', '--untracked-files=normal'], {
        timeout: 8_000,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
      }).then(r => r.stdout).catch(() => ''),
      execFileAsync('git', ['-C', entry.path, 'log', '-1', '--format=%s'], {
        timeout: 5_000,
        encoding: 'utf8',
      }).then(r => r.stdout.trim() || null).catch(() => null),
      baseRef
        ? execFileAsync('git', ['-C', entry.path, 'rev-list', '--left-right', '--count', `${baseRef}...HEAD`], {
            timeout: 5_000,
            encoding: 'utf8',
          }).then(r => {
            const parts = r.stdout.trim().split(/\s+/);
            return { behind: Number(parts[0] ?? 0) || 0, ahead: Number(parts[1] ?? 0) || 0 };
          }).catch(() => ({ ahead: 0, behind: 0 }))
        : Promise.resolve({ ahead: 0, behind: 0 }),
    ]);

    const changes = parsePorcelainStatus(statusOutput);
    const stagedCount = changes.filter(c => c.staged).length;
    const unstagedCount = changes.filter(c => c.unstaged).length;
    const untrackedCount = changes.filter(c => c.untracked).length;

    const linkedSessions: WorktreeSessionLink[] = [];
    for (const [cwd, links] of sessionsByCwd.entries()) {
      if (cwd === entry.path || isPathInside(entry.path, cwd)) {
        // Only match nested cwd to main repo if not inside a nested worktree
        if (cwd === entry.path || !isMain) {
          linkedSessions.push(...links);
        }
      }
    }
    linkedSessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return {
      id: stored?.id ?? `wt:${entry.path}`,
      device: this.deviceDescriptor,
      repoRoot: mainRepoRoot,
      repoLabel,
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      headSubject,
      baseRef: stored?.baseRef ?? null,
      baseCommit: stored?.baseCommit ?? null,
      isMain,
      locked: entry.locked,
      prunable: entry.prunable,
      retained: stored?.retained ?? false,
      projectId: stored?.projectId ?? null,
      title: stored?.title ?? null,
      dirtyFileCount: changes.length,
      stagedCount,
      unstagedCount,
      untrackedCount,
      ahead: aheadBehind.ahead,
      behind: aheadBehind.behind,
      changes,
      sessions: linkedSessions,
      createdAt: stored?.createdAt ?? null,
      updatedAt: stored?.updatedAt ?? null,
    };
  }

  async listWorktrees(
    candidatePaths: readonly string[] = [],
    requestedDeviceId?: string,
  ): Promise<WorktreeSummary[]> {
    this.assertDeviceMatch(requestedDeviceId);
    const seeds = new Set<string>();
    for (const candidate of candidatePaths) {
      const trimmed = candidate.trim();
      if (trimmed) seeds.add(trimmed);
    }
    if (seeds.size === 0) {
      for (const record of this.store.listWorktreeRecords({ deviceId: this.options.device.id, status: 'active' })) {
        seeds.add(record.repoRoot);
      }
      for (const session of this.store.listSessions()) {
        seeds.add(session.cwd);
      }
    }

    const repoRoots = new Map<string, string>();
    for (const seed of seeds) {
      try {
        const accessible = await assertDeviceDirectoryAccess(seed, this.options.device, requestedDeviceId);
        const gitPaths = await resolveGitRepositoryPaths(accessible);
        if (gitPaths && !repoRoots.has(gitPaths.mainRepoRoot)) {
          repoRoots.set(gitPaths.mainRepoRoot, await resolveRepoLabel(gitPaths.mainRepoRoot));
        }
      } catch {
        // Ignore non-existent or non-git seed paths during discovery.
      }
    }

    const sessionsByCwd = this.buildSessionLinksByCwd();
    const results: WorktreeSummary[] = [];
    const seenPaths = new Set<string>();
    for (const [mainRepoRoot, repoLabel] of repoRoots.entries()) {
      let entries: PorcelainWorktree[];
      try {
        entries = await parsePorcelainWorktrees(mainRepoRoot);
      } catch {
        continue;
      }
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (seenPaths.has(entry.path)) continue;
        seenPaths.add(entry.path);
        const isMain = entry.path === mainRepoRoot || i === 0;
        results.push(await this.inspectWorktreeEntry(entry, mainRepoRoot, repoLabel, isMain, sessionsByCwd));
      }
    }
    results.sort((a, b) => {
      if (a.repoRoot !== b.repoRoot) return a.repoLabel.localeCompare(b.repoLabel);
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
      if (a.retained !== b.retained) return a.retained ? -1 : 1;
      return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.path.localeCompare(b.path);
    });
    return results;
  }

  async inspectWorktree(worktreePath: string, requestedDeviceId?: string): Promise<WorktreeSummary> {
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, requestedDeviceId);
    const gitPaths = await resolveGitRepositoryPaths(dir);
    if (!gitPaths) throw new HttpError(400, 'Directory is not inside a Git repository');
    const entries = await parsePorcelainWorktrees(gitPaths.mainRepoRoot);
    const matchedIndex = entries.findIndex(item => item.path === gitPaths.toplevel);
    if (matchedIndex === -1) {
      throw new HttpError(404, `Worktree not found for path: ${dir}`);
    }
    const repoLabel = await resolveRepoLabel(gitPaths.mainRepoRoot);
    const sessionsByCwd = this.buildSessionLinksByCwd();
    return this.inspectWorktreeEntry(
      entries[matchedIndex]!,
      gitPaths.mainRepoRoot,
      repoLabel,
      entries[matchedIndex]!.path === gitPaths.mainRepoRoot || matchedIndex === 0,
      sessionsByCwd,
    );
  }

  async createOrReuseWorktree(input: CreateWorktreeInput): Promise<WorktreeCreateResult> {
    const dir = await assertDeviceDirectoryAccess(input.repoPath, this.options.device, input.deviceId);
    const gitPaths = await resolveGitRepositoryPaths(dir);
    if (!gitPaths) {
      throw new HttpError(400, 'Worktree mode requires a Git repository.');
    }
    const mainRepoRoot = gitPaths.mainRepoRoot;
    const config = this.getConfig(input.deviceId);
    const existingEntries = await parsePorcelainWorktrees(mainRepoRoot);

    if (input.mode === 'reuse') {
      let target: PorcelainWorktree | undefined;
      if (input.reusePath?.trim()) {
        const resolvedReuse = await assertDeviceDirectoryAccess(input.reusePath.trim(), this.options.device, input.deviceId);
        target = existingEntries.find(item => item.path === resolvedReuse);
      } else if (input.reuseBranch?.trim()) {
        target = existingEntries.find(item => item.branch === input.reuseBranch!.trim());
      }
      if (!target) {
        throw new HttpError(404, 'Requested worktree to reuse was not found in this repository');
      }
      this.store.upsertWorktreeRecord({
        deviceId: this.options.device.id,
        repoRoot: mainRepoRoot,
        path: target.path,
        branch: target.branch,
        projectId: input.projectId ?? undefined,
        title: input.title ?? undefined,
        status: 'active',
      });
      const summary = await this.inspectWorktree(target.path, input.deviceId);
      return { worktree: summary, reused: true };
    }

    const requestedBaseRef = input.baseRef?.trim() || 'HEAD';
    let baseCommit: string;
    try {
      baseCommit = (await runGit(mainRepoRoot, ['rev-parse', '--verify', `${requestedBaseRef}^{commit}`])).stdout.trim();
    } catch (cause) {
      throw new HttpError(400, `Base ref "${requestedBaseRef}" could not be resolved to a commit: ${errorMessage(cause)}`);
    }

    const shortId = randomUUID().slice(0, 8);
    const customBranch = input.branchName?.trim() || '';
    const branch = customBranch || `${config.branchPrefix}task-${shortId}`;
    try {
      await runGit(mainRepoRoot, ['check-ref-format', '--branch', branch], { timeout: 5_000 });
    } catch {
      throw new HttpError(400, `Invalid Git branch name: "${branch}"`);
    }

    const branchExists = await execFileAsync('git', ['-C', mainRepoRoot, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      .then(() => true)
      .catch(() => false);
    if (branchExists && !input.useExistingBranch) {
      const checkedOut = existingEntries.find(item => item.branch === branch);
      if (checkedOut) {
        throw new HttpError(409, `Branch "${branch}" is already checked out in worktree ${checkedOut.path}`);
      }
      throw new HttpError(409, `Branch "${branch}" already exists. Choose a different name or reuse an existing worktree.`);
    }

    const projectSlug = sanitizeSegment(basename(mainRepoRoot), 'project');
    const branchSlug = sanitizeSegment(branch.replace(/^[^/]+\//, ''), shortId);
    const targetPath = input.worktreePath?.trim()
      ? await this.assertAllowedTargetPath(input.worktreePath.trim())
      : await this.assertAllowedTargetPath(join(config.defaultRoot, `${projectSlug}-${branchSlug}`));

    // Ensure non-conflicting directory if auto-generated path already exists
    let finalPath = targetPath;
    if (!input.worktreePath?.trim()) {
      try {
        await stat(finalPath);
        finalPath = await this.assertAllowedTargetPath(join(config.defaultRoot, `${projectSlug}-${branchSlug}-${shortId}`));
      } catch {
        // Path does not exist, good to use.
      }
    } else {
      try {
        const existingStat = await stat(finalPath);
        if (!existingStat.isDirectory()) {
          throw new HttpError(409, `Target worktree path already exists as a file: ${finalPath}`);
        }
        const contents = await readdir(finalPath);
        if (contents.length > 0) {
          throw new HttpError(409, `Target worktree directory is not empty: ${finalPath}`);
        }
      } catch (cause) {
        if (cause instanceof HttpError) throw cause;
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      }
    }

    await mkdir(dirname(finalPath), { recursive: true, mode: 0o700 });
    const gitArgs = branchExists && input.useExistingBranch
      ? ['worktree', 'add', finalPath, branch]
      : ['worktree', 'add', '-b', branch, finalPath, baseCommit];
    try {
      await runGit(mainRepoRoot, gitArgs, { timeout: 120_000 });
    } catch (cause) {
      await rm(finalPath, { recursive: true, force: true }).catch(() => undefined);
      throw cause;
    }

    const resolvedWorktreePath = await realpath(finalPath).catch(() => finalPath);
    this.store.upsertWorktreeRecord({
      deviceId: this.options.device.id,
      repoRoot: mainRepoRoot,
      path: resolvedWorktreePath,
      branch,
      baseRef: requestedBaseRef,
      baseCommit,
      title: input.title ?? null,
      projectId: input.projectId ?? null,
      retained: false,
      status: 'active',
    });

    const summary = await this.inspectWorktree(resolvedWorktreePath, input.deviceId);
    return { worktree: summary, reused: false };
  }

  async diffWorktree(
    worktreePath: string,
    scope: WorktreeDiffScope = 'uncommitted',
    baseRefOverride?: string,
    requestedDeviceId?: string,
  ): Promise<WorktreeDiffResult> {
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, requestedDeviceId);
    const summary = await this.inspectWorktree(dir, requestedDeviceId);
    const effectiveBaseRef = baseRefOverride?.trim() || summary.baseRef || summary.baseCommit || 'HEAD';

    const commonDiffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/'];
    const scopeArgs = scope === 'staged'
      ? ['--cached', 'HEAD']
      : scope === 'unstaged'
        ? []
        : scope === 'base'
          ? [`${effectiveBaseRef}...HEAD`]
          : ['HEAD'];
    const diffArgs = [...commonDiffArgs, ...scopeArgs];

    const { stdout } = await runGit(dir, ['-c', 'color.ui=false', '-c', 'core.quotepath=false', ...diffArgs], {
      timeout: 15_000,
      maxBuffer: MAX_DIFF_BYTES,
    });
    let diff = stdout;
    if (scope === 'uncommitted' || scope === 'unstaged') {
      const untracked = summary.changes.filter(change => change.untracked).slice(0, 50);
      const chunks: string[] = [];
      for (const entry of untracked) {
        if (isAbsolute(entry.path) || entry.path.startsWith('..') || entry.path.includes('\0')) continue;
        const absPath = resolve(dir, entry.path);
        if (!isPathInside(dir, absPath)) continue;
        try {
          const info = await stat(absPath);
          if (!info.isFile() || info.size > 64 * 1024) continue;
          const bytes = await readFile(absPath);
          let text: string;
          try {
            text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
          } catch {
            continue;
          }
          if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(text)) continue;
          const lines = text.replace(/\r\n/g, '\n').split('\n');
          if (lines.at(-1) === '') lines.pop();
          const lineCount = lines.length;
          const header = [
            `diff --git a/${entry.path} b/${entry.path}`,
            'new file mode 100644',
            '--- /dev/null',
            `+++ b/${entry.path}`,
            `@@ -0,0 +1,${lineCount} @@`,
          ];
          const body = lines.map(line => `+${line}`);
          chunks.push([...header, ...body].join('\n'));
        } catch {
          // Ignore unreadable untracked files
        }
      }
      if (chunks.length > 0) {
        const extra = `${chunks.join('\n')}\n`;
        if (Buffer.byteLength(diff) + Buffer.byteLength(extra) <= MAX_DIFF_BYTES) {
          diff = diff ? `${diff.replace(/\n?$/, '\n')}${extra}` : extra;
        }
      }
    }
    return {
      path: summary.path,
      branch: summary.branch,
      scope,
      baseRef: scope === 'base' ? effectiveBaseRef : null,
      diff,
      changes: summary.changes,
    };
  }

  async commitWorktree(
    worktreePath: string,
    message: string,
    options: { files?: string[]; stageAll?: boolean; deviceId?: string } = {},
  ): Promise<WorktreeCommitResult> {
    const trimmedMessage = message.trim();
    if (!trimmedMessage) throw new HttpError(400, 'Commit message is required');
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, options.deviceId);
    const summary = await this.inspectWorktree(dir, options.deviceId);

    if (options.files && options.files.length > 0) {
      await runGit(dir, ['add', '--', ...options.files], { timeout: 30_000 });
    } else if (options.stageAll !== false) {
      await runGit(dir, ['add', '-A'], { timeout: 30_000 });
    }

    const stagedList = (await runGit(dir, ['diff', '--cached', '--name-only'], { timeout: 10_000 }))
      .stdout.split(/\r?\n/).filter(Boolean);
    if (stagedList.length === 0) {
      throw new HttpError(400, 'No staged changes to commit');
    }

    await runGit(dir, ['commit', '-m', trimmedMessage], { timeout: 30_000 });
    const commitSha = (await runGit(dir, ['rev-parse', 'HEAD'], { timeout: 5_000 })).stdout.trim();
    const subject = (await runGit(dir, ['log', '-1', '--format=%s'], { timeout: 5_000 })).stdout.trim();
    return {
      path: summary.path,
      branch: summary.branch,
      commitSha,
      subject,
      committedFiles: stagedList.length,
    };
  }

  async mergeWorktree(
    worktreePath: string,
    targetBranch: string,
    strategy: WorktreeMergeStrategy = 'merge',
    options: {
      removeAfter?: boolean;
      deleteBranch?: boolean;
      commitMessage?: string;
      deviceId?: string;
    } = {},
  ): Promise<WorktreeMergeResult> {
    const trimmedTarget = targetBranch.trim();
    if (!trimmedTarget) throw new HttpError(400, 'Target branch is required');
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, options.deviceId);
    const source = await this.inspectWorktree(dir, options.deviceId);
    if (!source.branch) {
      throw new HttpError(400, 'Cannot merge a detached worktree without a branch');
    }
    if (source.branch === trimmedTarget) {
      throw new HttpError(400, `Worktree is already on target branch "${trimmedTarget}"`);
    }
    if (source.dirtyFileCount > 0) {
      throw new HttpError(409, 'Source worktree has uncommitted changes. Commit or stash them before merging.');
    }

    const allWorktrees = await parsePorcelainWorktrees(source.repoRoot);
    const targetWorktree = allWorktrees.find(item => item.branch === trimmedTarget);
    const targetDir = targetWorktree ? targetWorktree.path : source.repoRoot;
    const targetStatus = (await runGit(targetDir, ['status', '--porcelain=v1'], { timeout: 10_000 })).stdout.trim();
    if (targetStatus) {
      throw new HttpError(409, `Target worktree (${targetDir}) has uncommitted changes. Clean it before merging.`);
    }

    if (!targetWorktree) {
      await runGit(targetDir, ['switch', trimmedTarget], { timeout: 30_000 });
    }

    try {
      if (strategy === 'ff-only') {
        await runGit(targetDir, ['merge', '--ff-only', source.branch], { timeout: 60_000 });
      } else if (strategy === 'squash') {
        await runGit(targetDir, ['merge', '--squash', source.branch], { timeout: 60_000 });
        const msg = options.commitMessage?.trim() || `Squash merge branch '${source.branch}' into ${trimmedTarget}`;
        await runGit(targetDir, ['commit', '-m', msg], { timeout: 30_000 });
      } else if (strategy === 'rebase') {
        await runGit(source.path, ['rebase', trimmedTarget], { timeout: 60_000 });
        await runGit(targetDir, ['merge', '--ff-only', source.branch], { timeout: 60_000 });
      } else {
        const msg = options.commitMessage?.trim() || `Merge branch '${source.branch}' into ${trimmedTarget}`;
        await runGit(targetDir, ['merge', '--no-ff', '-m', msg, source.branch], { timeout: 60_000 });
      }
    } catch (cause) {
      if (strategy === 'rebase') {
        await execFileAsync('git', ['-C', source.path, 'rebase', '--abort']).catch(() => undefined);
      } else {
        await execFileAsync('git', ['-C', targetDir, 'merge', '--abort']).catch(() => undefined);
        await execFileAsync('git', ['-C', targetDir, 'reset', '--hard', 'HEAD']).catch(() => undefined);
      }
      throw new HttpError(409, `Merge failed (conflicts or diverged history): ${errorMessage(cause)}`);
    }

    const commitSha = (await runGit(targetDir, ['rev-parse', 'HEAD'], { timeout: 5_000 })).stdout.trim();
    this.store.markWorktreeStatus(source.path, 'merged');

    let removedWorktree = false;
    let deletedBranch = false;
    if (options.removeAfter && !source.isMain) {
      const removed = await this.removeWorktree(source.path, {
        force: true,
        deleteBranch: options.deleteBranch ?? true,
        deviceId: options.deviceId,
      });
      removedWorktree = removed.removed;
      deletedBranch = removed.deletedBranch;
    }

    return {
      repoRoot: source.repoRoot,
      sourcePath: source.path,
      sourceBranch: source.branch,
      targetBranch: trimmedTarget,
      strategy,
      commitSha,
      removedWorktree,
      deletedBranch,
    };
  }

  async setRetention(worktreePath: string, retained: boolean, requestedDeviceId?: string): Promise<WorktreeSummary> {
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, requestedDeviceId);
    const summary = await this.inspectWorktree(dir, requestedDeviceId);
    this.store.upsertWorktreeRecord({
      deviceId: this.options.device.id,
      repoRoot: summary.repoRoot,
      path: summary.path,
      branch: summary.branch,
      baseRef: summary.baseRef,
      baseCommit: summary.baseCommit,
      projectId: summary.projectId,
      title: summary.title,
      retained,
      status: 'active',
    });
    return this.inspectWorktree(summary.path, requestedDeviceId);
  }

  async removeWorktree(
    worktreePath: string,
    options: { force?: boolean; deleteBranch?: boolean; deviceId?: string } = {},
  ): Promise<WorktreeRemoveResult> {
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, options.deviceId);
    const summary = await this.inspectWorktree(dir, options.deviceId);
    if (summary.isMain) {
      throw new HttpError(400, 'Cannot remove the main repository working tree');
    }
    if (summary.retained && !options.force) {
      throw new HttpError(409, 'Worktree is marked as retained. Unretain it or pass force=true to remove.');
    }
    if (summary.dirtyFileCount > 0 && !options.force) {
      throw new HttpError(409, 'Worktree has uncommitted changes. Commit, discard, or pass force=true to remove.');
    }

    const removeArgs = ['worktree', 'remove', ...(options.force ? ['--force'] : []), summary.path];
    await runGit(summary.repoRoot, removeArgs, { timeout: 60_000 });
    await execFileAsync('git', ['-C', summary.repoRoot, 'worktree', 'prune']).catch(() => undefined);

    let deletedBranch = false;
    if (options.deleteBranch && summary.branch) {
      try {
        await runGit(summary.repoRoot, ['branch', options.force ? '-D' : '-d', summary.branch], { timeout: 10_000 });
        deletedBranch = true;
      } catch {
        deletedBranch = false;
      }
    }

    this.store.deleteWorktreeRecord(summary.path);
    return {
      path: summary.path,
      branch: summary.branch,
      removed: true,
      deletedBranch,
    };
  }

  async exportSyncPayload(
    worktreePath: string,
    options: {
      strategy: WorktreeSyncStrategy;
      baseRef?: string;
      includeUntracked?: boolean;
      deviceId?: string;
    },
  ): Promise<WorktreeSyncExportPayload> {
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, options.deviceId);
    const summary = await this.inspectWorktree(dir, options.deviceId);
    const headCommit = (await runGit(dir, ['rev-parse', '--verify', 'HEAD'], { timeout: 5_000 })).stdout.trim();
    const baseRef = options.baseRef?.trim() || summary.baseRef || null;

    if (options.strategy === 'commit') {
      const baseCommit = baseRef
        ? await execFileAsync('git', ['-C', dir, 'rev-parse', '--verify', `${baseRef}^{commit}`], { timeout: 5_000, encoding: 'utf8' })
            .then(r => r.stdout.trim())
            .catch(() => headCommit)
        : (summary.baseCommit ?? headCommit);
      const bundleDir = await mkdtemp(join(tmpdir(), 'echora-bundle-'));
      const bundleFile = join(bundleDir, 'sync.bundle');
      const bundleRef = summary.branch ? `refs/heads/${summary.branch}` : 'HEAD';
      try {
        await runGit(dir, ['bundle', 'create', bundleFile, bundleRef], { timeout: 60_000 });
        const bytes = await readFile(bundleFile);
        if (bytes.byteLength > MAX_BUNDLE_BYTES) {
          throw new HttpError(413, 'Git commit bundle exceeds 24 MiB sync limit');
        }
        return {
          strategy: 'commit',
          sourceDevice: this.deviceDescriptor,
          repoRoot: summary.repoRoot,
          repoLabel: summary.repoLabel,
          worktreePath: summary.path,
          branch: summary.branch,
          baseRef,
          baseCommit,
          headCommit,
          headSubject: summary.headSubject,
          dirty: summary.dirtyFileCount > 0,
          bundleBase64: bytes.toString('base64'),
          bundleRef,
          patch: null,
          untrackedFiles: [],
          createdAt: new Date().toISOString(),
        };
      } finally {
        await rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    // Patch strategy: export working tree diff (binary-safe) + optional untracked files
    const { stdout: patch } = await runGit(dir, [
      '-c', 'color.ui=false', '-c', 'core.quotepath=false',
      'diff', '--binary', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD',
    ], { timeout: 20_000, maxBuffer: MAX_DIFF_BYTES });

    const untrackedFiles: WorktreeSyncUntrackedFile[] = [];
    if (options.includeUntracked !== false) {
      const { stdout: untrackedRaw } = await runGit(dir, [
        'ls-files', '--others', '--exclude-standard', '-z',
      ], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
      const paths = untrackedRaw.split('\0').filter(Boolean).slice(0, MAX_UNTRACKED_FILES);
      let totalBytes = 0;
      for (const relPath of paths) {
        if (isAbsolute(relPath) || relPath.startsWith('..') || relPath.includes('\0')) continue;
        const absPath = resolve(dir, relPath);
        if (!isPathInside(dir, absPath)) continue;
        try {
          const info = await stat(absPath);
          if (!info.isFile()) continue;
          if (totalBytes + info.size > MAX_UNTRACKED_TOTAL_BYTES) break;
          const bytes = await readFile(absPath);
          totalBytes += bytes.byteLength;
          untrackedFiles.push({ path: relPath, contentBase64: bytes.toString('base64') });
        } catch {
          // Skip unreadable untracked file
        }
      }
    }

    return {
      strategy: 'patch',
      sourceDevice: this.deviceDescriptor,
      repoRoot: summary.repoRoot,
      repoLabel: summary.repoLabel,
      worktreePath: summary.path,
      branch: summary.branch,
      baseRef,
      baseCommit: headCommit,
      headCommit,
      headSubject: summary.headSubject,
      dirty: summary.dirtyFileCount > 0,
      bundleBase64: null,
      bundleRef: null,
      patch,
      untrackedFiles,
      createdAt: new Date().toISOString(),
    };
  }

  async importSyncPayload(
    repoPath: string,
    payload: WorktreeSyncExportPayload,
    options: {
      targetBranch?: string;
      worktreePath?: string;
      reusePath?: string;
      projectId?: string | null;
      deviceId?: string;
    } = {},
  ): Promise<WorktreeSyncImportResult> {
    const dir = await assertDeviceDirectoryAccess(repoPath, this.options.device, options.deviceId);
    const gitPaths = await resolveGitRepositoryPaths(dir);
    if (!gitPaths) throw new HttpError(400, 'Target directory is not a Git repository');
    const mainRepoRoot = gitPaths.mainRepoRoot;
    const shortId = randomUUID().slice(0, 8);
    const config = this.getConfig(options.deviceId);

    if (payload.strategy === 'commit') {
      if (!payload.bundleBase64) {
        throw new HttpError(400, 'Commit sync payload is missing bundleBase64');
      }
      const bundleDir = await mkdtemp(join(tmpdir(), 'echora-unbundle-'));
      const bundleFile = join(bundleDir, 'sync.bundle');
      const syncTempRef = `refs/echora-sync/${shortId}`;
      try {
        const bytes = Buffer.from(payload.bundleBase64, 'base64');
        if (bytes.byteLength > MAX_BUNDLE_BYTES) {
          throw new HttpError(413, 'Incoming commit bundle exceeds 24 MiB limit');
        }
        await writeFile(bundleFile, bytes, { mode: 0o600 });
        const sourceRef = payload.bundleRef || 'HEAD';
        await runGit(mainRepoRoot, ['fetch', bundleFile, `+${sourceRef}:${syncTempRef}`], { timeout: 60_000 });
      } finally {
        await rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
      }

      const fetchedCommit = (await runGit(mainRepoRoot, ['rev-parse', '--verify', syncTempRef], { timeout: 5_000 })).stdout.trim();
      let summary: WorktreeSummary;

      if (options.reusePath?.trim()) {
        const targetWorktreeDir = await assertDeviceDirectoryAccess(options.reusePath.trim(), this.options.device, options.deviceId);
        const targetStatus = (await runGit(targetWorktreeDir, ['status', '--porcelain=v1'], { timeout: 10_000 })).stdout.trim();
        if (targetStatus) {
          throw new HttpError(409, 'Target worktree has uncommitted changes; cannot overwrite with synced commit.');
        }
        await runGit(targetWorktreeDir, ['reset', '--hard', fetchedCommit], { timeout: 30_000 });
        summary = await this.inspectWorktree(targetWorktreeDir, options.deviceId);
      } else {
        const suggestedBranch = options.targetBranch?.trim()
          || (payload.branch ? `${config.branchPrefix}sync-${sanitizeSegment(payload.branch, shortId)}-${shortId}` : `${config.branchPrefix}sync-${shortId}`);
        const created = await this.createOrReuseWorktree({
          repoPath: mainRepoRoot,
          deviceId: options.deviceId,
          mode: 'create',
          baseRef: fetchedCommit,
          branchName: suggestedBranch,
          worktreePath: options.worktreePath,
          title: `Synced from ${payload.sourceDevice.name}`,
          projectId: options.projectId ?? null,
        });
        summary = created.worktree;
      }

      await execFileAsync('git', ['-C', mainRepoRoot, 'update-ref', '-d', syncTempRef]).catch(() => undefined);
      const syncedCommit = (await runGit(summary.path, ['rev-parse', 'HEAD'], { timeout: 5_000 })).stdout.trim();
      return {
        targetDevice: this.deviceDescriptor,
        strategy: 'commit',
        worktree: summary,
        expectedCommit: payload.headCommit,
        syncedCommit,
        exactCommitMatch: syncedCommit === payload.headCommit,
        appliedPatch: false,
        appliedUntrackedCount: 0,
      };
    }

    // Patch strategy: ensure worktree exists (preferring matching baseCommit if present in target repo)
    const hasBaseCommit = await execFileAsync('git', ['-C', mainRepoRoot, 'cat-file', '-e', `${payload.baseCommit}^{commit}`])
      .then(() => true)
      .catch(() => false);

    let summary: WorktreeSummary;
    if (options.reusePath?.trim()) {
      const targetWorktreeDir = await assertDeviceDirectoryAccess(options.reusePath.trim(), this.options.device, options.deviceId);
      summary = await this.inspectWorktree(targetWorktreeDir, options.deviceId);
    } else {
      const suggestedBranch = options.targetBranch?.trim()
        || `${config.branchPrefix}patch-${sanitizeSegment(payload.branch ?? 'sync', shortId)}-${shortId}`;
      const created = await this.createOrReuseWorktree({
        repoPath: mainRepoRoot,
        deviceId: options.deviceId,
        mode: 'create',
        baseRef: hasBaseCommit ? payload.baseCommit : 'HEAD',
        branchName: suggestedBranch,
        worktreePath: options.worktreePath,
        title: `Patch from ${payload.sourceDevice.name}`,
        projectId: options.projectId ?? null,
      });
      summary = created.worktree;
    }

    let appliedPatch = false;
    if (payload.patch && payload.patch.trim().length > 0) {
      const patchDir = await mkdtemp(join(tmpdir(), 'echora-patch-'));
      const patchFile = join(patchDir, 'sync.patch');
      try {
        await writeFile(patchFile, payload.patch, 'utf8');
        try {
          await runGit(summary.path, ['apply', '--whitespace=nowarn', patchFile], { timeout: 30_000 });
        } catch {
          await runGit(summary.path, ['apply', '--3way', '--whitespace=nowarn', patchFile], { timeout: 30_000 });
        }
        appliedPatch = true;
      } finally {
        await rm(patchDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    let appliedUntrackedCount = 0;
    for (const file of payload.untrackedFiles) {
      if (!file.path || isAbsolute(file.path) || file.path.includes('\0') || file.path.split(/[\\/]/).includes('..')) {
        throw new HttpError(400, `Invalid untracked file path in patch payload: ${file.path}`);
      }
      const targetFile = resolve(summary.path, file.path);
      if (!isPathInside(summary.path, targetFile)) {
        throw new HttpError(403, `Untracked file path escapes target worktree: ${file.path}`);
      }
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, Buffer.from(file.contentBase64, 'base64'));
      appliedUntrackedCount += 1;
    }

    const refreshed = await this.inspectWorktree(summary.path, options.deviceId);
    const syncedCommit = (await runGit(refreshed.path, ['rev-parse', 'HEAD'], { timeout: 5_000 })).stdout.trim();
    return {
      targetDevice: this.deviceDescriptor,
      strategy: 'patch',
      worktree: refreshed,
      expectedCommit: payload.headCommit,
      syncedCommit,
      exactCommitMatch: syncedCommit === payload.headCommit,
      appliedPatch,
      appliedUntrackedCount,
    };
  }

  async verifyWorktree(
    worktreePath: string,
    command: string,
    options: { timeoutMs?: number; deviceId?: string } = {},
  ): Promise<WorktreeVerificationResult> {
    const trimmed = command.trim();
    if (!trimmed) throw new HttpError(400, 'Verification command is required');
    if (trimmed.includes('\0') || trimmed.length > 16_000) {
      throw new HttpError(400, 'Invalid verification command');
    }
    const dir = await assertDeviceDirectoryAccess(worktreePath, this.options.device, options.deviceId);
    const summary = await this.inspectWorktree(dir, options.deviceId);
    const commitSha = (await runGit(dir, ['rev-parse', 'HEAD'], { timeout: 5_000 })).stdout.trim();
    const timeoutMs = Math.max(1_000, Math.min(300_000, options.timeoutMs ?? 60_000));
    const startedAt = new Date().toISOString();

    return await new Promise<WorktreeVerificationResult>((resolveResult) => {
      const child = spawn(trimmed, {
        cwd: dir,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const appendBounded = (current: string, chunk: Buffer): string => {
        if (current.length >= MAX_VERIFY_OUTPUT_BYTES) return current;
        return (current + chunk.toString('utf8')).slice(0, MAX_VERIFY_OUTPUT_BYTES);
      };

      child.stdout.on('data', (chunk: Buffer) => { stdout = appendBounded(stdout, chunk); });
      child.stderr.on('data', (chunk: Buffer) => { stderr = appendBounded(stderr, chunk); });

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2_000).unref();
      }, timeoutMs);

      child.once('close', (code) => {
        clearTimeout(timer);
        const finishedAt = new Date().toISOString();
        resolveResult({
          device: this.deviceDescriptor,
          worktreePath: summary.path,
          branch: summary.branch,
          commitSha,
          command: trimmed,
          status: timedOut ? 'timed_out' : code === 0 ? 'passed' : 'failed',
          exitCode: code,
          stdout,
          stderr,
          startedAt,
          finishedAt,
        });
      });

      child.once('error', (error) => {
        clearTimeout(timer);
        resolveResult({
          device: this.deviceDescriptor,
          worktreePath: summary.path,
          branch: summary.branch,
          commitSha,
          command: trimmed,
          status: 'failed',
          exitCode: null,
          stdout,
          stderr: `${stderr}\n${errorMessage(error)}`.trim(),
          startedAt,
          finishedAt: new Date().toISOString(),
        });
      });
    });
  }

  recordSync(record: Omit<WorktreeSyncRecord, 'id'> & { id?: string }): WorktreeSyncRecord {
    const full: WorktreeSyncRecord = {
      ...record,
      id: record.id ?? randomUUID(),
    };
    return this.store.createWorktreeSyncRecord(full);
  }

  listSyncRecords(options?: { sourcePath?: string; commit?: string; limit?: number }): WorktreeSyncRecord[] {
    return this.store.listWorktreeSyncRecords(options);
  }

  validateParallelWorkerInput(parent: SessionRecord, input: SpawnWorktreeWorkerInput): void {
    if (input.harness !== undefined) {
      const parsedHarness = agentHarnessIdSchema.safeParse(input.harness);
      if (!parsedHarness.success) {
        throw new HttpError(400, `Unsupported harness: ${String(input.harness)}`);
      }
    }
    const effectiveHarness: AgentHarnessId = input.harness ?? parent.harness ?? 'pi';
    if (input.thinkingLevel !== undefined) {
      if (effectiveHarness === 'pi') {
        const parsedLevel = thinkingLevelSchema.safeParse(input.thinkingLevel);
        if (!parsedLevel.success) {
          throw new HttpError(400, `Invalid Pi thinking level: ${String(input.thinkingLevel)}`);
        }
      } else if (typeof input.thinkingLevel !== 'string' || !input.thinkingLevel.trim()) {
        throw new HttpError(400, 'Thinking level cannot be empty');
      }
    }
  }

  async spawnParallelWorker(
    orchestratorSessionId: string,
    input: SpawnWorktreeWorkerInput,
  ): Promise<{ worker: ParallelWorkerSummary; task: TaskRecord; reusedWorktree: boolean }> {
    const parent = this.runtime.getSession(orchestratorSessionId);
    if (parent.kind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions can spawn parallel worktree workers');
    }
    this.validateParallelWorkerInput(parent, input);

    const prepared = await this.createOrReuseWorktree({
      repoPath: parent.cwd,
      mode: input.worktreeMode ?? 'create',
      baseRef: input.baseRef,
      branchName: input.branchName,
      worktreePath: input.worktreePath,
      reusePath: input.reusePath,
      title: input.title ?? null,
      projectId: input.projectId ?? null,
    });

    const title = input.title?.trim()
      || `Worker (${prepared.worktree.branch ?? basename(prepared.worktree.path)})`;

    const workerSession = await this.runtime.createSession(
      prepared.worktree.path,
      input.model ?? null,
      {
        title,
        kind: 'worker',
        parentSessionId: parent.id,
        projectId: input.projectId ?? parent.projectId ?? null,
        worktreeId: prepared.worktree.id,
        harness: input.harness,
        harnessConfig: input.harnessConfig,
      },
      {
        thinkingLevel: input.thinkingLevel,
        modelOverride: input.model,
      },
    );

    const task = this.runtime.dispatchToWorker(
      parent.id,
      workerSession.id,
      input.clientId,
      input.prompt.trim(),
    );

    const refreshedWorktree = await this.inspectWorktree(prepared.worktree.path).catch(() => prepared.worktree);
    return {
      worker: {
        session: workerSession,
        worktree: refreshedWorktree,
        latestTask: task,
        running: true,
        summary: null,
      },
      task,
      reusedWorktree: prepared.reused,
    };
  }

  private async summarizeParallelWorker(worker: SessionRecord): Promise<ParallelWorkerSummary> {
    const tasks = this.store.listTasks(worker.id);
    const latestTask = tasks.at(-1) ?? null;
    const running = tasks.some(item => item.status === 'queued' || item.status === 'running');
    const worktree = await this.inspectWorktree(worker.cwd).catch(() => null);
    const summary = latestTask ? this.store.latestAssistantSummaryForTask(worker.id, latestTask.id) : null;
    return { session: worker, worktree, latestTask, running, summary };
  }

  async listParallelWorkers(orchestratorSessionId: string): Promise<ParallelWorkerSummary[]> {
    const parent = this.runtime.getSession(orchestratorSessionId);
    if (parent.kind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions own parallel workers');
    }
    const children = this.store.listChildSessions(parent.id, 'worker');
    const results: ParallelWorkerSummary[] = [];
    for (const child of children) {
      results.push(await this.summarizeParallelWorker(child));
    }
    return results;
  }

  async collectWorkerResult(
    orchestratorSessionId: string,
    workerSessionId: string,
    options: { handoffToOrchestrator?: boolean; clientId?: string } = {},
  ): Promise<{
    worker: ParallelWorkerSummary;
    diffStat: { dirtyFileCount: number; ahead: number; branch: string | null };
    reportText: string;
    handoffTask?: TaskRecord;
  }> {
    const parent = this.runtime.getSession(orchestratorSessionId);
    if (parent.kind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions can collect worker results');
    }
    const workerSession = this.runtime.getSession(workerSessionId);
    if (workerSession.kind !== 'worker' || workerSession.parentSessionId !== parent.id) {
      throw new HttpError(404, 'Worker session does not belong to this orchestrator');
    }
    const workerSummary = await this.summarizeParallelWorker(workerSession);
    const { worktree, latestTask, summary } = workerSummary;

    const lines = [
      `来自并行 Worker「${workerSession.title}」（${workerSession.id}）的执行汇报：`,
      `- Harness：${workerSession.harness ?? 'pi'}`,
      `- 工作树路径：${workerSession.cwd}`,
      `- 分支：${worktree?.branch ?? '未知'}`,
      `- 任务状态：${latestTask?.status ?? 'idle'}`,
      `- 改动文件数：${worktree?.dirtyFileCount ?? 0}，领先基准提交：${worktree?.ahead ?? 0}`,
      ...(summary ? ['', `输出摘要：\n${summary}`] : []),
      ...(latestTask?.error ? ['', `错误信息：${latestTask.error}`] : []),
    ];
    const reportText = lines.join('\n');

    let handoffTask: TaskRecord | undefined;
    if (options.handoffToOrchestrator && options.clientId) {
      handoffTask = this.runtime.submit(parent.id, options.clientId, 'prompt', reportText);
    }

    return {
      worker: workerSummary,
      diffStat: {
        dirtyFileCount: worktree?.dirtyFileCount ?? 0,
        ahead: worktree?.ahead ?? 0,
        branch: worktree?.branch ?? null,
      },
      reportText,
      ...(handoffTask ? { handoffTask } : {}),
    };
  }

  private parseSpawnWorkerArgs(
    record: Record<string, unknown>,
    clientId: string,
    missingPromptMessage: string,
  ): SpawnWorktreeWorkerInput {
    const prompt = typeof record.prompt === 'string' ? record.prompt.trim() : '';
    if (!prompt) throw new HttpError(400, missingPromptMessage);

    let harness: AgentHarnessId | undefined;
    if (record.harness !== undefined) {
      const parsedHarness = agentHarnessIdSchema.safeParse(record.harness);
      if (!parsedHarness.success) {
        throw new HttpError(400, `Unsupported harness: ${String(record.harness)}`);
      }
      harness = parsedHarness.data;
    }

    let model: ModelSelection | null | undefined;
    if (record.model === null) {
      model = null;
    } else if (record.model !== undefined) {
      if (
        typeof record.model === 'object'
        && !Array.isArray(record.model)
        && typeof (record.model as { provider?: unknown }).provider === 'string'
        && (record.model as { provider: string }).provider.trim().length > 0
        && typeof (record.model as { modelId?: unknown }).modelId === 'string'
        && (record.model as { modelId: string }).modelId.trim().length > 0
      ) {
        model = {
          provider: (record.model as { provider: string }).provider.trim(),
          modelId: (record.model as { modelId: string }).modelId.trim(),
        };
      } else {
        throw new HttpError(400, 'model must be { provider, modelId } or null');
      }
    }

    let thinkingLevel: ThinkingLevel | undefined;
    if (record.thinkingLevel !== undefined) {
      if (typeof record.thinkingLevel !== 'string' || !record.thinkingLevel.trim()) {
        throw new HttpError(400, 'thinkingLevel must be a non-empty string');
      }
      thinkingLevel = record.thinkingLevel.trim();
    }

    let harnessConfig: Record<string, unknown> | null | undefined;
    if (record.harnessConfig === null) {
      harnessConfig = null;
    } else if (record.harnessConfig !== undefined) {
      if (typeof record.harnessConfig !== 'object' || Array.isArray(record.harnessConfig)) {
        throw new HttpError(400, 'harnessConfig must be an object or null');
      }
      harnessConfig = record.harnessConfig as Record<string, unknown>;
    }

    return {
      title: typeof record.title === 'string' ? record.title : undefined,
      prompt,
      clientId,
      worktreeMode: record.worktreeMode === 'reuse' ? 'reuse' : 'create',
      baseRef: typeof record.baseRef === 'string' ? record.baseRef : undefined,
      branchName: typeof record.branchName === 'string' ? record.branchName : undefined,
      worktreePath: typeof record.worktreePath === 'string' ? record.worktreePath : undefined,
      reusePath: typeof record.reusePath === 'string' ? record.reusePath : undefined,
      ...(harness !== undefined ? { harness } : {}),
      ...(harnessConfig !== undefined ? { harnessConfig } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    };
  }

  async spawnParallelWorkerBatch(
    orchestratorSessionId: string,
    inputs: SpawnWorktreeWorkerInput[],
  ): Promise<Array<{ worker: ParallelWorkerSummary; task: TaskRecord; reusedWorktree: boolean }>> {
    const parent = this.runtime.getSession(orchestratorSessionId);
    if (parent.kind !== 'orchestrator') {
      throw new HttpError(403, 'Only orchestrator sessions can spawn parallel worktree workers');
    }
    for (const input of inputs) {
      this.validateParallelWorkerInput(parent, input);
    }
    return Promise.all(inputs.map(input => this.spawnParallelWorker(orchestratorSessionId, input)));
  }

  async handleWorkerToolCall(
    context: { callerSessionId: string; callerSessionKind: SessionRecord['kind']; clientId: string },
    rawArgs: Record<string, unknown>,
  ): Promise<unknown> {
    if (context.callerSessionKind !== 'orchestrator') {
      throw new HttpError(403, 'worktree_worker tool is only available to orchestrator sessions');
    }
    const action = typeof rawArgs.action === 'string' ? rawArgs.action : '';
    if (action === 'list') {
      return { workers: await this.listParallelWorkers(context.callerSessionId) };
    }
    if (action === 'spawn') {
      return this.spawnParallelWorker(
        context.callerSessionId,
        this.parseSpawnWorkerArgs(rawArgs, context.clientId, 'prompt is required for spawn'),
      );
    }
    if (action === 'spawn_batch') {
      const items = Array.isArray(rawArgs.workers) ? rawArgs.workers : [];
      if (items.length === 0 || items.length > 16) {
        throw new HttpError(400, 'workers must be an array of 1 to 16 worker definitions');
      }
      const parsedInputs = items.map((item) => {
        const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
        return this.parseSpawnWorkerArgs(record, context.clientId, 'Each worker in spawn_batch requires a prompt');
      });
      const spawned = await this.spawnParallelWorkerBatch(context.callerSessionId, parsedInputs);
      return { workers: spawned };
    }
    if (action === 'stop') {
      const workerId = typeof rawArgs.workerSessionId === 'string' ? rawArgs.workerSessionId : '';
      if (!workerId) throw new HttpError(400, 'workerSessionId is required for stop');
      const aborted = await this.runtime.abortWorkerTasks(context.callerSessionId, workerId);
      return { workerSessionId: workerId, abortedTasks: aborted };
    }
    if (action === 'collect') {
      const workerId = typeof rawArgs.workerSessionId === 'string' ? rawArgs.workerSessionId : '';
      if (!workerId) throw new HttpError(400, 'workerSessionId is required for collect');
      return this.collectWorkerResult(context.callerSessionId, workerId);
    }
    throw new HttpError(400, `Unsupported worktree_worker action: ${action}`);
  }
}
