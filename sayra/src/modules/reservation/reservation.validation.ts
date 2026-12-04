import { addMinutes, addDays, isBefore } from 'date-fns';
import { formatInTimeZone, fromZonedTime, toZonedTime } from 'date-fns-tz';
import { Prisma, SessionActorType, UserRole } from '@prisma/client';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';
import { getZonedStartAndEnd } from '../../common/utils/date';
import { normalizePhone } from '../../common/utils/phone';
import { prisma } from '../../config/prisma';
import { RequestActor } from '../../types/express';

/**
 * Validates whether a requested reservation start time meets the minimum advance booking lead time.
 */
export const validateLeadTime = (
  startTime: Date,
  minLeadTimeMinutes: number = 30,
  now: Date = new Date()
): void => {
  const minAllowedTime = addMinutes(now, minLeadTimeMinutes);
  if (isBefore(startTime, minAllowedTime)) {
    throw new AppError(
      `Reservation must be booked at least ${minLeadTimeMinutes} minutes in advance.`,
      httpStatus.BAD_REQUEST,
      { code: 'LEAD_TIME_TOO_SHORT' }
    );
  }
};

/**
 * Validates whether the requested timezone string is valid.
 * Falls back to 'Asia/Tehran' or 'UTC' if invalid.
 */
export const resolveValidTimeZone = (timeZone?: string | null): string => {
  if (!timeZone) return 'UTC';
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
};

export interface OperatingHoursOptions {
  timeZone?: string | null;
  openingTime?: string | null;
  closingTime?: string | null;
  closedDays?: number[];
  schedules?: Array<{
    dayOfWeek: number;
    startTime?: string | null;
    endTime?: string | null;
    isClosed: boolean;
  }>;
  closures?: Array<{
    id?: string;
    title?: string | null;
    reason?: string | null;
    startDate: Date;
    endDate: Date;
  }>;
}

/**
 * Validates that a reservation interval falls strictly within the site's operating hours and not on closed days or exceptional closures.
 */
export const validateOperatingHours = (
  startTime: Date,
  endTime: Date,
  rawWorkStart?: string | null | OperatingHoursOptions,
  rawWorkEnd?: string | null,
  rawTimeZone?: string | null
): void => {
  let options: OperatingHoursOptions = {};

  if (rawWorkStart && typeof rawWorkStart === 'object' && ('schedules' in rawWorkStart || 'closures' in rawWorkStart || 'timeZone' in rawWorkStart || 'openingTime' in rawWorkStart)) {
    options = rawWorkStart;
  } else {
    options = {
      openingTime: (rawWorkStart as string) || null,
      closingTime: rawWorkEnd || null,
      timeZone: rawTimeZone || null,
    };
  }

  const timeZone = resolveValidTimeZone(options.timeZone);

  // 1. Check exceptional closures
  if (options.closures && options.closures.length > 0) {
    for (const closure of options.closures) {
      const cStart = new Date(closure.startDate);
      const cEnd = new Date(closure.endDate);
      // Overlap condition: startTime < cEnd && endTime > cStart
      if (startTime < cEnd && endTime > cStart) {
        throw new AppError(
          closure.reason ? `Center is closed: ${closure.reason}` : 'Selected time overlaps with a temporary closure.',
          httpStatus.CONFLICT,
          { code: 'CENTER_CLOSED', details: { closure } }
        );
      }
    }
  }

  // 2. Determine dayOfWeek in the center's local timezone
  const zonedStartTime = toZonedTime(startTime, timeZone);
  const dayOfWeek = zonedStartTime.getDay(); // 0 = Sunday, 1 = Monday, ..., 6 = Saturday
  const startDayStr = formatInTimeZone(startTime, timeZone, 'yyyy-MM-dd');

  let dayOpeningTime = options.openingTime;
  let dayClosingTime = options.closingTime;
  let isClosedDay = options.closedDays?.includes(dayOfWeek) ?? false;

  // If specific day schedule is defined in schedules, it overrides default opening/closing/closedDays
  if (options.schedules && options.schedules.length > 0) {
    const specificSchedule = options.schedules.find((s) => s.dayOfWeek === dayOfWeek);
    if (specificSchedule) {
      if (specificSchedule.isClosed) {
        isClosedDay = true;
      } else {
        isClosedDay = false;
        dayOpeningTime = specificSchedule.startTime || dayOpeningTime;
        dayClosingTime = specificSchedule.endTime || dayClosingTime;
      }
    }
  }

  if (isClosedDay) {
    throw new AppError('Center is closed on the selected day.', httpStatus.CONFLICT, {
      code: 'CENTER_CLOSED',
    });
  }

  if (!dayOpeningTime || !dayClosingTime) {
    // 24/7 if no opening/closing time is configured
    return;
  }

  const parseMins = (str: string) => {
    const [h, m] = str.split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };

  const startMins = parseMins(dayOpeningTime);
  let endMins = parseMins(dayClosingTime);
  if (endMins === 0 && (dayClosingTime === '00:00' || dayClosingTime === '24:00')) {
    endMins = 24 * 60;
  }

  if (startMins === endMins) {
    // 24 hours open
    return;
  }

  const opStartToday = fromZonedTime(`${startDayStr} ${dayOpeningTime}:00`, timeZone);

  if (endMins > startMins) {
    // Same-day operating shift (e.g. 09:00 to 23:00)
    const opEndToday = dayClosingTime === '24:00' || dayClosingTime === '00:00'
      ? addDays(fromZonedTime(`${startDayStr} 00:00:00`, timeZone), 1)
      : fromZonedTime(`${startDayStr} ${dayClosingTime}:00`, timeZone);

    const isContainedToday = startTime >= opStartToday && endTime <= opEndToday;
    if (!isContainedToday) {
      throw new AppError('Selected time is outside center operating hours.', httpStatus.CONFLICT, {
        code: 'CENTER_CLOSED',
      });
    }
  } else {
    // Overnight / day-crossing shift (e.g. 18:00 to 02:00 next day)
    const opEndToday = addDays(fromZonedTime(`${startDayStr} ${dayClosingTime}:00`, timeZone), 1);

    const opStartPrev = addDays(opStartToday, -1);
    const opEndPrev = addDays(opEndToday, -1);

    const isContainedToday = startTime >= opStartToday && endTime <= opEndToday;
    const isContainedPrev = startTime >= opStartPrev && endTime <= opEndPrev;

    if (!isContainedToday && !isContainedPrev) {
      throw new AppError('Selected time is outside center operating hours.', httpStatus.CONFLICT, {
        code: 'CENTER_CLOSED',
      });
    }
  }
};

