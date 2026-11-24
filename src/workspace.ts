import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath, rename, unlink, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, extname, dirname } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from './errors.js';

const run = promisify(execFile);
const ignoredDirectories = new Set(['.git', 'node_modules', 'dist']);
const maximumFileBytes = 2 * 1024 * 1024;
const maximumImageBytes = 32 * 1024 * 1024;
const maximumSearchEntries = 10_000;
const imageTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
};

export interface WorkspaceEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
}

export interface WorkspaceSummary {
  files: number;
  directories: number;
  truncated: boolean;
}

export type WorkspaceFile =
  | { path: string; kind: 'text'; content: string }
  | { path: string; kind: 'image'; mimeType: string; data: string };

const saveQueues = new Map<string, Promise<void>>();

function inside(root: string, path: string): boolean {
  const difference = relative(root, path);
  return difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

function fileError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') throw new HttpError(404, 'Workspace path not found');
  if (code === 'EACCES' || code === 'EPERM') throw new HttpError(403, 'Cannot read workspace path');
  if (code === 'ELOOP') throw new HttpError(403, 'Workspace path contains a symbolic link loop or changed while opening');
  if (code === 'ENOTDIR') throw new HttpError(400, 'Workspace path is not a directory');
  if (code === 'ENAMETOOLONG') throw new HttpError(400, 'Workspace path is too long');
  throw error;
}

async function workspacePath(cwd: string, path: string): Promise<{ absolute: string; path: string }> {
  if (path.includes('\0') || path.length > 32_768 || isAbsolute(path)) {
    throw new HttpError(400, 'Workspace path must be a relative path');
  }
  const requested = resolve(cwd, path);
  if (!inside(cwd, requested)) throw new HttpError(403, 'Workspace path is outside the session directory');
  let absolute: string;
  try { absolute = await realpath(requested); }
  catch (error) { fileError(error); }
  if (!inside(cwd, absolute)) throw new HttpError(403, 'Workspace symlink points outside the session directory');
  return { absolute, path: relative(cwd, requested).split(sep).join('/') };
}

export async function workspaceTree(cwd: string, path: string): Promise<{ path: string; entries: WorkspaceEntry[] }> {
  const target = await workspacePath(cwd, path);
  try {
    const children = await readdir(target.absolute, { withFileTypes: true });
    const entries: WorkspaceEntry[] = children
      .filter(child => child.isDirectory() || child.isFile())
      .map(child => ({
        name: child.name,
        path: target.path ? `${target.path}/${child.name}` : child.name,
        kind: child.isDirectory() ? 'directory' : 'file',
      }));
    entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name));
    return { path: target.path, entries };
  } catch (error) { fileError(error); }
}

async function walkWorkspace(cwd: string, visit: (entry: WorkspaceEntry) => 'stop' | void): Promise<'truncated' | 'completed'> {
  const pending = [''];
  let inspected = 0;
  for (let index = 0; index < pending.length; index++) {
    const tree = await workspaceTree(cwd, pending[index]!);
    for (const entry of tree.entries) {
      if (entry.kind === 'directory' && ignoredDirectories.has(entry.name)) continue;
      if (++inspected > maximumSearchEntries) return 'truncated';
      if (visit(entry) === 'stop') return 'completed';
      if (entry.kind === 'directory') pending.push(entry.path);
    }
  }
  return 'completed';
}

export async function workspaceSummary(cwd: string): Promise<WorkspaceSummary> {
  let files = 0;
  let directories = 0;
  const result = await walkWorkspace(cwd, entry => {
    if (entry.kind === 'directory') directories += 1;
    else files += 1;
  });
  return { files, directories, truncated: result === 'truncated' };
}

export async function resolveExistingDirectory(
  cwd: string,
  mapError: (cause: unknown) => unknown,
): Promise<string> {
  try {
    const directory = await realpath(cwd);
    if (!(await stat(directory)).isDirectory()) throw new HttpError(400, 'cwd must be a directory');
    return directory;
  } catch (cause) {
    if (cause instanceof HttpError) throw cause;
    throw mapError(cause);
  }
}

export async function workspaceFile(cwd: string, path: string): Promise<WorkspaceFile> {
  return readWorkspaceTarget(await workspacePath(cwd, path));
}

async function readWorkspaceTarget(target: { absolute: string; path: string }): Promise<WorkspaceFile> {
  try {
    const handle = await open(target.absolute, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new HttpError(400, 'Workspace path is not a regular file');
      const mimeType = imageTypes[extname(target.path).toLowerCase()];
      const maximumBytes = mimeType ? maximumImageBytes : maximumFileBytes;
      const maximumLabel = mimeType ? '32 MiB' : '2 MiB';
      if (metadata.size > maximumBytes) throw new HttpError(413, `Workspace preview is limited to ${maximumLabel} per file`);
      // A bounded read also covers a file growing between stat and read.
      const content = Buffer.alloc(maximumBytes + 1);
      let bytesRead = 0;
      while (bytesRead < content.length) {
        const next = await handle.read(content, bytesRead, content.length - bytesRead, bytesRead);
        if (next.bytesRead === 0) break;
        bytesRead += next.bytesRead;
      }
      if (bytesRead > maximumBytes) throw new HttpError(413, `Workspace preview is limited to ${maximumLabel} per file`);
      const bytes = content.subarray(0, bytesRead);
      if (mimeType) return { path: target.path, kind: 'image', mimeType, data: bytes.toString('base64') };
      let decoded: string;
      try { decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch (error) {
        if (error instanceof TypeError) throw new HttpError(415, 'This file is not UTF-8 text or a supported image');
        throw error;
      }
      if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(decoded)) {
        throw new HttpError(415, 'Binary files cannot be previewed as text');
      }
      return { path: target.path, kind: 'text', content: decoded };
    } finally { await handle.close(); }
  } catch (error) { fileError(error); }
}

