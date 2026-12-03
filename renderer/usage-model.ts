import type {
  AgentHarnessId,
  UsageAgentRole,
  UsageHarnessBreakdown,
  UsageReport,
  UsageReportQuery,
} from '../src/domain.js';
import { HARNESS_ORDER, harnessDisplayName } from './harness-ui-model.js';

export type UsageTimeRangePreset = 'all' | 'today' | '7d' | '30d' | 'custom';
export type UsageBreakdownTab = 'roles' | 'harnesses' | 'devices' | 'clients' | 'sessions';
export type UsageHarnessFilter = 'all' | AgentHarnessId;

export function buildUsageReportQuery(input: {
  clientScope: 'current' | 'all' | 'specific';
  currentClientId: string;
  specificClientId?: string;
  from?: string;
  to?: string;
  deviceFilter: string;
  roleFilter: 'all' | UsageAgentRole;
  harnessFilter: UsageHarnessFilter;
}): UsageReportQuery {
  const effectiveClientId = input.clientScope === 'current'
    ? input.currentClientId
    : input.clientScope === 'specific'
      ? input.specificClientId
      : undefined;

  return {
    ...(effectiveClientId ? { clientId: effectiveClientId } : {}),
    ...(input.from ? { from: input.from } : {}),
    ...(input.to ? { to: input.to } : {}),
    ...(input.deviceFilter !== 'all' ? { deviceId: input.deviceFilter } : {}),
    ...(input.roleFilter !== 'all' ? { agentRole: input.roleFilter } : {}),
    ...(input.harnessFilter !== 'all' ? { harness: input.harnessFilter } : {}),
  };
}

export interface HarnessUsageRowView extends UsageHarnessBreakdown {
  displayName: string;
  sharePercent: number;
}

export function projectHarnessUsageRows(
  report: Pick<UsageReport, 'byHarness' | 'totals'> | null | undefined,
): HarnessUsageRowView[] {
  const rows = report?.byHarness ?? [];
  const totalTokens = report?.totals.totalTokens ?? 0;
  const order = new Map<AgentHarnessId, number>(HARNESS_ORDER.map((id, index) => [id, index]));

  return [...rows]
    .sort((left, right) => {
      if (right.totalTokens !== left.totalTokens) return right.totalTokens - left.totalTokens;
      return (order.get(left.harness) ?? 99) - (order.get(right.harness) ?? 99);
    })
    .map((row) => ({
      ...row,
      displayName: harnessDisplayName(row.harness),
      sharePercent: totalTokens > 0 ? Math.min(100, (row.totalTokens / totalTokens) * 100) : 0,
    }));
}
