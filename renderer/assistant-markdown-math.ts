import type { Element, Root, RootContent } from 'hast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Plugin } from 'unified';

function findClosingDelimiter(source: string, start: number, opening: '\\(' | '\\['): number {
  const closing = opening === '\\(' ? '\\)' : '\\]';
  for (let index = start; index < source.length - 1; index += 1) {
    if (source.startsWith(closing, index) && source[index - 1] !== '\\') return index;
  }
  return -1;
}

function findInlineDollar(source: string, start: number): number {
  for (let index = start; index < source.length; index += 1) {
    if (source[index] === '\n') return -1;
    if (source[index] === '\\') {
      index += 1;
      continue;
    }
    if (source[index] === '$') {
      return source[index - 1] !== ' ' && source[index + 1] !== '$' && !/\d/.test(source[index + 1] ?? '')
        ? index
        : -1;
    }
  }
  return -1;
}

function isInlineMath(source: string, start: number, end: number): boolean {
  const body = source.slice(start, end);
  if (!body || body.startsWith(' ') || body.endsWith(' ')) return false;
  if (!/[\p{L}\\]|[\^_{}=+\-*/<>]/u.test(body)) return false;
  return !/[A-Za-z0-9]/.test(source.slice(start - 1, start));
}

/**
 * remark-math accepts dollar delimiters. ChatGPT also accepts TeX's bracket
 * forms, so normalize those before parsing while leaving code and currency
 * expressions untouched.
 */
export function normalizeMarkdownMath(input: string): string {
  if (!/\$|\\\(|\\\[/.test(input)) return input;

  const codeRanges: Array<{ start: number; end: number }> = [];
  type MarkdownNode = ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>['children'][number];
  function collectCodeRanges(node: MarkdownNode): void {
    if (node.type === 'code' || node.type === 'inlineCode') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) codeRanges.push({ start, end });
    } else if ('children' in node) {
      for (const child of node.children) collectCodeRanges(child);
    }
  }
  collectCodeRanges(fromMarkdown(input));

  let output = '';
  let offset = 0;
  for (const { start, end } of codeRanges) {
    output += normalizeMathText(input.slice(offset, start)) + input.slice(start, end);
    offset = end;
  }
  return output + normalizeMathText(input.slice(offset));
}

function normalizeMathText(input: string): string {
  let output = '';
  let index = 0;

  while (index < input.length) {
    if (input.startsWith('\\(', index)) {
      const end = findClosingDelimiter(input, index + 2, '\\(');
      if (end >= 0) {
        output += `$$${input.slice(index + 2, end)}$$`;
        index = end + 2;
        continue;
      }
    }

    if (input.startsWith('\\[', index)) {
      const end = findClosingDelimiter(input, index + 2, '\\[');
      if (end >= 0) {
        output += `\n$$\n${input.slice(index + 2, end).trim()}\n$$\n`;
        index = end + 2;
        continue;
      }
    }

    if (input.startsWith('$$', index)) {
      const end = input.indexOf('$$', index + 2);
      if (end >= 0) {
        output += input.slice(index, end + 2);
        index = end + 2;
        continue;
      }
    }

    if (input[index] === '$' && input[index - 1] !== '\\') {
      const end = findInlineDollar(input, index + 1);
      if (end >= 0 && isInlineMath(input, index + 1, end)) {
        output += `$$${input.slice(index + 1, end)}$$`;
        index = end + 1;
        continue;
      }
    }

    output += input[index];
    index += 1;
  }

  return output;
}

function hasClass(element: Element, name: string): boolean {
  const className = element.properties.className;
  return Array.isArray(className) && className.includes(name);
}

function mathSource(element: Element): string | undefined {
  if (element.tagName === 'annotation' && element.properties.encoding === 'application/x-tex') {
    return element.children.find((child) => child.type === 'text')?.value;
  }
  for (const child of element.children) {
    if (child.type !== 'element') continue;
    const source = mathSource(child);
    if (source) return source;
  }
}

function wrapMath(children: RootContent[]) {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index]!;
    if (child.type !== 'element') continue;

    if (hasClass(child, 'katex-display')) {
      children[index] = {
        type: 'element',
        tagName: 'span',
        properties: {
          className: ['assistant-math-display'],
          'data-math-display': 'true',
          'data-math-source': mathSource(child),
        },
        children: [child],
      };
      continue;
    }

    if (hasClass(child, 'katex')) {
      children[index] = {
        type: 'element',
        tagName: 'span',
        properties: {
          'data-math-display': 'false',
          'data-math-source': mathSource(child),
        },
        children: [child],
      };
      continue;
    }

    wrapMath(child.children);
  }
}

export const assistantMarkdownMath: Plugin<[], Root> = () => (tree) => {
  wrapMath(tree.children);
};