function queueWorkspaceSave<T>(target: string, operation: () => Promise<T>): Promise<T> {
  const previous = saveQueues.get(target) ?? Promise.resolve();
  let release = () => {};
  const current = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => current);
  saveQueues.set(target, queued);
  return previous
    .then(operation)
    .finally(() => {
      release();
      if (saveQueues.get(target) === queued) saveQueues.delete(target);
    });
}

export async function workspaceSave(cwd: string, path: string, content: string, expectedContent: string): Promise<Extract<WorkspaceFile, { kind: 'text' }>> {
  if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(content)) throw new HttpError(415, 'Only UTF-8 text files can be edited');
  const target = await workspacePath(cwd, path);
  return queueWorkspaceSave(target.absolute, async () => {
    const existing = await readWorkspaceTarget(target);
    if (existing.kind !== 'text') throw new HttpError(415, 'Only UTF-8 text files can be edited');
    const conflict = () => new HttpError(409, '文件已被其他程序修改。请复制当前编辑内容后重新加载，以免覆盖外部更改。');
    if (existing.content !== expectedContent) throw conflict();

    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > maximumFileBytes) throw new HttpError(413, 'Workspace files are limited to 2 MiB');

    // A short temporary basename works for files whose own name approaches NAME_MAX.
    const temporary = resolve(dirname(target.absolute), `.echora-save-${randomUUID()}`);
    let created = false;
    try {
      const metadata = await stat(target.absolute);
      if ((metadata.mode & 0o222) === 0) throw new HttpError(403, '文件为只读，无法保存');
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, metadata.mode);
      created = true;
      try { await handle.writeFile(bytes); await handle.sync(); }
      finally { await handle.close(); }
      const currentTarget = await workspacePath(cwd, path);
      if (currentTarget.absolute !== target.absolute) throw conflict();
      const current = await readWorkspaceTarget(currentTarget);
      if (current.kind !== 'text' || current.content !== expectedContent) throw conflict();
      await rename(temporary, target.absolute);
      created = false;
      return { kind: 'text' as const, path: target.path, content };
    } catch (error) { return fileError(error); }
    finally { if (created) await unlink(temporary); }
  });
}

export async function workspaceSearch(cwd: string, query: string): Promise<Array<Pick<WorkspaceEntry, 'path' | 'kind'>>> {
  const needle = query.trim().toLocaleLowerCase();
  const matches: Array<Pick<WorkspaceEntry, 'path' | 'kind'>> = [];
  const result = await walkWorkspace(cwd, entry => {
    if (matchesFileQuery(entry.path, needle)) {
      matches.push({ path: entry.path, kind: entry.kind });
      if (matches.length === 50) return 'stop';
    }
  });
  if (result === 'truncated') throw new HttpError(413, 'Workspace search is limited to 10000 entries; use a narrower project directory');
  return matches;
}

function matchesFileQuery(path: string, query: string): boolean {
  const characters = [...query];
  if (!characters.length) return true;
  let matched = 0;
  for (const character of path.toLocaleLowerCase()) {
    if (character !== characters[matched]) continue;
    if (++matched === characters.length) return true;
  }
  return false;
}

export async function workspaceDiff(cwd: string, scope: 'uncommitted' | 'unstaged' | 'staged' = 'uncommitted'): Promise<{ diff: string }> {
  try {
    await run('git', ['-C', cwd, 'rev-parse', '--verify', 'HEAD'], { timeout: 10_000, maxBuffer: 64 * 1024 });
    const comparison = scope === 'staged' ? ['--cached', 'HEAD'] : scope === 'unstaged' ? [] : ['HEAD'];
    const { stdout } = await run('git', [
      '-c', 'color.ui=false', '-c', 'core.quotepath=false',
      '-C', cwd, 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames',
      '--src-prefix=a/', '--dst-prefix=b/', '--relative', ...comparison, '--', '.',
    ], {
      timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    });
    return { diff: stdout };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (failure.code === 'ENOENT') throw new HttpError(503, 'Git is not installed or is not available on PATH');
    if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new HttpError(413, 'Git diff exceeds the 4 MiB preview limit');
    if (failure.killed) throw new HttpError(408, 'Git diff timed out after 10 seconds');
    if (failure.stderr?.includes('not a git repository')) throw new HttpError(400, 'The session directory is not a Git repository');
    if (failure.stderr?.includes('Needed a single revision') || failure.stderr?.includes('unknown revision')) {
      throw new HttpError(400, 'Git diff requires a repository with an existing HEAD commit');
    }
    throw error;
  }
}
