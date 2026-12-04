import { Prisma, Discount, DiscountCampaign, DiscountUsage } from '@prisma/client';
import { prisma } from '../../config/prisma';

export const DiscountsRepo = {
  // Campaign methods
  async createCampaign(
    data: Prisma.DiscountCampaignUncheckedCreateInput,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountCampaign> {
    const client = tx || prisma;
    return client.discountCampaign.create({ data });
  },

  async findCampaignById(
    id: string,
    gamingCenterId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountCampaign | null> {
    const client = tx || prisma;
    const where: Prisma.DiscountCampaignWhereInput = { id };
    if (gamingCenterId) {
      where.OR = [
        { gamingCenterId },
        { gamingCenterId: null },
      ];
    }
    return client.discountCampaign.findFirst({ where });
  },

  async findCampaignByCodeIncludingInactive(
    code: string,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountCampaign | null> {
    const client = tx || prisma;
    return client.discountCampaign.findFirst({
      where: {
        code: { equals: code, mode: 'insensitive' },
      },
    });
  },

  async findCampaignByCode(
    code: string,
    gamingCenterId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountCampaign | null> {
    const client = tx || prisma;
    const now = new Date();
    const andConditions: Prisma.DiscountCampaignWhereInput[] = [
      {
        OR: [
          { isActive: true, OR: [{ status: 'ACTIVE' }, { status: null }] },
          { status: 'SCHEDULED', startAt: { lte: now }, endAt: { gte: now } },
        ],
      },
    ];
    if (gamingCenterId) {
      andConditions.push({
        OR: [{ gamingCenterId }, { gamingCenterId: null }],
      });
    }
    return client.discountCampaign.findFirst({
      where: {
        code: { equals: code, mode: 'insensitive' },
        deletedAt: null,
        AND: andConditions,
      },
    });
  },

  async findCampaignByCodeForUpdate(
    code: string,
    gamingCenterId: string,
    tx: Prisma.TransactionClient
  ): Promise<DiscountCampaign | null> {
    if (typeof (tx as unknown as { $queryRaw?: unknown })?.$queryRaw !== 'function') {
      return this.findCampaignByCode(code, gamingCenterId, tx);
    }
    // Acquire row-level lock via RAW query to prevent concurrent double-spend/over-budget
    const results = await tx.$queryRaw<DiscountCampaign[]>`
      SELECT * FROM "DiscountCampaign"
      WHERE LOWER("code") = LOWER(${code})
        AND "deletedAt" IS NULL
        AND (
          ("isActive" = true AND ("status" = 'ACTIVE' OR "status" IS NULL))
          OR ("status" = 'SCHEDULED' AND "startAt" <= NOW() AND "endAt" >= NOW())
        )
        AND ("gamingCenterId" = ${gamingCenterId} OR "gamingCenterId" IS NULL)
      FOR UPDATE
    `;
    return results[0] || null;
  },

  async updateCampaign(
    id: string,
    data: Prisma.DiscountCampaignUncheckedUpdateInput,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountCampaign> {
    const client = tx || prisma;
    return client.discountCampaign.update({
      where: { id },
      data,
    });
  },

  async findManyCampaigns(
    where: Prisma.DiscountCampaignWhereInput,
    skip?: number,
    take?: number,
    orderBy: Prisma.DiscountCampaignOrderByWithRelationInput = { createdAt: 'desc' },
    tx?: Prisma.TransactionClient
  ): Promise<DiscountCampaign[]> {
    const client = tx || prisma;
    return client.discountCampaign.findMany({
      where,
      skip,
      take,
      orderBy,
    });
  },

  async countCampaigns(
    where: Prisma.DiscountCampaignWhereInput,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx || prisma;
    return client.discountCampaign.count({ where });
  },

  async countUserCampaignUsages(
    campaignId: string,
    customerAccountId: string,
    tx?: Prisma.TransactionClient,
    excludeReservationId?: string
  ): Promise<number> {
    const client = tx || prisma;
    const now = new Date();
    const where: Prisma.DiscountUsageWhereInput = {
      campaignId,
      customerAccountId,
      OR: [
        { status: 'REDEEMED' },
        {
          status: 'RESERVED',
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: now } },
          ],
        },
      ],
    };

    if (excludeReservationId) {
      where.AND = [
        {
          OR: [
            { reservationId: null },
            { reservationId: { not: excludeReservationId } },
          ],
        },
      ];
    }

    return client.discountUsage.count({ where });
  },

  async lockCampaignForUpdate(
    id: string,
    tx: Prisma.TransactionClient
  ): Promise<DiscountCampaign | null> {
    if (typeof (tx as unknown as { $queryRaw?: unknown })?.$queryRaw !== 'function') {
      return typeof tx?.discountCampaign?.findFirst === 'function'
        ? tx.discountCampaign.findFirst({ where: { id } })
        : null;
    }
    const results = await tx.$queryRaw<DiscountCampaign[]>`
      SELECT * FROM "DiscountCampaign"
      WHERE "id" = ${id}
      FOR UPDATE
    `;
    return results[0] || null;
  },

  async lockDiscountForUpdate(
    id: string,
    tx: Prisma.TransactionClient
  ): Promise<Discount | null> {
    const results = await tx.$queryRaw<Discount[]>`
      SELECT * FROM "Discount"
      WHERE "id" = ${id}
      FOR UPDATE
    `;
    return results[0] || null;
  },

  async findActiveApplicableCampaigns(
    gamingCenterId: string,
    atTime: Date = new Date(),
    tx?: Prisma.TransactionClient
  ): Promise<DiscountCampaign[]> {
    const client = tx || prisma;
    if (!client?.discountCampaign?.findMany) {
      return [];
    }
    return client.discountCampaign.findMany({
      where: {
        deletedAt: null,
        startAt: { lte: atTime },
        endAt: { gte: atTime },
        AND: [
          {
            OR: [
              { gamingCenterId },
              { gamingCenterId: null },
            ],
          },
          {
            OR: [
              { isActive: true, OR: [{ status: 'ACTIVE' }, { status: null }] },
              { status: 'SCHEDULED' },
            ],
          },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
  },

  async findUsageById(
    id: string,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountUsage | null> {
    const client = tx || prisma;
    return client.discountUsage.findUnique({
      where: { id },
      include: {
        campaign: true,
        discount: true,
        reservation: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
        bookingHold: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
      },
    });
  },

  async findUsageByIdempotencyKey(
    idempotencyKey: string,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountUsage | null> {
    const client = tx || prisma;
    return client.discountUsage.findFirst({
      where: { idempotencyKey },
      include: {
        campaign: true,
        discount: true,
        reservation: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
        bookingHold: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
      },
    });
  },

  async findActiveUsageForHold(
    bookingHoldId: string,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountUsage | null> {
    const client = tx || prisma;
    return client.discountUsage.findFirst({
      where: {
        bookingHoldId,
        status: { in: ['RESERVED', 'REDEEMED'] },
      },
      include: {
        campaign: true,
        discount: true,
        reservation: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
        bookingHold: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
      },
    });
  },

  async findActiveUsageForReservation(
    reservationId: string,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountUsage | null> {
    const client = tx || prisma;
    return client.discountUsage.findFirst({
      where: {
        reservationId,
        status: { in: ['RESERVED', 'REDEEMED'] },
      },
      include: {
        campaign: true,
        discount: true,
        reservation: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
        bookingHold: { select: { id: true, gamingCenterId: true, customerAccountId: true } },
      },
    });
  },

  async updateDiscountUsage(
    id: string,
    data: Prisma.DiscountUsageUncheckedUpdateInput,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountUsage> {
    const client = tx || prisma;
    return client.discountUsage.update({
      where: { id },
      data,
    });
  },

  async findExpiredReservedUsages(
    now: Date = new Date(),
    tx?: Prisma.TransactionClient
  ): Promise<DiscountUsage[]> {
    const client = tx || prisma;
    return client.discountUsage.findMany({
      where: {
        status: 'RESERVED',
        expiresAt: { lt: now },
      },
      include: {
        campaign: true,
      },
    });
  },

  async transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn);
  },

  async createDiscountUsage(
    data: Prisma.DiscountUsageUncheckedCreateInput,
    tx?: Prisma.TransactionClient
  ): Promise<DiscountUsage> {
    const client = tx || prisma;
    return client.discountUsage.create({ data });
  },

  async createDiscount(
    data: Prisma.DiscountUncheckedCreateInput,
    tx?: Prisma.TransactionClient
  ): Promise<Discount> {
    const client = tx || prisma;
    return client.discount.create({ data });
  },

  async findById(
    id: string,
    gamingCenterId: string,
    tx?: Prisma.TransactionClient
  ): Promise<Discount | null> {
    const client = tx || prisma;
    return client.discount.findFirst({
      where: { id, gamingCenterId },
    });
  },

  async updateDiscount(
    id: string,
    gamingCenterId: string,
    data: Prisma.DiscountUncheckedUpdateInput,
    tx?: Prisma.TransactionClient
  ): Promise<Discount> {
    const client = tx || prisma;
    return client.discount.update({
      where: { id },
      data,
    });
  },

  async deleteDiscount(
    id: string,
    gamingCenterId: string,
    tx?: Prisma.TransactionClient
  ): Promise<Discount> {
    const client = tx || prisma;
    return client.discount.delete({
      where: { id },
    });
  },

  async findMany(
    where: Prisma.DiscountWhereInput,
    skip?: number,
    take?: number,
    orderBy: Prisma.DiscountOrderByWithRelationInput = { createdAt: 'desc' },
    tx?: Prisma.TransactionClient
  ): Promise<Discount[]> {
    const client = tx || prisma;
    return client.discount.findMany({
      where,
      skip,
      take,
      orderBy,
    });
  },

  async count(
    where: Prisma.DiscountWhereInput,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx || prisma;
    return client.discount.count({ where });
  },

  async findActiveApplicableDiscounts(
    gamingCenterId: string,
    stationId: string,
    atTime: Date = new Date(),
    tx?: Prisma.TransactionClient
  ): Promise<Discount[]> {
    const client = tx || prisma;
    return client.discount.findMany({
      where: {
        gamingCenterId,
        isActive: true,
        startAt: { lte: atTime },
        endAt: { gte: atTime },
        OR: [
          { targetType: 'GAMING_CENTER', targetId: gamingCenterId },
          { targetType: 'STATION', targetId: stationId },
        ],
      },
    });
  },
};
