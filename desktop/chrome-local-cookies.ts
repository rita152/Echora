import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { access, copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { importParsedCookies, type CookieImportResult, type CookieSetter, type ParsedCookie } from './browser-cookies.js';

const execFileAsync = promisify(execFile);

const CHROME_EPOCH_OFFSET_SECONDS = 11_644_473_600;
const CHROME_MAC_SALT = 'saltysalt';
const CHROME_MAC_ITERATIONS = 1003;
const CHROME_MAC_KEY_LENGTH = 16;
const CHROME_MAC_IV = Buffer.alloc(16, 0x20);

interface BrowserFamilySpec {
  id: string;
  browser: string;
  relativeUserDataDir: string;
  keychainService: string;
  keychainAccount: string;
}

const MAC_CHROMIUM_FAMILIES: readonly BrowserFamilySpec[] = [
  {
    id: 'chrome',
    browser: 'Google Chrome',
    relativeUserDataDir: join('Library', 'Application Support', 'Google', 'Chrome'),
    keychainService: 'Chrome Safe Storage',
    keychainAccount: 'Chrome',
  },
  {
    id: 'chrome-beta',
    browser: 'Google Chrome Beta',
    relativeUserDataDir: join('Library', 'Application Support', 'Google', 'Chrome Beta'),
    keychainService: 'Chrome Safe Storage',
    keychainAccount: 'Chrome',
  },
  {
    id: 'chrome-canary',
    browser: 'Google Chrome Canary',
    relativeUserDataDir: join('Library', 'Application Support', 'Google', 'Chrome Canary'),
    keychainService: 'Chrome Canary Safe Storage',
    keychainAccount: 'Chrome',
  },
  {
    id: 'edge',
    browser: 'Microsoft Edge',
    relativeUserDataDir: join('Library', 'Application Support', 'Microsoft Edge'),
    keychainService: 'Microsoft Edge Safe Storage',
    keychainAccount: 'Microsoft Edge',
  },
  {
    id: 'brave',
    browser: 'Brave',
    relativeUserDataDir: join('Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'),
    keychainService: 'Brave Safe Storage',
    keychainAccount: 'Brave',
  },
  {
    id: 'arc',
    browser: 'Arc',
    relativeUserDataDir: join('Library', 'Application Support', 'Arc', 'User Data'),
    keychainService: 'Arc Safe Storage',
    keychainAccount: 'Arc',
  },
  {
    id: 'chromium',
    browser: 'Chromium',
    relativeUserDataDir: join('Library', 'Application Support', 'Chromium'),
    keychainService: 'Chromium Safe Storage',
    keychainAccount: 'Chromium',
  },
];

export interface LocalChromeProfile {
  id: string;
  browser: string;
  name: string;
  email?: string;
  profileDir: string;
  cookieDbPath: string;
  keychainService: string;
  keychainAccount: string;
}

export interface ChromeProfileSummary {
  id: string;
  browser: string;
  name: string;
  email?: string;
  profileDir: string;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function listLocalChromeProfiles(home = homedir()): Promise<LocalChromeProfile[]> {
  if (process.platform !== 'darwin' && home === homedir()) {
    return [];
  }
  const results: LocalChromeProfile[] = [];
  for (const family of MAC_CHROMIUM_FAMILIES) {
    const userDataDir = join(home, family.relativeUserDataDir);
    if (!(await fileExists(userDataDir))) continue;

    const infoCache = new Map<string, { name?: string; user_name?: string; gaia_name?: string }>();
    try {
      const localStateRaw = await readFile(join(userDataDir, 'Local State'), 'utf8');
      const localState = JSON.parse(localStateRaw) as {
        profile?: { info_cache?: Record<string, { name?: string; user_name?: string; gaia_name?: string }> };
      };
      for (const [dirName, meta] of Object.entries(localState.profile?.info_cache ?? {})) {
        infoCache.set(dirName, meta);
      }
    } catch {
      // Ignore missing or unreadable Local State; fall back to scanning directories.
    }

    const candidateDirs = new Set<string>(['Default', ...infoCache.keys()]);
    try {
      const entries = await readdir(userDataDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && (entry.name === 'Default' || /^Profile \d+$/i.test(entry.name))) {
          candidateDirs.add(entry.name);
        }
      }
    } catch {
      // Ignore directory listing errors.
    }

    const sortedDirs = [...candidateDirs].sort((left, right) => {
      if (left === 'Default') return -1;
      if (right === 'Default') return 1;
      return left.localeCompare(right, undefined, { numeric: true });
    });

    for (const profileDir of sortedDirs) {
      const cookieDbPath = join(userDataDir, profileDir, 'Cookies');
      if (!(await fileExists(cookieDbPath))) continue;
      const meta = infoCache.get(profileDir);
      const displayName = meta?.name?.trim() || meta?.gaia_name?.trim() || profileDir;
      const email = meta?.user_name?.trim() || undefined;
      results.push({
        id: `${family.id}:${profileDir}`,
        browser: family.browser,
        name: displayName,
        ...(email ? { email } : {}),
        profileDir,
        cookieDbPath,
        keychainService: family.keychainService,
        keychainAccount: family.keychainAccount,
      });
    }
  }
  return results;
}

export function deriveChromeMacKey(password: string): Buffer {
  return pbkdf2Sync(password, CHROME_MAC_SALT, CHROME_MAC_ITERATIONS, CHROME_MAC_KEY_LENGTH, 'sha1');
}

export function decryptChromeMacCookieValue(
  encryptedValue: Uint8Array | Buffer,
  hostKey: string,
  key: Buffer,
  metaVersion: number,
): string {
  const bytes = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue);
  if (bytes.length === 0) return '';
  const prefix = bytes.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    return bytes.toString('utf8');
  }
  const ciphertext = bytes.subarray(3);
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error('Malformed Chrome encrypted cookie payload');
  }
  const decipher = createDecipheriv('aes-128-cbc', key, CHROME_MAC_IV);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  if (decrypted.length >= 32) {
    const expectedHash = createHash('sha256').update(hostKey, 'utf8').digest();
    if (decrypted.subarray(0, 32).equals(expectedHash)) {
      return decrypted.subarray(32).toString('utf8');
    }
    if (metaVersion >= 24) {
      return decrypted.subarray(32).toString('utf8');
    }
  }
  return decrypted.toString('utf8');
}

