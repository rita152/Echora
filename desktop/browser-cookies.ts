import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { CookiesSetDetails, Session } from 'electron';
import { z } from 'zod';

export interface ParsedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
  expirationDate?: number;
  hostOnly?: boolean;
  url?: string;
}

export interface CookieImportResult {
  imported: number;
  skipped: number;
  failed: number;
  domains: string[];
  errors: string[];
}

export interface CookieImportRecord extends CookieImportResult {
  source: 'chrome-local' | 'file' | 'text' | 'chrome-extension';
  importedAt: string;
  profileLabel?: string;
}

export interface CookieBridgeStatus {
  running: boolean;
  url: string | null;
  token: string | null;
  extensionPath: string;
  lastImport: CookieImportRecord | null;
}

const MAX_COOKIE_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_COOKIE_COUNT = 20_000;

function normalizeSameSite(raw: unknown): ParsedCookie['sameSite'] {
  if (typeof raw !== 'string') return 'unspecified';
  const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized === 'none' || normalized === 'no_restriction') return 'no_restriction';
  if (normalized === 'lax') return 'lax';
  if (normalized === 'strict') return 'strict';
  return 'unspecified';
}

function normalizeExpiration(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    // Detect millisecond timestamps (year > 2286 in seconds).
    return raw > 10_000_000_000 ? raw / 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      if (numeric <= 0) return undefined;
      return numeric > 10_000_000_000 ? numeric / 1000 : numeric;
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate) && parsedDate > 0) return parsedDate / 1000;
  }
  return undefined;
}

function sanitizeDomain(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname;
    } catch {
      return '';
    }
  }
  return trimmed.replace(/\/.*$/, '');
}

const jsonCookieSchema = z.object({
  name: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean()]).transform(String).default(''),
  domain: z.string().optional(),
  host: z.string().optional(),
  url: z.string().optional(),
  path: z.string().optional(),
  secure: z.boolean().optional(),
  httpOnly: z.boolean().optional(),
  http_only: z.boolean().optional(),
  sameSite: z.unknown().optional(),
  same_site: z.unknown().optional(),
  expirationDate: z.unknown().optional(),
  expires: z.unknown().optional(),
  expiry: z.unknown().optional(),
  session: z.boolean().optional(),
  hostOnly: z.boolean().optional(),
}).passthrough();

export function parseCookiesFromJson(raw: unknown): { cookies: ParsedCookie[]; skipped: number; errors: string[] } {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'object' && raw !== null && 'cookies' in raw && Array.isArray((raw as { cookies: unknown }).cookies)) {
    list = (raw as { cookies: unknown[] }).cookies;
  } else {
    throw new Error('Cookie JSON must be an array or an object with a "cookies" array');
  }
  if (list.length > MAX_COOKIE_COUNT) {
    throw new Error(`Cookie export exceeds the ${MAX_COOKIE_COUNT} cookie limit`);
  }
  const cookies: ParsedCookie[] = [];
  const errors: string[] = [];
  let skipped = 0;

  for (let index = 0; index < list.length; index += 1) {
    const parsed = jsonCookieSchema.safeParse(list[index]);
    if (!parsed.success) {
      skipped += 1;
      if (errors.length < 10) {
        errors.push(`Row ${index + 1}: invalid cookie entry`);
      }
      continue;
    }
    const entry = parsed.data;
    const rawDomain = entry.domain ?? entry.host ?? '';
    let domain = sanitizeDomain(rawDomain);
    let url = entry.url?.trim();
    if (!domain && url) {
      try {
        const parsedUrl = new URL(url);
        if (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') {
          domain = parsedUrl.hostname;
        }
      } catch {
        url = undefined;
      }
    }
    if (!domain) {
      skipped += 1;
      if (errors.length < 10) {
        errors.push(`Cookie "${entry.name}": missing domain or url`);
      }
      continue;
    }
    const isSession = entry.session === true;
    const expirationDate = isSession
      ? undefined
      : normalizeExpiration(entry.expirationDate ?? entry.expires ?? entry.expiry);
    const sameSite = normalizeSameSite(entry.sameSite ?? entry.same_site);
    const secure = entry.secure === true || sameSite === 'no_restriction';
    const path = entry.path && entry.path.startsWith('/') ? entry.path : '/';
    const hostOnly = entry.hostOnly !== undefined
      ? entry.hostOnly
      : !domain.startsWith('.');
    cookies.push({
      name: entry.name,
      value: entry.value,
      domain,
      path,
      secure,
      httpOnly: entry.httpOnly === true || entry.http_only === true,
      sameSite,
      ...(expirationDate !== undefined ? { expirationDate } : {}),
      hostOnly,
      ...(url ? { url } : {}),
    });
  }
  return { cookies, skipped, errors };
}

