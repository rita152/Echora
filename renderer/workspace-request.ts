export function workspaceRequest(
  sessionId: string | null,
  cwd: string,
  kind: 'tree' | 'file' | 'search' | 'worktrees',
  values: Record<string, string | undefined> = {},
): string {
  const params: Record<string, string> = {};
  if (sessionId === null && cwd) params.cwd = cwd;
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') params[key] = value;
  }
  const query = new URLSearchParams(params);
  const base = `${sessionId === null ? '' : `/sessions/${encodeURIComponent(sessionId)}`}/workspace/${kind}`;
  const serialized = query.toString();
  return serialized ? `${base}?${serialized}` : base;
}

export function commandsRequest(
  sessionId: string | null,
  cwd: string,
  values: { worktree?: string; deviceId?: string } = {},
): string {
  const params: Record<string, string> = {};
  if (sessionId === null && cwd) params.cwd = cwd;
  if (values.worktree) params.worktree = values.worktree;
  if (values.deviceId) params.deviceId = values.deviceId;
  const query = new URLSearchParams(params);
  const base = sessionId === null
    ? '/workspace/commands'
    : `/sessions/${encodeURIComponent(sessionId)}/commands`;
  const serialized = query.toString();
  return serialized ? `${base}?${serialized}` : base;
}
