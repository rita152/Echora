import type { Element, Root, RootContent } from 'hast';
import type { Plugin } from 'unified';

const headingTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

export type ResolvedMarkdownLink =
  | { kind: 'external'; url: string }
  | { kind: 'anchor'; hash: string }
  | { kind: 'file'; path: string; hash: string | null; line: number | null };

export function nodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  if ('value' in node && typeof node.value === 'string') return node.value;
  if (!('children' in node) || !Array.isArray(node.children)) return '';
  return node.children.map(nodeText).join('');
}

export function slugifyMarkdownHeading(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

export function decodeMarkdownHash(rawHash: string): string {
  const clean = rawHash.replace(/^#/, '');
  try {
    return decodeURIComponent(clean);
  } catch {
    return clean;
  }
}

export function findMarkdownAnchorElement(
  container: HTMLElement | null,
  rawHash: string,
): HTMLElement | null {
  if (!container) return null;
  const raw = rawHash.replace(/^#/, '');
  const decoded = decodeMarkdownHash(raw);
  const slug = slugifyMarkdownHeading(decoded);
  const candidates = [...new Set([decoded, raw, slug])].filter(Boolean);
  for (const candidate of candidates) {
    const escaped = CSS.escape(candidate);
    const target =
      container.querySelector<HTMLElement>(`[id="${escaped}"]`) ??
      container.querySelector<HTMLElement>(`a[name="${escaped}"]`);
    if (target) return target;
  }
  return null;
}

export function resolveWorkspaceMarkdownLink(
  href: string,
  currentPath: string | null,
  cwd = '',
): ResolvedMarkdownLink | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: 'external', url: trimmed };
  }
  if (trimmed.startsWith('#')) {
    const hash = decodeMarkdownHash(trimmed.slice(1));
    return hash ? { kind: 'anchor', hash } : null;
  }

  let targetHref = trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[^/\\]+:\d+(?::\d+)?(?:#.*)?$/.test(trimmed)) {
    if (!/^file:\/\//i.test(trimmed)) return null;
    try {
      const fileUrl = new URL(trimmed);
      targetHref = `${decodeURIComponent(fileUrl.pathname)}${fileUrl.hash}`;
    } catch {
      return null;
    }
  }

  const hashIndex = targetHref.indexOf('#');
  const rawPath = hashIndex === -1 ? targetHref : targetHref.slice(0, hashIndex);
  const rawHash = hashIndex === -1 ? '' : targetHref.slice(hashIndex + 1);
  const queryIndex = rawPath.indexOf('?');
  const pathWithoutQuery = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex);
  let decodedPath = pathWithoutQuery;
  try {
    decodedPath = decodeURIComponent(pathWithoutQuery);
  } catch {
    // Keep raw path if percent-encoding is incomplete.
  }
  decodedPath = decodedPath.replaceAll('\\', '/');

  let line: number | null = null;
  const lineSuffixMatch = /^(.+?):(\d+)(?::\d+)?$/.exec(decodedPath);
  if (lineSuffixMatch && lineSuffixMatch[1]) {
    decodedPath = lineSuffixMatch[1];
    line = Number(lineSuffixMatch[2]);
  }

  const decodedHash = rawHash ? decodeMarkdownHash(rawHash) : null;
  if (line === null && decodedHash) {
    const hashLineMatch = /^L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(decodedHash);
    if (hashLineMatch) line = Number(hashLineMatch[1]);
  }

  const normalizedCwd = cwd.replaceAll('\\', '/').replace(/\/+$/, '');
  const normalizedCurrent = currentPath ? currentPath.replaceAll('\\', '/').replace(/^\/+/, '') : null;
  let baseSegments: string[];
  if (normalizedCwd && (decodedPath === normalizedCwd || decodedPath.startsWith(`${normalizedCwd}/`))) {
    decodedPath = decodedPath.slice(normalizedCwd.length).replace(/^\/+/, '');
    baseSegments = [];
  } else if (decodedPath.startsWith('/')) {
    decodedPath = decodedPath.replace(/^\/+/, '');
    baseSegments = [];
  } else {
    baseSegments = normalizedCurrent ? normalizedCurrent.split('/').filter(Boolean).slice(0, -1) : [];
  }

  const segments = [...baseSegments];
  for (const segment of decodedPath.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  if (segments.length === 0) {
    return decodedHash ? { kind: 'anchor', hash: decodedHash } : null;
  }

  const resolvedPath = segments.join('/');
  if (resolvedPath === normalizedCurrent && decodedHash && line === null) {
    return { kind: 'anchor', hash: decodedHash };
  }
  return { kind: 'file', path: resolvedPath, hash: decodedHash, line };
}

function createMarkdownStructurePlugin(preserveHanInlineCode: boolean): Plugin<[], Root> {
  return () => (tree, file) => {
    const source = String(file);
    const slugCounts = new Map<string, number>();

    function normalize(children: RootContent[], insideCode = false) {
      let precedingElement: Element | undefined;
      for (let index = 0; index < children.length; index += 1) {
        const element = children[index]!;
        if (element.type !== 'element') continue;

        if (headingTags.has(element.tagName) && !element.properties.id) {
          const baseSlug = slugifyMarkdownHeading(nodeText(element));
          if (baseSlug) {
            const count = slugCounts.get(baseSlug) ?? 0;
            slugCounts.set(baseSlug, count + 1);
            element.properties.id = count === 0 ? baseSlug : `${baseSlug}-${count}`;
          }
        }

        if (!preserveHanInlineCode && element.tagName === 'ul' && precedingElement?.tagName === 'ol') {
          // The reference continues an ordered item with an immediately following unordered list.
          const lastItem = precedingElement.children.findLast((child) => child.type === 'element' && child.tagName === 'li');
          if (lastItem?.type === 'element') {
            lastItem.children.push(element);
            normalize(element.children);
            children.splice(index, 1);
            index -= 1;
            continue;
          }
        }

        if (!preserveHanInlineCode && element.tagName === 'code' && !insideCode) {
          const start = element.position?.start.offset;
          const end = element.position?.end.offset;
          // Backticks touching Han text or Chinese punctuation are literal in the reference.
          if (start && end && /[\p{Script=Han}、。，：；！？]$/u.test(source.slice(Math.max(0, start - 2), start))) {
            children[index] = { type: 'text', value: source.slice(start, end) };
            continue;
          }
        }

        if (!preserveHanInlineCode && element.tagName === 'input' && element.properties.type === 'checkbox') {
          const label = children[index + 1];
          if (label?.type === 'text') label.value = label.value.trimStart();
        }
        normalize(element.children, insideCode || element.tagName === 'pre');
        precedingElement = element;
      }
    }

    normalize(tree.children);
  };
}

export const assistantMarkdownStructure: Plugin<[], Root> = createMarkdownStructurePlugin(false);
export const fileMarkdownStructure: Plugin<[], Root> = createMarkdownStructurePlugin(true);
