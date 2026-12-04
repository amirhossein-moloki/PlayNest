/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { SessionActorType, UserRole } from '@prisma/client';
import { prisma } from '../../../../src/config/prisma';
import { assertNotManagerPublicBooking } from '../../../../src/modules/reservation/reservation.validation';
import { BookingHoldStation } from '../../../../src/modules/booking-hold/booking-hold.station';
import { reservationStation } from '../../../../src/modules/reservation/reservation.station';
import { GroupBookingStation } from '../../../../src/modules/group-booking/group-booking.station';
import { ReservationRepo } from '../../../../src/modules/reservation/reservation.repo';

jest.mock('../../../../src/config/prisma', () => ({
  prisma: {
    user: {
      findFirst: jest.fn(),
    },
    customerAccount: {
      findUnique: jest.fn(),
    },
  },
}));

const MockedPrisma = prisma as unknown as {
  user: { findFirst: jest.MockedFunction<any> };
  customerAccount: { findUnique: jest.MockedFunction<any> };
};

const activeCenter = {
  id: 'gc-other-center',
  slug: 'other-center',
  name: 'Other Center',
  isActive: true,
  settings: {
    allowOnlineBooking: true,
    requireOtpForPublicBooking: false,
    minAdvanceBookingMinutes: 0,
  },
};

describe('Manager Public Booking Guard (Global Across All Gaming Centers)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    MockedPrisma.user.findFirst.mockResolvedValue(null);
    MockedPrisma.customerAccount.findUnique.mockResolvedValue(null);
  });

  describe('assertNotManagerPublicBooking', () => {
    it('blocks SessionActorType.USER with role MANAGER immediately', async () => {
      await expect(
        assertNotManagerPublicBooking({
          actor: {
            id: 'mgr-1',
            actorType: SessionActorType.USER,
            role: UserRole.MANAGER,
            gamingCenterId: 'gc-own',
          },
          customerPhone: '09120000000',
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'MANAGER_BOOKING_NOT_ALLOWED',
      });
      expect(MockedPrisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('blocks guest or CustomerAccount when customerPhone matches an active manager phone', async () => {
      MockedPrisma.user.findFirst.mockResolvedValue({ id: 'mgr-user-1' });

      await expect(
        assertNotManagerPublicBooking({
          customerPhone: '0912 345 6789',
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'MANAGER_BOOKING_NOT_ALLOWED',
      });

      expect(MockedPrisma.user.findFirst).toHaveBeenCalledWith({
        where: {
          isActive: true,
          phone: { in: ['+989123456789'] },
          OR: [
            { role: UserRole.MANAGER },
            { managedGamingCenter: { isNot: null } },
          ],
        },
        select: { id: true },
      });
    });

    it('blocks authenticated CUSTOMER when their CustomerAccount phone matches a manager even if payload phone differs', async () => {
      MockedPrisma.customerAccount.findUnique.mockResolvedValue({
        phone: '+989123456789',
      });
      MockedPrisma.user.findFirst.mockResolvedValue({ id: 'mgr-user-1' });

      await expect(
        assertNotManagerPublicBooking({
          actor: {
            id: 'cust-acct-1',
            actorType: SessionActorType.CUSTOMER,
          },
          customerPhone: '09129998877',
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'MANAGER_BOOKING_NOT_ALLOWED',
      });

      expect(MockedPrisma.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            phone: { in: ['+989129998877', '+989123456789'] },
          }),
        })
      );
    });

    it('allows regular customers and guests whose phone does not belong to any manager', async () => {
      await expect(
        assertNotManagerPublicBooking({
          actor: {
            id: 'cust-regular',
            actorType: SessionActorType.CUSTOMER,
          },
          customerPhone: '09121112233',
        })
      ).resolves.toBeUndefined();
    });
  });

  describe('Enforcement across all public booking entrypoints', () => {
    const baseStartTime = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();

    it('blocks manager in BookingHoldStation.createBookingHold', async () => {
      jest
        .spyOn(ReservationRepo, 'findGamingCenterBySlugWithSettings')
        .mockResolvedValueOnce(activeCenter as any);

      await expect(
        BookingHoldStation.createBookingHold('other-center', {
          startTime: baseStartTime,
          durationMinutes: 60,
          items: [{ stationId: 'st-1' }],
          customer: { fullName: 'Manager User', phone: '09123456789' },
          actor: {
            id: 'mgr-1',
            actorType: SessionActorType.USER,
            role: UserRole.MANAGER,
            gamingCenterId: 'gc-own',
          },
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'MANAGER_BOOKING_NOT_ALLOWED',
      });
    });

    it('blocks manager in GroupBookingStation.createPublicGroupBooking', async () => {
      jest
        .spyOn(ReservationRepo, 'findGamingCenterBySlugWithSettings')
        .mockResolvedValueOnce(activeCenter as any);
      MockedPrisma.user.findFirst.mockResolvedValueOnce({ id: 'mgr-1' });

      await expect(
        GroupBookingStation.createPublicGroupBooking('other-center', {
          startTime: baseStartTime,
          durationMinutes: 60,
          items: [{ stationId: 'st-1' }],
          customer: { fullName: 'Manager Owner', phone: '09123456789' },
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'MANAGER_BOOKING_NOT_ALLOWED',
      });
    });

    it('blocks manager in reservationStation.createPublicReservation', async () => {
      const mockTx = {
        user: {
          findFirst: jest.fn(async () => ({ id: 'mgr-1' })),
        },
        customerAccount: {
          findUnique: jest.fn(async () => null),
        },
      };
      jest
        .spyOn(ReservationRepo, 'transaction')
        .mockImplementationOnce(async (cb: any) => cb(mockTx));
      jest
        .spyOn(ReservationRepo, 'findGamingCenterBySlugWithSettings')
        .mockResolvedValueOnce(activeCenter as any);

      await expect(
        reservationStation.createPublicReservation('other-center', {
          stationId: 'st-1',
          startTime: baseStartTime,
          durationMinutes: 60,
          customer: { fullName: 'Manager Owner', phone: '09123456789' },
        } as any)
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'MANAGER_BOOKING_NOT_ALLOWED',
      });
    });
  });
});
