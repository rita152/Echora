import type { ParsedSchedulePreview, ScheduleRule } from './domain.js';

interface ZonedParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  dayOfWeek: number; // 0=Sun..6=Sat
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

export function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== 'string' || timeZone.length > 100) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimeZone(timeZone?: string | null): string {
  const trimmed = timeZone?.trim();
  if (!trimmed) return defaultTimeZone();
  if (!isValidTimeZone(trimmed)) {
    throw new Error(`Invalid IANA timezone: ${trimmed}`);
  }
  return trimmed;
}

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    if (formatterCache.size > 200) formatterCache.clear();
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

const WEEKDAY_SHORT: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = getPartsFormatter(timeZone).formatToParts(date);
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayOfWeek = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year': year = Number(part.value); break;
      case 'month': month = Number(part.value); break;
      case 'day': day = Number(part.value); break;
      case 'hour': hour = Number(part.value) % 24; break;
      case 'minute': minute = Number(part.value); break;
      case 'second': second = Number(part.value); break;
      case 'weekday': dayOfWeek = WEEKDAY_SHORT[part.value] ?? 0; break;
    }
  }
  return { year, month, day, hour, minute, second, dayOfWeek };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Converts a wall-clock time in an IANA timezone to a UTC Date.
 * Uses two-pass offset convergence to handle DST transitions cleanly.
 */
export function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetAsUtc;
  for (let pass = 0; pass < 3; pass++) {
    const p = getZonedParts(new Date(guess), timeZone);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = actualAsUtc - targetAsUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

interface ParsedCron {
  minutes: number[];
  hours: number[];
  doms: number[];
  months: number[];
  dows: number[];
  domWildcard: boolean;
  dowWildcard: boolean;
}

const CRON_ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

function parseCronField(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  mapSevenToZero = false,
): { values: number[]; wildcard: boolean } {
  const field = raw.trim().toLowerCase();
  if (!field) throw new Error('Empty cron field');
  const wildcard = field === '*';
  const values = new Set<number>();

  const parseAtom = (token: string): number => {
    const mapped = names?.[token];
    const num = mapped !== undefined ? mapped : Number(token);
    if (!Number.isInteger(num)) throw new Error(`Invalid cron token: "${token}"`);
    const normalized = mapSevenToZero && num === 7 ? 0 : num;
    if (normalized < min || normalized > max) {
      throw new Error(`Cron value ${num} out of range [${min}, ${max}]`);
    }
    return normalized;
  };

  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Empty list item in cron field "${raw}"`);
    const [rangePart, stepPart, ...extra] = trimmed.split('/');
    if (extra.length > 0) throw new Error(`Invalid step syntax in cron field "${raw}"`);
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepPart}" in "${raw}"`);
    }
    if (rangePart === '*') {
      for (let v = min; v <= max; v += step) values.add(v);
    } else if (rangePart!.includes('-')) {
      const [startStr, endStr, ...rest] = rangePart!.split('-');
      if (rest.length > 0 || !startStr || !endStr) {
        throw new Error(`Invalid cron range "${rangePart}"`);
      }
      const start = parseAtom(startStr);
      const end = parseAtom(endStr);
      if (start > end) {
        throw new Error(`Invalid cron range "${rangePart}": start > end`);
      }
      for (let v = start; v <= end; v += step) values.add(v);
    } else {
      const single = parseAtom(rangePart!);
      if (stepPart !== undefined) {
        for (let v = single; v <= max; v += step) values.add(v);
      } else {
        values.add(single);
      }
    }
  }

  if (values.size === 0) throw new Error(`Cron field "${raw}" matched no values`);
  return { values: [...values].sort((a, b) => a - b), wildcard };
}

