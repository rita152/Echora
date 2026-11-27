import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type {
  ExternalEditorApp,
  LocalServerEntry,
  ProjectBranchContext,
  ProjectGitAction,
  ProjectGitActionResult,
  ProjectRepository,
} from './contracts.js';

export const projectRepositoryPathSchema = z.string().min(1).max(32_768).refine(isAbsolute, '项目目录必须是绝对路径');
const run = promisify(execFile);

function remoteRepositoryLabel(remote: string): string | null {
  const normalized = remote.trim().replace(/^[^/@]+@([^:]+):(.+)$/, '$1/$2')
    .replace(/^[^:]+:\/\//, '').replace(/^[^@]+@/, '').split(/[?#]/, 1)[0]!.replace(/\.git$/i, '');
  const segments = normalized.split('/').filter(Boolean).slice(1);
  if (segments.length < 2) return null;
  return segments.slice(-2).join('/');
}

async function repositoryRoot(path: string): Promise<string | null> {
  try {
    return (await run('git', ['-C', path, 'rev-parse', '--show-toplevel'], { timeout: 5_000 })).stdout.trim();
  } catch (cause) {
    const failure = cause as { code?: number | string; stderr?: string };
    if (failure.code === 128 && /not a git repository/i.test(failure.stderr ?? '')) return null;
    throw cause;
  }
}

/** The card identifies the repository owning a source, including sources nested below its root. */
export async function projectRepository(path: string): Promise<ProjectRepository | null> {
  const rootPath = await repositoryRoot(path);
  if (rootPath === null) return null;
  let remote: string;
  try { remote = (await run('git', ['-C', path, 'config', '--get', 'remote.origin.url'], { timeout: 5_000 })).stdout; }
  catch (cause) {
    const failure = cause as { code?: number; stderr?: string };
    if (failure.code !== 1 || failure.stderr?.trim()) throw cause;
    return { rootPath, label: basename(rootPath) };
  }
  return {
    rootPath,
    label: remoteRepositoryLabel(remote) ?? basename(rootPath),
  };
}

export async function projectBranchContext(path: string): Promise<ProjectBranchContext | null> {
  const rootPath = await repositoryRoot(path);
  if (rootPath === null) return null;
  const [currentBranch, branchList, status] = await Promise.all([
    run('git', ['-C', rootPath, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeout: 5_000 })
      .then(result => result.stdout.trim() || null)
      .catch((cause: { code?: number; stderr?: string }) => {
        if (cause.code === 1 && !cause.stderr?.trim()) return null;
        throw cause;
      }),
    run('git', [
      '-C', rootPath, 'for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/heads',
    ], { timeout: 5_000, maxBuffer: 1024 * 1024 }),
    run('git', ['-C', rootPath, 'status', '--porcelain=v1', '--untracked-files=normal'], {
      timeout: 5_000,
      maxBuffer: 1024 * 1024,
    }),
  ]);
  const branches = branchList.stdout.split('\n').map(branch => branch.trim()).filter(Boolean);
  return {
    currentBranch,
    branches: currentBranch ? [currentBranch, ...branches.filter(branch => branch !== currentBranch)] : branches,
    dirtyFileCount: status.stdout.split('\n').filter(Boolean).length,
  };
}

async function branchContextOrThrow(path: string): Promise<ProjectBranchContext> {
  const context = await projectBranchContext(path);
  if (!context) throw new Error('The selected project is not a Git repository.');
  return context;
}

export async function checkoutProjectBranch(
  path: string,
  branch: string,
  create: boolean,
): Promise<ProjectBranchContext> {
  await run('git', ['-C', path, 'check-ref-format', '--branch', branch], {
    timeout: 5_000,
  });
  const context = await branchContextOrThrow(path);
  if (!create && !context.branches.includes(branch)) {
    throw new Error(`Branch "${branch}" does not exist.`);
  }
  if (create && context.branches.includes(branch)) {
    throw new Error(`Branch "${branch}" already exists.`);
  }
  await run('git', ['-C', path, 'switch', ...(create ? ['-c'] : []), branch], {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  return branchContextOrThrow(path);
}

export async function runProjectGitAction(
  path: string,
  action: ProjectGitAction,
  message?: string,
): Promise<ProjectGitActionResult> {
  const rootPath = await repositoryRoot(path);
  if (rootPath === null) throw new Error('当前目录不是 Git 仓库。');
  const outputs: string[] = [];
  const runGit = async (args: string[]) => {
    const res = await run('git', ['-C', rootPath, ...args], {
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const combined = `${res.stdout}${res.stderr}`.trim();
    if (combined) outputs.push(combined);
  };

  if (action === 'commit' || action === 'commit_and_push') {
    const trimmedMessage = message?.trim();
    if (!trimmedMessage) throw new Error('请输入提交说明。');
    await runGit(['add', '-A']);
    await runGit(['commit', '-m', trimmedMessage]);
    if (action === 'commit_and_push') {
      await runGit(['push']);
    }
  } else if (action === 'pull') {
    await runGit(['pull']);
  } else if (action === 'push') {
    await runGit(['push']);
  }

  const next = await branchContextOrThrow(rootPath);
  return {
    action,
    output: outputs.join('\n') || '操作已完成',
    branch: next.currentBranch,
    dirtyFileCount: next.dirtyFileCount,
  };
}

interface EditorCandidate {
  id: string;
  name: string;
  macAppNames: string[];
  alwaysAvailableOnMac?: boolean;
}

const EDITOR_CANDIDATES: ReadonlyArray<EditorCandidate> = [
  { id: 'cursor', name: 'Cursor', macAppNames: ['Cursor'] },
  { id: 'antigravity', name: 'Antigravity', macAppNames: ['Antigravity'] },
  { id: 'vscode', name: 'VS Code', macAppNames: ['Visual Studio Code'] },
  { id: 'windsurf', name: 'Windsurf', macAppNames: ['Windsurf'] },
  { id: 'zed', name: 'Zed', macAppNames: ['Zed'] },
  { id: 'ghostty', name: 'Ghostty', macAppNames: ['Ghostty'] },
  { id: 'iterm', name: 'iTerm', macAppNames: ['iTerm'] },
  { id: 'terminal', name: 'Terminal', macAppNames: ['Terminal'], alwaysAvailableOnMac: true },
  { id: 'xcode', name: 'Xcode', macAppNames: ['Xcode'] },
  { id: 'finder', name: 'Finder', macAppNames: ['Finder'], alwaysAvailableOnMac: true },
];

async function findMacAppPath(appName: string): Promise<string | null> {
  if (appName === 'Finder') {
    const finderPath = '/System/Library/CoreServices/Finder.app';
    try {
      await access(finderPath);
      return finderPath;
    } catch {
      return null;
    }
  }
  const dirs = [
    '/Applications',
    '/System/Applications',
    '/System/Applications/Utilities',
    join(homedir(), 'Applications'),
  ];
  for (const dir of dirs) {
    const candidate = join(dir, `${appName}.app`);
    try {
      await access(candidate);
      return candidate;
    } catch {
      // continue checking other directories
    }
  }
  return null;
}

const macAppIconCache = new Map<string, string | null>();

const MAC_APP_ICON_JXA = `
ObjC.import("AppKit");
ObjC.import("Foundation");
function extractIcon(appPath) {
  try {
    const ws = $.NSWorkspace.sharedWorkspace;
    const img = ws.iconForFile(appPath);
    if (!img) return null;
    const px = 64;
    const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null, px, px, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
    );
    rep.setSize($.NSMakeSize(px, px));
    $.NSGraphicsContext.saveGraphicsState;
    const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
    $.NSGraphicsContext.setCurrentContext(ctx);
    ctx.setImageInterpolation($.NSImageInterpolationHigh);
    img.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, px, px), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);
    $.NSGraphicsContext.restoreGraphicsState;
    const data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    if (!data) return null;
    return "data:image/png;base64," + ObjC.unwrap(data.base64EncodedStringWithOptions(0));
  } catch (e) {
    return null;
  }
}
function run(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const p = argv[i];
    out[p] = extractIcon(p);
  }
  return JSON.stringify(out);
}
`.trim();

async function resolveMacAppIcons(appPaths: string[]): Promise<Map<string, string | null>> {
  const missing = appPaths.filter((p) => !macAppIconCache.has(p));
  if (missing.length > 0) {
    try {
      const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_APP_ICON_JXA, ...missing], {
        timeout: 8_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout.trim()) as Record<string, string | null>;
      for (const p of missing) {
        const value = typeof parsed[p] === 'string' && parsed[p]!.startsWith('data:image/png;base64,')
          ? parsed[p]!
          : null;
        macAppIconCache.set(p, value);
      }
    } catch {
      for (const p of missing) {
        macAppIconCache.set(p, null);
      }
    }
  }
  const result = new Map<string, string | null>();
  for (const p of appPaths) {
    result.set(p, macAppIconCache.get(p) ?? null);
  }
  return result;
}

export async function listExternalEditors(): Promise<ExternalEditorApp[]> {
  if (process.platform !== 'darwin') {
    return [{ id: 'finder', name: '文件管理器', available: true, iconDataUrl: null }];
  }
  const resolved = await Promise.all(
    EDITOR_CANDIDATES.map(async (candidate) => {
      let foundPath: string | null = null;
      for (const appName of candidate.macAppNames) {
        foundPath = await findMacAppPath(appName);
        if (foundPath) break;
      }
      if (!foundPath && !candidate.alwaysAvailableOnMac) return null;
      return { candidate, foundPath };
    }),
  );
  const available = resolved.filter((item): item is { candidate: EditorCandidate; foundPath: string | null } => item !== null);
  const pathsToExtract = available.map((item) => item.foundPath).filter((p): p is string => Boolean(p));
  const icons = await resolveMacAppIcons(pathsToExtract);
  return available.map(({ candidate, foundPath }) => ({
    id: candidate.id,
    name: candidate.name,
    available: true,
    iconDataUrl: foundPath ? (icons.get(foundPath) ?? null) : null,
  }));
}

export async function openInEditor(path: string, editorId: string): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('外部编辑器启动当前仅支持 macOS。');
  }
  if (editorId === 'finder') {
    await run('open', [path], { timeout: 10_000 });
    return;
  }
  const candidate = EDITOR_CANDIDATES.find((item) => item.id === editorId);
  if (!candidate) throw new Error(`不支持的外部应用: ${editorId}`);
  let targetApp = candidate.macAppNames[0]!;
  for (const appName of candidate.macAppNames) {
    if (await findMacAppPath(appName)) {
      targetApp = appName;
      break;
    }
  }
  await run('open', ['-a', targetApp, path], { timeout: 10_000 });
}

const DEV_SERVER_COMMAND_ALLOWLIST = /^(node|bun|deno|vite|next|nuxt|python|python3|uvicorn|gunicorn|ruby|rails|go|cargo|air|php|java|gradle|mvn|caddy|nginx|http-serv|esbuild|webpack|parcel|astro|svelte|remix|tsx|ts-node|pnpm|npm|yarn|flask|django|hugo|jekyll|mkdocs|storybook)$/i;

export async function listLocalServers(excludePids: ReadonlySet<number> = new Set()): Promise<LocalServerEntry[]> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return [];
  try {
    const { stdout } = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      timeout: 3_000,
      maxBuffer: 1024 * 1024,
    });
    const seen = new Set<string>();
    const entries: LocalServerEntry[] = [];
    for (const line of stdout.split('\n').slice(1)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 9) continue;
      const command = parts[0]!;
      const pid = Number.parseInt(parts[1]!, 10);
      if (!Number.isFinite(pid) || pid === process.pid || excludePids.has(pid)) continue;
      if (!DEV_SERVER_COMMAND_ALLOWLIST.test(command)) continue;
      const nameField = parts[parts.length - 1] === '(LISTEN)' ? parts[parts.length - 2]! : parts[parts.length - 1]!;
      const portMatch = /:(\d+)$/.exec(nameField);
      if (!portMatch) continue;
      const port = Number.parseInt(portMatch[1]!, 10);
      if (!Number.isFinite(port) || port < 1024 || port > 65535) continue;
      const hostRaw = nameField.slice(0, portMatch.index).replace(/^\[|\]$/g, '');
      const host = !hostRaw || hostRaw === '*' || hostRaw === '0.0.0.0' || hostRaw === '::' || hostRaw === '::1'
        ? 'localhost'
        : hostRaw;
      const key = `${host}:${port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        pid,
        command,
        host,
        port,
        url: `http://${host}:${port}`,
      });
    }
    return entries.sort((a, b) => a.port - b.port);
  } catch {
    return [];
  }
}
