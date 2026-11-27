import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { EventRecord } from '../src/domain.js';
import { HttpError } from '../src/errors.js';
import { SERVER_API_VERSION } from '../src/server-protocol.js';
import {
  desktopRequestSchema,
  DeviceEndpointRegistry,
  endpointSchema,
  EventStreamDecoder,
  followSession,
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
    '/account/login/respond', '/account/logout', '/tasks', '/usage?clientId=desktop',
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
    `/sessions/${sessionId}/workers`, `/sessions/${sessionId}/workers/batch`,
    `/sessions/${sessionId}/workers/${sessionId}/stop`, `/sessions/${sessionId}/workers/${sessionId}/collect`]) {
    assert.equal(desktopRequestSchema.safeParse({ method: 'GET', path }).success, true, path);
  }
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
