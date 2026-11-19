import type { SessionRecord, TaskSummary } from '../src/domain.js';
import type { SidebarPreferences } from './sidebar-state.js';

type Attention = 'unread' | 'active' | 'idle';
export interface ActivityCandidate { id: string; attention: Attention; recency: number; created: number; pinned: boolean }
export interface SidebarActivitySession {
  activated: number;
  priority: string[];
  pinned: string[];
  frozen: Record<string, number>;
  kept: Record<string, number>;
  known: string[];
  fresh: string[];
  visible: number;
}
export interface SidebarActivityGroup { id: string; label: string; sessions: string[]; wrapped: boolean }

const rank: Record<Attention, number> = { unread: 0, active: 1, idle: 2 };
const unique = (ids: string[]) => [...new Set(ids)];
const startOfDay = (time: number) => { const date = new Date(time); date.setHours(0, 0, 0, 0); return date.getTime(); };

export function sidebarActivityCandidates(sessions: SessionRecord[], tasks: TaskSummary[], preferences: SidebarPreferences,
  activeSessionIds = new Set(tasks.filter(task => task.status === 'running' || task.status === 'queued').map(task => task.sessionId))): ActivityCandidate[] {
  return sessions.filter(session => session.kind === 'orchestrator' && !preferences.archived.includes(session.id)).map(session => ({
    id: session.id,
    attention: preferences.unread.includes(session.id) ? 'unread' as const
      : activeSessionIds.has(session.id) ? 'active' as const : 'idle' as const,
    recency: Date.parse(session.updatedAt), created: Date.parse(session.createdAt), pinned: preferences.pinned.includes(session.id),
  })).sort((left, right) => right.recency - left.recency);
}

function priorityCandidates(session: SidebarActivitySession, candidates: ActivityCandidate[]): ActivityCandidate[] {
  return candidates.filter(candidate => candidate.attention !== 'idle' || session.kept[candidate.id] === candidate.recency)
    .sort((left, right) => rank[left.attention] - rank[right.attention] || right.recency - left.recency);
}

function dayGroups(session: SidebarActivitySession, candidates: ActivityCandidate[], preferences: SidebarPreferences['activity'], now: number): SidebarActivityGroup[] {
  const cutoffDate = new Date(session.activated);
  cutoffDate.setDate(cutoffDate.getDate() - 6); cutoffDate.setHours(0, 0, 0, 0);
  const priorityIds = new Set(session.priority);
  const rows = candidates.map(candidate => ({ ...candidate,
    recency: preferences.showPriority ? session.frozen[candidate.id] ?? candidate.recency : candidate.recency,
  })).filter(candidate => {
    const priority = priorityIds.has(candidate.id);
    return (!preferences.showPriority || candidate.attention === 'idle' || Object.hasOwn(session.frozen, candidate.id))
      && (candidate.recency >= cutoffDate.getTime() || (!preferences.showPriority && priority))
      && (!preferences.showPriority || !priority) && (!preferences.showPinned || !candidate.pinned);
  }).sort((left, right) => right.recency - left.recency);
  const today = startOfDay(now);
  const yesterdayDate = new Date(today); yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const groups: SidebarActivityGroup[] = [];
  for (const candidate of rows) {
    const day = startOfDay(candidate.recency), id = `day-${day}`;
    const previous = groups.at(-1);
    if (previous?.id === id) previous.sessions.push(candidate.id);
    else groups.push({ id, label: day === today ? '今天' : day === yesterdayDate.getTime() ? '昨天'
      : ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][new Date(day).getDay()]!, sessions: [candidate.id], wrapped: false });
  }
  return groups;
}

export function activateSidebarActivity(candidates: ActivityCandidate[], preferences: SidebarPreferences['activity'], now = Date.now()): SidebarActivitySession {
  const session: SidebarActivitySession = { activated: now, priority: [], pinned: candidates.filter(row => row.pinned).map(row => row.id),
    frozen: {}, kept: {}, known: candidates.map(row => row.id), fresh: [], visible: 10 };
  const byId = new Map(candidates.map(candidate => [candidate.id, candidate]));
  session.priority = priorityCandidates(session, candidates).map(row => row.id);
  for (const group of dayGroups(session, candidates, preferences, now)) for (const id of group.sessions) {
    session.frozen[id] = byId.get(id)!.recency;
  }
  return refreshSidebarActivity(session, candidates, preferences, null, now);
}

