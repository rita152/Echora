import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Check, Copy, Cookie, ExternalLink, FolderOpen, Globe, LoaderCircle, Maximize2, Plus, Upload, X } from 'lucide-react';
import type {
  BrowserBounds,
  BrowserDownload,
  BrowserState,
  ChromeProfileSummary,
  CookieBridgeStatus,
  CookieImportRecord,
  ImageSourceMetadata,
} from '../desktop/contracts.js';
import { Icon } from './Icon';
import { defaultLocalDeviceMetadata, useImageViewer } from './image-viewer-context';
import type { PanelTab } from './panel-state';
import type { ModelOutputUrl } from './browser-urls';
import './workspace-browser.css';

interface BrowserVisit {
  url: string;
  title: string;
  visits: number;
}

export interface StandaloneBrowserTab {
  id: string;
  title: string;
  url: string | null;
  sessionId?: string | null;
  agentControlled?: boolean;
}

const BROWSER_VISITS_STORAGE_KEY = 'echora.browser.visits';
const BROWSER_WORKSPACE_STORAGE_KEY = 'echora.browser.workspace.v1';

function browserVisits(): BrowserVisit[] {
  const raw = localStorage.getItem(BROWSER_VISITS_STORAGE_KEY);
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is BrowserVisit =>
          typeof entry === 'object'
          && entry !== null
          && typeof entry.url === 'string'
          && typeof entry.title === 'string'
          && typeof entry.visits === 'number',
      )
    : [];
}

export function loadStandaloneBrowserState(): { tabs: StandaloneBrowserTab[]; activeId: string } {
  try {
    const raw = localStorage.getItem(BROWSER_WORKSPACE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown };
      if (Array.isArray(parsed.tabs)) {
        const tabs = parsed.tabs.filter(
          (entry): entry is StandaloneBrowserTab =>
            typeof entry === 'object'
            && entry !== null
            && typeof (entry as StandaloneBrowserTab).id === 'string'
            && typeof (entry as StandaloneBrowserTab).title === 'string'
            && (typeof (entry as StandaloneBrowserTab).url === 'string' || (entry as StandaloneBrowserTab).url === null),
        );
        if (tabs.length > 0) {
          const activeId = typeof parsed.activeId === 'string' && tabs.some(tab => tab.id === parsed.activeId)
            ? parsed.activeId
            : tabs[0]!.id;
          return { tabs, activeId };
        }
      }
    }
  } catch {
    // Fall back to fresh tab.
  }
  const first: StandaloneBrowserTab = { id: crypto.randomUUID(), title: '新标签页', url: null };
  return { tabs: [first], activeId: first.id };
}

export function saveStandaloneBrowserState(tabs: readonly StandaloneBrowserTab[], activeId: string): void {
  localStorage.setItem(BROWSER_WORKSPACE_STORAGE_KEY, JSON.stringify({ tabs, activeId }));
}