/**
 * Validates station active status and absence of overlapping maintenance windows.
 */
export const validateStationAvailability = (
  station: { id: string; name: string; isActive?: boolean } | null,
  maintenances?: { id: string; startTime: Date; endTime: Date | null; reason: string }[] | null
): void => {
  if (!station || station.isActive === false) {
    throw new AppError('GameStation not found or is not active.', httpStatus.NOT_FOUND, {
      code: 'STATION_INACTIVE',
    });
  }

  const safeMaintenances = maintenances || [];
  if (safeMaintenances.length > 0) {
    throw new AppError('Station is under maintenance during the requested time.', httpStatus.CONFLICT, {
      code: 'STATION_UNDER_MAINTENANCE',
    });
  }
};

export const DEFAULT_CANCELLATION_WINDOW_MINUTES = 15;

/**
 * Resolves cancellation cutoff window in minutes from settings.
 * Prefers explicit cancellationWindowMinutes, falls back to legacy cancellationHours * 60,
 * and defaults to 15 minutes when neither is set.
 */
export const resolveCancellationWindowMinutes = (
  settings?: {
    cancellationWindowMinutes?: number | null;
    cancellationHours?: number | null;
  } | null
): number => {
  if (
    typeof settings?.cancellationWindowMinutes === 'number' &&
    !Number.isNaN(settings.cancellationWindowMinutes) &&
    settings.cancellationWindowMinutes >= 0
  ) {
    return settings.cancellationWindowMinutes;
  }

  if (
    typeof settings?.cancellationHours === 'number' &&
    !Number.isNaN(settings.cancellationHours) &&
    settings.cancellationHours >= 0
  ) {
    return settings.cancellationHours * 60;
  }

  return DEFAULT_CANCELLATION_WINDOW_MINUTES;
};

/**
 * Validates whether cancellation is permitted prior to reservation start time.
 * Cancellation is allowed if current time is at least cancellationWindowMinutes before startTime.
 */
