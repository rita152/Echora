import { memo, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import Markdown, { type Components, type ExtraProps } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';
import { Icon } from './Icon';
import { highlightAssistantCode } from './assistant-code-highlight';
import { assistantMarkdownMath, normalizeMarkdownMath } from './assistant-markdown-math';
import {
  assistantMarkdownStructure,
  fileMarkdownStructure,
  findMarkdownAnchorElement,
  nodeText,
  resolveWorkspaceMarkdownLink,
} from './assistant-markdown-structure';
import type { ImageSourceMetadata } from '../desktop/contracts.js';
import type { WorkspaceFile } from '../src/workspace.js';
import {
  defaultLocalDeviceMetadata,
  getCachedImageAsset,
  subscribeImageAssetChanges,
  urlImageViewerResource,
  useImageViewer,
} from './image-viewer-context';
import { workspaceRequest } from './workspace-request';
import './assistant-markdown.css';

const directionalBlocks = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
] as const;

const languageNames: Record<string, string> = {
  bash: 'Bash',
  c: 'C',
  cpp: 'C++',
  css: 'CSS',
  diff: 'Diff',
  go: 'Go',
  html: 'HTML',
  http: 'HTTP',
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
  toml: 'TOML',
  ts: 'TypeScript',
  tsx: 'TSX',
  typescript: 'TypeScript',
  xml: 'XML',
  yaml: 'YAML',
  yml: 'YAML',
  zsh: 'Shell',
};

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

function WorkspaceMarkdownImage({
  path,
  alt,
  title,
  sessionId,
  cwd,
  deviceId,
}: {
  path: string;
  alt?: string;
  title?: string;
  sessionId: string | null;
  cwd: string;
  deviceId?: string;
}) {
  const viewer = useImageViewer();
  const [loaded, setLoaded] = useState<{ src: string; mimeType: string; metadata?: ImageSourceMetadata } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const effectiveDeviceId = loaded?.metadata?.device.id ?? deviceId ?? 'local';
  const lookupKey = `session:${sessionId ?? 'draft'}:workspace:${effectiveDeviceId}:${cwd}:${path}`;
  const [cached, setCached] = useState(() => getCachedImageAsset({ lookupKey }));

  useEffect(() => {
    setCached(getCachedImageAsset({ lookupKey }));
    return subscribeImageAssetChanges((asset) => {
      if (asset.lookupKey === lookupKey) setCached(asset);
    });
  }, [lookupKey]);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    void window.echora.request<WorkspaceFile>(
      'GET',
      workspaceRequest(sessionId, cwd, 'file', { path, includeMetadata: '1' }),
      undefined,
      deviceId,
    ).then((file) => {
      if (cancelled) return;
      if (file.kind !== 'image') {
        setLoadError('引用目标不是支持的图片文件');
        return;
      }
      setLoaded({
        src: `data:${file.mimeType};base64,${file.data}`,
        mimeType: file.mimeType,
        metadata: file.metadata
          ? { ...file.metadata, origin: 'markdown' }
          : {
              origin: 'markdown',
              device: defaultLocalDeviceMetadata(),
              cwd: cwd || null,
              worktree: null,
              path: file.path,
              sourceUrl: null,
            },
      });
    }).catch((cause) => {
      if (!cancelled) setLoadError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, cwd, path, deviceId]);

  if (loadError) {
    return <span className="inline-error" role="alert">{loadError}</span>;
  }
  if (!loaded && !cached) {
    return <img alt={alt ?? path} title={title ?? path} />;
  }
  const displaySrc = cached?.compositeDataUrl ?? loaded!.src;
  const name = alt || path.split('/').at(-1) || path;
  return (
    <button
      type="button"
      className="assistant-markdown-image-trigger"
      aria-label={`预览 ${alt || path}`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        viewer.open({
          id: cached?.id ?? `markdown:${lookupKey}`,
          ...(cached ? { assetId: cached.id } : {}),
          lookupKey,
          sessionId,
          name,
          mimeType: cached?.compositeMimeType ?? loaded!.mimeType,
          src: displaySrc,
          baseSrc: cached?.originalDataUrl ?? loaded!.src,
          annotations: cached?.annotations,
          comments: cached?.comments,
          metadata: cached?.metadata ?? loaded!.metadata,
        });
      }}
    >
      <img src={displaySrc} alt={alt ?? name} title={title} />
    </button>
  );
}

