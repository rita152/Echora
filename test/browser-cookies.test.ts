import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { CookiesSetDetails } from 'electron';
import {
  BrowserCookieBridge,
  importCookiesText,
  parseCookiesFromJson,
  parseCookiesFromNetscape,
  toElectronCookieDetails,
} from '../desktop/browser-cookies.js';
import {
  deriveChromeMacKey,
  importFromLocalChrome,
  listLocalChromeProfiles,
  matchesDomainFilter,
} from '../desktop/chrome-local-cookies.js';

test('parseCookiesFromJson and importCookiesText preserve Chrome cookie attributes and skip expired entries', async () => {
  const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
  const pastExpiry = Math.floor(Date.now() / 1000) - 3600;
  const payload = JSON.stringify({
    cookies: [
      {
        name: 'session_id',
        value: 'abc123',
        domain: '.github.com',
        path: '/orgs',
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        expirationDate: futureExpiry,
        hostOnly: false,
      },
      {
        name: 'host_pref',
        value: 'dark',
        domain: 'docs.example.com',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'no_restriction',
        hostOnly: true,
        session: true,
      },
      {
        name: 'expired_token',
        value: 'old',
        domain: '.example.com',
        path: '/',
        expirationDate: pastExpiry,
      },
      {
        name: 'missing_domain',
        value: 'nope',
      },
    ],
  });

  const written: CookiesSetDetails[] = [];
  const result = await importCookiesText({
    async set(details) {
      written.push(details);
    },
  }, payload);

  assert.equal(result.imported, 2);
  assert.equal(result.skipped, 2);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.domains, ['docs.example.com', 'github.com']);
  assert.equal(written.length, 2);

  assert.deepEqual(written[0], {
    url: 'https://github.com/orgs',
    name: 'session_id',
    value: 'abc123',
    domain: '.github.com',
    path: '/orgs',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    expirationDate: futureExpiry,
  });

  // hostOnly omits domain; SameSite=no_restriction enforces secure=true.
  assert.deepEqual(written[1], {
    url: 'https://docs.example.com/',
    name: 'host_pref',
    value: 'dark',
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'no_restriction',
  });
});

test('parseCookiesFromNetscape supports #HttpOnly_, comments, and subdomain flags', () => {
  const futureExpiry = Math.floor(Date.now() / 1000) + 7200;
  const netscape = [
    '# Netscape HTTP Cookie File',
    '',
    `#HttpOnly_.example.org\tTRUE\t/app\tTRUE\t${futureExpiry}\tauth\tsuper-secret`,
    `api.example.org\tFALSE\t/\tFALSE\t0\tlang\tzh-CN`,
  ].join('\n');

  const parsed = parseCookiesFromNetscape(netscape);
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.cookies.length, 2);

  const first = toElectronCookieDetails(parsed.cookies[0]!);
  assert.deepEqual(first, {
    url: 'https://example.org/app',
    name: 'auth',
    value: 'super-secret',
    domain: '.example.org',
    path: '/app',
    secure: true,
    httpOnly: true,
    sameSite: 'unspecified',
    expirationDate: futureExpiry,
  });

  const second = toElectronCookieDetails(parsed.cookies[1]!);
  assert.deepEqual(second, {
    url: 'http://api.example.org/',
    name: 'lang',
    value: 'zh-CN',
    path: '/',
    secure: false,
    httpOnly: false,
    sameSite: 'unspecified',
  });
});

test('parseCookiesFromJson rejects non-array non-cookies objects', () => {
  assert.throws(() => parseCookiesFromJson({ hello: 'world' }), /cookies/i);
});

test('BrowserCookieBridge enforces token auth and chrome-extension origin checks', async (t) => {
  const written: CookiesSetDetails[] = [];
  const bridge = new BrowserCookieBridge(
    () => ({
      async set(details) {
        written.push(details);
      },
    }),
    '/tmp/fake-ext',
  );
  t.after(() => bridge.close());

  const status = await bridge.ensureStarted();
  assert.equal(status.running, true);
  assert.ok(status.url);
  assert.ok(status.token);

  const forbiddenOrigin = await fetch(`${status.url}/import`, {
    method: 'POST',
    headers: {
      origin: 'https://evil.example',
      authorization: `Bearer ${status.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify([]),
  });
  assert.equal(forbiddenOrigin.status, 403);

  const unauthorized = await fetch(`${status.url}/import`, {
    method: 'POST',
    headers: {
      origin: 'chrome-extension://abcdefghijklmnop',
      authorization: 'Bearer wrong-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify([]),
  });
  assert.equal(unauthorized.status, 401);

  const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
  const accepted = await fetch(`${status.url}/import`, {
    method: 'POST',
    headers: {
      origin: 'chrome-extension://abcdefghijklmnop',
      authorization: `Bearer ${status.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      cookies: [
        {
          name: 'chrome_bridge_cookie',
          value: 'bridge-ok',
          domain: '.localtest.me',
          path: '/',
          secure: true,
          httpOnly: true,
          sameSite: 'strict',
          expirationDate: futureExpiry,
        },
      ],
    }),
  });
  assert.equal(accepted.status, 200);
  const body = await accepted.json() as { imported: number; source: string; domains: string[] };
  assert.equal(body.imported, 1);
  assert.equal(body.source, 'chrome-extension');
  assert.deepEqual(body.domains, ['localtest.me']);
  assert.equal(written.length, 1);
  assert.equal(written[0]!.name, 'chrome_bridge_cookie');
  assert.equal(bridge.status().lastImport?.imported, 1);
});

