const BOARD_MIGRATED_KEY = 'echora.board.migrated.v1';
const LEGACY_TASKS_KEY = 'echora.tasks.page.v1';
const LEGACY_REVIEW_KEY = 'echora.codeReview.v1';

interface LegacyTasksPayload {
  localTasks?: unknown[];
  overrides?: Record<string, unknown>;
  draftOrderByProject?: Record<string, string[]>;
  pinned?: string[];
  hiddenSessionIds?: string[];
}

interface LegacyReviewPayload {
  pinned?: string[];
}

export async function migrateLegacyBoardStorage(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
): Promise<{ imported: number; skipped: number; updatedOverrides: number } | null> {
  if (storage.getItem(BOARD_MIGRATED_KEY) === '1') {
    return null;
  }

  let parsedTasks: LegacyTasksPayload = {};
  try {
    const rawTasks = storage.getItem(LEGACY_TASKS_KEY);
    if (rawTasks) {
      const value = JSON.parse(rawTasks);
      if (value && typeof value === 'object') {
        parsedTasks = value as LegacyTasksPayload;
      }
    }
  } catch {
    // Ignore malformed legacy tasks JSON
  }

  const pinnedSet = new Set<string>(
    Array.isArray(parsedTasks.pinned)
      ? parsedTasks.pinned.filter((id): id is string => typeof id === 'string')
      : [],
  );

  try {
    const rawReview = storage.getItem(LEGACY_REVIEW_KEY);
    if (rawReview) {
      const value = JSON.parse(rawReview) as LegacyReviewPayload;
      if (Array.isArray(value?.pinned)) {
        for (const id of value.pinned) {
          if (typeof id === 'string') pinnedSet.add(id);
        }
      }
    }
  } catch {
    // Ignore malformed legacy review JSON
  }

  const hasData =
    (Array.isArray(parsedTasks.localTasks) && parsedTasks.localTasks.length > 0)
    || (parsedTasks.overrides && Object.keys(parsedTasks.overrides).length > 0)
    || (parsedTasks.draftOrderByProject && Object.keys(parsedTasks.draftOrderByProject).length > 0)
    || pinnedSet.size > 0
    || (Array.isArray(parsedTasks.hiddenSessionIds) && parsedTasks.hiddenSessionIds.length > 0);

  if (!hasData || !window.echora?.request) {
    storage.setItem(BOARD_MIGRATED_KEY, '1');
    return { imported: 0, skipped: 0, updatedOverrides: 0 };
  }

  const result = await window.echora.request<{
    imported: number;
    skipped: number;
    updatedOverrides: number;
  }>('POST', '/board/migrate-local', {
    localTasks: Array.isArray(parsedTasks.localTasks) ? parsedTasks.localTasks : [],
    overrides: parsedTasks.overrides ?? {},
    draftOrderByProject: parsedTasks.draftOrderByProject ?? {},
    pinned: [...pinnedSet],
    hiddenSessionIds: Array.isArray(parsedTasks.hiddenSessionIds) ? parsedTasks.hiddenSessionIds : [],
  });

  storage.setItem(BOARD_MIGRATED_KEY, '1');
  return result;
}
