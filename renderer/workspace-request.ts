import type { AgentHarnessId } from '../src/domain.js';

function appendQuery(base: string, sessionId: string | null, cwd: string, values: Record<string, string | undefined>): string {
  const params: Record<string, string> = {};
  if (sessionId === null && cwd) params.cwd = cwd;
  for (const [key, value] of Object.entries(values)) {
    if (value) params[key] = value;
  }
  const serialized = new URLSearchParams(params).toString();
  return serialized ? `${base}?${serialized}` : base;
}

export function workspaceRequest(
  sessionId: string | null,
  cwd: string,
  kind: 'tree' | 'file' | 'search' | 'worktrees',
  values: Record<string, string | undefined> = {},
): string {
  const base = `${sessionId === null ? '' : `/sessions/${encodeURIComponent(sessionId)}`}/workspace/${kind}`;
  return appendQuery(base, sessionId, cwd, values);
}

export function commandsRequest(
  sessionId: string | null,
  cwd: string,
  values: { worktree?: string; deviceId?: string; harness?: AgentHarnessId } = {},
): string {
  const base = sessionId === null
    ? '/workspace/commands'
    : `/sessions/${encodeURIComponent(sessionId)}/commands`;
  return appendQuery(base, sessionId, cwd, {
    worktree: values.worktree,
    deviceId: values.deviceId,
    ...(sessionId === null && values.harness ? { harness: values.harness } : {}),
  });
}
