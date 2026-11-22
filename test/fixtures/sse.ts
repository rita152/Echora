import type { EventRecord } from '../../src/domain.js';

/** Drain every complete SSE frame buffered in `pending`, returning the unconsumed tail. */
export function consumeSseFrames(
  pending: string,
  onEvent: (event: EventRecord) => boolean,
): { pending: string; stopped: boolean } {
  let boundary: number;
  while ((boundary = pending.indexOf('\n\n')) !== -1) {
    const frame = pending.slice(0, boundary);
    pending = pending.slice(boundary + 2);
    const data = frame.split('\n').find((line) => line.startsWith('data: '));
    if (!data) continue;
    if (onEvent(JSON.parse(data.slice(6)) as EventRecord)) return { pending, stopped: true };
  }
  return { pending, stopped: false };
}
