import { useCallback, useEffect, useState } from 'react';
import type { RemoteDeviceSummary, WorktreeDeviceConfig } from '../desktop/contracts.js';

export function WorktreeSettingsPanel() {
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('local');
  const [config, setConfig] = useState<WorktreeDeviceConfig | null>(null);
  const [rootDraft, setRootDraft] = useState('');
  const [prefixDraft, setPrefixDraft] = useState('echora/');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add remote device form
  const [addingRemote, setAddingRemote] = useState(false);
  const [remoteName, setRemoteName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [remoteToken, setRemoteToken] = useState('');
  const [remotePlatform, setRemotePlatform] = useState('linux');
  const [remoteRepoRoot, setRemoteRepoRoot] = useState('');

  const loadDevices = useCallback(async () => {
    if (!window.echora?.listDevices) return;
    try {
      const list = await window.echora.listDevices();
      setDevices(list);
      if (!list.some(d => d.id === selectedDeviceId)) {
        setSelectedDeviceId('local');
      }
    } catch (cause) {
      setError(String(cause));
    }
  }, [selectedDeviceId]);

  const loadConfig = useCallback(async (deviceId: string) => {
    if (!window.echora) return;
    setLoading(true);
    setError(null);
    try {
      const result = await window.echora.request<WorktreeDeviceConfig>(
        'GET',
        '/worktrees/config',
        undefined,
        deviceId === 'local' ? undefined : deviceId,
      );
      setConfig(result);
      setRootDraft(result.configuredRoot ?? '');
      setPrefixDraft(result.branchPrefix || 'echora/');
    } catch (cause) {
      setConfig(null);
      setError(String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  useEffect(() => {
    void loadConfig(selectedDeviceId);
  }, [selectedDeviceId, loadConfig]);

  async function saveConfig(resetRoot = false) {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await window.echora.request<WorktreeDeviceConfig>(
        'PATCH',
        '/worktrees/config',
        {
          defaultRoot: resetRoot ? null : (rootDraft.trim() || null),
          branchPrefix: prefixDraft.trim() || 'echora/',
        },
        selectedDeviceId === 'local' ? undefined : selectedDeviceId,
      );
      setConfig(updated);
      setRootDraft(updated.configuredRoot ?? '');
      setPrefixDraft(updated.branchPrefix);
      setNotice('已保存该设备的 Worktree 默认配置。');
      await loadDevices();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  async function chooseLocalRoot() {
    const picked = await window.echora.chooseDirectory();
    if (picked) setRootDraft(picked);
  }

  async function registerRemoteDevice() {
    if (!remoteName.trim() || !remoteUrl.trim() || remoteToken.trim().length < 32) {
      setError('请填写设备名称、有效服务地址（http/https）及至少 32 位访问 Token。');
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const repoRoots: Record<string, string> = {};
      if (remoteRepoRoot.trim()) repoRoots.default = remoteRepoRoot.trim();
      const created = await window.echora.registerDevice({
        name: remoteName.trim(),
        url: remoteUrl.trim(),
        token: remoteToken.trim(),
        platform: remotePlatform,
        permission: 'allow',
        repoRoots,
      });
      setAddingRemote(false);
      setRemoteName('');
      setRemoteUrl('');
      setRemoteToken('');
      setRemoteRepoRoot('');
      await loadDevices();
      setSelectedDeviceId(created.id);
      setNotice(`已添加远端设备「${created.name}」（${created.connected ? '在线' : '待连接'}）。`);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  async function handleRemoveDevice(deviceId: string) {
    setSaving(true);
    setError(null);
    try {
      await window.echora.removeDevice(deviceId);
      if (selectedDeviceId === deviceId) setSelectedDeviceId('local');
      await loadDevices();
      setNotice('已移除远端设备配置。');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="reference-settings-section" aria-label="Worktree 与多设备配置">
      <h2>Worktree 默认目录与多设备</h2>
      <div className="reference-settings-card">
        <div className="reference-settings-row">
          <div className="reference-settings-row-info">
            <span>配置目标设备</span>
            <p>按设备独立保存默认 Worktree 根目录与分支前缀。</p>
          </div>
          <div className="reference-settings-value">
            <select
              aria-label="选择 Worktree 配置设备"
              value={selectedDeviceId}
              onChange={(event) => setSelectedDeviceId(event.target.value)}
            >
              {devices.map(device => (
                <option key={device.id} value={device.id}>
                  {device.mode === 'local' ? `此计算机 (${device.name})` : `${device.name} (${device.platform}${device.connected ? '' : ' · 离线'})`}
                </option>
              ))}
              {devices.length === 0 && <option value="local">此计算机 (local)</option>}
            </select>
          </div>
        </div>

        <div className="reference-settings-row">
          <div className="reference-settings-row-info">
            <span>默认 Worktree 根目录</span>
            <p>
              当前生效路径：<code>{config?.defaultRoot ?? (loading ? '读取中…' : '默认数据目录/worktrees')}</code>
            </p>
          </div>
          <div className="reference-settings-value worktree-settings-inline">
            <input
              type="text"
              aria-label="默认 Worktree 根目录"
              placeholder={config?.defaultRoot ?? '/path/to/worktrees'}
              value={rootDraft}
              disabled={loading || saving}
              onChange={(event) => setRootDraft(event.target.value)}
            />
            {selectedDeviceId === 'local' && (
              <button
                type="button"
                className="reference-setting-pill"
                disabled={loading || saving}
                onClick={() => void chooseLocalRoot()}
              >
                浏览…
              </button>
            )}
          </div>
        </div>

        <div className="reference-settings-row">
          <div className="reference-settings-row-info">
            <span>默认分支前缀</span>
            <p>新建 Worktree 未指定分支名时自动生成的前缀（例如 <code>echora/</code>）。</p>
          </div>
          <div className="reference-settings-value worktree-settings-inline">
            <input
              type="text"
              aria-label="默认分支前缀"
              value={prefixDraft}
              disabled={loading || saving}
              onChange={(event) => setPrefixDraft(event.target.value)}
            />
            <button
              type="button"
              className="reference-setting-pill"
              disabled={loading || saving}
              onClick={() => void saveConfig(false)}
            >
              {saving ? '保存中…' : '保存'}
            </button>
            {config?.configuredRoot && (
              <button
                type="button"
                className="reference-setting-pill"
                disabled={loading || saving}
                onClick={() => void saveConfig(true)}
              >
                恢复默认
              </button>
            )}
          </div>
        </div>

        <div className="reference-settings-row">
          <div className="reference-settings-row-info">
            <span>远端执行设备</span>
            <p>登记远端 Echora Server（如 Linux/Windows 构建机）以独立管理其 Worktree 并支持跨设备同步验证。</p>
          </div>
          <div className="reference-settings-value">
            <button
              type="button"
              className="reference-setting-pill"
              onClick={() => setAddingRemote(value => !value)}
            >
              {addingRemote ? '取消' : '添加远端设备'}
            </button>
          </div>
        </div>

        {addingRemote && (
          <div className="worktree-remote-form">
            <div className="worktree-remote-grid">
              <label>
                <span>设备名称</span>
                <input
                  type="text"
                  placeholder="例如 Linux Build Server"
                  value={remoteName}
                  onChange={e => setRemoteName(e.target.value)}
                />
              </label>
              <label>
                <span>平台</span>
                <select value={remotePlatform} onChange={e => setRemotePlatform(e.target.value)}>
                  <option value="linux">Linux</option>
                  <option value="darwin">macOS (darwin)</option>
                  <option value="win32">Windows (win32)</option>
                </select>
              </label>
              <label>
                <span>Server 地址</span>
                <input
                  type="text"
                  placeholder="http://100.x.y.z:4317"
                  value={remoteUrl}
                  onChange={e => setRemoteUrl(e.target.value)}
                />
              </label>
              <label>
                <span>Bearer Token（至少 32 字符）</span>
                <input
                  type="password"
                  placeholder="远端 server.json 中的 token"
                  value={remoteToken}
                  onChange={e => setRemoteToken(e.target.value)}
                />
              </label>
              <label className="worktree-remote-full">
                <span>远端仓库默认路径（可选）</span>
                <input
                  type="text"
                  placeholder="/home/dev/repos/project"
                  value={remoteRepoRoot}
                  onChange={e => setRemoteRepoRoot(e.target.value)}
                />
              </label>
            </div>
            <div className="worktree-remote-actions">
              <button
                type="button"
                className="reference-setting-pill"
                disabled={saving}
                onClick={() => void registerRemoteDevice()}
              >
                {saving ? '连接中…' : '保存并探测'}
              </button>
            </div>
          </div>
        )}

        {devices.filter(d => d.mode === 'device').length > 0 && (
          <div className="worktree-remote-list">
            {devices.filter(d => d.mode === 'device').map(device => (
              <div className="worktree-remote-item" key={device.id}>
                <div>
                  <strong>{device.name}</strong>
                  <span className={`worktree-device-dot ${device.connected ? 'is-online' : 'is-offline'}`}>
                    {device.connected ? '在线' : '离线'}
                  </span>
                  <div className="worktree-remote-meta">
                    {device.platform} · {device.url}
                    {device.defaultWorktreeRoot ? ` · Worktree 根目录：${device.defaultWorktreeRoot}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  className="reference-setting-pill"
                  disabled={saving}
                  onClick={() => void handleRemoveDevice(device.id)}
                >
                  移除
                </button>
              </div>
            ))}
          </div>
        )}

        {error && <div className="reference-page-error" role="alert" style={{ padding: '8px 16px' }}>{error}</div>}
        {notice && <div className="worktree-settings-notice" role="status">{notice}</div>}
      </div>
    </section>
  );
}
