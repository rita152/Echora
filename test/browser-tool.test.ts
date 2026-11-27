import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBrowserToolDefinition } from '../src/browser-tool.js';
import { formatAccessibilityTree } from '../desktop/browser-cdp.js';
import { extractModelUrls, extractUrlsFromText } from '../renderer/browser-urls.js';
import type { TranscriptEntry } from '../src/conversation.js';

test('extractUrlsFromText and extractModelUrls parse markdown links, bare URLs, and ignore images/code blocks', () => {
  const urls = extractUrlsFromText([
    '可以查看 [开发预览](http://127.0.0.1:5173/dashboard) 以及 https://example.com/docs_(v2)。',
    '![截图](https://cdn.example.com/preview.png)',
    '```bash\ncurl http://ignored.example.com/api\n```',
    '另外参考 https://github.com/earendil-works/pi，谢谢！',
  ].join('\n'));

  assert.deepEqual(
    urls.map(item => ({ url: item.url, label: item.label })),
    [
      { url: 'http://127.0.0.1:5173/dashboard', label: '开发预览' },
      { url: 'https://example.com/docs_(v2)', label: 'example.com/docs_(v2)' },
      { url: 'https://github.com/earendil-works/pi', label: 'github.com/earendil-works/pi' },
    ],
  );

  const entries: TranscriptEntry[] = [
    {
      kind: 'assistant',
      id: 'a1',
      taskId: 't1',
      text: '先看 https://first.example.com',
      thinking: '',
      streaming: false,
      startedAt: 1,
      activityEndedAt: 2,
    },
    {
      kind: 'assistant',
      id: 'a2',
      taskId: 't2',
      text: '最新预览：http://127.0.0.1:3000/app 和 https://first.example.com',
      thinking: '',
      streaming: false,
      startedAt: 3,
      activityEndedAt: 4,
    },
  ];
  const modelUrls = extractModelUrls(entries);
  assert.deepEqual(
    modelUrls.map(item => item.url),
    ['https://first.example.com/', 'http://127.0.0.1:3000/app'],
  );
});

test('formatAccessibilityTree formats roles, names, states, refs, and skips ignored nodes', () => {
  const formatted = formatAccessibilityTree([
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Demo Page' }, childIds: ['2', '3', '4'] },
    { nodeId: '2', ignored: true, role: { value: 'generic' }, childIds: ['5'] },
    { nodeId: '5', role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 42, properties: [{ name: 'focused', value: { value: true } }] },
    { nodeId: '3', role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: 'a@b.com' }, backendDOMNodeId: 43 },
    { nodeId: '4', role: { value: 'InlineTextBox' }, name: { value: 'ignored inline' } },
  ]);

  assert.equal(formatted.truncated, false);
  assert.match(formatted.text, /RootWebArea "Demo Page"/);
  assert.match(formatted.text, /button "Submit" \[focused=true ref=42\]/);
  assert.match(formatted.text, /textbox "Email" \[value="a@b\.com" ref=43\]/);
  assert.doesNotMatch(formatted.text, /InlineTextBox/);
});

test('createBrowserToolDefinition forwards commands to desktop bridge and returns screenshot images', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'echora-browser-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridgePath = join(dir, 'browser-bridge.json');
  const tool = createBrowserToolDefinition('session-1', bridgePath);

  // Without a bridge file, returns clear error result instead of crashing.
  const missingResult = await tool.execute('call-1', { action: 'list_tabs' } as never, undefined, undefined, {} as never);
  assert.equal(missingResult.isError, true);
  assert.match((missingResult.content[0] as { text: string }).text, /not running/i);

  const received: Array<Record<string, unknown>> = [];
  const token = 'a'.repeat(64);
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      received.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.action === 'screenshot') {
        res.end(JSON.stringify({
          ok: true,
          action: 'screenshot',
          tabId: 'tab-1',
          url: 'http://127.0.0.1:4173/',
          title: 'Demo',
          screenshotBase64: 'iVBORw0KGgo=',
          mimeType: 'image/png',
        }));
      } else {
        res.end(JSON.stringify({
          ok: true,
          action: body.action,
          tabId: 'tab-1',
          url: 'http://127.0.0.1:4173/',
          title: 'Demo',
          accessibilityTree: 'RootWebArea "Demo"\n  button "Go" [ref=12]',
        }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await writeFile(bridgePath, JSON.stringify({
    url: `http://127.0.0.1:${address.port}`,
    token,
    pid: process.pid,
  }));

  const axResult = await tool.execute(
    'call-2',
    { action: 'get_accessibility_tree' } as never,
    undefined,
    undefined,
    {} as never,
  );
  assert.equal(axResult.isError, undefined);
  assert.match((axResult.content[0] as { text: string }).text, /button "Go" \[ref=12\]/);
  assert.equal(received[0]?.sessionId, 'session-1');

  const shotResult = await tool.execute(
    'call-3',
    { action: 'screenshot' } as never,
    undefined,
    undefined,
    {} as never,
  );
  assert.equal(shotResult.content.length, 2);
  assert.equal(shotResult.content[1]?.type, 'image');
  assert.equal((shotResult.content[1] as { data: string; mimeType: string }).data, 'iVBORw0KGgo=');
  assert.equal((shotResult.content[1] as { mimeType: string }).mimeType, 'image/png');
});
