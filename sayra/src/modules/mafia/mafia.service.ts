import {
  MafiaBookingStatus,
  MafiaSessionStatus,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  Prisma,
  RefundStatus,
  SessionActorType,
  WalletTransactionType,
} from '@prisma/client';
import { addDays } from 'date-fns';
import { fromZonedTime } from 'date-fns-tz';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { normalizePhone } from '../../common/utils/phone';
import { prisma } from '../../config/prisma';
import { auditService } from '../audit/audit.station';
import {
  computeCommissionAmount,
  resolveEffectiveCommissionPolicy,
} from '../commissions/commission-calculator';
import { gamingCenterWalletStation } from '../gaming-center-wallet/gamingCenterWallet.station';
import { walletService } from '../wallet/wallet.station';
import {
  CancelMafiaBookingInput,
  CreateMafiaBookingInput,
  CreateMafiaSessionInput,
  ListMafiaBookingsQuery,
  ListMafiaSessionsQuery,
  PayMafiaBookingInput,
  UpdateMafiaBookingStatusInput,
  UpdateMafiaSessionInput,
  UpdateMafiaSessionStatusInput,
} from './mafia.validators';

export interface MafiaSessionCapacitySummary {
  totalCapacity: number;
  registeredSeats: number;
  heldSeats: number;
  usedSeats: number;
  remainingCapacity: number;
  isFull: boolean;
  hasMinimumPlayers: boolean;
}

function buildSessionTimestamps(
  sessionDate: string,
  startTime: string,
  endTime: string,
  timeZone: string = 'Asia/Tehran'
): { sessionDateObj: Date; startAt: Date; endAt: Date } {
  const sessionDateObj = new Date(`${sessionDate}T00:00:00.000Z`);
  const startAt = fromZonedTime(`${sessionDate} ${startTime}:00`, timeZone);
  let endAt = fromZonedTime(`${sessionDate} ${endTime}:00`, timeZone);
  if (endAt <= startAt) {
    endAt = addDays(endAt, 1);
  }
  return { sessionDateObj, startAt, endAt };
}

export function computeMafiaSessionCapacity(
  session: { totalCapacity: number; minPlayers: number },
  bookings: ReadonlyArray<{
    status: MafiaBookingStatus;
    seatsCount: number;
    holdExpiresAt?: Date | null;
  }>,
  now: Date = new Date()
): MafiaSessionCapacitySummary {
  let registeredSeats = 0;
  let heldSeats = 0;

  for (const booking of bookings) {
    if (
      booking.status === MafiaBookingStatus.CONFIRMED ||
      booking.status === MafiaBookingStatus.COMPLETED
    ) {
      registeredSeats += booking.seatsCount;
    } else if (
      booking.status === MafiaBookingStatus.HOLD &&
      (!booking.holdExpiresAt || booking.holdExpiresAt > now)
    ) {
      heldSeats += booking.seatsCount;
    }
  }

  const usedSeats = registeredSeats + heldSeats;
  const remainingCapacity = Math.max(0, session.totalCapacity - usedSeats);

  return {
    totalCapacity: session.totalCapacity,
    registeredSeats,
    heldSeats,
    usedSeats,
    remainingCapacity,
    isFull: remainingCapacity === 0,
    hasMinimumPlayers: registeredSeats >= session.minPlayers,
  };
}

async function lockMafiaSessionRow(sessionId: string, tx: Prisma.TransactionClient): Promise<void> {
  if (typeof (tx as { $queryRawUnsafe?: unknown }).$queryRawUnsafe === 'function') {
    await (tx as { $queryRawUnsafe: (q: string, ...args: unknown[]) => Promise<unknown> }).$queryRawUnsafe(
      'SELECT id FROM "MafiaSession" WHERE id = $1 FOR UPDATE',
      sessionId
    );
  }
}

function formatSessionWithCapacity<
  T extends {
    totalCapacity: number;
    minPlayers: number;
    bookings?: Array<{
      status: MafiaBookingStatus;
      seatsCount: number;
      holdExpiresAt?: Date | null;
    }>;
  },
>(session: T, now: Date = new Date()) {
  const capacity = computeMafiaSessionCapacity(session, session.bookings ?? [], now);
  return {
    ...session,
    ...capacity,
  };
}

