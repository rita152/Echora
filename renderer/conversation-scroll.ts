export const conversationBottomThreshold = 8;

export interface ConversationScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ConversationScrollState {
  follow: boolean;
  lastScrollTop: number;
  programmaticScrollTop: number | null;
}

/** Tracks whether conversation streaming should keep the viewport pinned to the bottom. */
export function createConversationScrollState(): ConversationScrollState {
  return { follow: true, lastScrollTop: 0, programmaticScrollTop: null };
}

export function distanceFromBottom(metrics: ConversationScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

/** Pauses auto-follow when the user expands inline disclosures so content grows downward in place. */
export function pauseConversationFollow(state: ConversationScrollState): void {
  state.follow = false;
  state.programmaticScrollTop = null;
}

/** Resumes auto-follow after collapsing a disclosure only if the viewport rests at the bottom. */
export function syncConversationFollowAfterCollapse(
  state: ConversationScrollState,
  metrics: ConversationScrollMetrics,
): void {
  state.lastScrollTop = metrics.scrollTop;
  state.programmaticScrollTop = null;
  if (distanceFromBottom(metrics) <= conversationBottomThreshold) {
    state.follow = true;
  }
}

/** Returns the bottom scrollTop to apply pre-paint when following, or null when no write is needed. */
export function nextAutoFollowScrollTop(
  state: ConversationScrollState,
  metrics: ConversationScrollMetrics,
): number | null {
  const target = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  if (!state.follow || Math.abs(metrics.scrollTop - target) <= 0.5) {
    state.lastScrollTop = metrics.scrollTop;
    return null;
  }
  state.programmaticScrollTop = target;
  state.lastScrollTop = target;
  return target;
}

/** Updates auto-follow from scroll events while ignoring programmatic jumps and shrink clamps. */
export function handleConversationScroll(
  state: ConversationScrollState,
  metrics: ConversationScrollMetrics,
): void {
  const currentTop = metrics.scrollTop;
  const previousTop = state.lastScrollTop;
  const currentDistance = distanceFromBottom(metrics);
  state.lastScrollTop = currentTop;

  if (state.programmaticScrollTop !== null && Math.abs(currentTop - state.programmaticScrollTop) <= 1) {
    state.programmaticScrollTop = null;
    return;
  }
  state.programmaticScrollTop = null;

  if (currentTop < previousTop - 0.5) {
    if (currentDistance > 1) {
      state.follow = false;
    }
    return;
  }

  if (currentTop > previousTop + 0.5) {
    state.follow = currentDistance <= conversationBottomThreshold;
  }
}
