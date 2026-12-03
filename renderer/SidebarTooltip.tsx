import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './sidebar-tooltip.css';

type TooltipKind = 'activity' | 'project' | 'recents';
interface Tooltip {
  anchor: HTMLElement;
  label: string;
  shortcut: string | null;
  kind: TooltipKind;
  pointer: { x: number; y: number };
}

/** Uses only annotated controls; native title tooltips are not a second source. */
export function SidebarTooltipLayer() {
  const [tooltip, setTooltip] = useState<Tooltip | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const element = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    let candidate: Tooltip | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    function blocked(anchor: HTMLElement): boolean {
      if (!anchor.isConnected || anchor.closest('[inert], [aria-hidden="true"]') || anchor.matches(':disabled')) return true;
      return [...document.querySelectorAll<HTMLElement>('[role="dialog"], [role="menu"]')]
        .some(surface => surface.getClientRects().length
          && !surface.closest('[inert], [aria-hidden="true"]')
          && !surface.contains(anchor));
    }
    function close() {
      if (timer) clearTimeout(timer);
      timer = null; candidate = null; setTooltip(null); setPosition(null);
    }
    function enter(target: EventTarget | null, pointer?: { x: number; y: number }) {
      const anchor = target instanceof Element ? target.closest<HTMLElement>('[data-sidebar-tooltip]') : null;
      if (!anchor || blocked(anchor)) return;
      if (candidate?.anchor === anchor) return;
      close();
      const raw = anchor.dataset.sidebarTooltipKind;
      const kind: TooltipKind = raw === 'project' || raw === 'recents' ? raw : 'activity';
      const bounds = anchor.getBoundingClientRect();
      candidate = { anchor, label: anchor.dataset.sidebarTooltip!, shortcut: anchor.dataset.sidebarTooltipShortcut ?? null,
        kind, pointer: pointer ?? { x: bounds.left + bounds.width / 2, y: bounds.bottom } };
      timer = setTimeout(() => {
        timer = null;
        if (candidate && !blocked(candidate.anchor)) setTooltip({ ...candidate });
      }, kind === 'activity' ? 200 : 500);
    }
    const over = (event: PointerEvent) => enter(event.target, { x: event.clientX, y: event.clientY });
    const move = (event: PointerEvent) => { if (candidate) candidate.pointer = { x: event.clientX, y: event.clientY }; };
    const focus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches(':focus-visible')) enter(event.target);
    };
    const leave = (event: PointerEvent | FocusEvent) => {
      if (candidate && !(event.relatedTarget instanceof Node && candidate.anchor.contains(event.relatedTarget))) close();
    };
    const keyboard = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    const observer = new MutationObserver(() => { if (candidate && blocked(candidate.anchor)) close(); });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['aria-expanded', 'aria-hidden', 'hidden', 'inert'] });
    document.addEventListener('pointerover', over);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerout', leave);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', leave);
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('keydown', keyboard);
    document.addEventListener('scroll', close, true);
    window.addEventListener('blur', close); window.addEventListener('resize', close);
    return () => {
      if (timer) clearTimeout(timer); observer.disconnect();
      document.removeEventListener('pointerover', over); document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerout', leave); document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', leave); document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('keydown', keyboard); document.removeEventListener('scroll', close, true);
      window.removeEventListener('blur', close); window.removeEventListener('resize', close);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tooltip) return;
    const bounds = tooltip.anchor.getBoundingClientRect();
    const size = element.current!.getBoundingClientRect();
    let left: number, top: number;
    if (tooltip.kind === 'activity') {
      left = bounds.left + bounds.width / 2 - size.width / 2;
      top = bounds.top - size.height - 2;
    } else {
      left = tooltip.pointer.x + 1; top = tooltip.pointer.y + 1;
      if (left + size.width > innerWidth) left = tooltip.pointer.x - size.width - 1;
      if (top + size.height > innerHeight) top = tooltip.pointer.y - size.height - 1;
    }
    setPosition({ left: Math.max(0, Math.min(left, innerWidth - size.width)), top: Math.max(0, Math.min(top, innerHeight - size.height)) });
    const description = tooltip.anchor.getAttribute('aria-describedby');
    tooltip.anchor.setAttribute('aria-describedby', [description, id].filter(Boolean).join(' '));
    return () => {
      const remaining = tooltip.anchor.getAttribute('aria-describedby')?.split(' ').filter(value => value !== id).join(' ');
      if (remaining) tooltip.anchor.setAttribute('aria-describedby', remaining);
      else tooltip.anchor.removeAttribute('aria-describedby');
    };
  }, [tooltip, id]);

  return tooltip && createPortal(<div ref={element} id={id} role="tooltip" className={`sidebar-tooltip sidebar-tooltip-${tooltip.kind}`}
    style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? 'visible' : 'hidden' }}>
    <span>{tooltip.label}</span>{tooltip.shortcut && <kbd>{tooltip.shortcut}</kbd>}
  </div>, document.body);
}
