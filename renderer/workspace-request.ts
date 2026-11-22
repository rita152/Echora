export function workspaceRequest(sessionId: string | null, cwd: string, kind: 'tree' | 'file' | 'search' | 'summary',
  values: Record<string, string> = {}): string {
  const query = new URLSearchParams({ ...(sessionId === null ? { cwd } : {}), ...values });
  return `${sessionId === null ? '' : `/sessions/${sessionId}`}/workspace/${kind}?${query}`;
}
