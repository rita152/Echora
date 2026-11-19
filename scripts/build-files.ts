import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';

export interface BuildFile {
  path: string;
  sha256: string;
}

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  }));
  return nested.flat();
}

export async function readRuntimeBuildFiles(): Promise<BuildFile[]> {
  const paths = (await Promise.all(['dist-desktop', 'dist-renderer'].map(filesUnder)))
    .flat()
    .sort();
  return Promise.all(paths.map(async path => ({
    path: relative(process.cwd(), path),
    sha256: createHash('sha256').update(await readFile(path)).digest('hex'),
  })));
}

export function buildHash(files: BuildFile[]): string {
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}

export async function assertRuntimeBuildUnchanged(files: BuildFile[]): Promise<void> {
  for (const file of files) {
    const current = createHash('sha256').update(await readFile(file.path)).digest('hex');
    if (current !== file.sha256) throw new Error(`Build changed during capture: ${file.path}`);
  }
}
