import { GamingCenterWalletTransactionType, WalletTransactionType } from '@prisma/client';

/**
 * Safely converts BigInt / number / Decimal-like / null values into JSON-safe numbers
 * without throwing `Do not know how to serialize a BigInt`.
 */
export function toSafeMoneyNumber(value: bigint | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isFinite(asNumber) ? asNumber : 0;
  }
  if (!Number.isFinite(value)) return 0;
  return Math.round(value);
}

export interface CustomerWalletTxLike {
  id?: string;
  amount: number;
  type: WalletTransactionType;
  walletDelta?: number | null;
  reservedDelta?: number | null;
}

export interface WalletReconciliationSummary {
  storedWalletBalance: number;
  storedReservedBalance: number;
  storedAvailableBalance: number;
  expectedWalletBalance: number;
  expectedReservedBalance: number;
  expectedAvailableBalance: number;
  walletBalanceDiscrepancy: number;
  reservedBalanceDiscrepancy: number;
  isReconciled: boolean;
  transactionCount: number;
}

/**
 * Computes expected customer walletBalance and reservedBalance from WalletTransaction rows
 * without double-counting WITHDRAWAL_HOLD / WITHDRAWAL_REFUND / HOLD_RELEASE.
 *
 * Legacy rows (where walletDelta & reservedDelta are null) are mapped deterministically:
 * - DEPOSIT, REFUND, RESERVATION_PAYMENT, MANUAL_ADJUSTMENT -> walletDelta = amount, reservedDelta = 0
 * - WITHDRAWAL_HOLD -> walletDelta = 0, reservedDelta = abs(amount)
 * - WITHDRAWAL_REFUND, HOLD_RELEASE -> walletDelta = 0, reservedDelta = -abs(amount)
 * - WITHDRAWAL_PAID -> walletDelta = -abs(amount), reservedDelta = -abs(amount)
 */
export function reconcileCustomerWalletTransactions(
  transactions: CustomerWalletTxLike[],
  storedWalletBalance: number,
  storedReservedBalance: number
): WalletReconciliationSummary {
  let expectedWalletBalance = 0;
  let expectedReservedBalance = 0;

  for (const tx of transactions) {
    const hasExplicitDeltas =
      typeof tx.walletDelta === 'number' && typeof tx.reservedDelta === 'number';

    if (hasExplicitDeltas) {
      expectedWalletBalance += tx.walletDelta!;
      expectedReservedBalance += tx.reservedDelta!;
      continue;
    }

    const absAmt = Math.abs(tx.amount);
    switch (tx.type) {
      case WalletTransactionType.DEPOSIT:
      case WalletTransactionType.REFUND:
      case WalletTransactionType.RESERVATION_PAYMENT:
      case WalletTransactionType.MANUAL_ADJUSTMENT:
        expectedWalletBalance += tx.amount;
        break;
      case WalletTransactionType.WITHDRAWAL_HOLD:
        expectedReservedBalance += absAmt;
        break;
      case WalletTransactionType.WITHDRAWAL_REFUND:
      case WalletTransactionType.HOLD_RELEASE:
        expectedReservedBalance -= absAmt;
        break;
      case WalletTransactionType.WITHDRAWAL_PAID:
        expectedWalletBalance -= absAmt;
        expectedReservedBalance -= absAmt;
        break;
    }
  }

  const walletBalanceDiscrepancy = storedWalletBalance - expectedWalletBalance;
  const reservedBalanceDiscrepancy = storedReservedBalance - expectedReservedBalance;

  return {
    storedWalletBalance,
    storedReservedBalance,
    storedAvailableBalance: Math.max(0, storedWalletBalance - storedReservedBalance),
    expectedWalletBalance,
    expectedReservedBalance,
    expectedAvailableBalance: Math.max(0, expectedWalletBalance - expectedReservedBalance),
    walletBalanceDiscrepancy,
    reservedBalanceDiscrepancy,
    isReconciled: walletBalanceDiscrepancy === 0 && reservedBalanceDiscrepancy === 0,
    transactionCount: transactions.length,
  };
}

export interface GamingCenterWalletTxLike {
  id?: string;
  amount: number;
  type: GamingCenterWalletTransactionType;
  walletDelta?: number | null;
  reservedDelta?: number | null;
}

/**
 * Computes expected GamingCenter walletBalance and reservedBalance from
 * GamingCenterWalletTransaction rows without double-counting holds/releases.
 */
export function reconcileGamingCenterWalletTransactions(
  transactions: GamingCenterWalletTxLike[],
  storedWalletBalance: number,
  storedReservedBalance: number
): WalletReconciliationSummary {
  let expectedWalletBalance = 0;
  let expectedReservedBalance = 0;

  for (const tx of transactions) {
    const hasExplicitDeltas =
      typeof tx.walletDelta === 'number' && typeof tx.reservedDelta === 'number';

    if (hasExplicitDeltas) {
      expectedWalletBalance += tx.walletDelta!;
      expectedReservedBalance += tx.reservedDelta!;
      continue;
    }

    const absAmt = Math.abs(tx.amount);
    switch (tx.type) {
      case GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT:
      case GamingCenterWalletTransactionType.SETTLEMENT_REVERSAL:
      case GamingCenterWalletTransactionType.MANUAL_ADJUSTMENT:
      case GamingCenterWalletTransactionType.RECEIVABLE_OFFSET:
        expectedWalletBalance += tx.amount;
        break;
      case GamingCenterWalletTransactionType.WITHDRAWAL_HOLD:
        expectedReservedBalance += absAmt;
        break;
      case GamingCenterWalletTransactionType.WITHDRAWAL_REFUND:
      case GamingCenterWalletTransactionType.HOLD_RELEASE:
        expectedReservedBalance -= absAmt;
        break;
      case GamingCenterWalletTransactionType.WITHDRAWAL_PAID:
        expectedWalletBalance -= absAmt;
        expectedReservedBalance -= absAmt;
        break;
    }
  }

  const walletBalanceDiscrepancy = storedWalletBalance - expectedWalletBalance;
  const reservedBalanceDiscrepancy = storedReservedBalance - expectedReservedBalance;

  return {
    storedWalletBalance,
    storedReservedBalance,
    storedAvailableBalance: Math.max(0, storedWalletBalance - storedReservedBalance),
    expectedWalletBalance,
    expectedReservedBalance,
    expectedAvailableBalance: Math.max(0, expectedWalletBalance - expectedReservedBalance),
    walletBalanceDiscrepancy,
    reservedBalanceDiscrepancy,
    isReconciled: walletBalanceDiscrepancy === 0 && reservedBalanceDiscrepancy === 0,
    transactionCount: transactions.length,
  };
}