export function parseCronExpression(expression: string): ParsedCron {
  const trimmed = expression.trim();
  const expanded = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have 5 fields (minute hour dom month dow), got "${expression}"`);
  }
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const doms = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12, MONTH_NAMES);
  const dows = parseCronField(fields[4]!, 0, 6, DOW_NAMES, true);
  return {
    minutes: minutes.values,
    hours: hours.values,
    doms: doms.values,
    months: months.values,
    dows: dows.values,
    domWildcard: doms.wildcard,
    dowWildcard: dows.wildcard,
  };
}

function nextCronDate(expression: string, after: Date, timeZone: string): Date | null {
  const cron = parseCronExpression(expression);
  const monthSet = new Set(cron.months);
  const domSet = new Set(cron.doms);
  const dowSet = new Set(cron.dows);
  const hourSet = new Set(cron.hours);
  const minuteSet = new Set(cron.minutes);

  // Start at the next whole minute strictly after `after`.
  const startMs = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  let cursor = getZonedParts(new Date(startMs), timeZone);
  const maxYear = cursor.year + 8;

  const dayMatches = (year: number, month: number, day: number): boolean => {
    const domHit = domSet.has(day);
    // Compute weekday for the civil calendar date (independent of timezone)
    const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const dowHit = dowSet.has(dow);
    if (!cron.domWildcard && !cron.dowWildcard) return domHit || dowHit;
    if (!cron.domWildcard) return domHit;
    if (!cron.dowWildcard) return dowHit;
    return true;
  };

  let year = cursor.year;
  let month = cursor.month;
  let day = cursor.day;
  let hour = cursor.hour;
  let minute = cursor.minute;

  for (let guard = 0; guard < 50_000 && year <= maxYear; guard++) {
    if (!monthSet.has(month)) {
      const nextMonth = cron.months.find(m => m > month);
      if (nextMonth !== undefined) {
        month = nextMonth;
      } else {
        year += 1;
        month = cron.months[0]!;
      }
      day = 1;
      hour = cron.hours[0]!;
      minute = cron.minutes[0]!;
      continue;
    }

    const maxDay = daysInMonth(year, month);
    if (day > maxDay) {
      month += 1;
      if (month > 12) {
        year += 1;
        month = 1;
      }
      day = 1;
      hour = cron.hours[0]!;
      minute = cron.minutes[0]!;
      continue;
    }

    if (!dayMatches(year, month, day)) {
      day += 1;
      hour = cron.hours[0]!;
      minute = cron.minutes[0]!;
      continue;
    }

    if (!hourSet.has(hour)) {
      const nextHour = cron.hours.find(h => h > hour);
      if (nextHour !== undefined) {
        hour = nextHour;
        minute = cron.minutes[0]!;
      } else {
        day += 1;
        hour = cron.hours[0]!;
        minute = cron.minutes[0]!;
      }
      continue;
    }

    if (!minuteSet.has(minute)) {
      const nextMinute = cron.minutes.find(m => m > minute);
      if (nextMinute !== undefined) {
        minute = nextMinute;
      } else {
        hour += 1;
        if (hour > 23) {
          day += 1;
          hour = cron.hours[0]!;
        }
        minute = cron.minutes[0]!;
      }
      continue;
    }

    const candidate = zonedWallTimeToUtc(year, month, day, hour, minute, 0, timeZone);
    if (candidate.getTime() > after.getTime()) {
      return candidate;
    }
    minute += 1;
    if (minute > 59) {
      minute = 0;
      hour += 1;
      if (hour > 23) {
        hour = 0;
        day += 1;
      }
    }
  }
  return null;
}

export function normalizeScheduleRule(rule: ScheduleRule, now: Date = new Date()): ScheduleRule {
  switch (rule.kind) {
    case 'once': {
      const parsed = Date.parse(rule.runAt);
      if (Number.isNaN(parsed)) throw new Error(`Invalid runAt datetime: ${rule.runAt}`);
      return { kind: 'once', runAt: new Date(parsed).toISOString() };
    }
    case 'delay': {
      const runAt = rule.runAt
        ? new Date(Date.parse(rule.runAt)).toISOString()
        : new Date(now.getTime() + rule.delaySeconds * 1000).toISOString();
      return { kind: 'delay', delaySeconds: rule.delaySeconds, runAt };
    }
    case 'interval':
      return { kind: 'interval', intervalSeconds: rule.intervalSeconds };
    case 'daily':
      return { kind: 'daily', hour: rule.hour, minute: rule.minute };
    case 'weekly': {
      const daysOfWeek = [...new Set(rule.daysOfWeek)].sort((a, b) => a - b);
      if (daysOfWeek.length === 0) throw new Error('Weekly schedule requires at least one day of week');
      return { kind: 'weekly', daysOfWeek, hour: rule.hour, minute: rule.minute };
    }
    case 'monthly':
      return { kind: 'monthly', dayOfMonth: rule.dayOfMonth, hour: rule.hour, minute: rule.minute };
    case 'cron': {
      const expression = rule.expression.trim();
      parseCronExpression(expression);
      return { kind: 'cron', expression };
    }
  }
}

export function isRecurringRule(rule: ScheduleRule): boolean {
  return rule.kind !== 'once' && rule.kind !== 'delay';
}

export function computeNextRunAt(
  rule: ScheduleRule,
  timeZone: string,
  after: Date = new Date(),
): string | null {
  const tz = normalizeTimeZone(timeZone);
  const afterMs = after.getTime();

  switch (rule.kind) {
    case 'once': {
      const ms = Date.parse(rule.runAt);
      if (Number.isNaN(ms)) throw new Error(`Invalid runAt datetime: ${rule.runAt}`);
      return ms > afterMs ? new Date(ms).toISOString() : null;
    }
    case 'delay': {
      if (rule.runAt) {
        const ms = Date.parse(rule.runAt);
        return !Number.isNaN(ms) && ms > afterMs ? new Date(ms).toISOString() : null;
      }
      return new Date(afterMs + rule.delaySeconds * 1000).toISOString();
    }
    case 'interval': {
      return new Date(afterMs + rule.intervalSeconds * 1000).toISOString();
    }
    case 'daily': {
      const p = getZonedParts(after, tz);
      for (let offset = 0; offset <= 2; offset++) {
        const civil = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
        const candidate = zonedWallTimeToUtc(
          civil.getUTCFullYear(),
          civil.getUTCMonth() + 1,
          civil.getUTCDate(),
          rule.hour,
          rule.minute,
          0,
          tz,
        );
        if (candidate.getTime() > afterMs) return candidate.toISOString();
      }
      return null;
    }
    case 'weekly': {
      const daySet = new Set(rule.daysOfWeek);
      const p = getZonedParts(after, tz);
      for (let offset = 0; offset <= 8; offset++) {
        const civil = new Date(Date.UTC(p.year, p.month - 1, p.day + offset));
        if (!daySet.has(civil.getUTCDay())) continue;
        const candidate = zonedWallTimeToUtc(
          civil.getUTCFullYear(),
          civil.getUTCMonth() + 1,
          civil.getUTCDate(),
          rule.hour,
          rule.minute,
          0,
          tz,
        );
        if (candidate.getTime() > afterMs) return candidate.toISOString();
      }
      return null;
    }
    case 'monthly': {
      const p = getZonedParts(after, tz);
      for (let monthOffset = 0; monthOffset <= 14; monthOffset++) {
        const totalMonths = (p.year * 12 + (p.month - 1)) + monthOffset;
        const year = Math.floor(totalMonths / 12);
        const month = (totalMonths % 12) + 1;
        const clampedDay = Math.min(rule.dayOfMonth, daysInMonth(year, month));
        const candidate = zonedWallTimeToUtc(year, month, clampedDay, rule.hour, rule.minute, 0, tz);
        if (candidate.getTime() > afterMs) return candidate.toISOString();
      }
      return null;
    }
    case 'cron': {
      const next = nextCronDate(rule.expression, after, tz);
      return next ? next.toISOString() : null;
    }
  }
}

export function previewUpcomingRuns(
  rule: ScheduleRule,
  timeZone: string,
  count = 3,
  now: Date = new Date(),
): string[] {
  const runs: string[] = [];
  let cursor = now;
  for (let i = 0; i < count; i++) {
    const next = computeNextRunAt(rule, timeZone, cursor);
    if (!next) break;
    runs.push(next);
    if (!isRecurringRule(rule)) break;
    cursor = new Date(Date.parse(next));
  }
  return runs;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

const ZH_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export function formatIntervalDuration(seconds: number): string {
  if (seconds % 86400 === 0) {
    const days = seconds / 86400;
    return `${days} 天`;
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return `${hours} 小时`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes} 分钟`;
  }
  return `${seconds} 秒`;
}