export async function readChromeKeychainPassword(service: string, account: string): Promise<string> {
  if (process.platform !== 'darwin') {
    throw new Error('一键读取本地 Chrome Cookie 当前仅支持 macOS，请改用导出文件或 Chrome 桥接扩展导入。');
  }
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/security',
      ['find-generic-password', '-w', '-s', service, '-a', account],
      { timeout: 30_000, maxBuffer: 64 * 1024 },
    );
    const password = stdout.trim();
    if (!password) {
      throw new Error(`未在 macOS 钥匙串中找到 ${service} 密钥。`);
    }
    return password;
  } catch (error) {
    const detail = error as { code?: number | string; stderr?: string; message?: string };
    const stderr = detail.stderr ?? detail.message ?? '';
    if (detail.code === 128 || /User interaction is not allowed|canceled|denied/i.test(stderr)) {
      throw new Error('已在 macOS 钥匙串弹窗中取消授权。请点击“允许”或“始终允许”读取 Chrome Safe Storage 后重试。');
    }
    if (detail.code === 44 || /could not be found/i.test(stderr)) {
      throw new Error(`未在 macOS 钥匙串中找到 "${service}"，请先启动一次 Chrome 或改用文件/扩展导入。`);
    }
    throw new Error(`读取 macOS 钥匙串失败：${stderr.trim() || String(error)}`);
  }
}

export function chromeExpiresUtcToUnixSeconds(
  expiresUtc: string | number | bigint | null | undefined,
  isPersistent: number | null | undefined,
): number | undefined {
  if (isPersistent === 0) return undefined;
  if (expiresUtc === null || expiresUtc === undefined) return undefined;
  let microseconds: bigint;
  try {
    microseconds = typeof expiresUtc === 'bigint'
      ? expiresUtc
      : typeof expiresUtc === 'string'
        ? BigInt(expiresUtc.trim())
        : BigInt(Math.trunc(expiresUtc));
  } catch {
    return undefined;
  }
  if (microseconds <= 0n) return undefined;
  const unixSeconds = microseconds / 1_000_000n - BigInt(CHROME_EPOCH_OFFSET_SECONDS);
  if (unixSeconds <= 0n) return undefined;
  const maxSeconds = 253_402_300_799n; // Year 9999
  return Number(unixSeconds > maxSeconds ? maxSeconds : unixSeconds);
}

function mapChromeSameSite(value: number | null | undefined): ParsedCookie['sameSite'] {
  if (value === 0) return 'no_restriction';
  if (value === 1) return 'lax';
  if (value === 2) return 'strict';
  return 'unspecified';
}

export function matchesDomainFilter(hostKey: string, rawFilter?: string): boolean {
  const filter = rawFilter?.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/^\.+/, '');
  if (!filter || filter === '*') return true;
  const host = hostKey.trim().toLowerCase().replace(/^\.+/, '');
  if (!host) return false;
  return host === filter || host.endsWith(`.${filter}`);
}

