import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import jalaali from 'jalaali-js';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';

export const FINANCE_DEFAULT_TIMEZONE = 'Asia/Tehran';
export const FINANCE_MAX_RANGE_DAYS = 5 * 366;
export type FinanceCalendar = 'gregorian' | 'jalali';

export interface DateRangeInput {
  from?: string;
  to?: string;
  period?: string;
  year?: number;
  month?: number;
  timezone?: string;
  calendar?: FinanceCalendar;
}

export interface ResolvedDateRange {
  from: Date;
  to: Date;
  timezone: string;
  calendar: FinanceCalendar;
  label: string;
}

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_REGEX = /^\d{4}-\d{2}$/;

export function validateTimezone(tz?: string): string {
  const timezone = tz?.trim() || FINANCE_DEFAULT_TIMEZONE;
  try {
    formatInTimeZone(new Date(), timezone, 'yyyy-MM-dd');
    return timezone;
  } catch {
    throw new AppError(`Invalid timezone: ${timezone}`, httpStatus.BAD_REQUEST, {
      code: 'INVALID_TIMEZONE',
    });
  }
}

function getMonthStartUtc(
  year: number,
  month: number,
  timezone: string,
  calendar: FinanceCalendar
): Date {
  if (month < 1 || month > 12) {
    throw new AppError(`Month ${month} out of range (1..12)`, httpStatus.BAD_REQUEST, {
      code: 'INVALID_MONTH',
    });
  }
  if (calendar === 'jalali') {
    const g = jalaali.toGregorian(year, month, 1);
    const isoDate = `${String(g.gy).padStart(4, '0')}-${String(g.gm).padStart(2, '0')}-${String(g.gd).padStart(2, '0')}`;
    return fromZonedTime(`${isoDate}T00:00:00.000`, timezone);
  }
  return fromZonedTime(
    `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01T00:00:00.000`,
    timezone
  );
}

function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const zeroBased = year * 12 + (month - 1) + delta;
  return {
    year: Math.floor(zeroBased / 12),
    month: ((zeroBased % 12) + 12) % 12 + 1,
  };
}

function parseBoundaryDate(raw: string, timezone: string, isEndBoundary: boolean): Date {
  const trimmed = raw.trim();
  if (DATE_ONLY_REGEX.test(trimmed)) {
    const startOfDay = fromZonedTime(`${trimmed}T00:00:00.000`, timezone);
    if (!isEndBoundary) return startOfDay;
    const endInclusive = fromZonedTime(`${trimmed}T23:59:59.999`, timezone);
    return new Date(endInclusive.getTime() + 1);
  }
  if (PERIOD_REGEX.test(trimmed)) {
    const [y, m] = trimmed.split('-').map(Number);
    if (!isEndBoundary) {
      return getMonthStartUtc(y, m, timezone, 'gregorian');
    }
    const next = addMonths(y, m, 1);
    return getMonthStartUtc(next.year, next.month, timezone, 'gregorian');
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError(`Invalid date parameter: ${raw}`, httpStatus.BAD_REQUEST, {
      code: 'INVALID_DATE',
    });
  }
  return parsed;
}

export function getLocalYearMonth(
  date: Date,
  timezone: string,
  calendar: FinanceCalendar
): { year: number; month: number } {
  const localYmd = formatInTimeZone(date, timezone, 'yyyy-MM-dd');
  const [gy, gm, gd] = localYmd.split('-').map(Number);
  if (calendar === 'jalali') {
    const j = jalaali.toJalaali(gy, gm, gd);
    return { year: j.jy, month: j.jm };
  }
  return { year: gy, month: gm };
}