export function describeScheduleRule(rule: ScheduleRule, timeZone: string): string {
  switch (rule.kind) {
    case 'once':
      return `单次 · ${formatDateTimeInZone(rule.runAt, timeZone)} (${timeZone})`;
    case 'delay':
      return rule.runAt
        ? `延迟 ${formatIntervalDuration(rule.delaySeconds)} · ${formatDateTimeInZone(rule.runAt, timeZone)}`
        : `延迟 ${formatIntervalDuration(rule.delaySeconds)}`;
    case 'interval':
      return `每 ${formatIntervalDuration(rule.intervalSeconds)}`;
    case 'daily':
      return `每天 ${pad2(rule.hour)}:${pad2(rule.minute)} (${timeZone})`;
    case 'weekly': {
      const sorted = [...new Set(rule.daysOfWeek)].sort((a, b) => a - b);
      const isWeekdays = sorted.length === 5 && sorted.join(',') === '1,2,3,4,5';
      const isWeekends = sorted.length === 2 && sorted.join(',') === '0,6';
      const dayLabel = isWeekdays
        ? '工作日'
        : isWeekends
          ? '周末'
          : sorted.map(d => ZH_WEEKDAYS[d]!).join('、');
      return `每${dayLabel} ${pad2(rule.hour)}:${pad2(rule.minute)} (${timeZone})`;
    }
    case 'monthly':
      return `每月 ${rule.dayOfMonth} 日 ${pad2(rule.hour)}:${pad2(rule.minute)} (${timeZone})`;
    case 'cron':
      return `Cron ${rule.expression} (${timeZone})`;
  }
}

