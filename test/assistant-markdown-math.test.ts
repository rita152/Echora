import assert from 'node:assert/strict';
import test from 'node:test';
import type { Element, Root } from 'hast';
import { normalizeMarkdownMath } from '../renderer/assistant-markdown-math.js';
import {
  fileMarkdownStructure,
  resolveWorkspaceMarkdownLink,
  slugifyMarkdownHeading,
} from '../renderer/assistant-markdown-structure.js';

test('normalizes ChatGPT math delimiters while preserving currency and code', () => {
  const source = [
    'Currency $5 and $10 stays text.',
    '',
    'Inline \\(x^2\\), $y+1$, and $π+1$.',
    '',
    '\\[',
    'e^{i\\pi}+1=0',
    '\\]',
    '',
    '`\\(inline code\\)`',
    '',
    '```',
    '\\(fenced code\\)',
    '```',
  ].join('\n');

  const normalized = normalizeMarkdownMath(source);

  assert.match(normalized, /Currency \$5 and \$10 stays text\./);
  assert.match(normalized, /Inline \$\$x\^2\$\$, \$\$y\+1\$\$, and \$\$π\+1\$\$\./);
  assert.match(normalized, /\$\$\ne\^\{i\\pi\}\+1=0\n\$\$/);
  assert.match(normalized, /`\\\(inline code\\\)`/);
  assert.match(normalized, /```\n\\\(fenced code\\\)\n```/);
});

test('pairs inline math separately from preceding currency', () => {
  assert.equal(
    normalizeMarkdownMath('It costs $5, and $x$ is the variable. Other values are $2x+1$ and $\\$5+x$.'),
    'It costs $5, and $$x$$ is the variable. Other values are $$2x+1$$ and $$\\$5+x$$.',
  );
});

test('preserves the contents of indented code blocks and nested fences', () => {
  const source = [
    '    \\(x^2\\)',
    '\t$x+1$',
    '',
    '> - example',
    '>',
    '>       \\(indented\\)',
    '>',
    '>   ```',
    '>   \\[fenced\\]',
    '>   ```',
    '',
    'A paragraph',
    '    continues here with \\(y^2\\).',
  ].join('\n');

  assert.equal(normalizeMarkdownMath(source), source.replace('\\(y^2\\)', () => '$$y^2$$'));
});

test('resolves workspace markdown links across directories, anchors, line numbers, and external URLs', () => {
  const cwd = '/Users/zp/Desktop/Echora';

  assert.deepEqual(resolveWorkspaceMarkdownLink('docs/desktop.md', 'README.md', cwd), {
    kind: 'file',
    path: 'docs/desktop.md',
    hash: null,
    line: null,
  });

  assert.deepEqual(
    resolveWorkspaceMarkdownLink('../README.md#安装与首次运行', 'docs/desktop.md', cwd),
    {
      kind: 'file',
      path: 'README.md',
      hash: '安装与首次运行',
      line: null,
    },
  );

  assert.deepEqual(
    resolveWorkspaceMarkdownLink('pi-sdk-research.md#版本与来源', 'docs/feature-roadmap.md', cwd),
    {
      kind: 'file',
      path: 'docs/pi-sdk-research.md',
      hash: '版本与来源',
      line: null,
    },
  );

  assert.deepEqual(resolveWorkspaceMarkdownLink('#same-document', 'anchors.md', cwd), {
    kind: 'anchor',
    hash: 'same-document',
  });

  assert.deepEqual(resolveWorkspaceMarkdownLink('README.md#聊天与恢复', 'README.md', cwd), {
    kind: 'anchor',
    hash: '聊天与恢复',
  });

  assert.deepEqual(resolveWorkspaceMarkdownLink('src/server.ts#L42', 'README.md', cwd), {
    kind: 'file',
    path: 'src/server.ts',
    hash: 'L42',
    line: 42,
  });

  assert.deepEqual(resolveWorkspaceMarkdownLink('src/server.ts:18:2', 'README.md', cwd), {
    kind: 'file',
    path: 'src/server.ts',
    hash: null,
    line: 18,
  });

  assert.deepEqual(resolveWorkspaceMarkdownLink('server.ts:18', 'src/index.ts', cwd), {
    kind: 'file',
    path: 'src/server.ts',
    hash: null,
    line: 18,
  });

  assert.deepEqual(
    resolveWorkspaceMarkdownLink('https://www.electronjs.org/docs/latest', 'README.md', cwd),
    {
      kind: 'external',
      url: 'https://www.electronjs.org/docs/latest',
    },
  );

  assert.equal(resolveWorkspaceMarkdownLink('../../outside.md', 'docs/desktop.md', cwd), null);
  assert.equal(resolveWorkspaceMarkdownLink('javascript:alert(1)', 'README.md', cwd), null);
});

test('assigns heading slugs and preserves Chinese inline code in file markdown structure', () => {
  assert.equal(slugifyMarkdownHeading('安装与首次运行'), '安装与首次运行');
  assert.equal(slugifyMarkdownHeading('开发与 API'), '开发与-api');
  assert.equal(slugifyMarkdownHeading('事件查询与服务器推送（SSE）'), '事件查询与服务器推送sse');

  const source = '支持 `/new`、`/continue`';
  const tree: Root = {
    type: 'root',
    children: [
      {
        type: 'element',
        tagName: 'h2',
        properties: {},
        children: [{ type: 'text', value: '开发与 API' }],
      },
      {
        type: 'element',
        tagName: 'h2',
        properties: {},
        children: [{ type: 'text', value: '开发与 API' }],
      },
      {
        type: 'element',
        tagName: 'p',
        properties: {},
        children: [
          { type: 'text', value: '支持 ' },
          {
            type: 'element',
            tagName: 'code',
            properties: {},
            children: [{ type: 'text', value: '/new' }],
            position: {
              start: { line: 1, column: 4, offset: 3 },
              end: { line: 1, column: 10, offset: 9 },
            },
          },
          { type: 'text', value: '、' },
          {
            type: 'element',
            tagName: 'code',
            properties: {},
            children: [{ type: 'text', value: '/continue' }],
            position: {
              start: { line: 1, column: 11, offset: 10 },
              end: { line: 1, column: 22, offset: 21 },
            },
          },
        ],
      },
    ],
  };

  const transform = fileMarkdownStructure.call({} as never);
  if (typeof transform === 'function') {
    transform(tree, source as never, () => undefined);
  }

  const firstHeading = tree.children[0] as Element;
  const secondHeading = tree.children[1] as Element;
  const paragraph = tree.children[2] as Element;
  assert.equal(firstHeading.properties.id, '开发与-api');
  assert.equal(secondHeading.properties.id, '开发与-api-1');
  assert.equal((paragraph.children[3] as Element).tagName, 'code');
});
