import { useEffect, useState } from 'react';
import type {
  AgentHarnessId,
  SlashCommandCatalog,
  SlashCommandEntry,
  SlashCommandSkill,
} from '../src/domain.js';
import { commandsRequest } from './workspace-request.js';

const fallbackBuiltinCommands: ReadonlyArray<SlashCommandEntry> = [
  {
    name: 'new',
    invocation: '/new',
    title: '/new',
    description: '在当前项目新建会话',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
  },
  {
    name: 'continue',
    invocation: '/continue',
    title: '/continue',
    description: '继续上一次未完成的工作',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
    argumentHint: '[说明]',
  },
  {
    name: 'compact',
    invocation: '/compact',
    title: '/compact',
    description: '压缩当前会话上下文',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
    argumentHint: '[要求]',
  },
  {
    name: 'side',
    invocation: '/side',
    title: '/side',
    description: '开启独立讨论',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
  },
  {
    name: 'model',
    invocation: '/model',
    title: '/model',
    description: '切换当前会话模型与思考强度',
    kind: 'builtin',
    source: 'builtin',
    sourceLabel: '内置',
    argumentHint: '[模型名称]',
  },
];

const commandCatalogCache = new Map<string, SlashCommandCatalog>();
const catalogListeners = new Set<() => void>();
let catalogVersion = 0;

export function notifyCommandCatalogInvalidated(): void {
  catalogVersion += 1;
  commandCatalogCache.clear();
  for (const listener of catalogListeners) listener();
}

function subscribeCommandCatalogInvalidation(listener: () => void): () => void {
  catalogListeners.add(listener);
  return () => {
    catalogListeners.delete(listener);
  };
}

interface ParsedMentionTrigger {
  rawToken: string;
  query: string;
  lineStart?: number;
  lineEnd?: number;
}

/**
 * Parses trailing `@query` tokens, supporting optional line-range suffixes:
 * - `@src/server.ts:10-42`
 * - `@src/server.ts:42`
 * - `@src/server.ts#L10-L42`
 * - `@src/server.ts#L42`
 */
export function parseMentionTrigger(text: string): ParsedMentionTrigger | null {
  const match = /(?:^|\s)@([^\s]*)$/.exec(text);
  if (!match) return null;
  const rawToken = match[1]!;
  const hashRange = /^(.+?)#L(\d+)(?:-L?(\d+))?$/i.exec(rawToken);
  if (hashRange) {
    const start = Number(hashRange[2]);
    const end = hashRange[3] ? Number(hashRange[3]) : start;
    if (Number.isFinite(start) && start >= 1 && Number.isFinite(end) && end >= start) {
      return { rawToken, query: hashRange[1]!, lineStart: start, lineEnd: end };
    }
  }
  const colonRange = /^(.+?):(\d+)(?:-(\d+))?$/.exec(rawToken);
  if (colonRange) {
    const start = Number(colonRange[2]);
    const end = colonRange[3] ? Number(colonRange[3]) : start;
    if (Number.isFinite(start) && start >= 1 && Number.isFinite(end) && end >= start) {
      return { rawToken, query: colonRange[1]!, lineStart: start, lineEnd: end };
    }
  }
  // Allow incomplete trailing `:10-` or `#L10-` while user is still typing a range
  const partialRange = /^(.+?)(?::(\d+)-?|#L(\d+)-?L?)$/i.exec(rawToken);
  if (partialRange) {
    const start = Number(partialRange[2] ?? partialRange[3]);
    if (Number.isFinite(start) && start >= 1) {
      return { rawToken, query: partialRange[1]!, lineStart: start };
    }
  }
  return { rawToken, query: rawToken };
}

export function parseSkillDollarTrigger(text: string): string | null {
  const match = /(?:^|\s)\$([^\s]*)$/.exec(text);
  return match ? match[1]! : null;
}

export function parseSlashTrigger(text: string): string | null {
  const match = /^\/([^\s]*)$/.exec(text);
  return match ? match[1]! : null;
}

export function filterSlashCommands(
  entries: readonly SlashCommandEntry[],
  query: string,
): SlashCommandEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...entries];
  const scored: Array<{ entry: SlashCommandEntry; score: number }> = [];
  for (const entry of entries) {
    const nameLower = entry.name.toLocaleLowerCase();
    const invLower = entry.invocation.toLocaleLowerCase();
    const descLower = entry.description.toLocaleLowerCase();
    const sourceLower = entry.sourceLabel.toLocaleLowerCase();
    const skillLower = entry.skillName?.toLocaleLowerCase() ?? '';
    let score = 0;
    if (nameLower === needle || invLower === `/${needle}` || skillLower === needle) {
      score = 100;
    } else if (nameLower.startsWith(needle) || invLower.startsWith(`/${needle}`) || skillLower.startsWith(needle)) {
      score = 80;
    } else if (nameLower.includes(needle) || invLower.includes(needle) || skillLower.includes(needle)) {
      score = 60;
    } else if (descLower.includes(needle) || sourceLower.includes(needle)) {
      score = 30;
    }
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((item) => item.entry);
}