export function formatDateTimeInZone(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const p = getZonedParts(date, normalizeTimeZone(timeZone));
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

// ---------------------------------------------------------------------------
// Natural Language Schedule Parser (Chinese + English + Cron + ISO)
// ---------------------------------------------------------------------------

function parseTimeOfDay(raw: string): { hour: number; minute: number } | null {
  const s = raw.trim().toLowerCase();

  // Chinese period + hour: 早上9点, 上午9点半, 下午3点15, 晚上8点30分, 凌晨2点
  const zhPeriod = /^(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜间)?\s*(\d{1,2})\s*[点时]\s*(半|(\d{1,2})\s*分?)?$/.exec(s);
  if (zhPeriod) {
    const period = zhPeriod[1] ?? '';
    let hour = Number(zhPeriod[2]);
    const minute = zhPeriod[3] === '半' ? 30 : zhPeriod[4] ? Number(zhPeriod[4]) : 0;
    if (hour > 23 || minute > 59) return null;
    if ((period === '下午' || period === '傍晚' || period === '晚上' || period === '夜间') && hour < 12) {
      hour += 12;
    } else if (period === '中午' && hour >= 1 && hour <= 11) {
      hour += 12;
    } else if (period === '凌晨' && hour === 12) {
      hour = 0;
    }
    return { hour, minute };
  }

  // English 12h/24h: 9am, 9:30 am, 09:00, 21:15, 8:30pm
  const enTime = /^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(s);
  if (enTime) {
    let hour = Number(enTime[1]);
    const minute = enTime[2] ? Number(enTime[2]) : 0;
    const meridiem = enTime[3]?.toLowerCase();
    if (minute > 59) return null;
    if (meridiem) {
      if (hour < 1 || hour > 12) return null;
      if (meridiem === 'pm' && hour < 12) hour += 12;
      if (meridiem === 'am' && hour === 12) hour = 0;
    } else {
      if (hour > 23) return null;
    }
    return { hour, minute };
  }

  // Chinese period + HH:MM: 早上 09:00, 晚上 8:30
  const zhColon = /^(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜间)\s*(\d{1,2}):(\d{2})$/.exec(s);
  if (zhColon) {
    const period = zhColon[1]!;
    let hour = Number(zhColon[2]);
    const minute = Number(zhColon[3]);
    if (hour > 23 || minute > 59) return null;
    if ((period === '下午' || period === '傍晚' || period === '晚上' || period === '夜间') && hour < 12) {
      hour += 12;
    }
    return { hour, minute };
  }

  return null;
}

function unitToSeconds(unitRaw: string): number | null {
  const unit = unitRaw.trim().toLowerCase();
  if (/^(s|sec|secs|second|seconds|秒|秒钟)$/.test(unit)) return 1;
  if (/^(m|min|mins|minute|minutes|分|分钟)$/.test(unit)) return 60;
  if (/^(h|hr|hrs|hour|hours|小时|钟头|时)$/.test(unit)) return 3600;
  if (/^(d|day|days|天|日)$/.test(unit)) return 86400;
  if (/^(w|wk|wks|week|weeks|周|星期)$/.test(unit)) return 7 * 86400;
  return null;
}

function parseCompoundDurationSeconds(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '半小时' || trimmed.toLowerCase() === 'half an hour' || trimmed.toLowerCase() === 'half hour') {
    return 1800;
  }
  const regex = /(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|秒钟?|分钟?|小时|钟头|天|日|周|星期)/gi;
  let total = 0;
  let matched = false;
  let consumed = '';
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    const amount = Number(match[1]);
    const factor = unitToSeconds(match[2]!);
    if (!Number.isFinite(amount) || amount <= 0 || factor === null) return null;
    total += amount * factor;
    consumed += match[0];
    matched = true;
  }
  if (!matched) return null;
  // Ensure no significant unparsed garbage remains (only connectors/spaces/and/个/又)
  const remainder = trimmed.replace(regex, '').replace(/[\s,，、和与又个and]+/gi, '');
  if (remainder.length > 0) return null;
  const rounded = Math.round(total);
  return rounded >= 1 ? rounded : null;
}

