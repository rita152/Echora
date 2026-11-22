import { memo, useEffect, useMemo, useState, type HTMLAttributes, type ReactNode } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';
import { Icon } from './Icon';
import { highlightAssistantCode } from './assistant-code-highlight';
import { assistantMarkdownMath, normalizeMarkdownMath } from './assistant-markdown-math';
import { assistantMarkdownStructure } from './assistant-markdown-structure';
import './assistant-markdown.css';

const directionalBlocks = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
] as const;

const languageNames: Record<string, string> = {
  bash: 'Bash',
  c: 'C',
  cpp: 'C++',
  css: 'CSS',
  go: 'Go',
  html: 'HTML',
  java: 'Java',
  javascript: 'JavaScript',
  js: 'JavaScript',
  json: 'JSON',
  jsx: 'JSX',
  markdown: 'Markdown',
  md: 'Markdown',
  plaintext: 'Text',
  python: 'Python',
  py: 'Python',
  rust: 'Rust',
  sh: 'Shell',
  shell: 'Shell',
  sql: 'SQL',
  text: 'Text',
  ts: 'TypeScript',
  tsx: 'TSX',
  typescript: 'TypeScript',
  yaml: 'YAML',
  yml: 'YAML',
};

function nodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  if ('value' in node && typeof node.value === 'string') return node.value;
  if (!('children' in node) || !Array.isArray(node.children)) return '';
  return node.children.map(nodeText).join('');
}

function CodeBlock({ node }: ExtraProps) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const codeNode = node?.children.find(
    (child) => child.type === 'element' && child.tagName === 'code',
  );
  const classes = codeNode?.type === 'element' ? codeNode.properties.className : undefined;
  const languageClass = Array.isArray(classes)
    ? classes.find((name): name is string => typeof name === 'string' && name.startsWith('language-'))
    : undefined;
  const language = languageClass?.slice('language-'.length).toLowerCase();
  const source = nodeText(codeNode).replace(/\n$/, '');
  const highlighted = useMemo(() => highlightAssistantCode(source, language), [source, language]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <div className="assistant-code-block" data-code-block="true">
      <div className="assistant-code-header">
        <Icon name="markdown-code" size={20} />
        <span className="assistant-code-language">{language ? languageNames[language] ?? language : ''}</span>
        <span className="assistant-code-actions">
          <button
            type="button"
            aria-label={wrapped ? '关闭自动换行' : '启用自动换行'}
            aria-pressed={wrapped}
            onClick={() => setWrapped((value) => !value)}
          >
            <Icon name="markdown-wrap" size={16} />
          </button>
          <button
            type="button"
            aria-label="复制代码"
            onClick={() => {
              setCopied(false);
              setCopyError(null);
              void navigator.clipboard.writeText(source)
                .then(() => setCopied(true))
                .catch((cause) => setCopyError(String(cause)));
            }}
          >
            <Icon name={copied ? 'check' : 'markdown-copy'} size={16} />
          </button>
        </span>
      </div>
      <div
        className="assistant-code-source"
        dir="ltr"
        data-code-block-source="true"
        data-wrapped={wrapped || undefined}
      >
        <pre><code>{highlighted}</code></pre>
      </div>
      {copyError && <div className="inline-error" role="alert">{copyError}</div>}
    </div>
  );
}

const components: Components = {
  ...Object.fromEntries(directionalBlocks.map((Tag) => [Tag, ({ node: _node, ...props }: HTMLAttributes<HTMLElement> & ExtraProps) => (
    <Tag {...props} dir="auto" />
  )])),
  p: ({ node, ...props }) => {
    const hasHanText = node?.children.some((child) => child.type === 'text' && /\p{Script=Han}/u.test(child.value));
    return <p {...props} dir="auto" data-han-text={hasHanText || undefined} />;
  },
  pre: ({ node }) => <CodeBlock node={node} />,
  code: ({ node: _node, ...props }) => <code {...props} className="assistant-inline-code" dir="ltr" />,
  table: ({ children }: { children?: ReactNode }) => (
    <div className="assistant-table-container">
      <div className="assistant-table-scroller">
        <div className="assistant-table-wrapper">
          <table className="assistant-table" dir="auto">{children}</table>
        </div>
      </div>
    </div>
  ),
  input: ({ checked }) => (
    <span className="assistant-task-marker">
      <span className="assistant-task-checkbox" role="checkbox" aria-checked={Boolean(checked)} aria-disabled="true">
        {checked && <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
          <path d="m9.54 2.22a.4.4 0 0 1 .66.46l-4.8 6.94a.4.4 0 0 1-.62.07L1.84 6.87a.4.4 0 0 1 .56-.57l2.56 2.54Z" />
        </svg>}
      </span>
    </span>
  ),
};

export const AssistantMarkdown = memo(function AssistantMarkdown({ text }: { text: string }) {
  const [linkError, setLinkError] = useState<string | null>(null);
  const markdownComponents = useMemo<Components>(() => ({
    ...components,
    a: ({ href, title, children }) => (
      <a
        href={href}
        title={title}
        onClick={(event) => {
          event.preventDefault();
          if (href && /^https?:\/\//.test(href)) {
            setLinkError(null);
            void window.echora.openExternal(href).catch((cause) => setLinkError(String(cause)));
          }
        }}
      >
        <span className="assistant-link"><span className="assistant-link-label">{children}</span></span>
      </a>
    ),
  }), []);
  return (
    <div className="markdown" dir="auto">
      <Markdown
        remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: false }]]}
        rehypePlugins={[assistantMarkdownStructure, rehypeKatex, assistantMarkdownMath]}
        components={markdownComponents}
      >
        {normalizeMarkdownMath(text)}
      </Markdown>
      {linkError && <div className="inline-error" role="alert">{linkError}</div>}
    </div>
  );
});
