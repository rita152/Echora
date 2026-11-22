import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';

/** Refreshes on window focus (throttled to once a minute) and on a fixed interval. */
export function useFocusRefresh(onRefresh: () => void, intervalMs: number): void {
  const lastRefresh = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastRefresh.current < 60_000) return;
      lastRefresh.current = now;
      onRefresh();
    };
    const timer = window.setInterval(onRefresh, intervalMs);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [intervalMs]);
}

export function menuItems(container: Element | null): HTMLElement[] {
  return [...(container?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])') ?? [])]
    .filter(element => element.getClientRects().length > 0);
}

/** Moves focus within an open menu; returns whether the key was handled. */
export function moveMenuFocus(items: readonly HTMLElement[], key: string): boolean {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return false;
  if (!items.length) return false;
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next = key === 'Home'
    ? 0
    : key === 'End'
      ? items.length - 1
      : (current + (key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
  items[next]?.focus();
  return true;
}

export function trapDialogTab(
  event: ReactKeyboardEvent,
  container: Element | null,
  selector = 'button:not([disabled])',
): void {
  if (event.key !== 'Tab') return;
  const controls = [...(container?.querySelectorAll<HTMLElement>(selector) ?? [])]
    .filter(element => element.getClientRects().length > 0);
  if (!controls.length) return;
  const first = controls[0]!;
  const last = controls.at(-1)!;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