export const validateCancellationWindowMinutes = (
  startTime: Date,
  cancellationWindowMinutes: number = DEFAULT_CANCELLATION_WINDOW_MINUTES,
  now: Date = new Date()
): void => {
  const deadline = new Date(startTime.getTime() - cancellationWindowMinutes * 60 * 1000);
  if (now.getTime() > deadline.getTime()) {
    const isExactHours = cancellationWindowMinutes >= 60 && cancellationWindowMinutes % 60 === 0;
    const durationLabel = isExactHours
      ? `${cancellationWindowMinutes / 60} ${cancellationWindowMinutes / 60 === 1 ? 'hour' : 'hours'}`
      : `${cancellationWindowMinutes} ${cancellationWindowMinutes === 1 ? 'minute' : 'minutes'}`;

    throw new AppError(
      `Reservations can only be cancelled at least ${durationLabel} before start time.`,
      httpStatus.BAD_REQUEST,
      {
        code: 'CANCELLATION_DEADLINE_EXCEEDED',
        details: {
          cancellationWindowMinutes,
          deadline: deadline.toISOString(),
        },
      }
    );
  }
};

/**
 * Validates whether cancellation is permitted prior to reservation start time.
 * Cancellation is allowed if current time is at least cancellationHours before startTime.
 */
export const validateCancellationDeadline = (
  startTime: Date,
  cancellationHours: number = 2,
  now: Date = new Date()
): void => {
  validateCancellationWindowMinutes(startTime, cancellationHours * 60, now);
};

/**
 * Validates staff shift coverage for a reservation.
 */
export const validateStaffShiftHours = (
  staffShift: { startTime: string; endTime: string } | null,
  startTime: Date,
  endTime: Date,
  timeZone: string
): void => {
  if (!staffShift || !staffShift.startTime || !staffShift.endTime) {
    throw new AppError('Selected time is not available.', httpStatus.CONFLICT, {
      code: 'SLOT_NOT_AVAILABLE',
    });
  }

  const shiftStart = getZonedStartAndEnd(staffShift.startTime, startTime, timeZone);
  const shiftEnd = getZonedStartAndEnd(staffShift.endTime, startTime, timeZone);

  if (startTime.getTime() < shiftStart.getTime() || endTime.getTime() > shiftEnd.getTime()) {
    throw new AppError('Selected time is not available.', httpStatus.CONFLICT, {
      code: 'SLOT_NOT_AVAILABLE',
    });
  }
};

/**
 * Prevents gaming center managers/owners from booking slots via public online reservation
 * flows (whether at their own gaming center or any other gaming center).
 */
export const assertNotManagerPublicBooking = async (input: {
  actor?: RequestActor;
  customerPhone?: string;
  client?: Prisma.TransactionClient | typeof prisma;
}): Promise<void> => {
  const { actor, customerPhone, client } = input;
  const db = client ?? prisma;

  if (actor?.actorType === SessionActorType.USER && actor.role === UserRole.MANAGER) {
    throw new AppError(
      'Gaming center managers are not allowed to make online reservations.',
      httpStatus.FORBIDDEN,
      { code: 'MANAGER_BOOKING_NOT_ALLOWED' }
    );
  }

  const phones = new Set<string>();
  if (customerPhone) {
    const normalized = normalizePhone(customerPhone);
    if (normalized) phones.add(normalized);
  }

  if (
    actor?.actorType === SessionActorType.CUSTOMER &&
    actor.id &&
    typeof db?.customerAccount?.findUnique === 'function'
  ) {
    const actorCustomer = await db.customerAccount.findUnique({
      where: { id: actor.id },
      select: { phone: true },
    });
    if (actorCustomer?.phone) {
      const normalizedActorPhone = normalizePhone(actorCustomer.phone);
      if (normalizedActorPhone) phones.add(normalizedActorPhone);
    }
  }

  const phonesToCheck = Array.from(phones);
  if (phonesToCheck.length > 0 && typeof db?.user?.findFirst === 'function') {
    const matchingManager = await db.user.findFirst({
      where: {
        isActive: true,
        phone: { in: phonesToCheck },
        OR: [
          { role: UserRole.MANAGER },
          { managedGamingCenter: { isNot: null } },
        ],
      },
      select: { id: true },
    });

    if (matchingManager) {
      throw new AppError(
        'Gaming center managers are not allowed to make online reservations.',
        httpStatus.FORBIDDEN,
        { code: 'MANAGER_BOOKING_NOT_ALLOWED' }
      );
    }
  }
};
