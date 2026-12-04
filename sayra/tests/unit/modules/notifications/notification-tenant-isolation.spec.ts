/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { NotificationType, UserRole } from '@prisma/client';
import { NotificationStation } from '../../../../src/modules/notifications/notifications.station';
import { notificationsRepo } from '../../../../src/modules/notifications/notifications.repo';
import { prisma } from '../../../../src/config/prisma';
import { AppEvents, eventEmitter } from '../../../../src/common/events/event-emitter';
import { initReservationEvents } from '../../../../src/modules/reservation/reservation.events';

jest.mock('../../../../src/modules/notifications/notifications.repo');
jest.mock('../../../../src/jobs/producers/analytics.producer', () => ({
  queueAnalyticsSync: jest.fn(async () => undefined),
}));
jest.mock('../../../../src/modules/reservation/reservation.reminders', () => ({
  scheduleReservationReminders: jest.fn(async () => []),
  invalidateObsoleteReminders: jest.fn(async () => ({ count: 0 })),
}));
jest.mock('../../../../src/modules/waitlist/waitlist.station', () => ({
  waitlistStation: {
    processAvailableSlot: jest.fn(async () => undefined),
  },
}));
jest.mock('../../../../src/config/prisma', () => ({
  prisma: {
    gamingCenter: {
      findUnique: jest.fn(),
    },
    user: {
      findMany: jest.fn(),
    },
    reservation: {
      findUnique: jest.fn(),
    },
  },
}));

const MockedRepo = notificationsRepo as jest.Mocked<typeof notificationsRepo>;
const MockedPrisma = prisma as unknown as {
  gamingCenter: { findUnique: jest.MockedFunction<any> };
  user: { findMany: jest.MockedFunction<any> };
  reservation: { findUnique: jest.MockedFunction<any> };
};

const sampleDirectoryUsers = [
  { id: 'platform-admin-1', role: UserRole.ADMIN, isSuperuser: false, gamingCenterId: null, isActive: true },
  { id: 'platform-super-1', role: UserRole.MANAGER, isSuperuser: true, gamingCenterId: null, isActive: true },
  { id: 'owner-center-a', role: UserRole.MANAGER, isSuperuser: false, gamingCenterId: 'gc-A', isActive: true },
  { id: 'admin-center-a', role: UserRole.ADMIN, isSuperuser: false, gamingCenterId: 'gc-A', isActive: true },
  { id: 'owner-center-b', role: UserRole.MANAGER, isSuperuser: false, gamingCenterId: 'gc-B', isActive: true },
  { id: 'admin-center-b', role: UserRole.ADMIN, isSuperuser: false, gamingCenterId: 'gc-B', isActive: true },
  { id: 'inactive-center-a', role: UserRole.MANAGER, isSuperuser: false, gamingCenterId: 'gc-A', isActive: false },
];

