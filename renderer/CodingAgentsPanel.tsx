import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  LoaderCircle,
  RefreshCw,
  Terminal,
  XCircle,
} from 'lucide-react';
import type {
  AgentHarnessId,
  HarnessAccountSummary,
  HarnessDescriptor,
  HarnessLoginResponse,
  HarnessRateLimits,
} from '../src/domain.js';
import { useRefreshModelCatalog } from './composer-model';
import {
  formatHarnessLoginGuide,
  formatHarnessRateLimits,
  harnessAuthStatusInfo,
  harnessDisplayName,
  harnessInstallStatusLabel,
  sortHarnessDescriptors,
} from './harness-ui-model';
import './settings-accounts-usage.css';

interface RateLimitEndpointResult {
  harness: AgentHarnessId;
  rateLimits: HarnessRateLimits | null;
  account: HarnessAccountSummary | null;
  checkedAt: string;
}

export function CodingAgentsPanel() {
  const refreshModelCatalog = useRefreshModelCatalog();
  const [harnesses, setHarnesses] = useState<HarnessDescriptor[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<AgentHarnessId | null>(null);
  const [pathDrafts, setPathDrafts] = useState<Partial<Record<AgentHarnessId, string>>>({});
  const [loginGuides, setLoginGuides] = useState<Partial<Record<AgentHarnessId, HarnessLoginResponse>>>({});
  const [logoutNotices, setLogoutNotices] = useState<Partial<Record<AgentHarnessId, string>>>({});

  const loadHarnesses = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await window.echora.request<HarnessDescriptor[]>('GET', '/harnesses');
      const sorted = sortHarnessDescriptors(list);
      setHarnesses(sorted);
      setPathDrafts((prev) => {
        const next = { ...prev };
        for (const item of sorted) {
          if (next[item.id] === undefined && item.executablePath) {
            next[item.id] = item.executablePath;
          }
        }
        return next;
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHarnesses();
  }, [loadHarnesses]);

  async function handleCheck(id: AgentHarnessId) {
    setBusyId(id);
    setError(null);
    try {
      const customPath = pathDrafts[id]?.trim();
      const updated = await window.echora.request<HarnessDescriptor>(
        'POST',
        `/harnesses/${encodeURIComponent(id)}/check`,
        customPath ? { executablePath: customPath } : {},
      );
      setHarnesses((prev) =>
        sortHarnessDescriptors(prev.map((item) => (item.id === id ? updated : item))),
      );
      refreshModelCatalog();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  }

  async function handleRateLimits(id: AgentHarnessId) {
    setBusyId(id);
    setError(null);
    try {
      const result = await window.echora.request<RateLimitEndpointResult>(
        'GET',
        `/harnesses/${encodeURIComponent(id)}/rate-limits`,
      );
      setHarnesses((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                rateLimits: result.rateLimits,
                account: result.account ?? item.account,
                checkedAt: result.checkedAt,
              }
            : item,
        ),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  }

  async function handleLoginGuide(id: AgentHarnessId) {
    setBusyId(id);
    setError(null);
    setLogoutNotices((prev) => ({ ...prev, [id]: undefined }));
    try {
      const response = await window.echora.request<HarnessLoginResponse>(
        'POST',
        `/harnesses/${encodeURIComponent(id)}/login`,
        {},
      );
      setLoginGuides((prev) => ({ ...prev, [id]: response }));
      refreshModelCatalog();
      await loadHarnesses();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  }

  async function handleLogoutGuide(id: AgentHarnessId) {
    setBusyId(id);
    setError(null);
    try {
      const response = await window.echora.request<{
        message?: string | null;
        command?: string | null;
      }>('POST', `/harnesses/${encodeURIComponent(id)}/logout`, {});
      const text = [response.message, response.command ? `命令：${response.command}` : null]
        .filter(Boolean)
        .join(' · ') || '已触发 CLI 退出引导。';
      setLogoutNotices((prev) => ({ ...prev, [id]: text }));
      setLoginGuides((prev) => ({ ...prev, [id]: undefined }));
      refreshModelCatalog();
      await loadHarnesses();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="reference-settings-section coding-agents-section">
      <div className="coding-agents-header-row">
        <div>
          <h2>Coding Agents</h2>
          <p className="coding-agents-subtitle">
            管理本机原生 Coding Agent（Pi、Codex CLI、Claude Code、Antigravity）的安装探测、CLI 原生认证指引与配额状态。凭据仅由各 CLI 原生托管，Echora 不会提取或代理 OAuth token。
          </p>
        </div>
        <button
          type="button"
          className="reference-settings-button secondary"
          aria-label="刷新 Coding Agents 状态"
          disabled={loading}
          onClick={() => void loadHarnesses()}
        >
          {loading ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
          刷新探测
        </button>
      </div>

      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}

      <div className="coding-agents-grid">
        {harnesses.map((item) => {
          const authInfo = harnessAuthStatusInfo(item.authStatus, item.installed);
          const rateLimits = formatHarnessRateLimits(item.rateLimits);
          const loginGuide = formatHarnessLoginGuide(loginGuides[item.id]);
          const logoutNotice = logoutNotices[item.id];
          const busy = busyId === item.id;
          return (
            <article
              key={item.id}
              className="coding-agent-card"
              data-harness-id={item.id}
            >
              <div className="coding-agent-card-top">
                <div className="coding-agent-title-group">
                  <h3>{item.displayName || harnessDisplayName(item.id)}</h3>
                  <span className={`coding-agent-pill ${item.installed ? 'ok' : 'err'}`}>
                    {item.installed ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                    {harnessInstallStatusLabel(item.installed)}
                  </span>
                  <span className={`coding-agent-pill ${authInfo.tone}`}>
                    {authInfo.label}
                  </span>
                </div>
                {item.version && (
                  <span className="coding-agent-version">v{item.version}</span>
                )}
              </div>

              <div className="coding-agent-meta-list">
                <div>
                  <span className="coding-agent-meta-label">可执行文件：</span>
                  <code>{item.executablePath || '未检测到'}</code>
                </div>
                {item.account && (item.account.email || item.account.planType || item.account.authMethod) && (
                  <div>
                    <span className="coding-agent-meta-label">账号概览：</span>
                    <span>
                      {[
                        item.account.email,
                        item.account.planType,
                        item.account.authMethod,
                        item.account.workspaceName,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                )}
                {item.healthMessage && (
                  <div className="coding-agent-health">{item.healthMessage}</div>
                )}
              </div>

              {rateLimits && (
                <div className="coding-agent-rate-limits">
                  <div className="coding-agent-rate-title">{rateLimits.title}</div>
                  <div className="coding-agent-rate-windows">
                    {rateLimits.windows.map((win) => (
                      <div key={win.label} className="coding-agent-rate-row">
                        <span>
                          {win.label}（{win.windowLabel}）：已用 {win.usedPercent}%
                        </span>
                        {win.resetText && (
                          <span className="coding-agent-rate-reset">重置：{win.resetText}</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="coding-agent-controls">
                <input
                  type="text"
                  className="coding-agent-path-input"
                  aria-label={`${harnessDisplayName(item.id)} 可执行文件路径`}
                  value={pathDrafts[item.id] ?? ''}
                  placeholder="可选：自定义可执行文件路径"
                  disabled={busy}
                  onChange={(e) =>
                    setPathDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                  }
                />
                <div className="coding-agent-actions">
                  <button
                    type="button"
                    className="reference-settings-button secondary"
                    disabled={busy}
                    onClick={() => void handleCheck(item.id)}
                  >
                    {busy ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
                    重新检测
                  </button>
                  <button
                    type="button"
                    className="reference-settings-button secondary"
                    disabled={busy || !item.installed}
                    onClick={() => void handleRateLimits(item.id)}
                  >
                    查询配额
                  </button>
                  <button
                    type="button"
                    className="reference-settings-button secondary"
                    disabled={busy}
                    onClick={() => void handleLoginGuide(item.id)}
                  >
                    <KeyRound size={13} />
                    CLI 登录指引
                  </button>
                  {item.authStatus === 'authenticated' && item.id !== 'pi' && (
                    <button
                      type="button"
                      className="reference-settings-button secondary"
                      disabled={busy}
                      onClick={() => void handleLogoutGuide(item.id)}
                    >
                      退出登录
                    </button>
                  )}
                </div>
              </div>

              {loginGuide && (
                <div className="coding-agent-guide" role="status">
                  <div className="coding-agent-guide-title">
                    <Terminal size={13} />
                    <span>{loginGuide.statusLabel}</span>
                  </div>
                  {loginGuide.command && (
                    <div className="coding-agent-guide-cmd">
                      <code>{loginGuide.command}</code>
                    </div>
                  )}
                  {loginGuide.deviceCode && (
                    <div>设备码：<code>{loginGuide.deviceCode}</code></div>
                  )}
                  {loginGuide.authUrl && (
                    <div>认证链接：<code>{loginGuide.authUrl}</code></div>
                  )}
                  {loginGuide.instructions && <div>{loginGuide.instructions}</div>}
                  {loginGuide.message && <div>{loginGuide.message}</div>}
                </div>
              )}

              {logoutNotice && (
                <div className="coding-agent-guide" role="status">
                  {logoutNotice}
                </div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
