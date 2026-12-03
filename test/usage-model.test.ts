import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { UsageReport } from '../src/domain.js';
import {
  buildUsageReportQuery,
  projectHarnessUsageRows,
} from '../renderer/usage-model.js';

test('buildUsageReportQuery translates client scope, filters, and harness option cleanly', () => {
  assert.deepEqual(
    buildUsageReportQuery({
      clientScope: 'current',
      currentClientId: 'desktop-abc',
      deviceFilter: 'all',
      roleFilter: 'all',
      harnessFilter: 'all',
    }),
    { clientId: 'desktop-abc' },
  );

  assert.deepEqual(
    buildUsageReportQuery({
      clientScope: 'all',
      currentClientId: 'desktop-abc',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T23:59:59.999Z',
      deviceFilter: 'remote-1',
      roleFilter: 'worker',
      harnessFilter: 'codex',
    }),
    {
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T23:59:59.999Z',
      deviceId: 'remote-1',
      agentRole: 'worker',
      harness: 'codex',
    },
  );

  assert.deepEqual(
    buildUsageReportQuery({
      clientScope: 'specific',
      currentClientId: 'desktop-abc',
      specificClientId: 'mobile-xyz',
      deviceFilter: 'local',
      roleFilter: 'orchestrator',
      harnessFilter: 'claude-code',
    }),
    {
      clientId: 'mobile-xyz',
      deviceId: 'local',
      agentRole: 'orchestrator',
      harness: 'claude-code',
    },
  );
});

test('projectHarnessUsageRows sorts by token volume, computes share percent, and handles null reports', () => {
  assert.deepEqual(projectHarnessUsageRows(null), []);

  const report: Pick<UsageReport, 'byHarness' | 'totals'> = {
    totals: {
      requests: 5,
      input: 600,
      output: 400,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1000,
      cost: 0.25,
    },
    byHarness: [
      {
        harness: 'pi',
        requests: 1,
        input: 100,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 200,
        cost: 0.05,
      },
      {
        harness: 'claude-code',
        requests: 2,
        input: 300,
        output: 200,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 500,
        cost: 0.12,
      },
      {
        harness: 'codex',
        requests: 2,
        input: 200,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 300,
        cost: 0.08,
      },
    ],
  };

  const rows = projectHarnessUsageRows(report);
  assert.deepEqual(rows.map((r) => r.harness), ['claude-code', 'codex', 'pi']);
  assert.equal(rows[0]?.displayName, 'Claude Code');
  assert.equal(rows[0]?.sharePercent, 50);
  assert.equal(rows[1]?.sharePercent, 30);
  assert.equal(rows[2]?.sharePercent, 20);
});
