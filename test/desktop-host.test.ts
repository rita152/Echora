import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { EventRecord } from '../src/domain.js';
import { HttpError } from '../src/errors.js';
import { SERVER_API_VERSION } from '../src/server-protocol.js';
import {
  aggregateUsageReport,
  desktopRequestSchema,
  DeviceEndpointRegistry,
  endpointSchema,
  EventStreamDecoder,
  followSession,
  mergeUsageReports,
  requestForDevice,
  serverRequest,
} from '../desktop/server-client.js';
import { hasCompatibleServerProtocol } from '../desktop/server-launcher.js';

const sessionId = '5343bc51-6621-44ae-95cb-ab2cf06725c8';
function record(id: number): EventRecord {
  return { id, sessionId, taskId: null, type: 'pi.message_update', data: { text: '你好' }, createdAt: '2026-11-18T00:00:00Z' };
}

test('desktop SSE decoder handles split frames, CRLF, replay duplicates and unrelated sessions', () => {
  const decoder = new EventStreamDecoder(sessionId, 1);
  const frame = `: connected\r\n\r\nid: 1\r\ndata: ${JSON.stringify(record(1))}\r\n\r\ndata: ${JSON.stringify(record(2))}\r\n\r\n`;
  assert.deepEqual(decoder.push(frame.slice(0, -4)), []);
  assert.deepEqual(decoder.push(frame.slice(-4)), [record(2)]);
  assert.equal(decoder.cursor, 2);
  assert.throws(() => decoder.push(`data: ${JSON.stringify({ ...record(3), sessionId: 'another-session' })}\n\n`), /different session/);
});

test('desktop boundary permits supported API routes and rejects alternate origins and privileged shutdown', () => {
  for (const path of ['/sessions', '/sessions/search?q=sidebar', `/sessions/${sessionId}/delete`,
    `/sessions/${sessionId}/workspace/file?path=src%2Fmain.ts`, '/account', '/account/login', '/account/login/cancel',
    '/account/login/respond', '/account/logout', '/account/api-key', '/account/default',
    '/account/profiles/activate', '/account/profiles/remove', '/tasks', '/usage?clientId=desktop',
    '/usage/report?clientId=desktop',
    '/workspace/summary?cwd=%2Ftmp%2Fproject', `/sessions/${sessionId}/workspace/summary`,
    '/images?lookupKey=abc', '/images/asset-1', `/sessions/${sessionId}/images`,
    '/github/accounts', '/github/accounts/token', '/github/accounts/import-gh', '/github/accounts/logout',
    '/github/preferences', '/github/inbox?cwd=%2Ftmp%2Fproject', '/github/pull-request?cwd=%2Ftmp%2Fproject&number=42',
    '/github/pull-request/diff?cwd=%2Ftmp%2Fproject&number=42', '/github/pull-request/action',
    '/github/issue?cwd=%2Ftmp%2Fproject&number=7', '/github/comment', '/github/review/submit',
    '/github/review/reply', '/github/review/thread', '/github/review/request',
    '/github/links?cwd=%2Ftmp%2Fproject', `/sessions/${sessionId}/environment`,
    `/sessions/${sessionId}/github/links`, `/sessions/${sessionId}/github/links/link-1/unlink`,
    '/worktrees', '/worktrees/config', '/worktrees/refs?cwd=%2Ftmp%2Fproject', '/worktrees/list',
    '/worktrees/inspect?path=%2Ftmp%2Fwt', '/worktrees/diff?path=%2Ftmp%2Fwt&scope=uncommitted',
    '/worktrees/commit', '/worktrees/merge', '/worktrees/retention', '/worktrees/remove',
    '/worktrees/sync/export', '/worktrees/sync/import', '/worktrees/sync/verify', '/worktrees/sync/records',
    '/board/snapshot', '/board/sync-github', '/board/queue/run-next',
    '/board/items', '/board/items/item-1', '/board/items/item-1/dispatch',
    '/board/items/reorder',
    '/github/pull-requests', '/github/pull-request/checkout-worktree',
    `/sessions/${sessionId}/workers`, `/sessions/${sessionId}/workers/batch`,
    `/sessions/${sessionId}/workers/${sessionId}/stop`, `/sessions/${sessionId}/workers/${sessionId}/collect`]) {
    assert.equal(desktopRequestSchema.safeParse({ method: 'GET', path }).success, true, path);
  }
  assert.equal(desktopRequestSchema.safeParse({ method: 'DELETE', path: '/board/items/item-1?mode=delete' }).success, true);
  for (const path of ['https://example.com/sessions', '//example.com/sessions', '/shutdown', '/sessions/../shutdown', '/sessions\\..\\shutdown']) {
    assert.equal(desktopRequestSchema.safeParse({ method: 'POST', path }).success, false, path);
  }
  assert.equal(endpointSchema.safeParse({ url: 'http://127.0.0.1:4317', token: 'x'.repeat(32), pid: 1 }).success, true);
  assert.equal(endpointSchema.safeParse({ url: 'http://127.0.0.1.evil.test', token: 'x'.repeat(32), pid: 1 }).success, false);
});

