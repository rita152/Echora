import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conversationBottomThreshold,
  createConversationScrollState,
  handleConversationScroll,
  nextAutoFollowScrollTop,
  pauseConversationFollow,
  syncConversationFollowAfterCollapse,
} from '../renderer/conversation-scroll.js';

test('initial auto-follow snaps to bottom and ignores matching async programmatic scroll event', () => {
  const state = createConversationScrollState();
  const target = nextAutoFollowScrollTop(state, {
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(target, 700);
  assert.equal(state.programmaticScrollTop, 700);
  assert.equal(state.lastScrollTop, 700);

  handleConversationScroll(state, {
    scrollTop: 700,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(state.follow, true);
  assert.equal(state.programmaticScrollTop, null);
  assert.equal(state.lastScrollTop, 700);
});

test('streaming updates with unchanged scrollHeight skip redundant scrollTop writes', () => {
  const state = createConversationScrollState();
  const initialTarget = nextAutoFollowScrollTop(state, {
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(initialTarget, 700);

  const redundant = nextAutoFollowScrollTop(state, {
    scrollTop: 700,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(redundant, null);
  assert.equal(state.follow, true);
});

test('pausing follow on inline disclosure expansion prevents streaming from jumping to bottom', () => {
  const state = createConversationScrollState();
  assert.equal(
    nextAutoFollowScrollTop(state, {
      scrollTop: 0,
      scrollHeight: 500,
      clientHeight: 500,
    }),
    null,
  );

  pauseConversationFollow(state);
  assert.equal(state.follow, false);

  // Content overflows after expanding tool group and keeps streaming updates.
  const next = nextAutoFollowScrollTop(state, {
    scrollTop: 0,
    scrollHeight: 1400,
    clientHeight: 500,
  });
  assert.equal(next, null);
  assert.equal(state.follow, false);
});

test('scrolling upward by a small distance pauses auto-follow even below legacy 100px threshold', () => {
  const state = createConversationScrollState();
  nextAutoFollowScrollTop(state, {
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 500,
  });

  handleConversationScroll(state, {
    scrollTop: 680,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(state.follow, false);
  assert.equal(
    nextAutoFollowScrollTop(state, {
      scrollTop: 680,
      scrollHeight: 1450,
      clientHeight: 500,
    }),
    null,
  );
});

test('content shrink clamping scrollTop to bottom does not disable auto-follow', () => {
  const state = createConversationScrollState();
  nextAutoFollowScrollTop(state, {
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  handleConversationScroll(state, {
    scrollTop: 700,
    scrollHeight: 1200,
    clientHeight: 500,
  });

  // Viewport clamps upward from 700 to 500 when content shrinks to 1000, still at bottom.
  handleConversationScroll(state, {
    scrollTop: 500,
    scrollHeight: 1000,
    clientHeight: 500,
  });
  assert.equal(state.follow, true);
});

test('scrolling downward re-enables auto-follow only within bottom threshold', () => {
  const state = createConversationScrollState();
  pauseConversationFollow(state);
  state.lastScrollTop = 100;

  // Scroll down, still > 8px from bottom (1200 - 685 - 500 = 15px).
  handleConversationScroll(state, {
    scrollTop: 685,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(state.follow, false);

  // Scroll down into bottom threshold (1200 - 692 - 500 = 8px).
  handleConversationScroll(state, {
    scrollTop: 700 - conversationBottomThreshold,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(state.follow, true);
});

test('collapsing disclosures re-enables auto-follow only when resting at bottom', () => {
  const state = createConversationScrollState();
  pauseConversationFollow(state);

  // Collapsed while still far above the bottom.
  syncConversationFollowAfterCollapse(state, {
    scrollTop: 100,
    scrollHeight: 1200,
    clientHeight: 500,
  });
  assert.equal(state.follow, false);

  // Collapsed back to a non-overflowing or bottom-resting viewport.
  syncConversationFollowAfterCollapse(state, {
    scrollTop: 0,
    scrollHeight: 500,
    clientHeight: 500,
  });
  assert.equal(state.follow, true);
});

test('browser overflow-anchor scrollTop sync while paused does not falsely re-enable follow', () => {
  const state = createConversationScrollState();
  pauseConversationFollow(state);
  state.lastScrollTop = 200;

  // Browser shifts scrollTop downward synchronously during layout before effect runs.
  const target = nextAutoFollowScrollTop(state, {
    scrollTop: 320,
    scrollHeight: 1500,
    clientHeight: 500,
  });
  assert.equal(target, null);
  assert.equal(state.lastScrollTop, 320);

  // Matching async scroll event fires at 320.
  handleConversationScroll(state, {
    scrollTop: 320,
    scrollHeight: 1500,
    clientHeight: 500,
  });
  assert.equal(state.follow, false);

  // Even if overflow-anchor moved scrollTop to the bottom while paused, follow stays false.
  nextAutoFollowScrollTop(state, {
    scrollTop: 1000,
    scrollHeight: 1500,
    clientHeight: 500,
  });
  handleConversationScroll(state, {
    scrollTop: 1000,
    scrollHeight: 1500,
    clientHeight: 500,
  });
  assert.equal(state.follow, false);
});
