import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountProfileSummary,
  AccountSnapshot,
  DeviceAccountSnapshotResult,
  ProviderCatalogEntry,
} from '../desktop/contracts.js';
import { Icon } from './Icon';
import { useRefreshModelCatalog } from './composer-model';
import './settings-accounts-usage.css';

interface ProfileRow extends AccountProfileSummary {
  targetDeviceId: string;
  targetDeviceMode: 'local' | 'device';
}

function authMethodLabel(profile: AccountProfileSummary): string {
  if (profile.authType === 'oauth') return profile.isSubscription ? '订阅 OAuth' : 'OAuth';
  if (profile.authType === 'api_key') return 'API Key';
  return '环境变量';
}

function statusLabel(status: AccountProfileSummary['status']): string {
  if (status === 'connected') return '已连接';
  if (status === 'expired') return '已过期';
  if (status === 'environment') return '环境变量生效';
  return '已退出';
}

function formatExpiry(expiresAt: number | null): string | null {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ProviderAccountsPanel({
  localDeviceName,
}: {
  localDeviceName: string;
}) {
  const refreshModelCatalog = useRefreshModelCatalog();
  const [deviceSnapshots, setDeviceSnapshots] = useState<DeviceAccountSnapshotResult[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add configuration state
  const [addOpen, setAddOpen] = useState(false);
  const [addDeviceId, setAddDeviceId] = useState('local');
  const [providerFilter, setProviderFilter] = useState('');
  const [selectedProviderId, setSelectedProviderId] = useState('openai-codex');
  const [addMethod, setAddMethod] = useState<'oauth' | 'api_key'>('oauth');
  const [profileName, setProfileName] = useState('');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [envKeyDraft, setEnvKeyDraft] = useState('');
  const [envValueDraft, setEnvValueDraft] = useState('');
  const [showExtraEnv, setShowExtraEnv] = useState(false);
  const [setAsDefault, setSetAsDefault] = useState(false);

  // Inline API key edit state
  const [editingProfile, setEditingProfile] = useState<{
    profileId: string;
    providerId: string;
    deviceId: string;
    name: string;
  } | null>(null);
  const [editKeyDraft, setEditKeyDraft] = useState('');

  // Pending OAuth prompt input
  const [promptInput, setPromptInput] = useState('');
  const openedAuthUrlRef = useRef<string | null>(null);

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      let next: DeviceAccountSnapshotResult[];
      if (window.echora?.listAllAccounts) {
        next = await window.echora.listAllAccounts();
      } else {
        const local = await window.echora.request<AccountSnapshot>('GET', '/account');
        next = [{
          deviceId: local.device?.id ?? 'local',
          deviceName: local.device?.name ?? localDeviceName,
          platform: local.device?.platform ?? '',
          mode: 'local',
          connected: true,
          error: null,
          snapshot: local,
        }];
      }
      setDeviceSnapshots(next);
      setError(null);
    } catch (cause) {
      setError(String(cause));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [localDeviceName]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const pendingDevice = useMemo(
    () => deviceSnapshots.find(d => d.snapshot?.login.phase === 'pending') ?? null,
    [deviceSnapshots],
  );

  // Poll while OAuth login is pending on any device
  useEffect(() => {
    if (!pendingDevice || !pendingDevice.snapshot || pendingDevice.snapshot.login.phase !== 'pending') return;
    const challenge = pendingDevice.snapshot.login.challenge;
    if (challenge?.kind === 'url' && openedAuthUrlRef.current !== challenge.url) {
      openedAuthUrlRef.current = challenge.url;
      void window.echora.openExternal(challenge.url).catch(() => undefined);
    }
    const timer = setInterval(() => {
      void loadAll(true).then(() => {
        refreshModelCatalog();
      });
    }, 900);
    return () => clearInterval(timer);
  }, [pendingDevice, loadAll, refreshModelCatalog]);

  const activeAddDevice = useMemo(() => {
    return deviceSnapshots.find(d => d.deviceId === addDeviceId && d.connected)
      ?? deviceSnapshots.find(d => d.mode === 'local')
      ?? deviceSnapshots[0]
      ?? null;
  }, [deviceSnapshots, addDeviceId]);

  const availableProviders: ProviderCatalogEntry[] = useMemo(() => {
    const list = activeAddDevice?.snapshot?.providers ?? [];
    const q = providerFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(p =>
      p.name.toLowerCase().includes(q)
      || p.id.toLowerCase().includes(q)
      || (p.oauthLabel?.toLowerCase().includes(q) ?? false),
    );
  }, [activeAddDevice, providerFilter]);

  const selectedProvider = useMemo(() => {
    const all = activeAddDevice?.snapshot?.providers ?? [];
    return all.find(p => p.id === selectedProviderId) ?? availableProviders[0] ?? null;
  }, [activeAddDevice, selectedProviderId, availableProviders]);

  useEffect(() => {
    if (!selectedProvider) return;
    if (addMethod === 'oauth' && !selectedProvider.supportsOAuth && selectedProvider.supportsApiKey) {
      setAddMethod('api_key');
    } else if (addMethod === 'api_key' && !selectedProvider.supportsApiKey && selectedProvider.supportsOAuth) {
      setAddMethod('oauth');
    }
  }, [selectedProvider, addMethod]);

  const visibleDevices = useMemo(
    () => selectedDeviceId === 'all'
      ? deviceSnapshots
      : deviceSnapshots.filter(d => d.deviceId === selectedDeviceId),
    [deviceSnapshots, selectedDeviceId],
  );

  const visibleProfiles: ProfileRow[] = useMemo(() => {
    const rows: ProfileRow[] = [];
    for (const dev of visibleDevices) {
      if (!dev.snapshot) continue;
      for (const profile of dev.snapshot.profiles ?? []) {
        rows.push({
          ...profile,
          targetDeviceId: dev.deviceId,
          targetDeviceMode: dev.mode,
        });
      }
    }
    return rows;
  }, [visibleDevices]);

  const localSnapshot = useMemo(
    () => deviceSnapshots.find(d => d.mode === 'local')?.snapshot ?? null,
    [deviceSnapshots],
  );

  async function runDeviceAction(
    deviceId: string,
    method: 'POST',
    path: string,
    body: unknown,
    successMessage?: string,
  ): Promise<AccountSnapshot | null> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await window.echora.request<AccountSnapshot>(
        method,
        path,
        body,
        deviceId === 'local' ? undefined : deviceId,
      );
      await loadAll(true);
      refreshModelCatalog();
      if (successMessage) setNotice(successMessage);
      return updated;
    } catch (cause) {
      setError(String(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function handleStartOAuth(
    deviceId: string,
    providerId: string,
    options?: { profileId?: string; profileName?: string; setAsDefault?: boolean },
  ) {
    openedAuthUrlRef.current = null;
    setPromptInput('');
    const result = await runDeviceAction(
      deviceId,
      'POST',
      '/account/login',
      {
        providerId,
        ...(options?.profileId ? { profileId: options.profileId } : {}),
        ...(options?.profileName?.trim() ? { profileName: options.profileName.trim() } : {}),
        ...(options?.setAsDefault ? { setAsDefault: true } : {}),
      },
      '已启动 OAuth 订阅授权流程，请在浏览器或下方提示中完成登录。',
    );
    if (result?.login.phase === 'pending' && result.login.challenge?.kind === 'url') {
      openedAuthUrlRef.current = result.login.challenge.url;
      void window.echora.openExternal(result.login.challenge.url).catch(() => undefined);
    }
  }

  async function handleSaveApiKey() {
    if (!selectedProvider) return;
    const key = apiKeyDraft.trim();
    const envObj: Record<string, string> = {};
    if (envKeyDraft.trim() && envValueDraft.trim()) {
      envObj[envKeyDraft.trim()] = envValueDraft.trim();
    }
    if (!key && Object.keys(envObj).length === 0) {
      setError('请填写 API Key 或环境变量配置');
      return;
    }
    const result = await runDeviceAction(
      addDeviceId,
      'POST',
      '/account/api-key',
      {
        providerId: selectedProvider.id,
        ...(profileName.trim() ? { name: profileName.trim() } : {}),
        ...(key ? { apiKey: key } : {}),
        ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
        activate: true,
        setAsDefault,
      },
      `已保存并启用 ${selectedProvider.name} 配置`,
    );
    if (result) {
      setApiKeyDraft('');
      setProfileName('');
      setEnvKeyDraft('');
      setEnvValueDraft('');
      setSetAsDefault(false);
      setAddOpen(false);
    }
  }

  async function handleUpdateExistingApiKey() {
    if (!editingProfile || !editKeyDraft.trim()) return;
    const result = await runDeviceAction(
      editingProfile.deviceId,
      'POST',
      '/account/api-key',
      {
        providerId: editingProfile.providerId,
        profileId: editingProfile.profileId.startsWith('stored:') ? undefined : editingProfile.profileId,
        name: editingProfile.name,
        apiKey: editKeyDraft.trim(),
        activate: true,
      },
      `已更新「${editingProfile.name}」的 API Key`,
    );
    if (result) {
      setEditingProfile(null);
      setEditKeyDraft('');
    }
  }

  async function handleRespondPrompt(deviceId: string, loginId: string, promptId: string, value: string) {
    if (!value.trim()) return;
    await runDeviceAction(deviceId, 'POST', '/account/login/respond', {
      id: loginId,
      promptId,
      value: value.trim(),
    });
    setPromptInput('');
  }

  async function handleCancelLogin(deviceId: string, loginId: string) {
    openedAuthUrlRef.current = null;
    await runDeviceAction(deviceId, 'POST', '/account/login/cancel', { id: loginId }, '已取消 OAuth 登录流程');
  }

  async function handleActivate(row: ProfileRow, makeDefault = false) {
    await runDeviceAction(
      row.targetDeviceId,
      'POST',
      '/account/profiles/activate',
      { profileId: row.id, setAsDefault: makeDefault },
      makeDefault ? `已切换为「${row.name}」并设为默认 Provider` : `已切换 ${row.providerName} 当前配置为「${row.name}」`,
    );
  }

  async function handleSetDefault(row: ProfileRow) {
    await runDeviceAction(
      row.targetDeviceId,
      'POST',
      '/account/default',
      { providerId: row.providerId },
      `已将默认 Provider 设为 ${row.providerName}`,
    );
  }

  async function handleLogout(row: ProfileRow) {
    await runDeviceAction(
      row.targetDeviceId,
      'POST',
      '/account/logout',
      { providerId: row.providerId, profileId: row.id },
      `已退出 ${row.providerName}（${row.name}）登录状态`,
    );
  }

  async function handleRemove(row: ProfileRow) {
    await runDeviceAction(
      row.targetDeviceId,
      'POST',
      '/account/profiles/remove',
      { profileId: row.id },
      `已移除配置「${row.name}」`,
    );
  }

  const failedLoginDevice = deviceSnapshots.find(d => d.snapshot?.login.phase === 'failed');

  return (
    <div className="accounts-panel" aria-label="订阅与 API 管理">
      {error && (
        <div className="reference-state-card reference-page-error" role="alert">
          {error}
        </div>
      )}
      {failedLoginDevice?.snapshot?.login.phase === 'failed' && (
        <div className="reference-state-card reference-page-error" role="alert">
          OAuth 登录失败（{failedLoginDevice.snapshot.loginTarget?.providerName ?? 'Provider'}）：
          {failedLoginDevice.snapshot.login.error}
        </div>
      )}
      {notice && (
        <div className="github-account-status" role="status">
          <Icon name="check" size={14} />
          <span>{notice}</span>
        </div>
      )}

      {/* Pending OAuth Flow Banner */}
      {pendingDevice?.snapshot?.login.phase === 'pending' && (() => {
        const login = pendingDevice.snapshot.login;
        const target = pendingDevice.snapshot.loginTarget;
        return (
          <div className="accounts-banner" role="region" aria-label="OAuth 授权进行中">
            <div className="accounts-banner-head">
              <div className="accounts-banner-title">
                <span>
                  正在通过订阅 OAuth 登录 {target?.providerName ?? 'Provider'}
                  {target?.profileName ? ` · ${target.profileName}` : ''}
                </span>
                <span className="account-chip">{pendingDevice.deviceName}</span>
              </div>
              <button
                type="button"
                className="reference-setting-pill"
                disabled={busy}
                onClick={() => void handleCancelLogin(pendingDevice.deviceId, login.id)}
              >
                取消登录
              </button>
            </div>

            {login.progress && <p className="accounts-banner-progress">{login.progress}</p>}

            {login.challenge?.kind === 'url' && (
              <div className="accounts-challenge-box">
                <button
                  type="button"
                  className="reference-setting-pill"
                  onClick={() => void window.echora.openExternal(login.challenge!.url)}
                >
                  在浏览器中打开授权页
                </button>
                <button
                  type="button"
                  className="reference-setting-pill"
                  onClick={() => void navigator.clipboard.writeText(login.challenge!.url)}
                >
                  复制授权链接
                </button>
                {login.challenge.instructions && (
                  <span className="accounts-profile-name">{login.challenge.instructions}</span>
                )}
              </div>
            )}

            {login.challenge?.kind === 'device_code' && (
              <div className="accounts-challenge-box">
                <span>设备验证码：</span>
                <span className="accounts-device-code">{login.challenge.code}</span>
                <button
                  type="button"
                  className="reference-setting-pill"
                  onClick={() => void navigator.clipboard.writeText(login.challenge!.kind === 'device_code' ? login.challenge!.code : '')}
                >
                  复制验证码
                </button>
                <button
                  type="button"
                  className="reference-setting-pill"
                  onClick={() => void window.echora.openExternal(login.challenge!.url)}
                >
                  打开验证页
                </button>
              </div>
            )}

            {login.prompt && (
              <div className="accounts-prompt-form">
                <label htmlFor="oauth-prompt-input">{login.prompt.message}</label>
                {login.prompt.kind === 'select' && login.prompt.options ? (
                  <div className="accounts-select-options">
                    {login.prompt.options.map(option => (
                      <button
                        key={option.id}
                        type="button"
                        className="reference-setting-pill"
                        disabled={busy}
                        title={option.description}
                        onClick={() => void handleRespondPrompt(pendingDevice.deviceId, login.id, login.prompt!.id, option.id)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                ) : (
                  <form
                    className="accounts-prompt-row"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleRespondPrompt(pendingDevice.deviceId, login.id, login.prompt!.id, promptInput);
                    }}
                  >
                    <input
                      id="oauth-prompt-input"
                      className="accounts-input"
                      type={login.prompt.kind === 'secret' ? 'password' : 'text'}
                      placeholder={login.prompt.placeholder || '粘贴授权码或回调 URL'}
                      value={promptInput}
                      disabled={busy}
                      onChange={event => setPromptInput(event.target.value)}
                    />
                    <button
                      type="submit"
                      className="reference-setting-pill"
                      disabled={busy || !promptInput.trim()}
                    >
                      提交
                    </button>
                  </form>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* Active Configuration & Device Scope */}
      <section className="reference-settings-section">
        <h2>订阅与 API 凭据</h2>
        <div className="accounts-toolbar">
          <div className="accounts-toolbar-group">
            {deviceSnapshots.length > 1 && (
              <div className="reference-select-wrap">
                <select
                  className="settings-inline-select"
                  aria-label="筛选凭据所属设备"
                  value={selectedDeviceId}
                  onChange={event => setSelectedDeviceId(event.target.value)}
                >
                  <option value="all">全部设备（{deviceSnapshots.length}）</option>
                  {deviceSnapshots.map(dev => (
                    <option key={dev.deviceId} value={dev.deviceId}>
                      {dev.mode === 'local' ? `此计算机 (${dev.deviceName})` : `${dev.deviceName}${dev.connected ? '' : ' · 离线'}`}
                    </option>
                  ))}
                </select>
                <Icon name="chevron-down" size={12} className="reference-select-chevron" />
              </div>
            )}
            <span className="account-chip">
              当前默认：{localSnapshot?.defaultProvider
                ? `${localSnapshot.defaultProvider}${localSnapshot.defaultModel ? ` / ${localSnapshot.defaultModel}` : ''}`
                : '跟随已配置 Provider'}
            </span>
          </div>
          <div className="accounts-toolbar-group">
            <button
              type="button"
              className="reference-setting-pill"
              disabled={loading || busy}
              onClick={() => void loadAll()}
            >
              刷新
            </button>
            <button
              type="button"
              className="reference-setting-pill"
              disabled={busy}
              onClick={() => {
                setAddOpen(open => !open);
                if (selectedDeviceId !== 'all') setAddDeviceId(selectedDeviceId);
              }}
            >
              {addOpen ? '收起添加' : '添加订阅 / API Key'}
            </button>
          </div>
        </div>

        {/* Add Provider / Credential Form */}
        {addOpen && (
          <div className="reference-settings-card accounts-add-card" aria-label="添加模型 Provider 配置">
            <div className="accounts-form-grid">
              {deviceSnapshots.filter(d => d.connected).length > 1 && (
                <label className="accounts-form-field">
                  <span>所属执行设备</span>
                  <div className="reference-select-wrap">
                    <select
                      className="settings-inline-select"
                      aria-label="配置所属设备"
                      value={addDeviceId}
                      onChange={event => setAddDeviceId(event.target.value)}
                    >
                      {deviceSnapshots.filter(d => d.connected).map(dev => (
                        <option key={dev.deviceId} value={dev.deviceId}>
                          {dev.mode === 'local' ? `此计算机 (${dev.deviceName})` : `${dev.deviceName} (${dev.platform})`}
                        </option>
                      ))}
                    </select>
                    <Icon name="chevron-down" size={12} className="reference-select-chevron" />
                  </div>
                </label>
              )}

              <label className="accounts-form-field">
                <span>筛选 Provider</span>
                <input
                  type="text"
                  className="accounts-input"
                  placeholder="搜索 OpenAI、Anthropic、DeepSeek、Google…"
                  value={providerFilter}
                  onChange={event => setProviderFilter(event.target.value)}
                />
              </label>

              <label className="accounts-form-field">
                <span>选择模型 Provider</span>
                <div className="reference-select-wrap">
                  <select
                    className="settings-inline-select"
                    aria-label="选择模型 Provider"
                    value={selectedProvider?.id ?? ''}
                    onChange={event => setSelectedProviderId(event.target.value)}
                  >
                    {availableProviders.map(provider => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name} ({provider.id})
                        {provider.supportsOAuth ? ' · 支持订阅 OAuth' : ''}
                      </option>
                    ))}
                  </select>
                  <Icon name="chevron-down" size={12} className="reference-select-chevron" />
                </div>
              </label>

              <div className="accounts-form-field">
                <span>登录方式</span>
                <div className="settings-segmented" role="radiogroup" aria-label="选择认证方式">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={addMethod === 'oauth'}
                    className={addMethod === 'oauth' ? 'selected' : ''}
                    disabled={!selectedProvider?.supportsOAuth}
                    title={selectedProvider?.supportsOAuth ? (selectedProvider.oauthLabel ?? 'OAuth 订阅登录') : '该 Provider 暂不支持 OAuth'}
                    onClick={() => setAddMethod('oauth')}
                  >
                    {selectedProvider?.oauthIsSubscription ? '订阅 OAuth' : 'OAuth'}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={addMethod === 'api_key'}
                    className={addMethod === 'api_key' ? 'selected' : ''}
                    disabled={!selectedProvider?.supportsApiKey}
                    title={selectedProvider?.supportsApiKey ? (selectedProvider.apiKeyLabel ?? 'API Key') : '该 Provider 仅支持 OAuth 登录'}
                    onClick={() => setAddMethod('api_key')}
                  >
                    API Key
                  </button>
                </div>
              </div>

              <label className="accounts-form-field">
                <span>账号 / 配置名称（可选）</span>
                <input
                  type="text"
                  className="accounts-input"
                  aria-label="账号或配置名称"
                  placeholder={addMethod === 'oauth' ? '例如：个人 Plus / 团队 Pro' : '例如：生产 Key / 个人 Key'}
                  value={profileName}
                  disabled={busy}
                  onChange={event => setProfileName(event.target.value)}
                />
              </label>

              {addMethod === 'api_key' && (
                <label className="accounts-form-field full-width">
                  <span>{selectedProvider?.apiKeyLabel ?? 'API Key'}</span>
                  <input
                    type="password"
                    className="accounts-input"
                    aria-label="Provider API Key"
                    placeholder="sk-…（仅以 0600 权限保存在目标设备服务端）"
                    autoComplete="off"
                    value={apiKeyDraft}
                    disabled={busy}
                    onChange={event => setApiKeyDraft(event.target.value)}
                  />
                </label>
              )}

              {addMethod === 'api_key' && (
                <div className="accounts-form-field full-width">
                  <label className="accounts-checkbox">
                    <input
                      type="checkbox"
                      checked={showExtraEnv}
                      onChange={event => setShowExtraEnv(event.target.checked)}
                    />
                    <span>附带 Provider 环境变量（如 AWS / Vertex / Cloudflare / Azure 区域与网关配置）</span>
                  </label>
                </div>
              )}

              {addMethod === 'api_key' && showExtraEnv && (
                <>
                  <label className="accounts-form-field">
                    <span>环境变量名</span>
                    <input
                      type="text"
                      className="accounts-input"
                      placeholder="例如 AWS_REGION / AZURE_OPENAI_ENDPOINT"
                      value={envKeyDraft}
                      disabled={busy}
                      onChange={event => setEnvKeyDraft(event.target.value)}
                    />
                  </label>
                  <label className="accounts-form-field">
                    <span>环境变量值</span>
                    <input
                      type="text"
                      className="accounts-input"
                      placeholder="对应值"
                      value={envValueDraft}
                      disabled={busy}
                      onChange={event => setEnvValueDraft(event.target.value)}
                    />
                  </label>
                </>
              )}
            </div>

            <div className="accounts-form-footer">
              <label className="accounts-checkbox">
                <input
                  type="checkbox"
                  checked={setAsDefault}
                  onChange={event => setSetAsDefault(event.target.checked)}
                />
                <span>保存后设为默认 Provider</span>
              </label>
              <div className="accounts-toolbar-group">
                <button
                  type="button"
                  className="reference-setting-pill"
                  disabled={busy}
                  onClick={() => setAddOpen(false)}
                >
                  取消
                </button>
                {addMethod === 'oauth' ? (
                  <button
                    type="button"
                    className="reference-setting-pill"
                    disabled={busy || !selectedProvider?.supportsOAuth}
                    onClick={() => {
                      if (!selectedProvider) return;
                      void handleStartOAuth(addDeviceId, selectedProvider.id, {
                        profileName,
                        setAsDefault,
                      });
                    }}
                  >
                    {selectedProvider?.oauthLabel ? `开始：${selectedProvider.oauthLabel}` : '开始 OAuth 订阅登录'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="reference-setting-pill"
                    disabled={busy || !selectedProvider?.supportsApiKey || (!apiKeyDraft.trim() && !(envKeyDraft.trim() && envValueDraft.trim()))}
                    onClick={() => void handleSaveApiKey()}
                  >
                    {busy ? '保存中…' : '保存并启用'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Unified Configured Profiles List */}
        <div className="reference-settings-card">
          {loading && deviceSnapshots.length === 0 ? (
            <div className="reference-settings-row">
              <div><span>正在读取模型 Provider 凭据…</span></div>
            </div>
          ) : visibleProfiles.length === 0 ? (
            <div className="reference-settings-row">
              <div className="reference-settings-row-info">
                <span>尚未配置任何模型 Provider</span>
                <p>点击上方“添加订阅 / API Key”绑定 ChatGPT、Claude Pro/Max、GitHub Copilot 等订阅或任意模型 API Key。</p>
              </div>
              <div className="reference-settings-value">
                <button
                  type="button"
                  className="reference-setting-pill"
                  onClick={() => setAddOpen(true)}
                >
                  立即添加
                </button>
              </div>
            </div>
          ) : (
            <div className="accounts-profile-list" role="list" aria-label="已配置账号与 API 凭据">
              {visibleProfiles.map(row => {
                const expiry = formatExpiry(row.expiresAt);
                const isEditingThis = editingProfile?.profileId === row.id
                  && editingProfile.deviceId === row.targetDeviceId;
                return (
                  <div className="accounts-profile-row" role="listitem" key={`${row.targetDeviceId}:${row.id}`}>
                    <div className="accounts-profile-main">
                      <div className="accounts-profile-info">
                        <div className="accounts-profile-title-line">
                          <span className="accounts-profile-provider">{row.providerName}</span>
                          <span className="accounts-profile-name">{row.name}</span>
                          <span className="account-chip">{authMethodLabel(row)}</span>
                          <span className={`account-chip status-${row.status}`}>{statusLabel(row.status)}</span>
                          {row.activeForProvider && (
                            <span className="account-chip chip-active">当前选用</span>
                          )}
                          {row.isDefaultProvider && (
                            <span className="account-chip chip-default">默认 Provider</span>
                          )}
                        </div>
                        <div className="accounts-profile-meta">
                          <span>所属设备：{row.targetDeviceMode === 'local' ? `此计算机 (${row.deviceName})` : row.deviceName}</span>
                          {row.accountHint && <span>账号/凭据：{row.accountHint}</span>}
                          {expiry && <span>到期时间：{expiry}</span>}
                        </div>
                      </div>

                      <div className="accounts-profile-actions">
                        {!row.activeForProvider && row.status !== 'signed_out' && (
                          <button
                            type="button"
                            className="reference-setting-pill"
                            disabled={busy}
                            onClick={() => void handleActivate(row, false)}
                          >
                            切换启用
                          </button>
                        )}
                        {!row.isDefaultProvider && row.status !== 'signed_out' && (
                          <button
                            type="button"
                            className="reference-setting-pill"
                            disabled={busy}
                            onClick={() => void (row.activeForProvider ? handleSetDefault(row) : handleActivate(row, true))}
                          >
                            设为默认
                          </button>
                        )}
                        {row.authType === 'oauth' && (
                          <button
                            type="button"
                            className="reference-setting-pill"
                            disabled={busy}
                            onClick={() => void handleStartOAuth(row.targetDeviceId, row.providerId, {
                              profileId: row.id,
                              profileName: row.name,
                            })}
                          >
                            重新登录
                          </button>
                        )}
                        {row.authType === 'api_key' && (
                          <button
                            type="button"
                            className="reference-setting-pill"
                            disabled={busy}
                            onClick={() => {
                              setEditingProfile({
                                profileId: row.id,
                                providerId: row.providerId,
                                deviceId: row.targetDeviceId,
                                name: row.name,
                              });
                              setEditKeyDraft('');
                            }}
                          >
                            更新 Key
                          </button>
                        )}
                        {row.removable && row.status !== 'signed_out' && (
                          <button
                            type="button"
                            className="reference-setting-pill"
                            disabled={busy}
                            onClick={() => void handleLogout(row)}
                          >
                            退出
                          </button>
                        )}
                        {row.removable && (
                          <button
                            type="button"
                            className="reference-setting-pill accounts-danger-pill"
                            disabled={busy}
                            onClick={() => void handleRemove(row)}
                          >
                            移除
                          </button>
                        )}
                      </div>
                    </div>

                    {isEditingThis && (
                      <form
                        className="accounts-inline-edit"
                        onSubmit={event => {
                          event.preventDefault();
                          void handleUpdateExistingApiKey();
                        }}
                      >
                        <input
                          type="password"
                          className="accounts-input"
                          aria-label={`更新 ${row.name} 的 API Key`}
                          placeholder="输入新的 API Key…"
                          autoComplete="off"
                          value={editKeyDraft}
                          disabled={busy}
                          onChange={event => setEditKeyDraft(event.target.value)}
                        />
                        <button
                          type="submit"
                          className="reference-setting-pill"
                          disabled={busy || !editKeyDraft.trim()}
                        >
                          保存新 Key
                        </button>
                        <button
                          type="button"
                          className="reference-setting-pill"
                          disabled={busy}
                          onClick={() => {
                            setEditingProfile(null);
                            setEditKeyDraft('');
                          }}
                        >
                          取消
                        </button>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Offline remote devices notice */}
        {visibleDevices.some(d => !d.connected) && (
          <div className="usage-offline-note" role="status">
            部分远端设备暂未连接，无法同步其凭据状态：
            {visibleDevices.filter(d => !d.connected).map(d => `${d.deviceName}（${d.error ?? '离线'}）`).join('、')}
          </div>
        )}
      </section>
    </div>
  );
}