test('desktop requires an explicit compatible local-server protocol version', () => {
  assert.equal(hasCompatibleServerProtocol({ status: 'ok', apiVersion: SERVER_API_VERSION }), true);
  assert.equal(hasCompatibleServerProtocol({ status: 'ok', apiVersion: 1 }), false);
  assert.equal(hasCompatibleServerProtocol({ status: 'ok', sdkVersion: '1.5.2' }), false);
  assert.equal(hasCompatibleServerProtocol({ status: 'ok', apiVersion: SERVER_API_VERSION + 1 }), false);
});

test('desktop transport sends authorization outside renderer and preserves server errors', async () => {
  const server = createServer((request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${'x'.repeat(32)}`);
    if (request.url === '/sessions') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify([{ id: sessionId }]));
    } else {
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'Worker sessions are read-only' }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = { url: `http://127.0.0.1:${address.port}`, token: 'x'.repeat(32), pid: process.pid };
  try {
    assert.deepEqual(await serverRequest(endpoint, 'GET', '/sessions'), [{ id: sessionId }]);
    await assert.rejects(serverRequest(endpoint, 'POST', '/sessions/worker/prompts', { text: 'hello' }), /Worker sessions are read-only/);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test('desktop event transport preserves Unicode between network chunks and reports disconnection', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const bytes = Buffer.from(`data: ${JSON.stringify(record(1))}\n\n`);
    const split = bytes.indexOf(Buffer.from('你好')) + 1;
    response.write(bytes.subarray(0, split));
    response.end(bytes.subarray(split));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = { url: `http://127.0.0.1:${address.port}`, token: 'x'.repeat(32), pid: process.pid };
  const events: EventRecord[] = [];
  let connected = false;
  try {
    await assert.rejects(followSession(endpoint, sessionId, 0, new AbortController().signal,
      () => { connected = true; }, event => events.push(event)), /disconnected/);
    assert.equal(connected, true);
    assert.deepEqual(events, [record(1)]);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

test('desktop routes device-scoped image requests according to per-device permission registry', async () => {
  const seenUrls: string[] = [];
  const server = createServer((request, response) => {
    seenUrls.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, url: request.url }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const token = 'x'.repeat(32);
  const localEndpoint = { url: `http://127.0.0.1:${address.port}`, token, pid: process.pid };
  const remoteEndpoint = { url: `http://127.0.0.1:${address.port}`, token, pid: process.pid };
  const registry = new DeviceEndpointRegistry();
  registry.set({ deviceId: 'dev-allowed', endpoint: remoteEndpoint, permission: 'allow' });
  registry.set({ deviceId: 'dev-denied', endpoint: remoteEndpoint, permission: 'deny' });

  try {
    await assert.rejects(
      requestForDevice(localEndpoint, registry, { method: 'GET', path: '/images/asset-1', deviceId: 'dev-unknown' }),
      (error: unknown) => error instanceof HttpError && error.statusCode === 404,
    );
    await assert.rejects(
      requestForDevice(localEndpoint, registry, { method: 'GET', path: '/images/asset-1', deviceId: 'dev-denied' }),
      (error: unknown) => error instanceof HttpError && error.statusCode === 403,
    );
    const allowed = await requestForDevice<{ ok: boolean; url: string }>(localEndpoint, registry, {
      method: 'GET',
      path: '/images/asset-1',
      deviceId: 'dev-allowed',
    });
    assert.equal(allowed.ok, true);
    assert.equal(seenUrls[0], '/images/asset-1?deviceId=dev-allowed');
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('desktop aggregates usage reports across local and remote devices while recording offline devices', async () => {
  const localReport = {
    totals: { requests: 2, input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: 0.04 },
    byModel: [{ provider: 'anthropic', model: 'claude', requests: 2, input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: 0.04 }],
    byRole: [{ agentRole: 'orchestrator' as const, requests: 2, input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: 0.04 }],
    byDevice: [{ deviceId: 'local', deviceName: 'MacBook', requests: 2, input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: 0.04 }],
    byClient: [{ clientId: 'desktop-1', sessions: 1, requests: 2, input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: 0.04, devices: ['MacBook'], roles: ['orchestrator' as const], lastUsedAt: '2026-11-20T10:00:00.000Z' }],
    bySession: [{ rootSessionId: 's-1', title: '跨设备会话', requests: 2, input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: 0.04, clientIds: ['desktop-1'], devices: ['MacBook'], roles: ['orchestrator' as const], lastUsedAt: '2026-11-20T10:00:00.000Z', crossClient: false, multiAgent: false }],
    availableClients: ['desktop-1'],
    availableDevices: [{ id: 'local', name: 'MacBook' }],
  };
  const remoteReport = {
    totals: { requests: 1, input: 40, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 65, cost: 0.02 },
    byModel: [{ provider: 'anthropic', model: 'claude', requests: 1, input: 40, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 65, cost: 0.02 }],
    byRole: [{ agentRole: 'worker' as const, requests: 1, input: 40, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 65, cost: 0.02 }],
    byDevice: [{ deviceId: 'linux-1', deviceName: 'Linux Box', requests: 1, input: 40, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 65, cost: 0.02 }],
    byClient: [{ clientId: 'phone-1', sessions: 1, requests: 1, input: 40, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 65, cost: 0.02, devices: ['Linux Box'], roles: ['worker' as const], lastUsedAt: '2026-11-20T11:00:00.000Z' }],
    bySession: [{ rootSessionId: 's-1', title: '跨设备会话', requests: 1, input: 40, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 65, cost: 0.02, clientIds: ['phone-1'], devices: ['Linux Box'], roles: ['worker' as const], lastUsedAt: '2026-11-20T11:00:00.000Z', crossClient: false, multiAgent: true }],
    availableClients: ['phone-1'],
    availableDevices: [{ id: 'linux-1', name: 'Linux Box' }],
  };

  const mergedDirect = mergeUsageReports([localReport, remoteReport]);
  assert.equal(mergedDirect.totals.totalTokens, 245);
  assert.equal(mergedDirect.byModel[0]?.requests, 3);
  assert.equal(mergedDirect.bySession[0]?.crossClient, true);
  assert.equal(mergedDirect.bySession[0]?.multiAgent, true);
  assert.deepEqual(mergedDirect.bySession[0]?.devices, ['Linux Box', 'MacBook']);

  const localSrv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(localReport));
  });
  const remoteSrv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(remoteReport));
  });
  await Promise.all([
    new Promise<void>(resolve => localSrv.listen(0, '127.0.0.1', resolve)),
    new Promise<void>(resolve => remoteSrv.listen(0, '127.0.0.1', resolve)),
  ]);
  const localAddr = localSrv.address();
  const remoteAddr = remoteSrv.address();
  assert.ok(localAddr && typeof localAddr !== 'string' && remoteAddr && typeof remoteAddr !== 'string');
  const tok = 'y'.repeat(32);
  const registry = new DeviceEndpointRegistry();
  registry.set({ deviceId: 'linux-1', name: 'Linux Box', endpoint: { url: `http://127.0.0.1:${remoteAddr.port}`, token: tok, pid: 0 }, permission: 'allow' });
  registry.set({ deviceId: 'offline-1', name: 'Offline Win', endpoint: { url: 'http://127.0.0.1:1', token: tok, pid: 0 }, permission: 'allow' });
  try {
    const agg = await aggregateUsageReport(
      { url: `http://127.0.0.1:${localAddr.port}`, token: tok, pid: process.pid },
      registry,
      {},
      'MacBook',
    );
    assert.equal(agg.totals.totalTokens, 245);
    assert.equal(agg.deviceStatuses?.length, 3);
    assert.equal(agg.deviceStatuses?.find(d => d.deviceId === 'offline-1')?.connected, false);
  } finally {
    await Promise.all([
      new Promise<void>((resolve, reject) => localSrv.close(e => e ? reject(e) : resolve())),
      new Promise<void>((resolve, reject) => remoteSrv.close(e => e ? reject(e) : resolve())),
    ]);
  }
});

test('desktop custom resource requests validate paths and route per-device with permission checks', async () => {
  const validPaths = [
    ['GET', '/custom/resources?cwd=%2Ftmp%2Fproj'],
    ['GET', '/custom/skills/content?path=%2Ftmp%2FSKILL.md'],
    ['PATCH', '/custom/skills/content'],
    ['POST', '/custom/skills/create'],
    ['POST', '/custom/skills/import'],
    ['POST', '/custom/skills/update'],
    ['POST', '/custom/skills/toggle'],
    ['POST', '/custom/skills/remove'],
    ['POST', '/custom/mcp/servers'],
    ['PATCH', '/custom/mcp/servers/demo'],
    ['POST', '/custom/mcp/servers/demo/toggle'],
    ['POST', '/custom/mcp/servers/demo/remove'],
    ['POST', '/custom/mcp/servers/demo/test'],
    ['POST', '/custom/extensions/install'],
    ['POST', '/custom/extensions/update'],
    ['POST', '/custom/extensions/toggle'],
    ['POST', '/custom/extensions/remove'],
  ] as const;
  for (const [method, path] of validPaths) {
    assert.doesNotThrow(() => desktopRequestSchema.parse({ method, path }));
  }

  let receivedUrl = '';
  const remoteSrv = createServer((req, res) => {
    receivedUrl = req.url ?? '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, device: 'linux-dev' }));
  });
  await new Promise<void>(resolve => remoteSrv.listen(0, '127.0.0.1', resolve));
  const remoteAddr = remoteSrv.address();
  assert.ok(remoteAddr && typeof remoteAddr !== 'string');
  const tok = 'z'.repeat(32);
  const registry = new DeviceEndpointRegistry();
  registry.set({
    deviceId: 'linux-dev',
    name: 'Linux Dev',
    endpoint: { url: `http://127.0.0.1:${remoteAddr.port}`, token: tok, pid: 0 },
    permission: 'allow',
  });
  registry.set({
    deviceId: 'denied-dev',
    name: 'Denied Dev',
    endpoint: { url: `http://127.0.0.1:${remoteAddr.port}`, token: tok, pid: 0 },
    permission: 'deny',
  });
  try {
    const response = await requestForDevice<{ ok: boolean; device: string }>(
      { url: 'http://127.0.0.1:1', token: tok, pid: process.pid },
      registry,
      { method: 'GET', path: '/custom/resources', deviceId: 'linux-dev' },
    );
    assert.equal(response.ok, true);
    assert.equal(receivedUrl, '/custom/resources?deviceId=linux-dev');

    await assert.rejects(
      () => requestForDevice(
        { url: 'http://127.0.0.1:1', token: tok, pid: process.pid },
        registry,
        { method: 'GET', path: '/custom/resources', deviceId: 'denied-dev' },
      ),
      /not permitted/,
    );
  } finally {
    await new Promise<void>((resolve, reject) => remoteSrv.close(e => e ? reject(e) : resolve()));
  }
});
