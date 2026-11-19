import { execFile } from 'node:child_process';
import { mkdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { PreparedProjectSources, PrepareProjectSourcesInput } from './contracts.js';

export const prepareProjectSourcesSchema = z.object({
  name: z.string().trim().max(200),
  paths: z.array(z.string().trim().min(1).max(32_768).refine(isAbsolute, '源文件夹路径必须是绝对路径')),
  createDefault: z.boolean(),
}).strict().refine(input => input.createDefault || input.name.length > 0, '项目名称不能为空');

const run = promisify(execFile);

/** Resolve each source once, retaining its order. Only an empty new project allocates a directory. */
export async function prepareProjectSources(
  input: PrepareProjectSourcesInput,
  parentDirectory: string,
): Promise<PreparedProjectSources> {
  const paths: string[] = [];
  for (const path of input.paths) {
    const directory = await realpath(path);
    if (!(await stat(directory)).isDirectory()) throw new Error(`源文件夹不是目录：${directory}`);
    if (!paths.includes(directory)) paths.push(directory);
  }
  const name = input.name || (paths.length ? basename(paths[0]!) : '') || '新建项目';
  if (paths.length || !input.createDefault) return { name, paths };

  await mkdir(parentDirectory, { recursive: true });
  const folderName = name.replace(/[\p{Cc}/\\:*?"<>|]/gu, '_').trim().replace(/^\.+|\.+$/g, '') || 'New project';
  for (let suffix = 1; suffix < 10_000; suffix++) {
    const directory = join(parentDirectory, suffix === 1 ? folderName : `${folderName} ${suffix}`);
    try { await mkdir(directory); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw cause;
    }
    try { await run('git', ['init', '--quiet', directory], { timeout: 30_000 }); }
    catch (cause) {
      try { await rm(directory, { recursive: true }); }
      catch (cleanupCause) { throw new AggregateError([cause, cleanupCause], '初始化项目失败，清理新建目录也失败'); }
      throw cause;
    }
    return { name, paths: [await realpath(directory)] };
  }
  throw new Error('无法创建唯一的项目文件夹');
}