export async function readCookiesFromChromeDb(
  cookieDbPath: string,
  options: {
    key: Buffer;
    domainFilter?: string;
  },
): Promise<{ cookies: ParsedCookie[]; skipped: number; errors: string[] }> {
  const tempDir = await mkdtemp(join(tmpdir(), 'echora-chrome-cookies-'));
  const copiedDbPath = join(tempDir, 'Cookies');
  try {
    await copyFile(cookieDbPath, copiedDbPath);
    for (const suffix of ['-wal', '-shm']) {
      if (await fileExists(`${cookieDbPath}${suffix}`)) {
        await copyFile(`${cookieDbPath}${suffix}`, `${copiedDbPath}${suffix}`).catch(() => undefined);
      }
    }

    const db = new DatabaseSync(copiedDbPath, { readOnly: true });
    try {
      let metaVersion = 0;
      try {
        const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value?: string | number } | undefined;
        metaVersion = Number(versionRow?.value ?? 0) || 0;
      } catch {
        metaVersion = 0;
      }

      const columns = new Set(
        (db.prepare('PRAGMA table_info(cookies)').all() as Array<{ name: string }>).map(col => col.name),
      );
      const persistentExpr = columns.has('is_persistent') ? 'is_persistent' : '1 AS is_persistent';
      const sameSiteExpr = columns.has('samesite') ? 'samesite' : '-1 AS samesite';
      const rows = db.prepare(
        `SELECT host_key, name, value, encrypted_value, path, CAST(expires_utc AS TEXT) AS expires_utc, is_secure, is_httponly, ${sameSiteExpr}, ${persistentExpr} FROM cookies`,
      ).all() as Array<{
        host_key: string;
        name: string;
        value: string | null;
        encrypted_value: Uint8Array | null;
        path: string | null;
        expires_utc: string | null;
        is_secure: number | null;
        is_httponly: number | null;
        samesite: number | null;
        is_persistent: number | null;
      }>;

      const cookies: ParsedCookie[] = [];
      const errors: string[] = [];
      let skipped = 0;

      for (const row of rows) {
        if (!row.host_key || !row.name) continue;
        if (!matchesDomainFilter(row.host_key, options.domainFilter)) continue;

        let decodedValue = row.value ?? '';
        if (!decodedValue && row.encrypted_value && row.encrypted_value.byteLength > 0) {
          try {
            decodedValue = decryptChromeMacCookieValue(row.encrypted_value, row.host_key, options.key, metaVersion);
          } catch (cause) {
            skipped += 1;
            if (errors.length < 10) {
              errors.push(`Cookie "${row.name}" (${row.host_key}): ${cause instanceof Error ? cause.message : String(cause)}`);
            }
            continue;
          }
        }

        const sameSite = mapChromeSameSite(row.samesite);
        const secure = row.is_secure === 1 || sameSite === 'no_restriction';
        const expirationDate = chromeExpiresUtcToUnixSeconds(row.expires_utc, row.is_persistent);
        cookies.push({
          name: row.name,
          value: decodedValue,
          domain: row.host_key,
          path: row.path && row.path.startsWith('/') ? row.path : '/',
          secure,
          httpOnly: row.is_httponly === 1,
          sameSite,
          ...(expirationDate !== undefined ? { expirationDate } : {}),
          hostOnly: !row.host_key.startsWith('.'),
        });
      }

      return { cookies, skipped, errors };
    } finally {
      db.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function importFromLocalChrome(
  cookieStore: CookieSetter,
  options: {
    profileId?: string;
    domainFilter?: string;
    homeDir?: string;
    readPassword?: (service: string, account: string) => Promise<string>;
    nowSeconds?: number;
  } = {},
): Promise<CookieImportResult & { profile: ChromeProfileSummary }> {
  const profiles = await listLocalChromeProfiles(options.homeDir);
  if (profiles.length === 0) {
    throw new Error('未检测到本地 Chrome 配置文件，请确认已安装并登录 Chrome，或改用导出文件导入。');
  }
  const selected = options.profileId
    ? profiles.find(profile => profile.id === options.profileId)
    : profiles[0];
  if (!selected) {
    throw new Error(`未找到指定的 Chrome 配置文件：${options.profileId}`);
  }

  const readPassword = options.readPassword ?? readChromeKeychainPassword;
  const password = await readPassword(selected.keychainService, selected.keychainAccount);
  const key = deriveChromeMacKey(password);
  const parsed = await readCookiesFromChromeDb(selected.cookieDbPath, {
    key,
    domainFilter: options.domainFilter,
  });
  const result = await importParsedCookies(
    cookieStore,
    parsed.cookies,
    parsed.skipped,
    parsed.errors,
    options.nowSeconds,
  );
  return {
    ...result,
    profile: {
      id: selected.id,
      browser: selected.browser,
      name: selected.name,
      ...(selected.email ? { email: selected.email } : {}),
      profileDir: selected.profileDir,
    },
  };
}