describe('Notification Tenant Isolation Regression Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (MockedRepo as any).createNotificationsBatch.mockImplementation(async (items: any[]) =>
      items.map((item) => ({ id: `notif-${item.userId}`, ...item }))
    );
    MockedRepo.createNotification.mockImplementation(async (item: any) => ({
      id: `notif-${item.userId}`,
      ...item,
    }));
  });

  describe('NotificationStation.notifyManagers', () => {
    it('NEW_GAME_CENTER_REGISTRATION without gamingCenterId queries ONLY platform admins and excludes all center owners', async () => {
      // Even if a permissive DB mock returns tenant managers/admins, the post-filter must drop them.
      MockedPrisma.user.findMany.mockResolvedValue(sampleDirectoryUsers);

      const result = await NotificationStation.notifyManagers({
        type: NotificationType.NEW_GAME_CENTER_REGISTRATION,
        templateKey: 'NEW_GAME_CENTER_REGISTRATION',
        templateParams: { gameCenterName: 'Sayra Hub', ownerName: 'Reza' },
      });

      expect(MockedPrisma.user.findMany).toHaveBeenCalledWith({
        where: {
          isActive: true,
          OR: [
            { isSuperuser: true },
            { role: UserRole.ADMIN, gamingCenterId: null },
          ],
        },
      });
      const notifiedUserIds = result.map((n: any) => n.userId);
      expect(notifiedUserIds).toEqual(['platform-admin-1', 'platform-super-1']);
      expect(notifiedUserIds).not.toContain('owner-center-a');
      expect(notifiedUserIds).not.toContain('owner-center-b');
      expect(notifiedUserIds).not.toContain('admin-center-b');
    });

    it('NEW_GAME_CENTER_REGISTRATION WITH gamingCenterId STILL notifies only platform admins', async () => {
      MockedPrisma.user.findMany.mockResolvedValue(sampleDirectoryUsers);

      const result = await NotificationStation.notifyManagers({
        type: NotificationType.NEW_GAME_CENTER_REGISTRATION,
        templateKey: 'NEW_GAME_CENTER_REGISTRATION',
        templateParams: { gameCenterName: 'Center A', ownerName: 'Owner A' },
        gamingCenterId: 'gc-A',
      });

      expect(MockedPrisma.gamingCenter.findUnique).not.toHaveBeenCalled();
      expect(MockedPrisma.user.findMany).toHaveBeenCalledWith({
        where: {
          isActive: true,
          OR: [
            { isSuperuser: true },
            { role: UserRole.ADMIN, gamingCenterId: null },
          ],
        },
      });
      expect(result.map((n: any) => n.userId)).toEqual(['platform-admin-1', 'platform-super-1']);
    });

    it('SYSTEM_ERROR notifies only platform admins and never gaming center owners', async () => {
      MockedPrisma.user.findMany.mockResolvedValue(sampleDirectoryUsers);

      const result = await NotificationStation.notifyManagers({
        type: NotificationType.SYSTEM_ERROR,
        templateKey: 'SYSTEM_ERROR',
        templateParams: { component: 'Redis', errorMessage: 'Timeout' },
        gamingCenterId: 'gc-A',
      });

      expect(result.map((n: any) => n.userId)).toEqual(['platform-admin-1', 'platform-super-1']);
    });

    it.each([
      { type: NotificationType.NEW_TICKET_CREATED, templateKey: 'NEW_TICKET_CREATED' as const },
      { type: NotificationType.PAYMENT_FAILED, templateKey: 'PAYMENT_FAILED' as const },
      { type: NotificationType.DAILY_BOOKING_SUMMARY, templateKey: 'DAILY_BOOKING_SUMMARY' as const },
      { type: NotificationType.NEW_USER_REPORT, templateKey: 'NEW_USER_REPORT' as const },
    ])(
      '$type WITHOUT gamingCenterId notifies ONLY platform admins and NEVER broadcasts to gaming center owners',
      async ({ type, templateKey }) => {
        MockedPrisma.user.findMany.mockResolvedValue(sampleDirectoryUsers);

        const result = await NotificationStation.notifyManagers({
          type,
          templateKey,
          templateParams: {
            ticketCode: 'TCK-1',
            subject: 'Help',
            paymentId: 'pay-1',
            formattedAmount: '1000 IRR',
            errorMessage: 'Declined',
            totalBookings: 5,
            targetName: 'User X',
            reason: 'Spam',
          },
        });

        expect(MockedPrisma.user.findMany).toHaveBeenCalledWith({
          where: {
            isActive: true,
            OR: [
              { isSuperuser: true },
              { role: UserRole.ADMIN, gamingCenterId: null },
            ],
          },
        });
        expect(result.map((n: any) => n.userId)).toEqual(['platform-admin-1', 'platform-super-1']);
      }
    );

    it.each([
      { type: NotificationType.REFUND_REQUESTED, templateKey: 'REFUND_REQUESTED' as const },
      { type: NotificationType.PAYMENT_FAILED, templateKey: 'PAYMENT_FAILED' as const },
      { type: NotificationType.NEW_TICKET_CREATED, templateKey: 'NEW_TICKET_CREATED' as const },
    ])(
      '$type WITH gamingCenterId="gc-A" notifies platform admins + gc-A managers/admins and NEVER gc-B owners/admins',
      async ({ type, templateKey }) => {
        MockedPrisma.gamingCenter.findUnique.mockResolvedValue({
          id: 'gc-A',
          managerId: 'owner-center-a',
        });
        MockedPrisma.user.findMany.mockResolvedValue(sampleDirectoryUsers);

        const result = await NotificationStation.notifyManagers({
          type,
          templateKey,
          templateParams: {
            paymentId: 'pay-a1',
            formattedAmount: '200000 IRR',
            reason: 'Cancelled',
            errorMessage: 'Declined',
            ticketCode: 'TCK-A1',
            subject: 'Billing',
          },
          gamingCenterId: 'gc-A',
        });

        expect(MockedPrisma.gamingCenter.findUnique).toHaveBeenCalledWith({
          where: { id: 'gc-A' },
          select: { managerId: true },
        });
        expect(MockedPrisma.user.findMany).toHaveBeenCalledWith({
          where: {
            isActive: true,
            OR: [
              { isSuperuser: true },
              { role: UserRole.ADMIN, gamingCenterId: null },
              { gamingCenterId: 'gc-A', role: { in: [UserRole.MANAGER, UserRole.ADMIN] } },
              { id: 'owner-center-a' },
            ],
          },
        });
        const notifiedIds = result.map((n: any) => n.userId);
        expect(notifiedIds).toEqual([
          'platform-admin-1',
          'platform-super-1',
          'owner-center-a',
          'admin-center-a',
        ]);
        expect(notifiedIds).not.toContain('owner-center-b');
        expect(notifiedIds).not.toContain('admin-center-b');
        expect(notifiedIds).not.toContain('inactive-center-a');
      }
    );

    it('NEW_TICKET_CREATED with excludeUserId excludes the submitting manager while keeping platform admins notified', async () => {
      MockedPrisma.gamingCenter.findUnique.mockResolvedValue({
        id: 'gc-A',
        managerId: 'owner-center-a',
      });
      MockedPrisma.user.findMany.mockResolvedValue(sampleDirectoryUsers);

      const result = await NotificationStation.notifyManagers({
        type: NotificationType.NEW_TICKET_CREATED,
        templateKey: 'NEW_TICKET_CREATED',
        templateParams: { ticketCode: 'TCK-SELF', subject: 'Need support' },
        gamingCenterId: 'gc-A',
        excludeUserId: 'owner-center-a',
      });

      const notifiedIds = result.map((n: any) => n.userId);
      expect(notifiedIds).toEqual(['platform-admin-1', 'platform-super-1', 'admin-center-a']);
      expect(notifiedIds).not.toContain('owner-center-a');
      expect(notifiedIds).not.toContain('owner-center-b');
    });
  });

  describe('NotificationStation.notifyGameCenter', () => {
    it.each(['', '   ', undefined as unknown as string])(
      'returns [] without calling Prisma when gamingCenterId is %p',
      async (badCenterId) => {
        const result = await NotificationStation.notifyGameCenter({
          gamingCenterId: badCenterId,
          type: NotificationType.GAME_CENTER_BOOKING_CONFIRMED,
          templateKey: 'GAME_CENTER_BOOKING_CONFIRMED',
          templateParams: { bookingId: 'res-1', stationName: 'PS5' },
        });

        expect(result).toEqual([]);
        expect(MockedPrisma.gamingCenter.findUnique).not.toHaveBeenCalled();
        expect(MockedPrisma.user.findMany).not.toHaveBeenCalled();
        expect(MockedRepo.createNotification).not.toHaveBeenCalled();
      }
    );

    it('returns [] without querying users when target gamingCenter does not exist', async () => {
      MockedPrisma.gamingCenter.findUnique.mockResolvedValue(null);

      const result = await NotificationStation.notifyGameCenter({
        gamingCenterId: 'nonexistent-gc',
        type: NotificationType.GAME_CENTER_BOOKING_REQUESTED,
        templateKey: 'GAME_CENTER_BOOKING_REQUESTED',
        templateParams: { stationName: 'PC 1', dateStr: '2026/12/05', timeStr: '18:00', customerName: 'Ali' },
      });

      expect(result).toEqual([]);
      expect(MockedPrisma.user.findMany).not.toHaveBeenCalled();
      expect(MockedRepo.createNotification).not.toHaveBeenCalled();
    });

    it('deduplicates recipients for Center A and drops any leaked user from Center B', async () => {
      MockedPrisma.gamingCenter.findUnique.mockResolvedValue({
        id: 'gc-A',
        managerId: 'owner-center-a',
      });
      MockedPrisma.user.findMany.mockResolvedValue([
        { id: 'owner-center-a', role: UserRole.MANAGER, gamingCenterId: 'gc-A', isActive: true },
        { id: 'owner-center-a', role: UserRole.MANAGER, gamingCenterId: 'gc-A', isActive: true },
        { id: 'staff-center-a', role: UserRole.STAFF, gamingCenterId: 'gc-A', isActive: true },
        { id: 'owner-center-b', role: UserRole.MANAGER, gamingCenterId: 'gc-B', isActive: true },
        { id: 'inactive-center-a', role: UserRole.STAFF, gamingCenterId: 'gc-A', isActive: false },
      ]);

      const result = await NotificationStation.notifyGameCenter({
        gamingCenterId: 'gc-A',
        type: NotificationType.GAME_CENTER_BOOKING_CONFIRMED,
        templateKey: 'GAME_CENTER_BOOKING_CONFIRMED',
        templateParams: { bookingId: 'res-a1', stationName: 'PS5 #1' },
      });

      expect(result).toHaveLength(2);
      const createdForIds = MockedRepo.createNotification.mock.calls.map((c) => c[0].userId);
      expect(createdForIds).toEqual(['owner-center-a', 'staff-center-a']);
      expect(createdForIds).not.toContain('owner-center-b');
      expect(createdForIds).not.toContain('inactive-center-a');
    });
  });

  describe('notifyOwnerAndStaff empty-gamingCenterId guard', () => {
    it('never queries prisma.user.findMany or notifies managers when RESERVATION_TIME_PROPOSED has empty gamingCenterId', async () => {
      eventEmitter.removeAllListeners(AppEvents.RESERVATION_TIME_PROPOSED);
      initReservationEvents();
      MockedPrisma.reservation.findUnique.mockResolvedValue(null);

      eventEmitter.emit(AppEvents.RESERVATION_TIME_PROPOSED, {
        reservationId: 'res-empty-gc',
        gamingCenterId: '   ',
        proposal: { id: 'prop-1' },
      });

      await new Promise((r) => setTimeout(r, 30));

      expect(MockedPrisma.user.findMany).not.toHaveBeenCalled();
      expect(MockedRepo.createNotification).not.toHaveBeenCalled();
    });
  });
});
