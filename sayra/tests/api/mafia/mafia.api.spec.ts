/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import request from 'supertest';
import {
  CommissionType,
  MafiaBookingStatus,
  MafiaSessionStatus,
  PaymentMethod,
  PaymentProvider,
  PaymentStatus,
  SessionActorType,
  UserRole,
} from '@prisma/client';

const mockPrisma: any = {
  $transaction: jest.fn(async (cb: (tx: any) => Promise<any>) => cb(mockPrisma)),
  $queryRawUnsafe: jest.fn(async () => [{ id: 'ms-1' }]),
  gamingCenter: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  user: {
    findUnique: jest.fn(),
  },
  customerAccount: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  customerProfile: {
    findUnique: jest.fn(),
  },
  walletTransaction: {
    create: jest.fn(),
  },
  gamingCenterWalletTransaction: {
    findUnique: jest.fn(),
    create: jest.fn(),
  },
  commissionPolicy: {
    findUnique: jest.fn(),
  },
  mafiaSession: {
    create: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
  mafiaBooking: {
    create: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
  },
  payment: {
    create: jest.fn(),
    update: jest.fn(),
  },
  refund: {
    create: jest.fn(),
  },
  auditLog: {
    create: jest.fn(),
  },
};

jest.mock('../../../src/config/prisma', () => ({
  prisma: mockPrisma,
}));

import app from '../../../src/app';
import { generateAccessToken } from '../../../src/modules/auth/auth.tokens';
import { computeMafiaSessionCapacity } from '../../../src/modules/mafia/mafia.service';

describe('Mafia Sessions & Multi-Seat Reservations API', () => {
  const managerToken = generateAccessToken({
    actorId: 'mgr-1',
    actorType: SessionActorType.USER,
    sessionId: 'sess-mgr-1',
  });

  const customerToken = generateAccessToken({
    actorId: 'cust-1',
    actorType: SessionActorType.CUSTOMER,
    sessionId: 'sess-cust-1',
  });

  const futureDate = '2027-02-15';

  beforeEach(() => {
    jest.clearAllMocks();

    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'mgr-1',
      gamingCenterId: 'gc-1',
      role: UserRole.MANAGER,
      isActive: true,
      fullName: 'Manager One',
      phone: '09121111111',
      gamingCenter: { id: 'gc-1' },
    });

    mockPrisma.gamingCenter.findUnique.mockResolvedValue({
      id: 'gc-1',
      slug: 'mafia-club',
      timezone: 'Asia/Tehran',
      isActive: true,
      walletBalance: 0,
    });

    mockPrisma.commissionPolicy.findUnique.mockResolvedValue({
      id: 'pol-1',
      gamingCenterId: 'gc-1',
      type: CommissionType.PERCENT,
      percentBps: 1000, // 10%
      fixedAmount: null,
      currency: 'IRR',
      monthlyTarget: null,
      maxPercentBps: 10000,
      applyToOnlineOnly: true,
      minimumFeeAmount: null,
      maximumFeeAmount: 50000,
      version: 1,
      isActive: true,
    });
  });

  it('computes capacity accurately including confirmed seats and active holds while ignoring expired holds', () => {
    const now = new Date('2027-02-10T12:00:00Z');
    const summary = computeMafiaSessionCapacity(
      { totalCapacity: 12, minPlayers: 6 },
      [
        { status: MafiaBookingStatus.CONFIRMED, seatsCount: 4 },
        { status: MafiaBookingStatus.COMPLETED, seatsCount: 2 },
        {
          status: MafiaBookingStatus.HOLD,
          seatsCount: 3,
          holdExpiresAt: new Date('2027-02-10T12:10:00Z'), // active
        },
        {
          status: MafiaBookingStatus.HOLD,
          seatsCount: 5,
          holdExpiresAt: new Date('2027-02-10T11:55:00Z'), // expired
        },
        { status: MafiaBookingStatus.CANCELLED, seatsCount: 2 },
      ],
      now
    );

    expect(summary).toEqual({
      totalCapacity: 12,
      registeredSeats: 6,
      heldSeats: 3,
      usedSeats: 9,
      remainingCapacity: 3,
      isFull: false,
      hasMinimumPlayers: true,
    });
  });

  it('allows manager to create, list, edit, toggle status, and delete Mafia sessions', async () => {
    const createdSession = {
      id: 'ms-1',
      gamingCenterId: 'gc-1',
      title: 'شب مافیا کلاسیک',
      description: 'سناریو پدرخوانده',
      sessionDate: new Date(`${futureDate}T00:00:00.000Z`),
      startTime: '20:00',
      endTime: '22:30',
      startAt: new Date(`${futureDate}T16:30:00.000Z`),
      endAt: new Date(`${futureDate}T19:00:00.000Z`),
      totalCapacity: 12,
      minPlayers: 6,
      pricePerPerson: 200000,
      currency: 'IRR',
      isActive: true,
      status: MafiaSessionStatus.SCHEDULED,
    };
    mockPrisma.mafiaSession.create.mockResolvedValue(createdSession);

    const createRes = await request(app)
      .post('/api/v1/gamingCenters/gc-1/mafia/sessions')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        title: 'شب مافیا کلاسیک',
        description: 'سناریو پدرخوانده',
        sessionDate: futureDate,
        startTime: '20:00',
        endTime: '22:30',
        totalCapacity: 12,
        minPlayers: 6,
        pricePerPerson: 200000,
      });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.remainingCapacity).toBe(12);

    mockPrisma.mafiaSession.findFirst.mockResolvedValue({
      ...createdSession,
      gamingCenter: { timezone: 'Asia/Tehran' },
      bookings: [{ status: MafiaBookingStatus.CONFIRMED, seatsCount: 5 }],
    });
    mockPrisma.mafiaSession.findUnique.mockResolvedValue({
      ...createdSession,
      bookings: [{ status: MafiaBookingStatus.CONFIRMED, seatsCount: 5 }],
    });

    // Reject reducing capacity below already-reserved seats
    const badPatch = await request(app)
      .patch('/api/v1/gamingCenters/gc-1/mafia/sessions/ms-1')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ totalCapacity: 4 });
    expect(badPatch.status).toBe(409);

    mockPrisma.mafiaSession.update.mockResolvedValue({
      ...createdSession,
      totalCapacity: 14,
      bookings: [{ status: MafiaBookingStatus.CONFIRMED, seatsCount: 5 }],
    });
    const goodPatch = await request(app)
      .patch('/api/v1/gamingCenters/gc-1/mafia/sessions/ms-1')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ totalCapacity: 14 });
    expect(goodPatch.status).toBe(200);
    expect(goodPatch.body.data.remainingCapacity).toBe(9);

    // Reject deleting session with active bookings
    const badDel = await request(app)
      .delete('/api/v1/gamingCenters/gc-1/mafia/sessions/ms-1')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(badDel.status).toBe(409);

    // Allow deleting session with no active bookings
    mockPrisma.mafiaSession.findFirst.mockResolvedValue({
      ...createdSession,
      bookings: [],
    });
    const okDel = await request(app)
      .delete('/api/v1/gamingCenters/gc-1/mafia/sessions/ms-1')
      .set('Authorization', `Bearer ${managerToken}`);
    expect(okDel.status).toBe(204);
  });

  it('lists public Mafia sessions, creates locked multi-seat HOLD, prevents overbooking, and processes wallet payment + settlement + refund', async () => {
    const session = {
      id: 'ms-pub-1',
      gamingCenterId: 'gc-1',
      title: 'مافیا شبانه',
      description: null,
      sessionDate: new Date(`${futureDate}T00:00:00.000Z`),
      startTime: '21:00',
      endTime: '23:00',
      startAt: new Date(`${futureDate}T17:30:00.000Z`),
      endAt: new Date(`${futureDate}T19:30:00.000Z`),
      totalCapacity: 10,
      minPlayers: 6,
      pricePerPerson: 150000,
      currency: 'IRR',
      isActive: true,
      status: MafiaSessionStatus.SCHEDULED,
      bookings: [
        { status: MafiaBookingStatus.CONFIRMED, seatsCount: 6, holdExpiresAt: null },
      ],
    };

    mockPrisma.mafiaSession.findMany.mockResolvedValue([session]);
    mockPrisma.mafiaSession.count.mockResolvedValue(1);

    const listRes = await request(app).get('/api/v1/public/gamingCenters/mafia-club/mafia/sessions');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.data[0].remainingCapacity).toBe(4);

    // Attempt to book 5 seats when only 4 remain -> 409 Conflict
    mockPrisma.mafiaSession.findFirst.mockResolvedValue(session);
    const overbookRes = await request(app)
      .post('/api/v1/public/gamingCenters/mafia-club/mafia/sessions/ms-pub-1/book')
      .send({
        seatsCount: 5,
        customerName: 'علی رضایی',
        customerPhone: '09123456789',
      });
    expect(overbookRes.status).toBe(409);
    expect(mockPrisma.$queryRawUnsafe).toHaveBeenCalledWith(
      'SELECT id FROM "MafiaSession" WHERE id = $1 FOR UPDATE',
      'ms-pub-1'
    );

    // Book 4 seats -> 4 * 150,000 = 600,000; 10% = 60,000 -> capped at maximumFeeAmount = 50,000
    mockPrisma.mafiaBooking.create.mockImplementation(async ({ data }: any) => ({
      id: 'mb-1',
      ...data,
    }));
    const bookRes = await request(app)
      .post('/api/v1/public/gamingCenters/mafia-club/mafia/sessions/ms-pub-1/book')
      .send({
        seatsCount: 4,
        customerName: 'علی رضایی',
        customerPhone: '09123456789',
      });
    expect(bookRes.status).toBe(201);
    expect(bookRes.body.data.booking.totalAmount).toBe(600000);
    expect(bookRes.body.data.booking.commissionAmount).toBe(50000);
    expect(bookRes.body.data.booking.netPayoutAmount).toBe(550000);
    expect(bookRes.body.data.remainingCapacityAfterHold).toBe(0);

    // Pay via customer wallet
    mockPrisma.customerAccount.findUnique.mockResolvedValue({
      id: 'cust-1',
      isActive: true,
      walletBalance: 1000000,
    });
    mockPrisma.mafiaBooking.findUnique.mockResolvedValue({
      id: 'mb-1',
      mafiaSessionId: 'ms-pub-1',
      gamingCenterId: 'gc-1',
      customerAccountId: 'cust-1',
      totalAmount: 600000,
      commissionAmount: 50000,
      netPayoutAmount: 550000,
      currency: 'IRR',
      status: MafiaBookingStatus.HOLD,
      holdExpiresAt: new Date(Date.now() + 600000),
      payments: [],
      mafiaSession: session,
    });
    mockPrisma.payment.create.mockResolvedValue({
      id: 'pay-m1',
      status: PaymentStatus.PAID,
      amount: 600000,
      method: PaymentMethod.WALLET,
      provider: PaymentProvider.MANUAL,
    });
    mockPrisma.mafiaBooking.update.mockResolvedValue({
      id: 'mb-1',
      status: MafiaBookingStatus.CONFIRMED,
      payments: [{ id: 'pay-m1', status: PaymentStatus.PAID, amount: 600000 }],
    });
    mockPrisma.mafiaSession.findUnique.mockResolvedValue({
      ...session,
      bookings: [
        { status: MafiaBookingStatus.CONFIRMED, seatsCount: 6, holdExpiresAt: null },
        { status: MafiaBookingStatus.CONFIRMED, seatsCount: 4, holdExpiresAt: null },
      ],
    });

    const payRes = await request(app)
      .post('/api/v1/customer/mafia/bookings/mb-1/pay')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ method: PaymentMethod.WALLET, provider: PaymentProvider.MANUAL });

    expect(payRes.status).toBe(200);
    expect(mockPrisma.customerAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { walletBalance: { decrement: 600000 } },
      })
    );
    expect(mockPrisma.mafiaSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: MafiaSessionStatus.FULL },
      })
    );

    // Manager completes booking -> settles netPayoutAmount (550,000) to GamingCenter wallet
    mockPrisma.mafiaBooking.findFirst.mockResolvedValue({
      id: 'mb-1',
      mafiaSessionId: 'ms-pub-1',
      gamingCenterId: 'gc-1',
      totalAmount: 600000,
      commissionAmount: 50000,
      netPayoutAmount: 550000,
      currency: 'IRR',
      status: MafiaBookingStatus.CONFIRMED,
      settledToWalletAt: null,
      refundedAmount: 0,
      payments: [{ id: 'pay-m1', status: PaymentStatus.PAID, amount: 600000, refundedAmount: 0 }],
    });
    mockPrisma.gamingCenterWalletTransaction.findUnique.mockResolvedValue(null);
    mockPrisma.gamingCenterWalletTransaction.create.mockResolvedValue({ id: 'gcw-1', amount: 550000 });

    const completeRes = await request(app)
      .patch('/api/v1/gamingCenters/gc-1/mafia/bookings/mb-1/status')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ status: MafiaBookingStatus.COMPLETED });

    expect(completeRes.status).toBe(200);
    expect(mockPrisma.gamingCenter.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { walletBalance: { increment: 550000 } },
      })
    );

    // Customer cancels confirmed booking -> refunds 600,000 to customer wallet
    mockPrisma.mafiaBooking.findUnique.mockResolvedValue({
      id: 'mb-1',
      mafiaSessionId: 'ms-pub-1',
      gamingCenterId: 'gc-1',
      customerAccountId: 'cust-1',
      totalAmount: 600000,
      currency: 'IRR',
      status: MafiaBookingStatus.CONFIRMED,
      settledToWalletAt: null,
      payments: [
        {
          id: 'pay-m1',
          status: PaymentStatus.PAID,
          amount: 600000,
          refundedAmount: 0,
          currency: 'IRR',
        },
      ],
    });
    const cancelRes = await request(app)
      .post('/api/v1/customer/mafia/bookings/mb-1/cancel')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'تغییر برنامه' });

    expect(cancelRes.status).toBe(200);
    expect(mockPrisma.customerAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { walletBalance: { increment: 600000 } },
      })
    );
    expect(mockPrisma.refund.create).toHaveBeenCalled();
  });
});
