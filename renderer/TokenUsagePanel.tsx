import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { UsageAgentRole, UsageReport, UsageReportQuery } from '../desktop/contracts.js';
import { HARNESS_ORDER, harnessDisplayName } from './harness-ui-model';
import {
  buildUsageReportQuery,
  projectHarnessUsageRows,
  type UsageBreakdownTab,
  type UsageHarnessFilter,
  type UsageTimeRangePreset,
} from './usage-model';
import { Icon } from './Icon';
import './settings-accounts-usage.css';

type TimeRangePreset = UsageTimeRangePreset;
type BreakdownTab = UsageBreakdownTab;

const ROLE_LABELS: Record<UsageAgentRole, string> = {
  orchestrator: '主会话 (Orchestrator)',
  worker: '并行 Worker',
  side_chat: '侧边讨论 (Side Chat)',
  scheduled: '定时任务',
};

function formatTokens(value: number): string {
  return Math.round(value).toLocaleString('zh-CN');
}

function formatCost(cost: number): string {
  if (cost <= 0) return '$0.00';
  if (cost < 0.01) return `$${cost.toFixed(5)}`;
  if (cost < 1) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function toLocalDateInput(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function rangeBounds(preset: TimeRangePreset, customFrom: string, customTo: string): { from?: string; to?: string } {
  const now = new Date();
  if (preset === 'all') return {};
  if (preset === 'today') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    return { from: start.toISOString(), to: now.toISOString() };
  }
  if (preset === '7d') {
    return { from: new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString(), to: now.toISOString() };
  }
  if (preset === '30d') {
    return { from: new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString(), to: now.toISOString() };
  }
  const result: { from?: string; to?: string } = {};
  if (customFrom) {
    const start = new Date(`${customFrom}T00:00:00`);
    if (!Number.isNaN(start.getTime())) result.from = start.toISOString();
  }
  if (customTo) {
    const end = new Date(`${customTo}T23:59:59.999`);
    if (!Number.isNaN(end.getTime())) result.to = end.toISOString();
  }
  return result;
}

export function TokenUsagePanel({
  currentClientId,
}: {
  currentClientId: string;
}) {
  const [clientScope, setClientScope] = useState<'current' | 'all' | 'specific'>('current');
  const [specificClientId, setSpecificClientId] = useState(currentClientId);
  const [timePreset, setTimePreset] = useState<TimeRangePreset>('all');
  const [customFrom, setCustomFrom] = useState(() => toLocalDateInput(new Date(Date.now() - 7 * 24 * 3600 * 1000)));
  const [customTo, setCustomTo] = useState(() => toLocalDateInput(new Date()));
  const [deviceFilter, setDeviceFilter] = useState<string>('all');
  const [roleFilter, setRoleFilter] = useState<'all' | UsageAgentRole>('all');
  const [harnessFilter, setHarnessFilter] = useState<UsageHarnessFilter>('all');
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>('roles');

  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const query = useMemo<UsageReportQuery>(() => {
    const bounds = rangeBounds(timePreset, customFrom, customTo);
    return buildUsageReportQuery({
      clientScope,
      currentClientId,
      specificClientId,
      from: bounds.from,
      to: bounds.to,
      deviceFilter,
      roleFilter,
      harnessFilter,
    });
  }, [clientScope, currentClientId, specificClientId, timePreset, customFrom, customTo, deviceFilter, roleFilter, harnessFilter]);
  const harnessRows = useMemo(() => projectHarnessUsageRows(report), [report]);

  const reportRequestId = useRef(0);

  const loadReport = useCallback(async () => {
    const requestId = ++reportRequestId.current;
    if (query.from && query.to && query.from > query.to) {
      setError('起始日期不能晚于结束日期');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await window.echora.getUsageReport(query);
      if (reportRequestId.current !== requestId) return;
      setReport(next);
    } catch (cause) {
      if (reportRequestId.current === requestId) setError(String(cause));
    } finally {
      if (reportRequestId.current === requestId) setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  const totals = report?.totals ?? {
    requests: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
  };

  const cacheHitRatio = totals.input + totals.cacheRead > 0
    ? Math.round((totals.cacheRead / (totals.input + totals.cacheRead)) * 1000) / 10
    : 0;

  const knownClients = useMemo(() => {
    const set = new Set<string>([currentClientId, ...(report?.availableClients ?? [])]);
    return [...set].filter(Boolean);
  }, [currentClientId, report?.availableClients]);

  const knownDevices = useMemo(() => {
    const map = new Map<string, string>();
    for (const status of report?.deviceStatuses ?? []) {
      map.set(status.deviceId, status.deviceName);
    }
    for (const dev of report?.availableDevices ?? []) {
      if (!map.has(dev.id)) map.set(dev.id, dev.name);
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [report?.availableDevices, report?.deviceStatuses]);

  const offlineDevices = (report?.deviceStatuses ?? []).filter(d => !d.connected);

  return (
    <div className="usage-panel" aria-label="Token 用量统计">
      {/* Filter Toolbar */}
      <div className="usage-toolbar">
        <div className="usage-toolbar-group">
          <div className="settings-segmented" role="radiogroup" aria-label="统计客户端范围">
            <button
              type="button"
              role="radio"
              aria-checked={clientScope === 'current'}
              className={clientScope === 'current' ? 'selected' : ''}
              onClick={() => setClientScope('current')}
            >
              当前客户端
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={clientScope === 'all'}
              className={clientScope === 'all' ? 'selected' : ''}
              onClick={() => setClientScope('all')}
            >
              全部客户端
            </button>
          </div>

          {knownClients.length > 1 && (
            <div className="reference-select-wrap">
              <select
                className="settings-inline-select"
                aria-label="按指定客户端筛选"
                value={clientScope === 'all' ? '__all__' : (clientScope === 'current' ? currentClientId : specificClientId)}
                onChange={event => {
                  const val = event.target.value;
                  if (val === '__all__') {
                    setClientScope('all');
                  } else if (val === currentClientId) {
                    setClientScope('current');
                  } else {
                    setClientScope('specific');
                    setSpecificClientId(val);
                  }
                }}
              >
                <option value="__all__">全部客户端（{knownClients.length}）</option>
                {knownClients.map(id => (
                  <option key={id} value={id}>
                    {id === currentClientId ? `当前桌面 (${id.slice(0, 8)}…)` : id}
                  </option>
                ))}
              </select>
              <Icon name="chevron-down" size={12} className="reference-select-chevron" />
            </div>
          )}

          <div className="settings-segmented" role="radiogroup" aria-label="统计时间范围">
            {(
              [
                { id: 'all', label: '累计' },
                { id: 'today', label: '今日' },
                { id: '7d', label: '近 7 天' },
                { id: '30d', label: '近 30 天' },
                { id: 'custom', label: '自定义' },
              ] as const
            ).map(item => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={timePreset === item.id}
                className={timePreset === item.id ? 'selected' : ''}
                onClick={() => setTimePreset(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="usage-toolbar-group">
          {knownDevices.length > 1 && (
            <div className="reference-select-wrap">
              <select
                className="settings-inline-select"
                aria-label="按执行设备筛选"
                value={deviceFilter}
                onChange={event => setDeviceFilter(event.target.value)}
              >
                <option value="all">全部设备</option>
                {knownDevices.map(dev => (
                  <option key={dev.id} value={dev.id}>
                    {dev.id === 'local' ? `此计算机 (${dev.name})` : dev.name}
                  </option>
                ))}
              </select>
              <Icon name="chevron-down" size={12} className="reference-select-chevron" />
            </div>
          )}

          <div className="reference-select-wrap">
            <select
              className="settings-inline-select"
              aria-label="按 Agent 引擎筛选"
              value={harnessFilter}
              onChange={event => setHarnessFilter(event.target.value as UsageHarnessFilter)}
            >
              <option value="all">全部 Agent 引擎</option>
              {HARNESS_ORDER.map(id => (
                <option key={id} value={id}>
                  {harnessDisplayName(id)}
                </option>
              ))}
            </select>
            <Icon name="chevron-down" size={12} className="reference-select-chevron" />
          </div>

          <div className="reference-select-wrap">
            <select
              className="settings-inline-select"
              aria-label="按 Agent 角色筛选"
              value={roleFilter}
              onChange={event => setRoleFilter(event.target.value as 'all' | UsageAgentRole)}
            >
              <option value="all">全部 Agent 角色</option>
              <option value="orchestrator">主会话 (Orchestrator)</option>
              <option value="worker">并行 Worker</option>
              <option value="side_chat">侧边讨论 (Side Chat)</option>
              <option value="scheduled">定时任务</option>
            </select>
            <Icon name="chevron-down" size={12} className="reference-select-chevron" />
          </div>

          <button
            type="button"
            className="reference-setting-pill"
            disabled={loading}
            onClick={() => void loadReport()}
          >
            {loading ? '统计中…' : '刷新'}
          </button>
        </div>
      </div>

      {timePreset === 'custom' && (
        <div className="usage-custom-dates">
          <span>起止日期：</span>
          <input
            type="date"
            aria-label="统计起始日期"
            className="usage-date-input"
            value={customFrom}
            onChange={event => setCustomFrom(event.target.value)}
          />
          <span>至</span>
          <input
            type="date"
            aria-label="统计结束日期"
            className="usage-date-input"
            value={customTo}
            onChange={event => setCustomTo(event.target.value)}
          />
        </div>
      )}

      {error && (
        <div className="reference-state-card reference-page-error" role="alert">
          {error}
        </div>
      )}

      {offlineDevices.length > 0 && (
        <div className="usage-offline-note" role="status">
          以下远端设备当前离线，统计结果暂未包含其本地数据：
          {offlineDevices.map(d => d.deviceName).join('、')}
        </div>
      )}

      {/* KPI Overview */}
      <section className="usage-kpi-grid" aria-label="用量总览">
        <div className="usage-kpi-card">
          <span className="usage-kpi-label">总 Token</span>
          <span className="usage-kpi-value">{formatTokens(totals.totalTokens)}</span>
          <span className="usage-kpi-sub">{formatTokens(totals.requests)} 次模型请求</span>
        </div>
        <div className="usage-kpi-card">
          <span className="usage-kpi-label">输入 / 输出</span>
          <span className="usage-kpi-value">
            {formatTokens(totals.input)} / {formatTokens(totals.output)}
          </span>
          <span className="usage-kpi-sub">
            输入 {formatTokens(totals.input)} · 输出 {formatTokens(totals.output)}
          </span>
        </div>
        <div className="usage-kpi-card">
          <span className="usage-kpi-label">缓存读取 / 写入</span>
          <span className="usage-kpi-value">
            {formatTokens(totals.cacheRead)} / {formatTokens(totals.cacheWrite)}
          </span>
          <span className="usage-kpi-sub">
            缓存命中率 {cacheHitRatio}% · 估算费用 {formatCost(totals.cost)}
          </span>
        </div>
      </section>

      {harnessRows.length > 0 && (
        <section className="usage-harness-strip" aria-label="Agent 引擎用量分布">
          {harnessRows.map(row => (
            <div key={row.harness} className="usage-harness-chip">
              <div className="usage-model-name">{row.displayName}</div>
              <div>
                <strong>{formatTokens(row.totalTokens)}</strong> tokens · {formatTokens(row.requests)} 次请求
              </div>
              <div className="usage-model-provider">
                {row.sharePercent.toFixed(1)}% · {formatCost(row.cost)}
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Provider + Model Breakdown */}
      <section className="reference-settings-section">
        <h2>按 Provider 与模型明细</h2>
        <div className="reference-settings-card">
          {loading && !report ? (
            <div className="reference-settings-row">
              <div><span>正在汇总 Token 用量…</span></div>
            </div>
          ) : (report?.byModel.length ?? 0) === 0 ? (
            <div className="reference-settings-row">
              <div className="reference-settings-row-info">
                <span>当前筛选条件下暂无用量记录</span>
                <p>
                  {clientScope === 'current'
                    ? `当前客户端（${currentClientId.slice(0, 8)}…）在该时间范围内尚未产生模型请求，可切换“全部客户端”或放宽时间范围查看。`
                    : '完成对话、并行 Worker、侧边讨论或定时任务后，系统会自动按请求 ID 去重持久化明细用量。'}
                </p>
              </div>
            </div>
          ) : (
            <div className="usage-table-wrap">
              <table className="usage-table" aria-label="Provider 与模型 Token 明细">
                <thead>
                  <tr>
                    <th>Provider / 模型</th>
                    <th className="num">请求</th>
                    <th className="num">输入</th>
                    <th className="num">输出</th>
                    <th className="num">缓存读取</th>
                    <th className="num">缓存写入</th>
                    <th className="num">总 Token</th>
                    <th className="num">费用</th>
                  </tr>
                </thead>
                <tbody>
                  {report!.byModel.map(row => {
                    const share = totals.totalTokens > 0 ? Math.min(100, (row.totalTokens / totals.totalTokens) * 100) : 0;
                    return (
                      <tr key={`${row.provider}/${row.model}`}>
                        <td>
                          <div className="usage-model-cell">
                            <span className="usage-model-name">{row.model}</span>
                            <span className="usage-model-provider">{row.provider}</span>
                            <div className="usage-share-track" aria-hidden="true">
                              <div className="usage-share-fill" style={{ width: `${share}%` }} />
                            </div>
                          </div>
                        </td>
                        <td className="num">{formatTokens(row.requests)}</td>
                        <td className="num">{formatTokens(row.input)}</td>
                        <td className="num">{formatTokens(row.output)}</td>
                        <td className="num">{formatTokens(row.cacheRead)}</td>
                        <td className="num">{formatTokens(row.cacheWrite)}</td>
                        <td className="num"><strong>{formatTokens(row.totalTokens)}</strong></td>
                        <td className="num">{formatCost(row.cost)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {/* Multi-Agent, Multi-Device & Cross-Client Attribution */}
      <section className="reference-settings-section">
        <div className="usage-breakdown-tabs">
          <h2>多设备、多 Agent 与跨端接续归属</h2>
          <div className="settings-segmented" role="tablist" aria-label="用量归属维度">
            {(
              [
                { id: 'roles', label: 'Agent 角色' },
                { id: 'harnesses', label: 'Agent 引擎' },
                { id: 'devices', label: '执行设备' },
                { id: 'clients', label: '来源客户端' },
                { id: 'sessions', label: '跨端会话' },
              ] as const
            ).map(tab => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={breakdownTab === tab.id}
                className={breakdownTab === tab.id ? 'selected' : ''}
                onClick={() => setBreakdownTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="reference-settings-card">
          {breakdownTab === 'roles' ? (
            (report?.byRole.length ?? 0) === 0 ? (
              <div className="reference-settings-row">
                <div><span>暂无各 Agent 角色用量数据</span></div>
              </div>
            ) : (
              <div className="usage-table-wrap">
                <table className="usage-table" aria-label="按 Agent 角色归属统计">
                  <thead>
                    <tr>
                      <th>Agent 角色</th>
                      <th className="num">请求</th>
                      <th className="num">输入</th>
                      <th className="num">输出</th>
                      <th className="num">缓存读 / 写</th>
                      <th className="num">总 Token</th>
                      <th className="num">费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report!.byRole.map(row => {
                      const share = totals.totalTokens > 0 ? Math.min(100, (row.totalTokens / totals.totalTokens) * 100) : 0;
                      return (
                        <tr key={row.agentRole}>
                          <td>
                            <div className="usage-model-cell">
                              <span className="usage-model-name">{ROLE_LABELS[row.agentRole]}</span>
                              <div className="usage-share-track" aria-hidden="true">
                                <div className="usage-share-fill" style={{ width: `${share}%` }} />
                              </div>
                            </div>
                          </td>
                          <td className="num">{formatTokens(row.requests)}</td>
                          <td className="num">{formatTokens(row.input)}</td>
                          <td className="num">{formatTokens(row.output)}</td>
                          <td className="num">{formatTokens(row.cacheRead)} / {formatTokens(row.cacheWrite)}</td>
                          <td className="num"><strong>{formatTokens(row.totalTokens)}</strong></td>
                          <td className="num">{formatCost(row.cost)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : breakdownTab === 'harnesses' ? (
            harnessRows.length === 0 ? (
              <div className="reference-settings-row">
                <div><span>暂无各 Agent 引擎用量数据</span></div>
              </div>
            ) : (
              <div className="usage-table-wrap">
                <table className="usage-table" aria-label="按 Agent 引擎归属统计">
                  <thead>
                    <tr>
                      <th>Agent 引擎</th>
                      <th className="num">请求</th>
                      <th className="num">输入</th>
                      <th className="num">输出</th>
                      <th className="num">缓存读 / 写</th>
                      <th className="num">总 Token</th>
                      <th className="num">费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {harnessRows.map(row => (
                      <tr key={row.harness}>
                        <td>
                          <div className="usage-model-cell">
                            <span className="usage-model-name">{row.displayName}</span>
                            <div className="usage-share-track" aria-hidden="true">
                              <div className="usage-share-fill" style={{ width: `${row.sharePercent}%` }} />
                            </div>
                          </div>
                        </td>
                        <td className="num">{formatTokens(row.requests)}</td>
                        <td className="num">{formatTokens(row.input)}</td>
                        <td className="num">{formatTokens(row.output)}</td>
                        <td className="num">{formatTokens(row.cacheRead)} / {formatTokens(row.cacheWrite)}</td>
                        <td className="num"><strong>{formatTokens(row.totalTokens)}</strong></td>
                        <td className="num">{formatCost(row.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : breakdownTab === 'devices' ? (
            (report?.byDevice.length ?? 0) === 0 ? (
              <div className="reference-settings-row">
                <div><span>暂无设备用量数据</span></div>
              </div>
            ) : (
              <div className="usage-table-wrap">
                <table className="usage-table" aria-label="按执行设备归属统计">
                  <thead>
                    <tr>
                      <th>执行设备</th>
                      <th className="num">请求</th>
                      <th className="num">输入</th>
                      <th className="num">输出</th>
                      <th className="num">缓存读 / 写</th>
                      <th className="num">总 Token</th>
                      <th className="num">费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report!.byDevice.map(row => (
                      <tr key={row.deviceId}>
                        <td>
                          <div className="usage-model-cell">
                            <span className="usage-model-name">
                              {row.deviceId === 'local' ? `此计算机 (${row.deviceName})` : row.deviceName}
                            </span>
                            <span className="usage-model-provider">{row.deviceId}</span>
                          </div>
                        </td>
                        <td className="num">{formatTokens(row.requests)}</td>
                        <td className="num">{formatTokens(row.input)}</td>
                        <td className="num">{formatTokens(row.output)}</td>
                        <td className="num">{formatTokens(row.cacheRead)} / {formatTokens(row.cacheWrite)}</td>
                        <td className="num"><strong>{formatTokens(row.totalTokens)}</strong></td>
                        <td className="num">{formatCost(row.cost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : breakdownTab === 'clients' ? (
            (report?.byClient.length ?? 0) === 0 ? (
              <div className="reference-settings-row">
                <div><span>暂无客户端用量数据</span></div>
              </div>
            ) : (
              <div className="usage-table-wrap">
                <table className="usage-table" aria-label="按来源客户端归属统计">
                  <thead>
                    <tr>
                      <th>客户端 ID</th>
                      <th>角色与设备</th>
                      <th className="num">会话数</th>
                      <th className="num">请求</th>
                      <th className="num">总 Token</th>
                      <th className="num">费用</th>
                      <th className="num">最近活跃</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report!.byClient.map(row => (
                      <tr key={row.clientId}>
                        <td>
                          <div className="usage-model-cell">
                            <span className="usage-model-name">
                              <code>{row.clientId}</code>
                              {row.clientId === currentClientId && (
                                <span className="account-chip chip-active" style={{ marginLeft: 6 }}>当前客户端</span>
                              )}
                            </span>
                          </div>
                        </td>
                        <td>
                          <div className="usage-tags">
                            {row.roles.map(role => (
                              <span key={role} className="account-chip">{ROLE_LABELS[role]}</span>
                            ))}
                            {row.devices.map(dev => (
                              <span key={dev} className="account-chip">{dev}</span>
                            ))}
                          </div>
                        </td>
                        <td className="num">{formatTokens(row.sessions)}</td>
                        <td className="num">{formatTokens(row.requests)}</td>
                        <td className="num"><strong>{formatTokens(row.totalTokens)}</strong></td>
                        <td className="num">{formatCost(row.cost)}</td>
                        <td className="num">{formatDateTime(row.lastUsedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          ) : (report?.bySession.length ?? 0) === 0 ? (
            <div className="reference-settings-row">
              <div><span>暂无会话用量记录</span></div>
            </div>
          ) : (
            <div className="usage-table-wrap">
              <table className="usage-table" aria-label="多 Agent 与跨端接续会话明细">
                <thead>
                  <tr>
                    <th>会话族</th>
                    <th>归属客户端 / 角色 / 设备</th>
                    <th className="num">请求</th>
                    <th className="num">总 Token</th>
                    <th className="num">费用</th>
                    <th className="num">最近活跃</th>
                  </tr>
                </thead>
                <tbody>
                  {report!.bySession.map(row => (
                    <tr key={row.rootSessionId}>
                      <td>
                        <div className="usage-model-cell">
                          <span className="usage-model-name">{row.title}</span>
                          <div className="usage-tags">
                            {row.crossClient && <span className="account-chip chip-default">跨端接续 ({row.clientIds.length} 端)</span>}
                            {row.multiAgent && <span className="account-chip chip-active">多 Agent</span>}
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="usage-tags">
                          {row.roles.map(role => (
                            <span key={role} className="account-chip">{ROLE_LABELS[role]}</span>
                          ))}
                          {row.clientIds.map(cid => (
                            <span key={cid} className="account-chip">
                              {cid === currentClientId ? '当前客户端' : cid.slice(0, 12)}
                            </span>
                          ))}
                          {row.devices.map(dev => (
                            <span key={dev} className="account-chip">{dev}</span>
                          ))}
                        </div>
                      </td>
                      <td className="num">{formatTokens(row.requests)}</td>
                      <td className="num"><strong>{formatTokens(row.totalTokens)}</strong></td>
                      <td className="num">{formatCost(row.cost)}</td>
                      <td className="num">{formatDateTime(row.lastUsedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