export function parseCookiesFromNetscape(content: string): { cookies: ParsedCookie[]; skipped: number; errors: string[] } {
  const cookies: ParsedCookie[] = [];
  const errors: string[] = [];
  let skipped = 0;
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]!.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true;
      line = line.slice('#HttpOnly_'.length);
    } else if (line.startsWith('#')) {
      continue;
    }
    const fields = line.split('\t');
    if (fields.length < 7) {
      skipped += 1;
      if (errors.length < 10) {
        errors.push(`Line ${index + 1}: expected 7 tab-separated columns`);
      }
      continue;
    }
    const [rawDomain, includeSubdomains, rawPath, rawSecure, rawExpires, name, ...rest] = fields;
    const value = rest.join('\t');
    const domain = sanitizeDomain(rawDomain ?? '');
    if (!domain || !name) {
      skipped += 1;
      if (errors.length < 10) {
        errors.push(`Line ${index + 1}: missing domain or cookie name`);
      }
      continue;
    }
    const secure = (rawSecure ?? '').toUpperCase() === 'TRUE';
    const expirationDate = normalizeExpiration(rawExpires);
    const path = rawPath && rawPath.startsWith('/') ? rawPath : '/';
    const hostOnly = (includeSubdomains ?? '').toUpperCase() !== 'TRUE' && !domain.startsWith('.');
    cookies.push({
      name,
      value,
      domain,
      path,
      secure,
      httpOnly,
      sameSite: 'unspecified',
      ...(expirationDate !== undefined ? { expirationDate } : {}),
      hostOnly,
    });
    if (cookies.length > MAX_COOKIE_COUNT) {
      throw new Error(`Cookie export exceeds the ${MAX_COOKIE_COUNT} cookie limit`);
    }
  }
  return { cookies, skipped, errors };
}

export function parseCookiesInput(text: string): { cookies: ParsedCookie[]; skipped: number; errors: string[] } {
  if (Buffer.byteLength(text, 'utf8') > MAX_COOKIE_INPUT_BYTES) {
    throw new Error('Cookie data exceeds the 8 MiB size limit');
  }
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Cookie content is empty');
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(trimmed);
    } catch (cause) {
      throw new Error(`Invalid cookie JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    return parseCookiesFromJson(decoded);
  }
  return parseCookiesFromNetscape(trimmed);
}

export function toElectronCookieDetails(cookie: ParsedCookie): CookiesSetDetails | null {
  const cleanHost = cookie.domain.replace(/^\.+/, '');
  if (!cleanHost || /[\s/\\?#]/.test(cleanHost)) return null;

  let url = cookie.url;
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') url = undefined;
    } catch {
      url = undefined;
    }
  }
  if (!url) {
    const scheme = cookie.secure ? 'https' : 'http';
    url = `${scheme}://${cleanHost}${cookie.path.startsWith('/') ? cookie.path : '/'}`;
  }

  const details: CookiesSetDetails = {
    url,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || '/',
    secure: cookie.secure || cookie.sameSite === 'no_restriction',
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
  };
  if (!cookie.hostOnly) {
    details.domain = cookie.domain.startsWith('.') ? cookie.domain : `.${cleanHost}`;
  }
  if (cookie.expirationDate !== undefined) {
    details.expirationDate = cookie.expirationDate;
  }
  return details;
}

export type CookieSetter = Pick<Session['cookies'], 'set'>;