export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  className,
  containerRef,
  preserveHanInlineCode = false,
  sessionId = null,
  workspaceCwd = '',
  documentPath = null,
  deviceId,
  onActivateLink,
}: {
  text: string;
  className?: string;
  containerRef?: RefObject<HTMLDivElement | null>;
  preserveHanInlineCode?: boolean;
  sessionId?: string | null;
  workspaceCwd?: string;
  documentPath?: string | null;
  deviceId?: string;
  onActivateLink?(href: string): void;
}) {
  const [linkError, setLinkError] = useState<string | null>(null);
  const viewer = useImageViewer();
  const internalRef = useRef<HTMLDivElement>(null);
  const activateLinkRef = useRef(onActivateLink);
  activateLinkRef.current = onActivateLink;
  const markdownComponents = useMemo<Components>(() => ({
    ...components,
    a: ({ href, title, children }) => (
      <a
        href={href}
        title={title}
        onClick={(event) => {
          event.preventDefault();
          if (!href) return;
          if (href.startsWith('#')) {
            setLinkError(null);
            const root = containerRef?.current ?? internalRef.current;
            findMarkdownAnchorElement(root, href)?.scrollIntoView({ block: 'start' });
            return;
          }
          if (activateLinkRef.current) {
            activateLinkRef.current(href);
            return;
          }
          if (/^https?:\/\//i.test(href)) {
            setLinkError(null);
            void window.echora.openExternal(href).catch((cause) => setLinkError(String(cause)));
          }
        }}
      >
        <span className="assistant-link"><span className="assistant-link-label">{children}</span></span>
      </a>
    ),
    img: ({ src, alt, title }) => {
      const source = typeof src === 'string' ? src : undefined;
      if (!source) return <img alt={alt} title={title} />;
      if (!/^(?:https?:|data:|blob:|file:|\/\/)/i.test(source) && (sessionId || workspaceCwd)) {
        const resolved = resolveWorkspaceMarkdownLink(source, documentPath, workspaceCwd);
        if (resolved?.kind === 'file') {
          return (
            <WorkspaceMarkdownImage
              path={resolved.path}
              alt={alt}
              title={title}
              sessionId={sessionId}
              cwd={workspaceCwd}
              deviceId={deviceId}
            />
          );
        }
      }
      return (
        <button
          type="button"
          className="assistant-markdown-image-trigger"
          aria-label={`预览 ${alt || '图片'}`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            viewer.open(urlImageViewerResource(
              `markdown:${source.slice(0, 96)}:${alt ?? ''}`,
              alt || '图片',
              source,
              {
                sessionId,
                metadata: {
                  origin: 'markdown',
                  device: defaultLocalDeviceMetadata(),
                  cwd: workspaceCwd || null,
                  worktree: null,
                  path: null,
                  sourceUrl: source,
                },
              },
            ));
          }}
        >
          <img src={source} alt={alt} title={title} />
        </button>
      );
    },
  }), [containerRef, deviceId, documentPath, sessionId, viewer, workspaceCwd]);
  const structurePlugin = preserveHanInlineCode ? fileMarkdownStructure : assistantMarkdownStructure;
  return (
    <div
      className={className ? `markdown ${className}` : 'markdown'}
      dir="auto"
      ref={(node) => {
        internalRef.current = node;
        if (containerRef) containerRef.current = node;
      }}
    >
      <Markdown
        remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: false }]]}
        rehypePlugins={[structurePlugin, rehypeKatex, assistantMarkdownMath]}
        components={markdownComponents}
      >
        {normalizeMarkdownMath(text)}
      </Markdown>
      {linkError && <div className="inline-error" role="alert">{linkError}</div>}
    </div>
  );
});
