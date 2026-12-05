import { Prisma } from '@prisma/client';
import { isPlatformFundedDiscountSource } from '../discounts/discounts.station';

export interface ReservationSettlementReversalContext {
  wasSettledToCenter: boolean;
  reversedCenterNetAmount?: number;
  reversedCommissionAmount?: number;
  reversedPlatformSubsidyAmount: number;
  shortfallReceivableId: string | null;
}

/**
 * Resolves settled center net payout, commission, platform-funded discount subsidy,
 * and any generated shortfall receivable for a refunded/reversed reservation.
 * Safely guards optional Prisma delegates so partial unit-test transaction mocks keep working.
 */
export async function resolveReservationSettlementReversalContext(
  tx: Prisma.TransactionClient,
  reservationId: string
): Promise<ReservationSettlementReversalContext> {
  const client = tx as Prisma.TransactionClient & {
    gamingCenterWalletTransaction?: { findUnique?: (...args: unknown[]) => Promise<unknown> };
    gamingCenterReceivable?: { findUnique?: (...args: unknown[]) => Promise<unknown> };
    reservation?: { findUnique?: (...args: unknown[]) => Promise<unknown> };
  };

  const settlementTx =
    typeof client?.gamingCenterWalletTransaction?.findUnique === 'function'
      ? ((await client.gamingCenterWalletTransaction.findUnique({
          where: { idempotencyKey: `reservation_settlement:${reservationId}` },
        })) as {
          amount?: number | null;
          commissionAmount?: number | null;
          metadata?: unknown;
        } | null)
      : null;

  const shortfallReceivable =
    typeof client?.gamingCenterReceivable?.findUnique === 'function'
      ? ((await client.gamingCenterReceivable.findUnique({
          where: { idempotencyKey: `shortfall:${reservationId}` },
          select: { id: true },
        })) as { id?: string } | null)
      : null;

  let reversedPlatformSubsidyAmount = 0;
  const meta =
    settlementTx?.metadata && typeof settlementTx.metadata === 'object'
      ? (settlementTx.metadata as Record<string, unknown>)
      : null;

  if (meta && typeof meta.platformFundedDiscount === 'number') {
    reversedPlatformSubsidyAmount = Math.max(0, Math.round(meta.platformFundedDiscount));
  } else if (settlementTx && typeof client?.reservation?.findUnique === 'function') {
    const reservation = (await client.reservation.findUnique({
      where: { id: reservationId },
      select: {
        discountAmount: true,
        platformFundedDiscount: true,
        discountFundingSource: true,
      },
    })) as {
      discountAmount?: number | null;
      platformFundedDiscount?: number | null;
      discountFundingSource?: string | null;
    } | null;

    if (reservation?.discountFundingSource && isPlatformFundedDiscountSource(reservation.discountFundingSource as never)) {
      const rawSubsidy =
        reservation.platformFundedDiscount && reservation.platformFundedDiscount > 0
          ? reservation.platformFundedDiscount
          : reservation.discountAmount || 0;
      reversedPlatformSubsidyAmount = Math.max(0, Math.round(rawSubsidy));
    }
  }

  return {
    wasSettledToCenter: Boolean(settlementTx),
    ...(settlementTx
      ? {
          reversedCenterNetAmount: Math.max(0, Math.round(Number(settlementTx.amount ?? 0))),
          reversedCommissionAmount: Math.max(
            0,
            Math.round(Number(settlementTx.commissionAmount ?? 0))
          ),
        }
      : {}),
    reversedPlatformSubsidyAmount,
    shortfallReceivableId: shortfallReceivable?.id ?? null,
  };
}
