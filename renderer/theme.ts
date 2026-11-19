import { z } from 'zod';

export type ThemeMode = 'light' | 'dark' | 'system';

export const fontSizeRanges = {
  ui: { defaultSize: 14, min: 11, max: 16 },
  code: { defaultSize: 12, min: 8, max: 24 },
};

export function readFontSize(kind: 'ui' | 'code'): number {
  const range = fontSizeRanges[kind];
  const saved = localStorage.getItem(`echora.${kind}FontSize`);
  if (saved === null) return range.defaultSize;
  const parsed = z.coerce.number().min(range.min).max(range.max).safeParse(saved);
  return parsed.success ? parsed.data : range.defaultSize;
}
