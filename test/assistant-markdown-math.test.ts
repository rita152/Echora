import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeMarkdownMath } from '../renderer/assistant-markdown-math.js';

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
