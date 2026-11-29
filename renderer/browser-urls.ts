import type { TranscriptEntry } from '../src/conversation.js';

export interface ModelOutputUrl {
  url: string;
  label: string;
  host: string;
  entryId: string;
}

const markdownLinkPattern = /(!?)\[([^\]]*)\]\((https?:\/\/[^\s)<>]+)\)/gi;
const bareUrlPattern = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef]+/gi;

function trimTrailingPunctuation(raw: string): string {
  let value = raw.trim();
  while (value.length > 0) {
    const last = value.at(-1)!;
    if (/[.,;:!?'"，。；：！？、》」』】]/.test(last)) {
      value = value.slice(0, -1);
      continue;
    }
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{';
      const opens = (value.match(new RegExp(`\\${open}`, 'g')) ?? []).length;
      const closes = (value.match(new RegExp(`\\${last}`, 'g')) ?? []).length;
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return value;
}

function normalizeHttpUrl(raw: string): { url: string; host: string; pathname: string } | null {
  const cleaned = trimTrailingPunctuation(raw);
  try {
    const parsed = new URL(cleaned);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password) return null;
    return {
      url: parsed.href,
      host: parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname,
      pathname: parsed.pathname,
    };
  } catch {
    return null;
  }
}

export function extractUrlsFromText(text: string): Array<{ url: string; label: string; host: string }> {
  if (!text) return [];
  const results: Array<{ url: string; label: string; host: string }> = [];
  const seen = new Set<string>();
  const skippedImageUrls = new Set<string>();

  let stripped = text.replace(/```[\s\S]*?```/g, ' ');
  stripped = stripped.replace(markdownLinkPattern, (_match, bang: string, label: string, rawUrl: string) => {
    const normalized = normalizeHttpUrl(rawUrl);
    if (!normalized) return ' ';
    if (bang === '!') {
      skippedImageUrls.add(normalized.url);
      return ' ';
    }
    if (!seen.has(normalized.url)) {
      seen.add(normalized.url);
      const cleanLabel = label.trim() || normalized.host;
      results.push({ url: normalized.url, label: cleanLabel, host: normalized.host });
    }
    return ' ';
  });

  for (const match of stripped.matchAll(bareUrlPattern)) {
    const normalized = normalizeHttpUrl(match[0]);
    if (!normalized || seen.has(normalized.url) || skippedImageUrls.has(normalized.url)) continue;
    seen.add(normalized.url);
    results.push({
      url: normalized.url,
      label: normalized.pathname !== '/' ? `${normalized.host}${normalized.pathname}` : normalized.host,
      host: normalized.host,
    });
  }

  return results;
}

/** Extract unique HTTP/HTTPS URLs from assistant messages, newest first. */
export function extractModelUrls(entries: readonly TranscriptEntry[]): ModelOutputUrl[] {
  const results: ModelOutputUrl[] = [];
  const seen = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.kind !== 'assistant' || !entry.text) continue;
    const urls = extractUrlsFromText(entry.text);
    for (let urlIndex = urls.length - 1; urlIndex >= 0; urlIndex -= 1) {
      const item = urls[urlIndex]!;
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      results.push({ ...item, entryId: entry.id });
    }
  }
  return results;
}