export function refreshSidebarActivity(previous: SidebarActivitySession, candidates: ActivityCandidate[], preferences: SidebarPreferences['activity'], viewedId: string | null, now = Date.now()): SidebarActivitySession {
  const candidateIds = new Set(candidates.map(candidate => candidate.id));
  const byId = new Map(candidates.map(candidate => [candidate.id, candidate]));
  const session: SidebarActivitySession = {
    ...previous,
    known: previous.known.filter(id => candidateIds.has(id)),
    fresh: previous.fresh.filter(id => candidateIds.has(id)),
    frozen: Object.fromEntries(Object.entries(previous.frozen).filter(([id]) => candidateIds.has(id))),
    kept: Object.fromEntries(Object.entries(previous.kept).filter(([id]) => candidateIds.has(id))),
  };
  const known = new Set(session.known);
  const fresh = new Set(session.fresh);
  for (const candidate of candidates) {
    if (!known.has(candidate.id) && candidate.created >= session.activated - session.activated % 1000 && !fresh.has(candidate.id)) {
      session.fresh.push(candidate.id);
      fresh.add(candidate.id);
    }
    if (!known.has(candidate.id)) {
      session.known.push(candidate.id);
      known.add(candidate.id);
    }
  }
  const newest = candidates.find(candidate => fresh.has(candidate.id));
  if (newest?.attention === 'idle' && (viewedId === null || viewedId === newest.id)) session.kept[newest.id] = newest.recency;
  session.priority = session.priority.filter(id => candidateIds.has(id));
  for (const group of dayGroups(session, candidates, preferences, now)) for (const id of group.sessions) {
    session.frozen[id] ??= byId.get(id)!.recency;
  }
  const incoming = priorityCandidates(session, candidates).map(candidate => candidate.id);
  const incomingIds = new Set(incoming);
  const lead = newest && incomingIds.has(newest.id) && !Object.hasOwn(session.frozen, newest.id) ? [newest.id] : [];
  session.priority = unique([...lead, ...session.priority, ...incoming]);
  const priorityIds = new Set(session.priority);
  const nextPinned = candidates.filter(candidate => candidate.pinned && (!preferences.showPinned || !preferences.showPriority
    || !incomingIds.has(candidate.id) || !priorityIds.has(candidate.id) || session.pinned.includes(candidate.id))).map(candidate => candidate.id);
  const pinnedCandidateIds = new Set(candidates.filter(candidate => candidate.pinned).map(candidate => candidate.id));
  session.pinned = unique([...session.pinned, ...nextPinned]).filter(id => pinnedCandidateIds.has(id));
  if (newest && priorityIds.has(newest.id)) session.fresh = session.fresh.filter(id => id !== newest.id);
  return session;
}

export function prioritySidebarActivity(session: SidebarActivitySession, preferences: SidebarPreferences['activity']): string[] {
  const pinned = new Set(session.pinned);
  return preferences.showPriority ? session.priority.filter(id => !preferences.showPinned || !pinned.has(id)) : [];
}

export function layoutSidebarActivity(session: SidebarActivitySession, candidates: ActivityCandidate[], preferences: SidebarPreferences['activity'], now = Date.now()): { groups: SidebarActivityGroup[]; more: boolean } {
  const candidateIds = new Set(candidates.map(candidate => candidate.id));
  const groups: SidebarActivityGroup[] = [
    ...(preferences.showPriority ? [{ id: 'priority', label: '优先级', sessions: prioritySidebarActivity(session, preferences).filter(id => candidateIds.has(id)), wrapped: true }] : []),
    ...(preferences.showPinned ? [{ id: 'pinned', label: '置顶', sessions: session.pinned.filter(id => candidateIds.has(id)), wrapped: true }] : []),
    ...dayGroups(session, candidates, preferences, now),
  ];
  const total = groups.reduce((sum, group) => sum + group.sessions.length, 0);
  let remaining = session.visible;
  return { groups: groups.map(group => {
    const visible = group.sessions.slice(0, remaining); remaining -= visible.length;
    return { ...group, sessions: visible };
  }).filter(group => group.id === 'priority' || group.sessions.length > 0), more: total > session.visible };
}

export function clearReadSidebarActivity(session: SidebarActivitySession, candidates: ActivityCandidate[]): SidebarActivitySession {
  const attentiveIds = new Set(candidates.filter(candidate => candidate.attention !== 'idle').map(candidate => candidate.id));
  return { ...session, kept: {}, priority: session.priority.filter(id => attentiveIds.has(id)) };
}