export async function importParsedCookies(
  cookieStore: CookieSetter,
  cookies: readonly ParsedCookie[],
  initialSkipped = 0,
  initialErrors: readonly string[] = [],
  nowSeconds = Date.now() / 1000,
): Promise<CookieImportResult> {
  let imported = 0;
  let skipped = initialSkipped;
  let failed = 0;
  const domains = new Set<string>();
  const errors = [...initialErrors];

  for (const cookie of cookies) {
    if (cookie.expirationDate !== undefined && cookie.expirationDate <= nowSeconds) {
      skipped += 1;
      continue;
    }
    const details = toElectronCookieDetails(cookie);
    if (!details) {
      skipped += 1;
      if (errors.length < 10) errors.push(`Cookie "${cookie.name}": invalid domain "${cookie.domain}"`);
      continue;
    }
    try {
      await cookieStore.set(details);
      imported += 1;
      domains.add(cookie.domain.replace(/^\.+/, ''));
    } catch (cause) {
      failed += 1;
      if (errors.length < 10) {
        errors.push(`Cookie "${cookie.name}" (${cookie.domain}): ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
  }

  return {
    imported,
    skipped,
    failed,
    domains: [...domains].sort(),
    errors,
  };
}

export async function importCookiesText(
  cookieStore: CookieSetter,
  text: string,
  nowSeconds = Date.now() / 1000,
): Promise<CookieImportResult> {
  const parsed = parseCookiesInput(text);
  return importParsedCookies(cookieStore, parsed.cookies, parsed.skipped, parsed.errors, nowSeconds);
}

function readRequestBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    request.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) {
        request.destroy();
        reject(new Error('Request payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function isAllowedExtensionOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return /^(chrome-extension|chromium-extension|edge-extension):\/\/[a-z0-9_-]+$/i.test(origin);
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown, origin?: string): void {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (origin && isAllowedExtensionOrigin(origin)) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-headers'] = 'authorization, content-type, x-echora-bridge-token';
    headers['access-control-allow-methods'] = 'GET, POST, OPTIONS';
  }
  response.writeHead(statusCode, headers);
  response.end(JSON.stringify(body));
}

export class BrowserCookieBridge {
  private server: Server | null = null;
  private url: string | null = null;
  private token: string | null = null;
  private lastImport: CookieImportRecord | null = null;

  constructor(
    private readonly getCookieStore: () => CookieSetter,
    private readonly extensionPath: string,
    private readonly onImported?: (record: CookieImportRecord) => void,
  ) {}

  status(): CookieBridgeStatus {
    return {
      running: this.server !== null,
      url: this.url,
      token: this.token,
      extensionPath: this.extensionPath,
      lastImport: this.lastImport,
    };
  }

  recordImport(source: CookieImportRecord['source'], result: CookieImportResult, profileLabel?: string): CookieImportRecord {
    const record: CookieImportRecord = {
      ...result,
      source,
      importedAt: new Date().toISOString(),
      ...(profileLabel ? { profileLabel } : {}),
    };
    this.lastImport = record;
    this.onImported?.(record);
    return record;
  }

  async ensureStarted(): Promise<CookieBridgeStatus> {
    if (this.server && this.url && this.token) return this.status();
    const token = randomBytes(24).toString('hex');
    const server = createServer((request, response) => {
      void this.handleRequest(request, response, token);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind Chrome cookie bridge on loopback');
    }
    this.server = server;
    this.token = token;
    this.url = `http://127.0.0.1:${address.port}`;
    return this.status();
  }

  async close(): Promise<void> {
    const current = this.server;
    this.server = null;
    this.url = null;
    this.token = null;
    if (!current) return;
    await new Promise<void>((resolve) => {
      current.close(() => resolve());
    });
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse, expectedToken: string): Promise<void> {
    const origin = request.headers.origin;
    if (!isAllowedExtensionOrigin(origin)) {
      sendJson(response, 403, { error: 'Origin not allowed' });
      return;
    }
    if (request.method === 'OPTIONS') {
      sendJson(response, 204, {}, origin);
      return;
    }
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(request.headers.host ?? '')) {
      sendJson(response, 403, { error: 'Only loopback requests are allowed' }, origin);
      return;
    }
    const authHeader = request.headers.authorization ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerToken = typeof request.headers['x-echora-bridge-token'] === 'string'
      ? request.headers['x-echora-bridge-token'].trim()
      : '';
    const supplied = bearer || headerToken;
    if (supplied !== expectedToken) {
      sendJson(response, 401, { error: 'Invalid or missing bridge token' }, origin);
      return;
    }

    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/health') {
      sendJson(response, 200, { status: 'ok', app: 'echora-cookie-bridge' }, origin);
      return;
    }
    if (request.method === 'POST' && pathname === '/import') {
      try {
        const rawBody = await readRequestBody(request, MAX_COOKIE_INPUT_BYTES);
        const result = await importCookiesText(this.getCookieStore(), rawBody);
        const record = this.recordImport('chrome-extension', result);
        sendJson(response, 200, record, origin);
      } catch (cause) {
        sendJson(response, 400, { error: cause instanceof Error ? cause.message : String(cause) }, origin);
      }
      return;
    }
    sendJson(response, 404, { error: 'Route not found' }, origin);
  }
}