export function filterSkills(
  skills: readonly SlashCommandSkill[],
  query: string,
): SlashCommandSkill[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...skills];
  return skills.filter((skill) =>
    skill.name.toLocaleLowerCase().includes(needle)
    || skill.description.toLocaleLowerCase().includes(needle)
    || skill.sourceLabel.toLocaleLowerCase().includes(needle),
  );
}

export function resolveModelByQuery<T extends { provider: string; modelId: string; name: string }>(
  models: readonly T[],
  query: string,
): T | null {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return null;
  return models.find((m) => `${m.provider}/${m.modelId}`.toLocaleLowerCase() === needle)
    ?? models.find((m) => m.modelId.toLocaleLowerCase() === needle)
    ?? models.find((m) => m.name.toLocaleLowerCase() === needle)
    ?? models.find((m) => `${m.provider}/${m.modelId}`.toLocaleLowerCase().includes(needle))
    ?? models.find((m) => m.name.toLocaleLowerCase().includes(needle))
    ?? null;
}

export function useSlashCommandCatalog(options: {
  sessionId: string | null;
  cwd: string;
  harness?: AgentHarnessId;
  worktree?: string;
  deviceId?: string;
  enabled?: boolean;
}) {
  const { sessionId, cwd, harness, worktree, deviceId, enabled = true } = options;
  const effectiveDraftHarness = sessionId ? undefined : harness;
  const cacheKey = JSON.stringify([sessionId, cwd, effectiveDraftHarness ?? '', worktree ?? '', deviceId ?? '']);
  const [catalog, setCatalog] = useState<SlashCommandCatalog | null>(
    () => commandCatalogCache.get(cacheKey) ?? null,
  );
  const [loading, setLoading] = useState(false);
  const [version, setVersion] = useState(catalogVersion);

  useEffect(() => {
    return subscribeCommandCatalogInvalidation(() => setVersion(catalogVersion));
  }, []);

  useEffect(() => {
    if (!enabled || (!sessionId && !cwd)) {
      setCatalog(null);
      return;
    }
    const cached = commandCatalogCache.get(cacheKey);
    if (cached) setCatalog(cached);
    let disposed = false;
    setLoading(true);
    const path = commandsRequest(sessionId, cwd, { worktree, deviceId, harness: effectiveDraftHarness });
    void window.echora
      .request<SlashCommandCatalog>('GET', path, undefined, deviceId)
      .then((result) => {
        if (disposed) return;
        commandCatalogCache.set(cacheKey, result);
        setCatalog(result);
      })
      .catch((cause) => {
        if (!disposed) console.warn('[echora] Failed to load slash command catalog:', cause);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [cacheKey, sessionId, cwd, effectiveDraftHarness, worktree, deviceId, enabled, version]);

  return {
    commands: catalog?.commands ?? fallbackBuiltinCommands,
    skills: catalog?.skills ?? [],
    harness: catalog?.harness ?? harness,
    loading,
  };
}