async function syncSessionAutoStatus(
  sessionId: string,
  tx: Prisma.TransactionClient,
  now: Date = new Date()
): Promise<void> {
  const session = await tx.mafiaSession.findUnique({
    where: { id: sessionId },
    include: {
      bookings: {
        where: {
          status: {
            in: [
              MafiaBookingStatus.HOLD,
              MafiaBookingStatus.CONFIRMED,
              MafiaBookingStatus.COMPLETED,
            ],
          },
        },
        select: {
          status: true,
          seatsCount: true,
          holdExpiresAt: true,
        },
      },
    },
  });

  if (
    !session ||
    session.status === MafiaSessionStatus.CANCELLED ||
    session.status === MafiaSessionStatus.COMPLETED ||
    session.status === MafiaSessionStatus.IN_PROGRESS
  ) {
    return;
  }

  const capacity = computeMafiaSessionCapacity(session, session.bookings, now);
  let nextStatus: MafiaSessionStatus = MafiaSessionStatus.SCHEDULED;
  if (capacity.isFull) {
    nextStatus = MafiaSessionStatus.FULL;
  } else if (capacity.hasMinimumPlayers) {
    nextStatus = MafiaSessionStatus.CONFIRMED;
  }

  if (nextStatus !== session.status) {
    await tx.mafiaSession.update({
      where: { id: session.id },
      data: { status: nextStatus },
    });
  }
}

async function refundPaidBookingIfNeeded(
  booking: {
    id: string;
    gamingCenterId: string;
    customerAccountId: string | null;
    currency: string;
    settledToWalletAt: Date | null;
    payments?: Array<{
      id: string;
      amount: number;
      status: PaymentStatus;
      refundedAmount: number;
      currency: string;
    }>;
  },
  reason: string | undefined,
  tx: Prisma.TransactionClient
): Promise<number> {
  const paidPayments = (booking.payments ?? []).filter(
    (p) => p.status === PaymentStatus.PAID && p.amount > p.refundedAmount
  );

  let totalRefunded = 0;
  for (const payment of paidPayments) {
    const refundable = Math.max(0, payment.amount - payment.refundedAmount);
    if (refundable <= 0) continue;

    if (booking.customerAccountId) {
      await walletService.credit(
        booking.customerAccountId,
        refundable,
        WalletTransactionType.REFUND,
        payment.currency || booking.currency || 'IRR',
        undefined,
        reason || `بازگشت وجه لغو رزرو مافیا ${booking.id}`,
        tx
      );
    }

    if (typeof tx.refund?.create === 'function') {
      await tx.refund.create({
        data: {
          paymentId: payment.id,
          gamingCenterId: booking.gamingCenterId,
          customerAccountId: booking.customerAccountId,
          amount: refundable,
          currency: payment.currency || booking.currency || 'IRR',
          status: RefundStatus.SUCCESSFUL,
          reason: reason || 'لغو رزرو سانس مافیا',
          processedAt: new Date(),
        },
      });
    }

    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: PaymentStatus.REFUNDED,
        refundedAmount: payment.amount,
        refundedAt: new Date(),
      },
    });

    totalRefunded += refundable;
  }

  if (booking.settledToWalletAt) {
    await gamingCenterWalletStation.reverseMafiaBookingSettlement(booking.id, reason, tx);
  }

  return totalRefunded;
}