const ZH_DOW_MAP: Record<string, number> = {
  '日': 0, '天': 0,
  '一': 1, '1': 1,
  '二': 2, '2': 2,
  '三': 3, '3': 3,
  '四': 4, '4': 4,
  '五': 5, '5': 5,
  '六': 6, '6': 6,
};

const EN_DOW_MAP: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

function parseChineseWeekdays(raw: string): number[] | null {
  const days = new Set<number>();
  const cleaned = raw.replace(/星期|礼拜|周/g, '');
  for (const token of cleaned.split(/[、,，\s和与]+/).filter(Boolean)) {
    const day = ZH_DOW_MAP[token];
    if (day === undefined) return null;
    days.add(day);
  }
  return days.size > 0 ? [...days].sort((a, b) => a - b) : null;
}

function parseEnglishWeekdays(raw: string): number[] | null {
  const days = new Set<number>();
  const tokens = raw.toLowerCase().split(/[\s,]+|(?:\band\b)/).filter(Boolean);
  for (const token of tokens) {
    const day = EN_DOW_MAP[token];
    if (day === undefined) return null;
    days.add(day);
  }
  return days.size > 0 ? [...days].sort((a, b) => a - b) : null;
}

export function parseNaturalSchedule(
  input: string,
  timeZone?: string | null,
  now: Date = new Date(),
): ParsedSchedulePreview {
  const tz = normalizeTimeZone(timeZone);
  const raw = input.trim();
  if (!raw) {
    throw new Error('Schedule expression cannot be empty');
  }

  let rule: ScheduleRule | null = null;

  // 1. Direct cron alias or 5-field cron expression
  if (/^@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)$/i.test(raw)
    || /^[\d*,/-]+(?:\s+[\d*,/-a-zA-Z]+){4}$/.test(raw)) {
    try {
      parseCronExpression(raw);
      rule = { kind: 'cron', expression: raw };
    } catch {
      // Fall through to natural language parsing
    }
  }

  // 2. Explicit ISO datetime with offset or Z (e.g. 2026-12-01T09:00:00+08:00)
  if (!rule && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) {
      rule = { kind: 'once', runAt: new Date(ms).toISOString() };
    }
  }

  // 3. Civil date + time in target timezone: "2026-12-01 09:30" or "2026/12/01 09:30:00"
  if (!rule) {
    const civil = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw);
    if (civil) {
      const year = Number(civil[1]);
      const month = Number(civil[2]);
      const day = Number(civil[3]);
      const hour = civil[4] !== undefined ? Number(civil[4]) : 9;
      const minute = civil[5] !== undefined ? Number(civil[5]) : 0;
      const second = civil[6] !== undefined ? Number(civil[6]) : 0;
      if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month) && hour <= 23 && minute <= 59 && second <= 59) {
        const utc = zonedWallTimeToUtc(year, month, day, hour, minute, second, tz);
        rule = { kind: 'once', runAt: utc.toISOString() };
      }
    }
  }

  // 4. Delay expressions (Chinese: "10分钟后", "半小时后", "1小时30分钟后"; English: "in 10 minutes", "after 30s")
  if (!rule) {
    const zhDelay = /^(.+?)\s*(?:之?后|以后)$/.exec(raw);
    const enDelay = /^(?:in|after)\s+(.+)$/i.exec(raw);
    const durationCandidate = zhDelay?.[1] ?? enDelay?.[1];
    if (durationCandidate) {
      const seconds = parseCompoundDurationSeconds(durationCandidate);
      if (seconds !== null) {
        rule = {
          kind: 'delay',
          delaySeconds: seconds,
          runAt: new Date(now.getTime() + seconds * 1000).toISOString(),
        };
      }
    }
  }

  // 5. Relative day + time (Chinese: 今天/明天/后天; English: today/tomorrow)
  if (!rule) {
    const zhDay = /^(今天|今日|明天|明日|后天)\s*(.+)$/.exec(raw);
    const enDay = /^(today|tomorrow)\s+(?:at\s+)?(.+)$/i.exec(raw);
    if (zhDay || enDay) {
      const dayWord = (zhDay?.[1] ?? enDay?.[1] ?? '').toLowerCase();
      const timeStr = zhDay?.[2] ?? enDay?.[2] ?? '';
      const tod = parseTimeOfDay(timeStr);
      if (tod) {
        const offsetDays = dayWord === '明天' || dayWord === '明日' || dayWord === 'tomorrow'
          ? 1
          : dayWord === '后天'
            ? 2
            : 0;
        const p = getZonedParts(now, tz);
        const civil = new Date(Date.UTC(p.year, p.month - 1, p.day + offsetDays));
        const utc = zonedWallTimeToUtc(
          civil.getUTCFullYear(),
          civil.getUTCMonth() + 1,
          civil.getUTCDate(),
          tod.hour,
          tod.minute,
          0,
          tz,
        );
        rule = { kind: 'once', runAt: utc.toISOString() };
      }
    }
  }

  // 6. Weekly (Chinese & English): 工作日 / 周末 / 每周一、三、五 / every monday / weekdays / weekends
  if (!rule) {
    const zhWorkday = /^每?(?:个)?(工作日|周末)\s*(.+)$/.exec(raw);
    if (zhWorkday) {
      const tod = parseTimeOfDay(zhWorkday[2]!);
      if (tod) {
        const daysOfWeek = zhWorkday[1] === '工作日' ? [1, 2, 3, 4, 5] : [0, 6];
        rule = { kind: 'weekly', daysOfWeek, hour: tod.hour, minute: tod.minute };
      }
    }
  }
  if (!rule) {
    const zhWeekly = /^每(?:周|星期|礼拜)\s*([一二三四五六日天1-6、,，\s和与周星期礼拜]+?)\s+(.+)$/.exec(raw)
      ?? /^每(?:周|星期|礼拜)([一二三四五六日天1-6])(?:[、,，]([一二三四五六日天1-6]))*\s*(.+)$/.exec(raw);
    if (zhWeekly) {
      const timeCandidate = zhWeekly[zhWeekly.length - 1]!;
      const tod = parseTimeOfDay(timeCandidate);
      const dayText = raw.slice(0, raw.length - timeCandidate.length).replace(/^每/, '').trim();
      const days = tod ? parseChineseWeekdays(dayText) : null;
      if (tod && days) {
        rule = { kind: 'weekly', daysOfWeek: days, hour: tod.hour, minute: tod.minute };
      }
    }
  }
  if (!rule) {
    const enWorkday = /^(?:every\s+)?(weekdays?|weekends?)\s+(?:at\s+)?(.+)$/i.exec(raw);
    if (enWorkday) {
      const tod = parseTimeOfDay(enWorkday[2]!);
      if (tod) {
        const daysOfWeek = enWorkday[1]!.toLowerCase().startsWith('weekday') ? [1, 2, 3, 4, 5] : [0, 6];
        rule = { kind: 'weekly', daysOfWeek, hour: tod.hour, minute: tod.minute };
      }
    }
  }
  if (!rule) {
    const enWeekly = /^(?:every|weekly\s+on)\s+([a-z,\s]+?)\s+(?:at\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)$/i.exec(raw);
    if (enWeekly) {
      const days = parseEnglishWeekdays(enWeekly[1]!);
      const tod = parseTimeOfDay(enWeekly[2]!);
      if (days && tod) {
        rule = { kind: 'weekly', daysOfWeek: days, hour: tod.hour, minute: tod.minute };
      }
    }
  }

  // 7. Monthly (Chinese & English): 每月15号 09:00, 每月最后一天 23:00, monthly on the 1st at 09:00
  if (!rule) {
    const zhMonthly = /^每月(?:第)?\s*(最后一天|\d{1,2}\s*[号日]?)\s*(.+)$/.exec(raw);
    if (zhMonthly) {
      const dayPart = zhMonthly[1]!.trim();
      const tod = parseTimeOfDay(zhMonthly[2]!);
      if (tod) {
        const dayOfMonth = dayPart === '最后一天' ? 31 : Number(dayPart.replace(/[号日]/g, ''));
        if (dayOfMonth >= 1 && dayOfMonth <= 31) {
          rule = { kind: 'monthly', dayOfMonth, hour: tod.hour, minute: tod.minute };
        }
      }
    }
  }
  if (!rule) {
    const enMonthly = /^(?:every\s+month|monthly)\s+(?:on\s+)?(?:the\s+|day\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:at\s+)?(.+)$/i.exec(raw);
    if (enMonthly) {
      const dayOfMonth = Number(enMonthly[1]);
      const tod = parseTimeOfDay(enMonthly[2]!);
      if (dayOfMonth >= 1 && dayOfMonth <= 31 && tod) {
        rule = { kind: 'monthly', dayOfMonth, hour: tod.hour, minute: tod.minute };
      }
    }
  }

  // 8. Daily (Chinese & English): 每天 09:00, 每日早上9点, every day at 09:00, daily at 9am
  if (!rule) {
    const zhDaily = /^(?:每天|每日)\s*(.+)$/.exec(raw);
    const enDaily = /^(?:every\s+day|daily)\s+(?:at\s+)?(.+)$/i.exec(raw);
    const timeCandidate = zhDaily?.[1] ?? enDaily?.[1];
    if (timeCandidate) {
      const tod = parseTimeOfDay(timeCandidate);
      if (tod) {
        rule = { kind: 'daily', hour: tod.hour, minute: tod.minute };
      }
    }
  }

  // 9. Fixed interval (Chinese & English): 每5分钟, 每隔2小时, every 15 minutes, every 30s
  if (!rule) {
    const zhInterval = /^每隔?\s*(.+)$/.exec(raw);
    const enInterval = /^every\s+(.+)$/i.exec(raw);
    const intervalCandidate = zhInterval?.[1] ?? enInterval?.[1];
    if (intervalCandidate) {
      // Handle bare unit like "每小时" / "每分钟" / "every hour" / "every minute"
      const bareNormalized = intervalCandidate
        .replace(/^(?:小时|钟头)$/, '1小时')
        .replace(/^分钟$/, '1分钟')
        .replace(/^秒钟?$/, '1秒')
        .replace(/^hour$/i, '1 hour')
        .replace(/^minute$/i, '1 minute')
        .replace(/^second$/i, '1 second');
      const seconds = parseCompoundDurationSeconds(bareNormalized);
      if (seconds !== null) {
        rule = { kind: 'interval', intervalSeconds: seconds };
      }
    }
  }

  if (!rule) {
    throw new Error(
      `无法解析定时规则 "${raw}"。示例："5分钟后"、"每天 09:00"、"每周一、三、五 10:00"、"每月1号 09:00"、"每15分钟"、"every day at 09:00"、"in 30 minutes" 或 5 段 Cron（如 "0 9 * * 1-5"）。`,
    );
  }

  const normalized = normalizeScheduleRule(rule, now);
  const upcomingRuns = previewUpcomingRuns(normalized, tz, 3, now);
  return {
    rule: normalized,
    timezone: tz,
    description: describeScheduleRule(normalized, tz),
    nextRunAt: upcomingRuns[0] ?? null,
    upcomingRuns,
  };
}
