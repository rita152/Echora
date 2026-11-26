import { useCallback, useEffect, useState } from 'react';
import type {
  GitHubAccountsSnapshot,
  GitHubHostAccount,
  GitHubTransportPreference,
} from '../desktop/contracts.js';
import { Icon } from './Icon';

const refreshOptions = [
  { value: 15, label: '每 15 秒' },
  { value: 30, label: '每 30 秒（默认）' },
  { value: 60, label: '每 60 秒' },
  { value: 120, label: '每 2 分钟' },
  { value: 0, label: '关闭后台轮询' },
] as const;

const transportOptions: Array<{ value: GitHubTransportPreference; label: string; hint: string }> = [
  { value: 'auto', label: '自动', hint: '优先使用独立凭据直连 API，未配置时回退 gh CLI' },
  { value: 'api', label: '直连 API', hint: '仅通过 GitHub REST / GraphQL API 同步' },
  { value: 'gh', label: 'gh CLI', hint: '使用本机 gh CLI 命令行会话' },
];

function sourceLabel(source: GitHubHostAccount['source']): string {
  if (source === 'token') return '独立凭据';
  if (source === 'env') return '环境变量';
  if (source === 'gh') return 'gh CLI';
  return '未连接';
}

export function GitHubAccountPanel({
  defaultHost = 'github.com',
  onUpdated,
}: {
  defaultHost?: string;
  onUpdated?(snapshot: GitHubAccountsSnapshot): void;
}) {
  const [snapshot, setSnapshot] = useState<GitHubAccountsSnapshot | null>(null);
  const [host, setHost] = useState(defaultHost);
  const [label, setLabel] = useState('');
  const [token, setToken] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const query = defaultHost ? `?${new URLSearchParams({ host: defaultHost })}` : '';
      const next = await window.echora.request<GitHubAccountsSnapshot>('GET', `/github/accounts${query}`);
      setSnapshot(next);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setLoading(false);
    }
  }, [defaultHost]);

  useEffect(() => {
    void load();
  }, [load]);

  async function saveToken() {
    const trimmed = token.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const next = await window.echora.request<GitHubAccountsSnapshot>('POST', '/github/accounts/token', {
        host: host.trim() || 'github.com',
        token: trimmed,
        ...(label.trim() ? { label: label.trim() } : {}),
      });
      setSnapshot(next);
      setToken('');
      setLabel('');
      setStatus(`已验证并保存 ${host.trim() || 'github.com'} 凭据`);
      onUpdated?.(next);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  async function importGh() {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const next = await window.echora.request<GitHubAccountsSnapshot>('POST', '/github/accounts/import-gh', {
        host: host.trim() || 'github.com',
      });
      setSnapshot(next);
      setStatus(`已从 gh CLI 导入 ${host.trim() || 'github.com'} 凭据`);
      onUpdated?.(next);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  async function removeHost(targetHost: string) {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const next = await window.echora.request<GitHubAccountsSnapshot>('POST', '/github/accounts/logout', {
        host: targetHost,
      });
      setSnapshot(next);
      setStatus(`已移除 ${targetHost} 的独立凭据`);
      onUpdated?.(next);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  async function patchPreferences(patch: {
    transport?: GitHubTransportPreference;
    autoRefreshSeconds?: number;
  }) {
    if (saving) return;
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const next = await window.echora.request<GitHubAccountsSnapshot>('PATCH', '/github/preferences', patch);
      setSnapshot(next);
      setStatus('GitHub 同步设置已更新');
      onUpdated?.(next);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="github-account-panel">
      {error && (
        <div className="reference-state-card reference-page-error" role="alert">
          {error}
        </div>
      )}
      {status && (
        <div className="github-account-status" role="status">
          <Icon name="check" size={14} />
          <span>{status}</span>
        </div>
      )}

      <section className="reference-settings-section">
        <h2>同步方式与后台刷新</h2>
        <div className="reference-settings-card">
          <div className="reference-settings-row">
            <div>
              <span>数据接入方式</span>
              <p>
                {transportOptions.find(option => option.value === (snapshot?.transport ?? 'auto'))?.hint}
              </p>
            </div>
            <div className="reference-settings-value">
              <div className="github-transport-pills" role="radiogroup" aria-label="GitHub 数据接入方式">
                {transportOptions.map(option => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={(snapshot?.transport ?? 'auto') === option.value}
                    className={(snapshot?.transport ?? 'auto') === option.value ? 'selected' : ''}
                    disabled={loading || saving}
                    onClick={() => void patchPreferences({ transport: option.value })}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="reference-settings-row">
            <div>
              <span>后台自动刷新</span>
              <p>定时在后台同步评论、提交与 CI 检查状态；存在运行中检查时自动加速到 15 秒。</p>
            </div>
            <div className="reference-settings-value">
              <div className="reference-select-wrap">
                <select
                  className="github-refresh-select"
                  aria-label="后台自动刷新间隔"
                  value={snapshot?.autoRefreshSeconds ?? 30}
                  disabled={loading || saving}
                  onChange={event => void patchPreferences({ autoRefreshSeconds: Number(event.target.value) })}
                >
                  {refreshOptions.map(option => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <Icon name="chevron-down" size={12} className="reference-select-chevron" />
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="reference-settings-section">
        <h2>已连接凭据</h2>
        <div className="reference-settings-card">
          {loading && !snapshot ? (
            <div className="reference-settings-row">
              <div><span>正在检查 GitHub 凭据…</span></div>
            </div>
          ) : (snapshot?.hosts ?? []).map(account => (
            <div className="reference-settings-row" key={account.host}>
              <div>
                <span>
                  {account.host}
                  {account.login ? ` · @${account.login}` : ''}
                </span>
                <p>
                  {sourceLabel(account.source)}
                  {account.label ? ` · ${account.label}` : ''}
                  {account.scopes.length > 0 ? ` · scopes: ${account.scopes.join(', ')}` : ''}
                </p>
              </div>
              <div className="reference-settings-value">
                <span className={`github-source-badge source-${account.source}`}>
                  {sourceLabel(account.source)}
                </span>
                {account.hasStoredToken && (
                  <button
                    type="button"
                    className="reference-setting-pill"
                    disabled={saving}
                    onClick={() => void removeHost(account.host)}
                  >
                    移除凭据
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="reference-settings-section">
        <h2>添加或更新独立 API Token</h2>
        <form
          className="reference-settings-card github-token-form"
          onSubmit={event => {
            event.preventDefault();
            void saveToken();
          }}
        >
          <div className="reference-settings-row">
            <div>
              <span>GitHub 主机</span>
              <p>公有 GitHub 使用 github.com；企业版填写域名（如 github.company.com）。</p>
            </div>
            <div className="reference-settings-value">
              <input
                type="text"
                aria-label="GitHub 主机"
                value={host}
                disabled={saving}
                placeholder="github.com"
                onChange={event => setHost(event.target.value)}
              />
            </div>
          </div>
          <div className="reference-settings-row">
            <div>
              <span>备注名称（可选）</span>
              <p>用于区分工作或个人账号。</p>
            </div>
            <div className="reference-settings-value">
              <input
                type="text"
                aria-label="凭据备注名称"
                value={label}
                disabled={saving}
                placeholder="例如：工作账号"
                onChange={event => setLabel(event.target.value)}
              />
            </div>
          </div>
          <div className="reference-settings-row">
            <div>
              <span>Personal Access Token</span>
              <p>凭据仅加密存储在服务端本地配置文件（0600），不会暴露给渲染进程。</p>
            </div>
            <div className="reference-settings-value">
              <input
                type="password"
                aria-label="GitHub Personal Access Token"
                value={token}
                disabled={saving}
                placeholder="ghp_... / github_pat_..."
                autoComplete="off"
                onChange={event => setToken(event.target.value)}
              />
            </div>
          </div>
          <div className="github-token-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={saving}
              onClick={() => void importGh()}
            >
              从 gh CLI 导入
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={saving || !token.trim()}
            >
              {saving ? '正在验证…' : '验证并保存'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
