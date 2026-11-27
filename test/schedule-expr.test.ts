import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeNextRunAt,
  describeScheduleRule,
  formatDateTimeInZone,
  parseCronExpression,
  parseNaturalSchedule,
  previewUpcomingRuns,
  zonedWallTimeToUtc,
} from '../src/schedule-expr.js';

test('zonedWallTimeToUtc converts wall-clock time accurately across timezones including DST', () => {
  // Asia/Shanghai is UTC+8 year-round
  const shanghai = zonedWallTimeToUtc(2026, 11, 27, 9, 0, 0, 'Asia/Shanghai');
  assert.equal(shanghai.toISOString(), '2026-11-27T01:00:00.000Z');
  assert.equal(formatDateTimeInZone(shanghai.toISOString(), 'Asia/Shanghai'), '2026-11-27 09:00:00');

  // America/Los_Angeles: summer (PDT, UTC-7) vs winter (PST, UTC-8)
  const pdt = zonedWallTimeToUtc(2026, 7, 15, 9, 0, 0, 'America/Los_Angeles');
  assert.equal(pdt.toISOString(), '2026-07-15T16:00:00.000Z');
  const pst = zonedWallTimeToUtc(2026, 12, 15, 9, 0, 0, 'America/Los_Angeles');
  assert.equal(pst.toISOString(), '2026-12-15T17:00:00.000Z');
});

test('parseNaturalSchedule parses Chinese and English delays, datetimes, intervals, daily, weekly, monthly, and cron', () => {
  const now = new Date('2026-11-27T00:30:00.000Z'); // 2026-11-27 08:30:00 Asia/Shanghai (Friday)

  // Chinese delay
  const d1 = parseNaturalSchedule('5分钟后', 'Asia/Shanghai', now);
  assert.equal(d1.rule.kind, 'delay');
  assert.equal(d1.rule.delaySeconds, 300);
  assert.equal(d1.nextRunAt, '2026-11-27T00:35:00.000Z');

  // English delay
  const d2 = parseNaturalSchedule('in 1 hour 30 minutes', 'Asia/Shanghai', now);
  assert.equal(d2.rule.kind, 'delay');
  assert.equal(d2.rule.delaySeconds, 5400);
  assert.equal(d2.nextRunAt, '2026-11-27T02:00:00.000Z');

  // Chinese daily
  const dailyZh = parseNaturalSchedule('每天 09:00', 'Asia/Shanghai', now);
  assert.deepEqual(dailyZh.rule, { kind: 'daily', hour: 9, minute: 0 });
  assert.equal(dailyZh.nextRunAt, '2026-11-27T01:00:00.000Z');
  assert.equal(dailyZh.upcomingRuns.length, 3);
  assert.equal(dailyZh.upcomingRuns[1], '2026-11-28T01:00:00.000Z');

  // English daily
  const dailyEn = parseNaturalSchedule('every day at 9am', 'Asia/Shanghai', now);
  assert.deepEqual(dailyEn.rule, { kind: 'daily', hour: 9, minute: 0 });
  assert.equal(dailyEn.nextRunAt, '2026-11-27T01:00:00.000Z');

  // Chinese weekly
  const weeklyZh = parseNaturalSchedule('每周一、三、五 10:30', 'Asia/Shanghai', now);
  assert.deepEqual(weeklyZh.rule, { kind: 'weekly', daysOfWeek: [1, 3, 5], hour: 10, minute: 30 });
  assert.equal(weeklyZh.nextRunAt, '2026-11-27T02:30:00.000Z');

  // Chinese weekdays
  const workdays = parseNaturalSchedule('每个工作日 09:00', 'Asia/Shanghai', now);
  assert.deepEqual(workdays.rule, { kind: 'weekly', daysOfWeek: [1, 2, 3, 4, 5], hour: 9, minute: 0 });

  // English weekly
  const weeklyEn = parseNaturalSchedule('every mon, wed at 8:30pm', 'UTC', now);
  assert.deepEqual(weeklyEn.rule, { kind: 'weekly', daysOfWeek: [1, 3], hour: 20, minute: 30 });

  // Monthly (clamps day 31 to Feb 28 in non-leap year)
  const monthlyZh = parseNaturalSchedule('每月最后一天 23:00', 'Asia/Shanghai', new Date('2026-02-01T00:00:00.000Z'));
  assert.deepEqual(monthlyZh.rule, { kind: 'monthly', dayOfMonth: 31, hour: 23, minute: 0 });
  assert.equal(formatDateTimeInZone(monthlyZh.nextRunAt!, 'Asia/Shanghai'), '2026-02-28 23:00:00');

  // Fixed interval
  const interval = parseNaturalSchedule('每15分钟', 'Asia/Shanghai', now);
  assert.deepEqual(interval.rule, { kind: 'interval', intervalSeconds: 900 });
  assert.equal(interval.nextRunAt, '2026-11-27T00:45:00.000Z');

  // Relative day + Chinese period time
  const tomorrowPm = parseNaturalSchedule('明天下午3点半', 'Asia/Shanghai', now);
  assert.equal(tomorrowPm.rule.kind, 'once');
  assert.equal(formatDateTimeInZone(tomorrowPm.nextRunAt!, 'Asia/Shanghai'), '2026-11-28 15:30:00');

  // Civil datetime in timezone
  const civil = parseNaturalSchedule('2026-12-01 09:30', 'Asia/Shanghai', now);
  assert.equal(civil.rule.kind, 'once');
  assert.equal(civil.nextRunAt, '2026-12-01T01:30:00.000Z');

  // Direct cron
  const cron = parseNaturalSchedule('0 9 * * 1-5', 'Asia/Shanghai', now);
  assert.deepEqual(cron.rule, { kind: 'cron', expression: '0 9 * * 1-5' });
  assert.equal(cron.nextRunAt, '2026-11-27T01:00:00.000Z');
  assert.equal(cron.upcomingRuns[1], '2026-11-30T01:00:00.000Z'); // skips weekend Sat/Sun -> Monday!
});

test('cron parser supports aliases, steps, ranges, named days/months, and rejects malformed expressions', () => {
  const parsed = parseCronExpression('*/15 9-17 * jan-mar mon-fri');
  assert.deepEqual(parsed.minutes, [0, 15, 30, 45]);
  assert.deepEqual(parsed.hours, [9, 10, 11, 12, 13, 14, 15, 16, 17]);
  assert.deepEqual(parsed.months, [1, 2, 3]);
  assert.deepEqual(parsed.dows, [1, 2, 3, 4, 5]);

  const dailyAlias = computeNextRunAt(
    { kind: 'cron', expression: '@daily' },
    'UTC',
    new Date('2026-11-27T12:00:00.000Z'),
  );
  assert.equal(dailyAlias, '2026-11-28T00:00:00.000Z');

  const upcoming = previewUpcomingRuns({ kind: 'daily', hour: 9, minute: 0 }, 'Asia/Shanghai', 2, new Date('2026-11-27T02:00:00.000Z'));
  assert.deepEqual(upcoming, ['2026-11-28T01:00:00.000Z', '2026-11-29T01:00:00.000Z']);
  assert.match(describeScheduleRule({ kind: 'daily', hour: 9, minute: 0 }, 'Asia/Shanghai'), /每天 09:00/);

  assert.throws(() => parseCronExpression('0 9 * *'), /5 fields/);
  assert.throws(() => parseCronExpression('61 9 * * *'), /out of range/);
  assert.throws(() => parseNaturalSchedule('not a valid schedule at all', 'UTC'), /无法解析/);
});
