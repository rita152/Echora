import type { ReactNode } from 'react';
import type { RootContent } from 'hast';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';
import { parser } from '@lezer/javascript';
import { common, createLowlight } from 'lowlight';

const lowlight = createLowlight(common);
const javascriptDialects: Record<string, string> = {
  javascript: '', js: '', jsx: 'jsx', typescript: 'ts', ts: 'ts', tsx: 'ts jsx',
};
const javascriptColors = tagHighlighter([
  { tag: tags.comment, class: 'hljs-comment' },
  { tag: [tags.keyword, tags.operator], class: 'hljs-keyword' },
  { tag: [tags.bool, tags.null, tags.number, tags.regexp], class: 'hljs-literal' },
  { tag: [tags.string, tags.character], class: 'hljs-string' },
  { tag: [tags.name, tags.variableName, tags.propertyName, tags.typeName], class: 'hljs-variable' },
  { tag: tags.attributeName, class: 'hljs-attr' },
  { tag: tags.tagName, class: 'hljs-name' },
]);

export function highlightAssistantCode(source: string, language: string | undefined): ReactNode {
  if (!language) return source;

  if (language && Object.hasOwn(javascriptDialects, language)) {
    const tree = parser.configure({ dialect: javascriptDialects[language] }).parse(source);
    const tokens: ReactNode[] = [];
    let offset = 0;
    highlightTree(tree, javascriptColors, (from, to, className) => {
      tokens.push(source.slice(offset, from), <span key={from} className={className}>{source.slice(from, to)}</span>);
      offset = to;
    });
    tokens.push(source.slice(offset));
    return tokens;
  }

  if (!lowlight.registered(language)) return source;
  const highlighted = lowlight.highlight(language, source);
  function renderToken(token: RootContent, index: number): ReactNode {
    if (token.type === 'text') return token.value;
    if (token.type === 'element') {
      const className = token.properties.className;
      return <span key={index} className={Array.isArray(className) ? className.join(' ') : undefined}>{token.children.map(renderToken)}</span>;
    }
  }
  return highlighted.children.map(renderToken);
}