function normalizeBrowserAddress(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return text;
  if (/^(localhost|[\w.-]+\.[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})([:/]|$)/i.test(text)) {
    return `${/^(localhost|127\.0\.0\.1|(?:\d{1,3}\.){3}\d{1,3})([:/]|$)/i.test(text) ? 'http' : 'https'}://${text}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
}

const MULTI_PART_TLDS = new Set(['co.uk', 'com.cn', 'org.cn', 'net.cn', 'gov.cn', 'co.jp', 'com.hk', 'com.tw', 'com.au']);

function rootDomainFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (!host || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host || null;
    const parts = host.split('.');
    if (parts.length <= 2) return host;
    const lastTwo = parts.slice(-2).join('.');
    return MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3 ? parts.slice(-3).join('.') : lastTwo;
  } catch {
    return null;
  }
}

function CookieImportDialog({
  currentUrl = null,
  onImported,
  onClose,
}: {
  currentUrl?: string | null;
  onImported?(record: CookieImportRecord): void;
  onClose(): void;
}) {
  const suggestedDomain = rootDomainFromUrl(currentUrl);
  const [tab, setTab] = useState<'direct' | 'file' | 'extension'>('direct');
  const [profiles, setProfiles] = useState<ChromeProfileSummary[]>([]);
  const [loadingProfiles, setLoadingProfiles] = useState(true);
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [domainFilter, setDomainFilter] = useState('');
  const [cookieText, setCookieText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CookieImportRecord | null>(null);
  const [bridge, setBridge] = useState<CookieBridgeStatus | null>(null);
  const [copiedField, setCopiedField] = useState<'url' | 'token' | null>(null);
  const onImportedRef = useRef(onImported);
  onImportedRef.current = onImported;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    void window.echora.browserListChromeProfiles()
      .then(list => {
        if (cancelled) return;
        setProfiles(list);
        if (list.length > 0) setSelectedProfileId(current => current || list[0]!.id);
      })
      .catch((cause) => {
        if (!cancelled) {
          console.warn('[echora] Failed to list Chrome profiles:', cause);
          setProfiles([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingProfiles(false);
      });
    void window.echora.browserCookieBridgeInfo()
      .then(info => {
        if (cancelled) return;
        setBridge(info);
        if (info.lastImport) setResult(info.lastImport);
      })
      .catch(cause => {
        if (!cancelled) setError(String(cause));
      });
    const unsubscribe = window.echora.onBrowserCookieImport(record => {
      setResult(record);
      setBridge(current => current ? { ...current, lastImport: record } : current);
      if (record.imported > 0) onImportedRef.current?.(record);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!copiedField) return;
    const timer = window.setTimeout(() => setCopiedField(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedField]);

  async function handleDirectChromeImport(overrideDomain?: string) {
    setBusy(true);
    setError(null);
    const effectiveDomain = (overrideDomain !== undefined ? overrideDomain : domainFilter).trim();
    try {
      const imported = await window.echora.browserImportChromeDirect({
        ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
        ...(effectiveDomain ? { domainFilter: effectiveDomain } : {}),
      });
      setResult(imported);
      if (imported.imported > 0) onImported?.(imported);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleFileImport() {
    setBusy(true);
    setError(null);
    try {
      const imported = await window.echora.browserImportCookiesFile();
      if (imported) {
        setResult(imported);
        if (imported.imported > 0) onImported?.(imported);
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleTextImport() {
    if (!cookieText.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const imported = await window.echora.browserImportCookiesText(cookieText);
      setResult(imported);
      setCookieText('');
      if (imported.imported > 0) onImported?.(imported);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  function copyValue(field: 'url' | 'token', value: string) {
    void navigator.clipboard.writeText(value)
      .then(() => setCopiedField(field))
      .catch(cause => setError(String(cause)));
  }

  return (
    <div
      className="browser-cookie-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section className="browser-cookie-dialog" role="dialog" aria-modal="true" aria-label="导入 Chrome Cookie">
        <header className="browser-cookie-header">
          <div className="browser-cookie-title">
            <Cookie size={18} />
            <h2>导入 Chrome Cookie</h2>
          </div>
          <button type="button" aria-label="关闭导入窗口" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <p className="browser-cookie-desc">
          一键同步本机 Chrome 登录态到 Echora 内置浏览器（保留域名、路径、HttpOnly、Secure、SameSite 与有效期，导入后自动刷新当前页面）。
        </p>
        <div className="browser-cookie-tabs" role="tablist" aria-label="导入方式">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'direct'}
            className={tab === 'direct' ? 'active' : ''}
            onClick={() => setTab('direct')}
          >
            一键导入 Chrome
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'file'}
            className={tab === 'file' ? 'active' : ''}
            onClick={() => setTab('file')}
          >
            导出文件 / 粘贴
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'extension'}
            className={tab === 'extension' ? 'active' : ''}
            onClick={() => setTab('extension')}
          >
            Chrome 桥接扩展
          </button>
        </div>

        {tab === 'direct' ? (
          <div className="browser-cookie-body">
            {loadingProfiles ? (
              <div className="browser-cookie-loading">
                <LoaderCircle size={15} className="spin" />
                <span>正在检测本机 Chrome 配置文件…</span>
              </div>
            ) : profiles.length === 0 ? (
              <div className="browser-cookie-empty-profile">
                <p>未检测到本机 Chrome Cookie 数据库。请确认已安装并登录 Chrome，或切换到「导出文件 / 粘贴」或「Chrome 桥接扩展」导入。</p>
              </div>
            ) : (
              <>
                <label className="browser-cookie-field">
                  <span>选择浏览器配置文件</span>
                  <select
                    aria-label="Chrome 配置文件"
                    value={selectedProfileId}
                    disabled={busy}
                    onChange={event => setSelectedProfileId(event.target.value)}
                  >
                    {profiles.map(profile => (
                      <option key={profile.id} value={profile.id}>
                        {profile.browser} · {profile.name}{profile.email ? ` (${profile.email})` : ''}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="browser-cookie-field">
                  <span>导入范围</span>
                  <div className="browser-cookie-scope-pills">
                    <button
                      type="button"
                      className={!domainFilter.trim() ? 'selected' : ''}
                      disabled={busy}
                      onClick={() => setDomainFilter('')}
                    >
                      全部站点
                    </button>
                    {suggestedDomain && (
                      <button
                        type="button"
                        className={domainFilter.trim().toLowerCase() === suggestedDomain ? 'selected' : ''}
                        disabled={busy}
                        onClick={() => setDomainFilter(suggestedDomain)}
                      >
                        仅当前站点 ({suggestedDomain})
                      </button>
                    )}
                  </div>
                  <input
                    aria-label="域名筛选（可选）"
                    value={domainFilter}
                    disabled={busy}
                    placeholder="留空导入全部站点，或输入域名如 bilibili.com"
                    onChange={event => setDomainFilter(event.target.value)}
                  />
                </div>

                <div className="browser-cookie-direct-actions">
                  <button
                    type="button"
                    className="primary-button browser-cookie-oneclick-btn"
                    disabled={busy}
                    onClick={() => void handleDirectChromeImport()}
                  >
                    {busy ? <LoaderCircle size={15} className="spin" /> : <Cookie size={15} />}
                    {busy
                      ? '正在读取并导入…'
                      : domainFilter.trim()
                        ? `一键导入 ${domainFilter.trim()} 的 Cookie`
                        : '一键导入全部 Chrome Cookie'}
                  </button>
                  {suggestedDomain && !domainFilter.trim() && (
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => {
                        setDomainFilter(suggestedDomain);
                        void handleDirectChromeImport(suggestedDomain);
                      }}
                    >
                      仅导入 {suggestedDomain}
                    </button>
                  )}
                </div>
                <p className="browser-cookie-hint">
                  首次在 macOS 上读取 Chrome 加密 Cookie 时，系统会弹出钥匙串授权框，请点击「允许」或「始终允许」。
                </p>
              </>
            )}
          </div>
        ) : tab === 'file' ? (
          <div className="browser-cookie-body">
            <div className="browser-cookie-file-row">
              <button
                type="button"
                className="primary-button"
                disabled={busy}
                onClick={() => void handleFileImport()}
              >
                <Upload size={14} />
                选择 Cookie 导出文件 (.json / .txt)
              </button>
              <span className="browser-cookie-hint">支持 JSON 数组与 Netscape cookies.txt 格式</span>
            </div>
            <label className="browser-cookie-paste">
              <span>或直接粘贴 Cookie JSON / cookies.txt 内容</span>
              <textarea
                aria-label="Cookie 文本内容"
                rows={6}
                value={cookieText}
                disabled={busy}
                placeholder='[{"name":"session","value":"...","domain":".example.com","path":"/","secure":true,"httpOnly":true}]'
                onChange={event => setCookieText(event.target.value)}
              />
            </label>
            <div className="browser-cookie-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={busy || !cookieText.trim()}
                onClick={() => void handleTextImport()}
              >
                导入粘贴内容
              </button>
            </div>
          </div>
        ) : (
          <div className="browser-cookie-body">
            <ol className="browser-cookie-steps">
              <li>在 Chrome 中打开 <code>chrome://extensions</code> 并开启「开发者模式」。</li>
              <li>点击「加载已解压的扩展程序」，选择下方内置扩展目录。</li>
              <li>点击扩展图标，填入下方本机桥接地址与配对令牌即可一键同步。</li>
            </ol>
            {bridge && (
              <div className="browser-cookie-bridge-card">
                <div className="browser-cookie-bridge-row">
                  <span>桥接地址</span>
                  <code>{bridge.url ?? '启动中…'}</code>
                  {bridge.url && (
                    <button
                      type="button"
                      aria-label="复制桥接地址"
                      onClick={() => copyValue('url', bridge.url!)}
                    >
                      {copiedField === 'url' ? <Check size={14} /> : <Copy size={14} />}
                    </button>
                  )}
                </div>
                <div className="browser-cookie-bridge-row">
                  <span>配对令牌</span>
                  <code className="browser-cookie-token">{bridge.token ?? '生成中…'}</code>
                  {bridge.token && (
                    <button
                      type="button"
                      aria-label="复制配对令牌"
                      onClick={() => copyValue('token', bridge.token!)}
                    >
                      {copiedField === 'token' ? <Check size={14} /> : <Copy size={14} />}
                    </button>
                  )}
                </div>
                <div className="browser-cookie-bridge-row">
                  <span>扩展目录</span>
                  <code className="truncate" title={bridge.extensionPath}>{bridge.extensionPath}</code>
                  <button
                    type="button"
                    aria-label="在访达中显示扩展目录"
                    onClick={() => void window.echora.browserRevealCookieExtension().catch(cause => setError(String(cause)))}
                  >
                    <FolderOpen size={14} />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="browser-cookie-alert error" role="alert">
            {error}
          </div>
        )}
        {result && (
          <div className="browser-cookie-alert success" role="status">
            <strong>
              已导入 {result.imported} 条 Cookie
              {result.profileLabel ? `（${result.profileLabel}）` : ''}
              {result.skipped > 0 ? ` · 跳过 ${result.skipped} 条` : ''}
              {result.failed > 0 ? ` · 失败 ${result.failed} 条` : ''}
            </strong>
            {result.domains.length > 0 && (
              <div className="browser-cookie-domains">
                域名：{result.domains.slice(0, 8).join(', ')}
                {result.domains.length > 8 ? ` 等 ${result.domains.length} 个` : ''}
              </div>
            )}
            {result.errors.length > 0 && (
              <div className="browser-cookie-errors">{result.errors.slice(0, 3).join('；')}</div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

export function BrowserView({
  tabId,
  sessionId,
  sessionCwd,
  initialUrl,
  visible,
  mode = 'side',
  onUpdate,
  onOpenFullscreen,
  openTool,
  offersChanges = false,
  sideChatAvailable = false,
  modelUrls = [],
  requestedUrl = null,
  onUrlRequestHandled,
}: {
  tabId: string;
  sessionId: string;
  sessionCwd: string;
  initialUrl: string | null;
  visible: boolean;
  mode?: 'side' | 'page';
  onUpdate(title: string, url: string): void;
  onOpenFullscreen?(tab: { tabId: string; url: string | null; title: string }): void;
  openTool?(kind: Exclude<PanelTab, 'image'>): void;
  offersChanges?: boolean;
  sideChatAvailable?: boolean;
  modelUrls?: readonly ModelOutputUrl[];
  requestedUrl?: { url: string; requestId: number } | null;
  onUrlRequestHandled?(requestId: number): void;
}) {
  const viewer = useImageViewer();
  const [address, setAddress] = useState(initialUrl ?? '');
  const [state, setState] = useState<BrowserState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<'options' | 'downloads' | 'clear' | null>(null);
  const [cookieDialogOpen, setCookieDialogOpen] = useState(false);
  const [downloads, setDownloads] = useState<BrowserDownload[]>([]);
  const [zoom, setZoom] = useState(1);
  const [findResult, setFindResult] = useState({ matches: 0, activeMatch: 0 });
  const [sites, setSites] = useState(browserVisits);
  const [find, setFind] = useState<string | null>(null);
  const surface = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const callback = useRef(onUpdate);
  callback.current = onUpdate;
  const lastVisit = useRef(initialUrl);
  const handledUrlRequest = useRef(0);

  function bounds(): BrowserBounds {
    const rect = surface.current!.getBoundingClientRect();
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
  }

  const apply = useCallback((next: BrowserState) => {
    if (next.tabId !== tabId) return;
    setState(next);
    setAddress(next.url);
    setError(next.error ?? null);
    callback.current(next.title || next.url || '新标签页', next.url);
    if (!next.error && /^https?:/.test(next.url)) {
      const visits = browserVisits();
      const existing = visits.find(item => item.url === next.url);
      const updated = [
        {
          url: next.url,
          title: next.title || next.url,
          visits: (existing?.visits ?? 0) + (lastVisit.current === next.url ? 0 : 1),
        },
        ...visits.filter(item => item.url !== next.url),
      ].slice(0, 40);
      localStorage.setItem(BROWSER_VISITS_STORAGE_KEY, JSON.stringify(updated));
      setSites(updated);
      lastVisit.current = next.url;
    }
  }, [tabId]);

  const navigate = useCallback(async (value?: string) => {
    setError(null);
    setMenu(null);
    const url = normalizeBrowserAddress(value ?? address);
    if (!url || !surface.current) return;
    setAddress(url);
    try {
      apply(await window.echora.browserNavigate({ tabId, sessionId, url, bounds: bounds() }));
      input.current?.blur();
    } catch (cause) {
      setError(String(cause));
    }
  }, [address, apply, sessionId, tabId]);

  useEffect(() => {
    if (visible && !state?.url && !initialUrl) input.current?.focus();
  }, [visible, initialUrl, state?.url]);

  useEffect(() => window.echora.onBrowserState(apply), [apply]);

  useEffect(() => {
    void window.echora.browserDownloads().then(setDownloads).catch(cause => setError(String(cause)));
    return window.echora.onBrowserDownloads(setDownloads);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void window.echora.browserGetState(tabId).then(next => {
      if (cancelled) return;
      if (next && next.url) apply(next);
      else if (visible && initialUrl) void navigate(initialUrl);
    }).catch(cause => {
      if (!cancelled) setError(String(cause));
    });
    return () => {
      cancelled = true;
    };
  }, [tabId, visible, apply]);

  useEffect(() => {
    if (!requestedUrl || requestedUrl.requestId === handledUrlRequest.current || !visible) return;
    handledUrlRequest.current = requestedUrl.requestId;
    void navigate(requestedUrl.url);
    onUrlRequestHandled?.(requestedUrl.requestId);
  }, [requestedUrl, visible, navigate, onUrlRequestHandled]);

  const overlayActive = Boolean(menu) || cookieDialogOpen;
  useEffect(() => {
    if (!visible || overlayActive || !state?.url) {
      void window.echora.browserSetBounds(tabId, sessionId, null).catch(cause => setError(String(cause)));
      return;
    }
    const element = surface.current;
    if (!element) return;
    const syncBounds = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      void window.echora.browserSetBounds(tabId, sessionId, {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }).catch(cause => setError(String(cause)));
    };
    const observer = new ResizeObserver(syncBounds);
    observer.observe(element);
    syncBounds();
    return () => {
      observer.disconnect();
      void window.echora.browserSetBounds(tabId, sessionId, null).catch(cause => setError(String(cause)));
    };
  }, [tabId, sessionId, visible, overlayActive, state?.url, find !== null, modelUrls.length]);

  useEffect(() => {
    if (!visible) return;
    const keys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l') {
        event.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'r') {
        event.preventDefault();
        if (state?.url) void action('reload');
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setFind('');
      }
      if (event.key === 'Escape') {
        setMenu(null);
        if (find !== null) {
          setFind(null);
          void window.echora.browserStopFind(tabId).catch(cause => setError(String(cause)));
        }
      }
    };
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, [visible, state, find, tabId]);

  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => {
      if (!(event.target as Element).closest('.browser-menu, .browser-action')) setMenu(null);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [menu]);

  async function action(value: 'back' | 'forward' | 'reload') {
    setError(null);
    try {
      apply(await window.echora.browserAction(tabId, value));
    } catch (cause) {
      setError(String(cause));
    }
  }

  async function changeZoom(next: number) {
    try {
      setZoom(await window.echora.browserZoom(tabId, Math.min(5, Math.max(0.25, next))));
    } catch (cause) {
      setError(String(cause));
    }
  }

  async function findText(text: string, forward: boolean, findNext: boolean) {
    try {
      setFindResult(await window.echora.browserFind(tabId, text, forward, findNext));
    } catch (cause) {
      setError(String(cause));
    }
  }

  function triggerFullscreenPreview() {
    setMenu(null);
    onOpenFullscreen?.({
      tabId,
      url: state?.url || initialUrl || null,
      title: state?.title || state?.url || initialUrl || '新标签页',
    });
  }

  const tools: Array<{ kind: Exclude<PanelTab, 'image'>; label: string; icon: string; shortcut: string }> = openTool
    ? [
        ...(offersChanges ? [{ kind: 'diff' as const, label: '变更', icon: 'browser-tool-review', shortcut: '⌃⇧G' }] : []),
        { kind: 'terminal', label: '终端', icon: 'browser-tool-terminal', shortcut: '⌃`' },
        ...(sideChatAvailable ? [{ kind: 'side' as const, label: '侧边聊天', icon: 'browser-tool-side-chat', shortcut: '⌥⌘S' }] : []),
      ]
    : [];

  return (
    <div className={`browser-panel browser-panel-${mode}`}>
      <form className="browser-toolbar" onSubmit={event => { event.preventDefault(); void navigate(); }}>
        <div className="browser-navigation" role="group" aria-label="导航">
          <button type="button" aria-label="浏览器后退" disabled={!state?.canGoBack} onClick={() => void action('back')}>
            <Icon name="browser-back" />
          </button>
          <button type="button" aria-label="浏览器前进" disabled={!state?.canGoForward} onClick={() => void action('forward')}>
            <Icon name="browser-forward" />
          </button>
          <i />
          <button type="button" aria-label="刷新网页" disabled={!state?.url} onClick={() => void action('reload')}>
            <Icon name="browser-reload" />
          </button>
        </div>
        <label className="browser-address">
          <input
            ref={input}
            aria-label="浏览器地址"
            value={address}
            onFocus={event => event.currentTarget.select()}
            onChange={event => setAddress(event.target.value)}
            placeholder="搜索或输入网址"
          />
          {!address && <span className="browser-address-placeholder" aria-hidden="true">搜索或输入网址</span>}
        </label>
        {mode === 'side' && onOpenFullscreen && (
          <button
            type="button"
            className="browser-action browser-fullscreen-jump"
            aria-label="全屏预览"
            title="全屏预览（在独立浏览器中打开）"
            onClick={triggerFullscreenPreview}
          >
            <Maximize2 size={15} />
          </button>
        )}
        <button
          type="button"
          className="browser-action"
          aria-label="下载"
          aria-expanded={menu === 'downloads'}
          onClick={() => setMenu(value => (value === 'downloads' ? null : 'downloads'))}
        >
          <Icon name="browser-downloads" />
        </button>
        <button
          type="button"
          className="browser-action browser-options"
          aria-label="浏览器选项"
          aria-expanded={menu === 'options'}
          onClick={() => setMenu(value => (value === 'options' ? null : 'options'))}
        >
          <Icon name="browser-more" />
        </button>
        {menu && (
          <div className="browser-menu" role="menu" aria-label={menu === 'downloads' ? '下载' : '浏览器选项'}>
            {menu === 'downloads' ? (
              <div className="browser-download-list">
                <h3>下载</h3>
                {downloads.length === 0 ? (
                  <div className="browser-download-empty">
                    <Icon name="browser-downloads" size={32} />
                    <h4>暂无下载内容</h4>
                    <p>从内置浏览器下载的文件将显示在此处</p>
                  </div>
                ) : (
                  downloads.map(download => (
                    <div className="browser-download" key={download.id}>
                      <button
                        type="button"
                        disabled={download.state !== 'completed'}
                        aria-label={`打开 ${download.filename}`}
                        onClick={() => void window.echora.openPath(download.path).catch(cause => setError(String(cause)))}
                      >
                        <span>{download.filename}</span>
                        <small>
                          {download.state === 'completed'
                            ? '已下载'
                            : download.state === 'progressing'
                              ? `${download.totalBytes ? `${Math.round((download.receivedBytes / download.totalBytes) * 100)}%` : '正在开始'}`
                              : '下载未成功'}
                        </small>
                      </button>
                      <button
                        type="button"
                        aria-label="在访达中显示"
                        disabled={!download.path}
                        onClick={() => void window.echora.revealPath(download.path).catch(cause => setError(String(cause)))}
                      >
                        <Icon name="folder" />
                      </button>
                      <button
                        type="button"
                        aria-label="从列表中移除"
                        onClick={() => void window.echora.browserRemoveDownload(download.id).catch(cause => setError(String(cause)))}
                      >
                        <Icon name="browser-dismiss" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            ) : menu === 'clear' ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    void window.echora.browserClearData('cookies').catch(cause => setError(String(cause)));
                    setMenu(null);
                  }}
                >
                  清除 Cookie
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    void window.echora.browserClearData('cache').catch(cause => setError(String(cause)));
                    setMenu(null);
                  }}
                >
                  清除缓存
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    void window.echora.browserClearData('downloads').catch(cause => setError(String(cause)));
                    setMenu(null);
                  }}
                >
                  删除下载历史记录
                </button>
              </>
            ) : (
              <>
                {mode === 'side' && onOpenFullscreen && (
                  <>
                    <button type="button" role="menuitem" onClick={triggerFullscreenPreview}>
                      <Maximize2 size={14} />
                      全屏预览（独立浏览器）
                    </button>
                    <hr />
                  </>
                )}
                <button type="button" role="menuitem" disabled={!state?.url} onClick={() => { setFind(''); setMenu(null); }}>
                  在页面中查找
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!state?.url}
                  onClick={() => {
                    void window.echora.browserPrint(tabId).catch(cause => setError(String(cause)));
                    setMenu(null);
                  }}
                >
                  打印
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!state?.url}
                  onClick={() => {
                    if (state?.url) void window.echora.openExternal(state.url).catch(cause => setError(String(cause)));
                    setMenu(null);
                  }}
                >
                  <ExternalLink size={14} />
                  在系统浏览器中打开
                </button>
                <hr />
                <div className="browser-zoom">
                  <span>缩放</span>
                  <button type="button" aria-label="缩小" disabled={!state?.url} onClick={() => void changeZoom(zoom - 0.1)}>
                    <Icon name="browser-zoom-out" />
                  </button>
                  <span>{Math.round(zoom * 100)}%</span>
                  <button type="button" aria-label="放大" disabled={!state?.url} onClick={() => void changeZoom(zoom + 0.1)}>
                    <Icon name="browser-zoom-in" />
                  </button>
                  <button type="button" disabled={!state?.url} onClick={() => void changeZoom(1)}>
                    重置
                  </button>
                </div>
                <hr />
                <button
                  type="button"
                  role="menuitem"
                  disabled={!state?.url}
                  onClick={() => {
                    setMenu(null);
                    void (async () => {
                      try {
                        const shot = await window.echora.browserCapture(tabId);
                        const metadata: ImageSourceMetadata = {
                          origin: 'browser',
                          device: defaultLocalDeviceMetadata(),
                          cwd: sessionCwd || null,
                          worktree: null,
                          path: shot.url || null,
                          sourceUrl: shot.url || null,
                        };
                        viewer.open({
                          id: `browser-shot-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
                          sessionId: sessionId.startsWith('draft:') || sessionId === 'standalone' ? null : sessionId,
                          name: shot.fileName,
                          mimeType: shot.mimeType,
                          src: shot.dataUrl,
                          baseSrc: shot.dataUrl,
                          annotations: [],
                          comments: [],
                          metadata,
                        });
                      } catch (cause) {
                        setError(String(cause));
                      }
                    })();
                  }}
                >
                  截取屏幕截图
                </button>
                <hr />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenu(null);
                    setCookieDialogOpen(true);
                  }}
                >
                  <Cookie size={14} />
                  导入 Chrome Cookie…
                </button>
                <button type="button" role="menuitem" onClick={() => setMenu('downloads')}>
                  下载
                </button>
                <button type="button" role="menuitem" onClick={() => setMenu('clear')}>
                  清除浏览数据
                  <Icon name="browser-chevron-right" />
                </button>
              </>
            )}
          </div>
        )}
      </form>

      {mode === 'side' && modelUrls.length > 0 && (
        <div className="browser-model-urls" aria-label="模型输出的网址">
          <span className="browser-model-urls-label">模型网址</span>
          <div className="browser-model-urls-list">
            {modelUrls.slice(0, 8).map(item => (
              <button
                key={item.url}
                type="button"
                className={`browser-model-url-chip ${state?.url === item.url ? 'active' : ''}`}
                title={item.url}
                aria-label={`预览模型网址 ${item.url}`}
                onClick={() => void navigate(item.url)}
              >
                <Globe size={12} />
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {find !== null && (
        <form className="browser-find" onSubmit={event => { event.preventDefault(); void findText(find, true, false); }}>
          <input
            autoFocus
            aria-label="在页面中查找"
            value={find}
            onChange={event => {
              setFind(event.target.value);
              void findText(event.target.value, true, true);
            }}
          />
          <span>{findResult.activeMatch}/{findResult.matches}</span>
          <button type="button" aria-label="上一个结果" onClick={() => void findText(find, false, false)}>
            <Icon name="find-previous" />
          </button>
          <button type="submit" aria-label="下一个匹配">
            <Icon name="chevron-down" />
          </button>
          <button
            type="button"
            aria-label="关闭查找"
            onClick={() => {
              setFind(null);
              void window.echora.browserStopFind(tabId).catch(cause => setError(String(cause)));
            }}
          >
            <Icon name="close-dialog" />
          </button>
        </form>
      )}

      {error && (
        <div className="panel-error" role="alert">
          <p>{error}</p>
          {state?.url && (
            <button className="secondary-button" onClick={() => void action('reload')}>
              <Icon name="settings-refresh" size={13} />
              重试
            </button>
          )}
        </div>
      )}

      <div className="browser-surface" ref={surface}>
        {!state?.url && (
          <div className="browser-new-page">
            <div className="browser-new-content">
              {modelUrls.length > 0 && (
                <section>
                  <h3>模型输出的网址</h3>
                  <div className="browser-tool-grid">
                    {modelUrls.slice(0, 8).map(item => (
                      <button
                        key={item.url}
                        type="button"
                        title={item.url}
                        onClick={() => void navigate(item.url)}
                      >
                        <Icon name="browser-site-globe" size={16} />
                        <span className="truncate">{item.label}</span>
                        <kbd className="truncate">{item.host}</kbd>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {tools.length > 0 && openTool && (
                <section>
                  <h3>工具</h3>
                  <div className="browser-tool-grid">
                    {tools.map(tool => (
                      <button key={tool.kind} onClick={() => openTool(tool.kind)} aria-label={tool.label}>
                        <Icon name={tool.icon} />
                        <span>{tool.label}</span>
                        <kbd>{tool.shortcut}</kbd>
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {mode === 'page' && (
                <section>
                  <h3>快捷操作</h3>
                  <div className="browser-tool-grid">
                    <button type="button" onClick={() => setCookieDialogOpen(true)}>
                      <Cookie size={16} />
                      <span>导入 Chrome Cookie</span>
                      <kbd>JSON / 扩展</kbd>
                    </button>
                  </div>
                </section>
              )}
              {sites.length > 0 && (
                <section>
                  <h3>推荐</h3>
                  <div className="browser-sites">
                    {sites
                      .slice()
                      .sort((a, b) => b.visits - a.visits)
                      .slice(0, 6)
                      .map(site => (
                        <div className="browser-site" key={site.url}>
                          <button aria-label={site.title} title={`${site.title}\n${site.url}`} onClick={() => void navigate(site.url)}>
                            <Icon name="browser-site-globe" size={32} />
                            <span className="truncate">{site.title}</span>
                          </button>
                          <button
                            className="browser-site-dismiss"
                            aria-label={`忽略 ${site.title}`}
                            onClick={() => {
                              const updated = sites.filter(entry => entry.url !== site.url);
                              setSites(updated);
                              localStorage.setItem(BROWSER_VISITS_STORAGE_KEY, JSON.stringify(updated));
                            }}
                          >
                            <Icon name="browser-dismiss" />
                          </button>
                        </div>
                      ))}
                  </div>
                </section>
              )}
            </div>
          </div>
        )}
      </div>

      {cookieDialogOpen && (
        <CookieImportDialog
          currentUrl={state?.url || initialUrl || null}
          onImported={() => {
            if (state?.url) void action('reload');
          }}
          onClose={() => setCookieDialogOpen(false)}
        />
      )}
    </div>
  );
}

export function BrowserWorkspacePage({
  tabs,
  activeTabId,
  sessionId,
  sessionCwd,
  sidebarOpen,
  browserVisible,
  modelUrls,
  canReturnToChat,
  onResizeSidebar,
  onReturnToChat,
  onSelectTab,
  onNewTab,
  onCloseTab,
  onRenameTab,
  onUpdateTab,
}: {
  tabs: readonly StandaloneBrowserTab[];
  activeTabId: string;
  sessionId: string;
  sessionCwd: string;
  sidebarOpen: boolean;
  browserVisible: boolean;
  modelUrls: readonly ModelOutputUrl[];
  canReturnToChat: boolean;
  onResizeSidebar(event: ReactPointerEvent<HTMLDivElement>): void;
  onReturnToChat(): void;
  onSelectTab(tabId: string): void;
  onNewTab(url?: string): void;
  onCloseTab(tabId: string): void;
  onRenameTab(tabId: string, title: string): void;
  onUpdateTab(tabId: string, title: string, url: string): void;
}) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [cookieDialogOpen, setCookieDialogOpen] = useState(false);
  const [sites] = useState(browserVisits);
  const activeTab = tabs.find(tab => tab.id === activeTabId) ?? tabs[0] ?? null;

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 't') {
        event.preventDefault();
        onNewTab();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'w' && activeTab) {
        event.preventDefault();
        onCloseTab(activeTab.id);
      }
    };
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, [onNewTab, onCloseTab, activeTab]);

  return (
    <div className="browser-page" aria-label="独立浏览器功能区">
      <aside
        className="browser-page-sidebar"
        aria-label="浏览器标签与网址"
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
      >
        <header className="browser-page-sidebar-header">
          <h1>浏览器</h1>
          <div className="browser-page-sidebar-actions">
            <button
              type="button"
              aria-label="导入 Chrome Cookie"
              title="导入 Chrome Cookie"
              onClick={() => setCookieDialogOpen(true)}
            >
              <Cookie size={15} />
            </button>
            <button
              type="button"
              aria-label="新建浏览器标签页"
              title="新建标签页 (⌘T)"
              onClick={() => onNewTab()}
            >
              <Plus size={16} />
            </button>
          </div>
        </header>

        <div className="browser-page-sidebar-scroll">
          <section className="browser-page-section" aria-label="打开的标签页">
            <div className="browser-page-section-heading">
              <span>标签页</span>
              <span className="browser-page-section-count">{tabs.length}</span>
            </div>
            <div className="browser-page-tab-list" role="tablist" aria-label="浏览器侧栏标签">
              {tabs.map(tab => {
                const selected = activeTab?.id === tab.id;
                let host = '';
                if (tab.url) {
                  try { host = new URL(tab.url).host; } catch { host = tab.url; }
                }
                return (
                  <div
                    key={tab.id}
                    className={`browser-page-sidebar-tab ${selected ? 'selected' : ''}`}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className="browser-page-sidebar-tab-main"
                      title={tab.url || tab.title}
                      onClick={() => onSelectTab(tab.id)}
                      onDoubleClick={() => setRenamingId(tab.id)}
                    >
                      <Icon name="panel-browser" size={15} />
                      <span className="browser-page-sidebar-tab-text">
                        {renamingId === tab.id ? (
                          <input
                            className="panel-tab-rename"
                            autoFocus
                            aria-label="标签名称"
                            defaultValue={tab.title}
                            onClick={event => event.stopPropagation()}
                            onBlur={event => {
                              if (event.target.value.trim()) onRenameTab(tab.id, event.target.value.trim());
                              setRenamingId(null);
                            }}
                            onKeyDown={event => {
                              event.stopPropagation();
                              if (event.key === 'Enter') event.currentTarget.blur();
                              if (event.key === 'Escape') setRenamingId(null);
                            }}
                          />
                        ) : (
                          <>
                            <span className="truncate">{tab.title}</span>
                            {host && <small className="truncate">{host}</small>}
                          </>
                        )}
                      </span>
                      {tab.agentControlled && (
                        <span className="browser-agent-badge" title="由 Agent 通过 CDP 控制">
                          Agent
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="browser-page-sidebar-tab-close"
                      aria-label={`关闭 ${tab.title}`}
                      title="关闭标签页"
                      onClick={() => onCloseTab(tab.id)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>

          {modelUrls.length > 0 && (
            <section className="browser-page-section" aria-label="模型输出的网址">
              <div className="browser-page-section-heading">
                <span>模型输出的网址</span>
                <span className="browser-page-section-count">{modelUrls.length}</span>
              </div>
              <div className="browser-page-url-list">
                {modelUrls.slice(0, 12).map(item => (
                  <button
                    key={item.url}
                    type="button"
                    className={`browser-page-url-item ${activeTab?.url === item.url ? 'selected' : ''}`}
                    title={item.url}
                    onClick={() => onNewTab(item.url)}
                  >
                    <Globe size={14} />
                    <span className="browser-page-url-text">
                      <span className="truncate">{item.label}</span>
                      <small className="truncate">{item.host}</small>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {sites.length > 0 && (
            <section className="browser-page-section" aria-label="常用站点">
              <div className="browser-page-section-heading">
                <span>常用站点</span>
              </div>
              <div className="browser-page-url-list">
                {sites
                  .slice()
                  .sort((a, b) => b.visits - a.visits)
                  .slice(0, 6)
                  .map(site => (
                    <button
                      key={site.url}
                      type="button"
                      className="browser-page-url-item"
                      title={site.url}
                      onClick={() => onNewTab(site.url)}
                    >
                      <Icon name="browser-site-globe" size={14} />
                      <span className="truncate">{site.title}</span>
                    </button>
                  ))}
              </div>
            </section>
          )}
        </div>
      </aside>

      <div
        className="resize-handle browser-page-resize-handle"
        onPointerDown={onResizeSidebar}
      />

      <section className="browser-page-main" aria-label="浏览器页面内容">
        <header className="browser-page-header">
          <div className="browser-page-tabs" role="tablist" aria-label="顶部浏览器标签">
            {tabs.map(tab => {
              const selected = activeTab?.id === tab.id;
              return (
                <div
                  key={tab.id}
                  className={`browser-page-top-tab ${selected ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className="browser-page-top-tab-button"
                    title={tab.url || tab.title}
                    onClick={() => onSelectTab(tab.id)}
                    onDoubleClick={() => setRenamingId(tab.id)}
                    onMouseDown={event => {
                      if (event.button === 1) {
                        event.preventDefault();
                        onCloseTab(tab.id);
                      }
                    }}
                  >
                    <Icon name="panel-browser" size={14} />
                    <span className="truncate">{tab.title}</span>
                  </button>
                  <button
                    type="button"
                    className="browser-page-top-tab-close"
                    aria-label={`关闭标签页 ${tab.title}`}
                    title="关闭标签页"
                    onClick={() => onCloseTab(tab.id)}
                  >
                    <Icon name="close-dialog" size={12} />
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              className="browser-page-top-new"
              aria-label="新标签页"
              title="新标签页"
              onClick={() => onNewTab()}
            >
              <Icon name="browser-new-tab" size={15} />
            </button>
          </div>
          <div className="browser-page-header-actions">
            {canReturnToChat && (
              <button
                type="button"
                className="browser-page-return-button"
                onClick={onReturnToChat}
              >
                <Icon name="back" size={14} />
                <span>返回会话</span>
              </button>
            )}
          </div>
        </header>

        <div className="browser-page-content">
          {tabs.map(tab => (
            <div
              key={tab.id}
              className="browser-page-tab-pane"
              hidden={activeTab?.id !== tab.id}
            >
              <BrowserView
                tabId={tab.id}
                sessionId={tab.sessionId ?? sessionId}
                sessionCwd={sessionCwd}
                initialUrl={tab.url}
                visible={browserVisible && !cookieDialogOpen && activeTab?.id === tab.id}
                mode="page"
                modelUrls={modelUrls}
                onUpdate={(title, url) => onUpdateTab(tab.id, title, url)}
              />
            </div>
          ))}
        </div>
      </section>

      {cookieDialogOpen && (
        <CookieImportDialog
          currentUrl={activeTab?.url ?? null}
          onImported={() => {
            if (activeTab?.url) {
              void window.echora.browserAction(activeTab.id, 'reload').catch((cause) => {
                console.warn('[echora] Failed to reload browser tab after cookie import:', cause);
              });
            }
          }}
          onClose={() => setCookieDialogOpen(false)}
        />
      )}
    </div>
  );
}