export const mafiaService = {
  async createSession(
    gamingCenterId: string,
    input: CreateMafiaSessionInput,
    actor: { id: string; actorType: SessionActorType },
    context?: { ip?: string; userAgent?: string }
  ) {
    const center = await prisma.gamingCenter.findUnique({
      where: { id: gamingCenterId },
      select: { id: true, timezone: true },
    });
    if (!center) {
      throw new AppError('GamingCenter not found', httpStatus.NOT_FOUND);
    }

    const { sessionDateObj, startAt, endAt } = buildSessionTimestamps(
      input.sessionDate,
      input.startTime,
      input.endTime,
      center.timezone || 'Asia/Tehran'
    );

    const created = await prisma.mafiaSession.create({
      data: {
        gamingCenterId,
        title: input.title,
        description: input.description ?? null,
        sessionDate: sessionDateObj,
        startTime: input.startTime,
        endTime: input.endTime,
        startAt,
        endAt,
        totalCapacity: input.totalCapacity,
        minPlayers: input.minPlayers ?? 6,
        pricePerPerson: input.pricePerPerson,
        currency: input.currency ?? 'IRR',
        isActive: input.isActive ?? true,
        status: MafiaSessionStatus.SCHEDULED,
      },
    });

    await auditService.log(
      gamingCenterId,
      actor,
      'MAFIA_SESSION_CREATE',
      { name: 'MafiaSession', id: created.id },
      { old: null, new: created },
      context
    );

    return formatSessionWithCapacity({ ...created, bookings: [] });
  },

  async listCenterSessions(gamingCenterId: string, query: ListMafiaSessionsQuery) {
    const now = new Date();
    const where: Prisma.MafiaSessionWhereInput = {
      gamingCenterId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
      ...(query.dateFrom || query.dateTo
        ? {
          sessionDate: {
            ...(query.dateFrom ? { gte: new Date(`${query.dateFrom}T00:00:00.000Z`) } : {}),
            ...(query.dateTo ? { lte: new Date(`${query.dateTo}T00:00:00.000Z`) } : {}),
          },
        }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [sessions, total] = await Promise.all([
      prisma.mafiaSession.findMany({
        where,
        orderBy: { startAt: 'asc' },
        skip,
        take: query.limit,
        include: {
          bookings: {
            where: {
              status: {
                in: [
                  MafiaBookingStatus.HOLD,
                  MafiaBookingStatus.CONFIRMED,
                  MafiaBookingStatus.COMPLETED,
                ],
              },
            },
            select: {
              status: true,
              seatsCount: true,
              holdExpiresAt: true,
            },
          },
          _count: {
            select: { bookings: true },
          },
        },
      }),
      prisma.mafiaSession.count({ where }),
    ]);

    return {
      data: sessions.map((s) => formatSessionWithCapacity(s, now)),
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  },

  async getCenterSessionById(gamingCenterId: string, sessionId: string) {
    const session = await prisma.mafiaSession.findFirst({
      where: { id: sessionId, gamingCenterId },
      include: {
        bookings: {
          orderBy: { createdAt: 'desc' },
          include: {
            payments: true,
          },
        },
      },
    });
    if (!session) {
      throw new AppError('Mafia session not found', httpStatus.NOT_FOUND);
    }

    return formatSessionWithCapacity(session);
  },

  async updateSession(
    gamingCenterId: string,
    sessionId: string,
    input: UpdateMafiaSessionInput,
    actor: { id: string; actorType: SessionActorType },
    context?: { ip?: string; userAgent?: string }
  ) {
    const existing = await prisma.mafiaSession.findFirst({
      where: { id: sessionId, gamingCenterId },
      include: {
        gamingCenter: { select: { timezone: true } },
        bookings: {
          where: {
            status: {
              in: [
                MafiaBookingStatus.HOLD,
                MafiaBookingStatus.CONFIRMED,
                MafiaBookingStatus.COMPLETED,
              ],
            },
          },
          select: {
            status: true,
            seatsCount: true,
            holdExpiresAt: true,
          },
        },
      },
    });
    if (!existing) {
      throw new AppError('Mafia session not found', httpStatus.NOT_FOUND);
    }

    const capacity = computeMafiaSessionCapacity(existing, existing.bookings);
    if (input.totalCapacity !== undefined && input.totalCapacity < capacity.usedSeats) {
      throw new AppError(
        `Cannot reduce totalCapacity below currently reserved/held seats (${capacity.usedSeats})`,
        httpStatus.CONFLICT
      );
    }

    const effectiveMinPlayers = input.minPlayers ?? existing.minPlayers;
    const effectiveTotalCapacity = input.totalCapacity ?? existing.totalCapacity;
    if (effectiveMinPlayers > effectiveTotalCapacity) {
      throw new AppError('minPlayers cannot exceed totalCapacity', httpStatus.BAD_REQUEST);
    }

    const dateStr =
      input.sessionDate ?? existing.sessionDate.toISOString().slice(0, 10);
    const startStr = input.startTime ?? existing.startTime;
    const endStr = input.endTime ?? existing.endTime;
    const { sessionDateObj, startAt, endAt } = buildSessionTimestamps(
      dateStr,
      startStr,
      endStr,
      existing.gamingCenter?.timezone || 'Asia/Tehran'
    );

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.mafiaSession.update({
        where: { id: existing.id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.sessionDate !== undefined ? { sessionDate: sessionDateObj } : {}),
          ...(input.startTime !== undefined ? { startTime: input.startTime } : {}),
          ...(input.endTime !== undefined ? { endTime: input.endTime } : {}),
          ...(input.sessionDate !== undefined ||
          input.startTime !== undefined ||
          input.endTime !== undefined
            ? { startAt, endAt }
            : {}),
          ...(input.totalCapacity !== undefined ? { totalCapacity: input.totalCapacity } : {}),
          ...(input.minPlayers !== undefined ? { minPlayers: input.minPlayers } : {}),
          ...(input.pricePerPerson !== undefined ? { pricePerPerson: input.pricePerPerson } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        },
        include: {
          bookings: {
            where: {
              status: {
                in: [
                  MafiaBookingStatus.HOLD,
                  MafiaBookingStatus.CONFIRMED,
                  MafiaBookingStatus.COMPLETED,
                ],
              },
            },
            select: {
              status: true,
              seatsCount: true,
              holdExpiresAt: true,
            },
          },
        },
      });
      await syncSessionAutoStatus(row.id, tx);
      return row;
    });

    await auditService.log(
      gamingCenterId,
      actor,
      'MAFIA_SESSION_UPDATE',
      { name: 'MafiaSession', id: existing.id },
      { old: existing, new: updated },
      context
    );

    return formatSessionWithCapacity(updated);
  },

  async updateSessionStatus(
    gamingCenterId: string,
    sessionId: string,
    input: UpdateMafiaSessionStatusInput,
    actor: { id: string; actorType: SessionActorType },
    context?: { ip?: string; userAgent?: string }
  ) {
    const updated = await prisma.$transaction(async (tx) => {
      await lockMafiaSessionRow(sessionId, tx);

      const session = await tx.mafiaSession.findFirst({
        where: { id: sessionId, gamingCenterId },
        include: {
          bookings: {
            include: { payments: true },
          },
        },
      });
      if (!session) {
        throw new AppError('Mafia session not found', httpStatus.NOT_FOUND);
      }

      const nextStatus = input.status ?? session.status;
      const nextIsActive =
        input.isActive !== undefined
          ? input.isActive
          : nextStatus === MafiaSessionStatus.CANCELLED
            ? false
            : session.isActive;

      if (nextStatus === MafiaSessionStatus.CANCELLED) {
        for (const booking of session.bookings) {
          if (
            booking.status === MafiaBookingStatus.HOLD ||
            booking.status === MafiaBookingStatus.CONFIRMED
          ) {
            const refundedAmount = await refundPaidBookingIfNeeded(
              booking,
              input.cancellationReason || 'لغو سانس مافیا توسط گیم‌نت',
              tx
            );
            await tx.mafiaBooking.update({
              where: { id: booking.id },
              data: {
                status: MafiaBookingStatus.CANCELLED,
                cancelledAt: new Date(),
                cancellationReason:
                  input.cancellationReason || 'لغو سانس مافیا توسط گیم‌نت',
                refundedAmount,
              },
            });
          }
        }
      }

      return tx.mafiaSession.update({
        where: { id: session.id },
        data: {
          status: nextStatus,
          isActive: nextIsActive,
        },
        include: {
          bookings: {
            where: {
              status: {
                in: [
                  MafiaBookingStatus.HOLD,
                  MafiaBookingStatus.CONFIRMED,
                  MafiaBookingStatus.COMPLETED,
                ],
              },
            },
            select: {
              status: true,
              seatsCount: true,
              holdExpiresAt: true,
            },
          },
        },
      });
    });

    await auditService.log(
      gamingCenterId,
      actor,
      'MAFIA_SESSION_STATUS_UPDATE',
      { name: 'MafiaSession', id: sessionId },
      { old: null, new: updated },
      context
    );

    return formatSessionWithCapacity(updated);
  },

  async deleteSession(
    gamingCenterId: string,
    sessionId: string,
    actor: { id: string; actorType: SessionActorType },
    context?: { ip?: string; userAgent?: string }
  ) {
    const existing = await prisma.mafiaSession.findFirst({
      where: { id: sessionId, gamingCenterId },
      include: {
        bookings: {
          where: {
            status: {
              in: [MafiaBookingStatus.HOLD, MafiaBookingStatus.CONFIRMED],
            },
          },
          select: { id: true, status: true, holdExpiresAt: true },
        },
      },
    });
    if (!existing) {
      throw new AppError('Mafia session not found', httpStatus.NOT_FOUND);
    }

    const now = new Date();
    const hasActiveBookings = existing.bookings.some(
      (b) =>
        b.status === MafiaBookingStatus.CONFIRMED ||
        (b.status === MafiaBookingStatus.HOLD && (!b.holdExpiresAt || b.holdExpiresAt > now))
    );
    if (hasActiveBookings) {
      throw new AppError(
        'Cannot delete a Mafia session with active bookings. Cancel the session first.',
        httpStatus.CONFLICT
      );
    }

    await prisma.mafiaSession.delete({ where: { id: existing.id } });

    await auditService.log(
      gamingCenterId,
      actor,
      'MAFIA_SESSION_DELETE',
      { name: 'MafiaSession', id: existing.id },
      { old: existing, new: null },
      context
    );
  },

  async listCenterBookings(gamingCenterId: string, query: ListMafiaBookingsQuery) {
    const where: Prisma.MafiaBookingWhereInput = {
      gamingCenterId,
      ...(query.mafiaSessionId ? { mafiaSessionId: query.mafiaSessionId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.search
        ? {
          OR: [
            { customerName: { contains: query.search, mode: 'insensitive' } },
            { customerPhone: { contains: query.search } },
          ],
        }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [bookings, total] = await Promise.all([
      prisma.mafiaBooking.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.limit,
        include: {
          mafiaSession: {
            select: {
              id: true,
              title: true,
              sessionDate: true,
              startTime: true,
              endTime: true,
              status: true,
            },
          },
          payments: true,
        },
      }),
      prisma.mafiaBooking.count({ where }),
    ]);

    return {
      data: bookings,
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  },

  async updateBookingStatus(
    gamingCenterId: string,
    bookingId: string,
    input: UpdateMafiaBookingStatusInput,
    actor: { id: string; actorType: SessionActorType },
    context?: { ip?: string; userAgent?: string }
  ) {
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.mafiaBooking.findFirst({
        where: { id: bookingId, gamingCenterId },
        include: { payments: true },
      });
      if (!existing) {
        throw new AppError('Mafia booking not found', httpStatus.NOT_FOUND);
      }

      await lockMafiaSessionRow(existing.mafiaSessionId, tx);

      const now = new Date();
      let settledToWalletAt = existing.settledToWalletAt;
      let refundedAmount = existing.refundedAmount;

      if (input.status === MafiaBookingStatus.COMPLETED && !settledToWalletAt) {
        const hasPaid = existing.payments.some((p) => p.status === PaymentStatus.PAID);
        if (hasPaid && existing.netPayoutAmount > 0) {
          await gamingCenterWalletStation.creditMafiaBookingSettlement(
            {
              gamingCenterId,
              mafiaBookingId: existing.id,
              grossAmount: existing.totalAmount,
              commissionAmount: existing.commissionAmount,
              netAmount: existing.netPayoutAmount,
              currency: existing.currency,
            },
            tx
          );
          settledToWalletAt = now;
        }
      }

      if (input.status === MafiaBookingStatus.CANCELLED) {
        refundedAmount = await refundPaidBookingIfNeeded(
          existing,
          input.cancellationReason || 'لغو رزرو مافیا توسط گیم‌نت',
          tx
        );
      }

      const row = await tx.mafiaBooking.update({
        where: { id: existing.id },
        data: {
          status: input.status,
          ...(input.status === MafiaBookingStatus.CONFIRMED && !existing.confirmedAt
            ? { confirmedAt: now, holdExpiresAt: null }
            : {}),
          ...(input.status === MafiaBookingStatus.COMPLETED
            ? { completedAt: now, settledToWalletAt }
            : {}),
          ...(input.status === MafiaBookingStatus.CANCELLED
            ? {
              cancelledAt: now,
              cancellationReason: input.cancellationReason ?? null,
              refundedAmount,
            }
            : {}),
        },
        include: { payments: true },
      });

      await syncSessionAutoStatus(existing.mafiaSessionId, tx, now);
      return row;
    });

    await auditService.log(
      gamingCenterId,
      actor,
      'MAFIA_BOOKING_STATUS_UPDATE',
      { name: 'MafiaBooking', id: bookingId },
      { old: null, new: updated },
      context
    );

    return updated;
  },

  async listPublicSessions(gamingCenterId: string, query: ListMafiaSessionsQuery) {
    const now = new Date();
    const where: Prisma.MafiaSessionWhereInput = {
      gamingCenterId,
      isActive: true,
      status: {
        notIn: [MafiaSessionStatus.CANCELLED, MafiaSessionStatus.COMPLETED],
      },
      endAt: { gt: now },
      ...(query.dateFrom || query.dateTo
        ? {
          sessionDate: {
            ...(query.dateFrom ? { gte: new Date(`${query.dateFrom}T00:00:00.000Z`) } : {}),
            ...(query.dateTo ? { lte: new Date(`${query.dateTo}T00:00:00.000Z`) } : {}),
          },
        }
        : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [sessions, total] = await Promise.all([
      prisma.mafiaSession.findMany({
        where,
        orderBy: { startAt: 'asc' },
        skip,
        take: query.limit,
        include: {
          bookings: {
            where: {
              status: {
                in: [
                  MafiaBookingStatus.HOLD,
                  MafiaBookingStatus.CONFIRMED,
                  MafiaBookingStatus.COMPLETED,
                ],
              },
            },
            select: {
              status: true,
              seatsCount: true,
              holdExpiresAt: true,
            },
          },
        },
      }),
      prisma.mafiaSession.count({ where }),
    ]);

    return {
      data: sessions.map((s) => {
        const formatted = formatSessionWithCapacity(s, now);
        return {
          id: formatted.id,
          gamingCenterId: formatted.gamingCenterId,
          title: formatted.title,
          description: formatted.description,
          sessionDate: formatted.sessionDate,
          startTime: formatted.startTime,
          endTime: formatted.endTime,
          startAt: formatted.startAt,
          endAt: formatted.endAt,
          totalCapacity: formatted.totalCapacity,
          minPlayers: formatted.minPlayers,
          registeredSeats: formatted.registeredSeats,
          heldSeats: formatted.heldSeats,
          remainingCapacity: formatted.remainingCapacity,
          isFull: formatted.isFull,
          hasMinimumPlayers: formatted.hasMinimumPlayers,
          pricePerPerson: formatted.pricePerPerson,
          currency: formatted.currency,
          status: formatted.status,
        };
      }),
      meta: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: Math.ceil(total / query.limit) || 1,
      },
    };
  },

  async createBooking(
    sessionId: string,
    input: CreateMafiaBookingInput,
    options: { gamingCenterId?: string; customerAccountId?: string } = {}
  ) {
    const now = new Date();
    const normalizedPhone = normalizePhone(input.customerPhone);
    const holdExpiresAt = new Date(now.getTime() + (input.holdMinutes ?? 15) * 60_000);

    return prisma.$transaction(async (tx) => {
      // Row-level lock on MafiaSession prevents concurrent overbooking
      await lockMafiaSessionRow(sessionId, tx);

      const session = await tx.mafiaSession.findFirst({
        where: {
          id: sessionId,
          ...(options.gamingCenterId ? { gamingCenterId: options.gamingCenterId } : {}),
        },
        include: {
          bookings: {
            where: {
              status: {
                in: [
                  MafiaBookingStatus.HOLD,
                  MafiaBookingStatus.CONFIRMED,
                  MafiaBookingStatus.COMPLETED,
                ],
              },
            },
            select: {
              status: true,
              seatsCount: true,
              holdExpiresAt: true,
            },
          },
        },
      });

      if (!session) {
        throw new AppError('Mafia session not found', httpStatus.NOT_FOUND);
      }
      if (
        !session.isActive ||
        session.status === MafiaSessionStatus.CANCELLED ||
        session.status === MafiaSessionStatus.COMPLETED
      ) {
        throw new AppError('Mafia session is not open for booking', httpStatus.BAD_REQUEST);
      }
      if (session.endAt <= now) {
        throw new AppError('Mafia session has already ended', httpStatus.BAD_REQUEST);
      }

      const capacity = computeMafiaSessionCapacity(session, session.bookings, now);
      if (input.seatsCount > capacity.remainingCapacity) {
        throw new AppError(
          `Not enough remaining capacity. Available seats: ${capacity.remainingCapacity}`,
          httpStatus.CONFLICT
        );
      }

      const totalAmount = input.seatsCount * session.pricePerPerson;
      const policy = await resolveEffectiveCommissionPolicy(session.gamingCenterId, tx);
      const commissionAmount =
        policy && policy.isActive
          ? computeCommissionAmount(totalAmount, policy, false)
          : 0;
      const netPayoutAmount = Math.max(0, totalAmount - commissionAmount);

      let customerProfileId: string | null = null;
      if (options.customerAccountId && typeof tx.customerProfile?.findUnique === 'function') {
        const profile = await tx.customerProfile.findUnique({
          where: {
            gamingCenterId_customerAccountId: {
              gamingCenterId: session.gamingCenterId,
              customerAccountId: options.customerAccountId,
            },
          },
          select: { id: true },
        });
        customerProfileId = profile?.id ?? null;
      }

      const booking = await tx.mafiaBooking.create({
        data: {
          mafiaSessionId: session.id,
          gamingCenterId: session.gamingCenterId,
          customerAccountId: options.customerAccountId ?? null,
          customerProfileId,
          customerName: input.customerName,
          customerPhone: normalizedPhone,
          seatsCount: input.seatsCount,
          pricePerPerson: session.pricePerPerson,
          totalAmount,
          commissionAmount,
          netPayoutAmount,
          currency: session.currency,
          status: MafiaBookingStatus.HOLD,
          holdExpiresAt,
          notes: input.notes ?? null,
        },
      });

      return {
        booking,
        remainingCapacityAfterHold: capacity.remainingCapacity - input.seatsCount,
      };
    });
  },

  async payBooking(
    bookingId: string,
    input: PayMafiaBookingInput,
    options: { customerAccountId?: string } = {}
  ) {
    const now = new Date();

    return prisma.$transaction(async (tx) => {
      const existing = await tx.mafiaBooking.findUnique({
        where: { id: bookingId },
        include: { payments: true, mafiaSession: true },
      });
      if (!existing) {
        throw new AppError('Mafia booking not found', httpStatus.NOT_FOUND);
      }

      await lockMafiaSessionRow(existing.mafiaSessionId, tx);

      if (existing.status === MafiaBookingStatus.CONFIRMED) {
        return { booking: existing, payment: existing.payments[0] ?? null };
      }

      if (existing.status !== MafiaBookingStatus.HOLD) {
        throw new AppError(
          `Cannot pay for booking with status ${existing.status}`,
          httpStatus.BAD_REQUEST
        );
      }

      if (existing.holdExpiresAt && existing.holdExpiresAt <= now) {
        await tx.mafiaBooking.update({
          where: { id: existing.id },
          data: { status: MafiaBookingStatus.EXPIRED },
        });
        throw new AppError('Booking hold has expired', httpStatus.GONE);
      }

      const amount = existing.totalAmount;
      const effectiveCustomerAccountId =
        options.customerAccountId ?? existing.customerAccountId ?? undefined;

      if (input.method === PaymentMethod.WALLET && amount > 0) {
        if (!effectiveCustomerAccountId) {
          throw new AppError(
            'Authenticated customer account is required for wallet payment',
            httpStatus.UNAUTHORIZED
          );
        }
        const account = await tx.customerAccount.findUnique({
          where: { id: effectiveCustomerAccountId },
          select: { id: true, walletBalance: true },
        });
        if (!account || account.walletBalance < amount) {
          throw new AppError('Insufficient customer wallet balance', httpStatus.BAD_REQUEST);
        }

        await tx.customerAccount.update({
          where: { id: account.id },
          data: { walletBalance: { decrement: amount } },
        });

        await tx.walletTransaction.create({
          data: {
            customerAccountId: account.id,
            amount: -amount,
            walletDelta: -amount,
            reservedDelta: 0,
            type: WalletTransactionType.RESERVATION_PAYMENT,
            currency: existing.currency,
            note: `پرداخت رزرو مافیا ${existing.id}`,
            idempotencyKey: `mafia_wallet_pay:${existing.id}`,
          },
        });
      }

      const isImmediatePaid =
        amount === 0 ||
        input.method === PaymentMethod.WALLET ||
        input.provider === PaymentProvider.MANUAL;

      const payment = await tx.payment.create({
        data: {
          gamingCenterId: existing.gamingCenterId,
          mafiaBookingId: existing.id,
          amount,
          currency: existing.currency,
          method: input.method,
          provider: input.provider,
          status: isImmediatePaid ? PaymentStatus.PAID : PaymentStatus.INITIATED,
          paidAt: isImmediatePaid ? now : null,
          referenceCode: input.referenceCode ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          walletAmount: input.method === PaymentMethod.WALLET ? amount : 0,
        },
      });

      const updatedBooking = isImmediatePaid
        ? await tx.mafiaBooking.update({
          where: { id: existing.id },
          data: {
            status: MafiaBookingStatus.CONFIRMED,
            confirmedAt: now,
            holdExpiresAt: null,
          },
          include: { payments: true, mafiaSession: true },
        })
        : existing;

      if (isImmediatePaid) {
        await syncSessionAutoStatus(existing.mafiaSessionId, tx, now);
      }

      return { booking: updatedBooking, payment };
    });
  },

  async getBookingById(
    bookingId: string,
    options: { customerAccountId?: string } = {}
  ) {
    const booking = await prisma.mafiaBooking.findUnique({
      where: { id: bookingId },
      include: {
        mafiaSession: true,
        payments: true,
      },
    });
    if (!booking) {
      throw new AppError('Mafia booking not found', httpStatus.NOT_FOUND);
    }
    if (
      options.customerAccountId &&
      booking.customerAccountId &&
      booking.customerAccountId !== options.customerAccountId
    ) {
      throw new AppError('Forbidden', httpStatus.FORBIDDEN);
    }
    return booking;
  },

  async listCustomerBookings(customerAccountId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;
    const [bookings, total] = await Promise.all([
      prisma.mafiaBooking.findMany({
        where: { customerAccountId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          mafiaSession: true,
          payments: true,
        },
      }),
      prisma.mafiaBooking.count({ where: { customerAccountId } }),
    ]);

    return {
      data: bookings,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  },

  async cancelCustomerBooking(
    bookingId: string,
    input: CancelMafiaBookingInput,
    options: { customerAccountId?: string } = {}
  ) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.mafiaBooking.findUnique({
        where: { id: bookingId },
        include: { payments: true },
      });
      if (!existing) {
        throw new AppError('Mafia booking not found', httpStatus.NOT_FOUND);
      }

      if (options.customerAccountId) {
        if (existing.customerAccountId !== options.customerAccountId) {
          throw new AppError('Forbidden', httpStatus.FORBIDDEN);
        }
      } else if (input.customerPhone) {
        if (normalizePhone(input.customerPhone) !== existing.customerPhone) {
          throw new AppError('Phone number does not match booking', httpStatus.FORBIDDEN);
        }
      } else {
        throw new AppError('Authentication or matching customerPhone is required', httpStatus.UNAUTHORIZED);
      }

      if (
        existing.status !== MafiaBookingStatus.HOLD &&
        existing.status !== MafiaBookingStatus.CONFIRMED
      ) {
        throw new AppError(
          `Cannot cancel booking with status ${existing.status}`,
          httpStatus.BAD_REQUEST
        );
      }

      await lockMafiaSessionRow(existing.mafiaSessionId, tx);

      const refundedAmount = await refundPaidBookingIfNeeded(
        existing,
        input.reason || 'لغو رزرو مافیا توسط کاربر',
        tx
      );

      const updated = await tx.mafiaBooking.update({
        where: { id: existing.id },
        data: {
          status: MafiaBookingStatus.CANCELLED,
          cancelledAt: new Date(),
          cancellationReason: input.reason ?? null,
          refundedAmount,
        },
        include: { payments: true },
      });

      await syncSessionAutoStatus(existing.mafiaSessionId, tx);
      return updated;
    });
  },
};