export function resolveReportRange(
  input: DateRangeInput,
  now: Date = new Date()
): ResolvedDateRange {
  const timezone = validateTimezone(input.timezone);
  const calendar: FinanceCalendar = input.calendar === 'jalali' ? 'jalali' : 'gregorian';

  let from: Date;
  let to: Date;
  let label: string;

  if (input.period) {
    if (!PERIOD_REGEX.test(input.period.trim())) {
      throw new AppError('period must use YYYY-MM format', httpStatus.BAD_REQUEST, {
        code: 'INVALID_PERIOD',
      });
    }
    const [y, m] = input.period.trim().split('-').map(Number);
    from = getMonthStartUtc(y, m, timezone, calendar);
    const next = addMonths(y, m, 1);
    to = getMonthStartUtc(next.year, next.month, timezone, calendar);
    label = `${y}-${String(m).padStart(2, '0')}`;
  } else if (input.year !== undefined) {
    const year = Number(input.year);
    if (!Number.isInteger(year) || year < 1300 || year > 2500) {
      throw new AppError('Invalid year parameter', httpStatus.BAD_REQUEST, {
        code: 'INVALID_YEAR',
      });
    }
    if (input.month !== undefined) {
      const month = Number(input.month);
      from = getMonthStartUtc(year, month, timezone, calendar);
      const next = addMonths(year, month, 1);
      to = getMonthStartUtc(next.year, next.month, timezone, calendar);
      label = `${year}-${String(month).padStart(2, '0')}`;
    } else {
      from = getMonthStartUtc(year, 1, timezone, calendar);
      to = getMonthStartUtc(year + 1, 1, timezone, calendar);
      label = String(year);
    }
  } else if (input.from || input.to) {
    const currentLocal = getLocalYearMonth(now, timezone, calendar);
    from = input.from
      ? parseBoundaryDate(input.from, timezone, false)
      : getMonthStartUtc(currentLocal.year, 1, timezone, calendar);
    to = input.to ? parseBoundaryDate(input.to, timezone, true) : now;
    label = `${formatInTimeZone(from, timezone, 'yyyy-MM-dd')}..${formatInTimeZone(
      new Date(Math.max(from.getTime(), to.getTime() - 1)),
      timezone,
      'yyyy-MM-dd'
    )}`;
  } else {
    const currentLocal = getLocalYearMonth(now, timezone, calendar);
    from = getMonthStartUtc(currentLocal.year, currentLocal.month, timezone, calendar);
    const next = addMonths(currentLocal.year, currentLocal.month, 1);
    to = getMonthStartUtc(next.year, next.month, timezone, calendar);
    label = `${currentLocal.year}-${String(currentLocal.month).padStart(2, '0')}`;
  }

  if (to.getTime() <= from.getTime()) {
    throw new AppError('`to` must be strictly after `from`', httpStatus.BAD_REQUEST, {
      code: 'INVALID_DATE_RANGE',
    });
  }

  const spanDays = (to.getTime() - from.getTime()) / 86_400_000;
  if (spanDays > FINANCE_MAX_RANGE_DAYS) {
    throw new AppError('Requested date range exceeds maximum of 5 years.', httpStatus.BAD_REQUEST, {
      code: 'DATE_RANGE_TOO_LARGE',
    });
  }

  return { from, to, timezone, calendar, label };
}

export interface MonthBucket {
  year: number;
  month: number;
  label: string;
  from: Date;
  to: Date;
}

export function buildMonthlyBuckets(range: ResolvedDateRange): MonthBucket[] {
  const startLocal = getLocalYearMonth(range.from, range.timezone, range.calendar);
  let cursor = { year: startLocal.year, month: startLocal.month };
  const buckets: MonthBucket[] = [];

  for (let i = 0; i < 62; i += 1) {
    const monthStart = getMonthStartUtc(cursor.year, cursor.month, range.timezone, range.calendar);
    if (monthStart.getTime() >= range.to.getTime()) {
      break;
    }
    const next = addMonths(cursor.year, cursor.month, 1);
    const monthEnd = getMonthStartUtc(next.year, next.month, range.timezone, range.calendar);
    const clampedFrom = monthStart < range.from ? range.from : monthStart;
    const clampedTo = monthEnd > range.to ? range.to : monthEnd;

    if (clampedTo > clampedFrom) {
      buckets.push({
        year: cursor.year,
        month: cursor.month,
        label: `${cursor.year}-${String(cursor.month).padStart(2, '0')}`,
        from: clampedFrom,
        to: clampedTo,
      });
    }
    cursor = next;
  }

  return buckets;
}

export function formatRangeMetadata(range: ResolvedDateRange) {
  return {
    from: range.from.toISOString(),
    toExclusive: range.to.toISOString(),
    toInclusive: new Date(range.to.getTime() - 1).toISOString(),
    timezone: range.timezone,
    calendar: range.calendar,
    label: range.label,
  };
}
