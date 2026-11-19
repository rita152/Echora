interface ChangedFile {
  path: string;
  lines: string[];
  additions: number;
  deletions: number;
}

export const diffHunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

const gitPathEscapes: Record<string, string> = {
  '\\': '\\', '"': '"', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
};

function unquoteGitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  return path.slice(1, -1).replace(/\\([0-7]{3}|[\\\"abfnrtv])/g, (_, escape: string) => (
    gitPathEscapes[escape] ?? String.fromCharCode(Number.parseInt(escape, 8))
  ));
}

function patchPath(header: string[]): string | null {
  let sourcePath: string | null = null;
  for (const line of header) {
    const moved = /^(?:rename|copy) to (.*)$/.exec(line);
    if (moved) return unquoteGitPath(moved[1]!);
    if (line.startsWith('+++ ')) {
      const target = unquoteGitPath(line.slice(4).replace(/\t$/, ''));
      if (target.startsWith('b/')) return target.slice(2);
    }
    if (line.startsWith('--- ')) {
      const source = unquoteGitPath(line.slice(4).replace(/\t$/, ''));
      if (source.startsWith('a/')) sourcePath = source.slice(2);
    }
  }
  if (sourcePath !== null) return sourcePath;

  // Binary and mode-only changes have no ---/+++ paths. Moves already have
  // their own header, so the two remaining paths name the same file.
  const first = header[0] ?? '';
  const quoted = /^diff --git "a\/(.*)" "b\/\1"$/.exec(first);
  if (quoted) return unquoteGitPath('"' + quoted[1] + '"');
  return /^diff --git a\/(.*) b\/\1$/.exec(first)?.[1] ?? null;
}

export function changedFiles(diff: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const patch of diff.split(/(?=^diff --git )/m)) {
    if (!patch.startsWith('diff --git ')) continue;
    const patchLines = patch.replace(/\n$/, '').split('\n');
    const firstHunk = patchLines.findIndex(line => diffHunkHeader.test(line));
    const header = firstHunk < 0 ? patchLines : patchLines.slice(0, firstHunk);
    const path = patchPath(header);
    if (path === null) continue;

    const lines = firstHunk < 0 ? [] : patchLines.slice(firstHunk);
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith('+')) additions++;
      if (line.startsWith('-')) deletions++;
    }
    files.push({ path, lines, additions, deletions });
  }
  return files;
}