function encryptChromeV10(plaintext: string, hostKey: string, key: Buffer, includeHostHash: boolean): Buffer {
  const iv = Buffer.alloc(16, 0x20);
  const body = includeHostHash
    ? Buffer.concat([createHash('sha256').update(hostKey, 'utf8').digest(), Buffer.from(plaintext, 'utf8')])
    : Buffer.from(plaintext, 'utf8');
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([Buffer.from('v10', 'ascii'), cipher.update(body), cipher.final()]);
}

test('listLocalChromeProfiles and importFromLocalChrome decrypt Chrome v24+ cookies and filter domains', async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), 'echora-chrome-home-'));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const chromeDir = join(fakeHome, 'Library', 'Application Support', 'Google', 'Chrome');
  const defaultDir = join(chromeDir, 'Default');
  const workDir = join(chromeDir, 'Profile 1');
  await mkdir(defaultDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(join(chromeDir, 'Local State'), JSON.stringify({
    profile: {
      info_cache: {
        Default: { name: 'Personal', user_name: 'me@example.com' },
        'Profile 1': { name: 'Work' },
      },
    },
  }));

  const password = 'mock-chrome-safe-storage-secret';
  const key = deriveChromeMacKey(password);
  const futureUnixSeconds = Math.floor(Date.now() / 1000) + 3600;
  const futureChromeUtc = BigInt(futureUnixSeconds + 11_644_473_600) * 1_000_000n;
  const pastChromeUtc = BigInt(Math.floor(Date.now() / 1000) - 3600 + 11_644_473_600) * 1_000_000n;

  const dbPath = join(defaultDir, 'Cookies');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta (key, value) VALUES ('version', '24');
    CREATE TABLE cookies (
      host_key TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      encrypted_value BLOB NOT NULL,
      path TEXT NOT NULL,
      expires_utc INTEGER NOT NULL,
      is_secure INTEGER NOT NULL,
      is_httponly INTEGER NOT NULL,
      samesite INTEGER NOT NULL,
      is_persistent INTEGER NOT NULL
    );
  `);
  const insert = db.prepare(`
    INSERT INTO cookies (host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, is_persistent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run('.bilibili.com', 'SESSDATA', '', encryptChromeV10('bili-secret-v24', '.bilibili.com', key, true), '/', futureChromeUtc, 1, 1, 1, 1);
  insert.run('www.bilibili.com', 'bili_jct', '', encryptChromeV10('csrf-legacy', 'www.bilibili.com', key, false), '/video', 0, 1, 0, 0, 0);
  insert.run('.github.com', 'user_session', '', encryptChromeV10('gh-session', '.github.com', key, true), '/', futureChromeUtc, 1, 1, 2, 1);
  insert.run('.bilibili.com', 'expired_key', '', encryptChromeV10('old', '.bilibili.com', key, true), '/', pastChromeUtc, 1, 1, 1, 1);
  db.close();

  // Create a second profile DB so profile discovery sees both profiles.
  const workDb = new DatabaseSync(join(workDir, 'Cookies'));
  workDb.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);');
  workDb.close();

  const profiles = await listLocalChromeProfiles(fakeHome);
  assert.equal(profiles.length, 2);
  assert.equal(profiles[0]!.id, 'chrome:Default');
  assert.equal(profiles[0]!.name, 'Personal');
  assert.equal(profiles[0]!.email, 'me@example.com');
  assert.equal(profiles[1]!.id, 'chrome:Profile 1');
  assert.equal(profiles[1]!.name, 'Work');

  assert.equal(matchesDomainFilter('.bilibili.com', 'bilibili.com'), true);
  assert.equal(matchesDomainFilter('api.bilibili.com', 'https://bilibili.com/foo'), true);
  assert.equal(matchesDomainFilter('notbilibili.com', 'bilibili.com'), false);

  const written: CookiesSetDetails[] = [];
  const filtered = await importFromLocalChrome(
    { async set(details) { written.push(details); } },
    {
      homeDir: fakeHome,
      profileId: 'chrome:Default',
      domainFilter: 'bilibili.com',
      readPassword: async (service, account) => {
        assert.equal(service, 'Chrome Safe Storage');
        assert.equal(account, 'Chrome');
        return password;
      },
    },
  );

  assert.equal(filtered.imported, 2);
  assert.equal(filtered.skipped, 1);
  assert.equal(filtered.failed, 0);
  assert.deepEqual(filtered.domains, ['bilibili.com', 'www.bilibili.com']);
  assert.deepEqual(written[0], {
    url: 'https://bilibili.com/',
    name: 'SESSDATA',
    value: 'bili-secret-v24',
    domain: '.bilibili.com',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    expirationDate: futureUnixSeconds,
  });
  assert.deepEqual(written[1], {
    url: 'https://www.bilibili.com/video',
    name: 'bili_jct',
    value: 'csrf-legacy',
    path: '/video',
    secure: true,
    httpOnly: false,
    sameSite: 'no_restriction',
  });
});
