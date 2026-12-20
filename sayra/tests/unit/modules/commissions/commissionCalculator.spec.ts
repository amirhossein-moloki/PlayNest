import { describe, it, expect } from '@jest/globals';
import { CommissionType } from '@prisma/client';
import {
  computeCommissionAmount,
  resolveReservationCommissionPolicy,
} from '../../../../src/modules/commissions/commission-calculator';
import { upsertPolicySchema } from '../../../../src/modules/commissions/commissions.validators';

describe('Commission Calculator & Cap', () => {
  it('returns 0 when percentBps is 0 even if minimumFeeAmount is set', () => {
    const amount = computeCommissionAmount(
      200000,
      {
        type: CommissionType.PERCENT,
        percentBps: 0,
        fixedAmount: null,
        minimumFeeAmount: 5000,
        maximumFeeAmount: 50000,
      },
      false
    );
    expect(amount).toBe(0);
  });

  it('returns 0 when fixedAmount is 0 even if minimumFeeAmount is set', () => {
    const amount = computeCommissionAmount(
      200000,
      {
        type: CommissionType.FIXED,
        percentBps: null,
        fixedAmount: 0,
        minimumFeeAmount: 5000,
        maximumFeeAmount: 50000,
      },
      false
    );
    expect(amount).toBe(0);
  });

  it('caps percentage commission at maximumFeeAmount when calculated fee exceeds cap', () => {
    const policy = {
      type: CommissionType.PERCENT,
      percentBps: 1000, // 10%
      fixedAmount: null,
      minimumFeeAmount: 5000,
      maximumFeeAmount: 50000,
    };

    // Below cap: 10% of 300,000 = 30,000
    expect(computeCommissionAmount(300000, policy, false)).toBe(30000);

    // At cap: 10% of 500,000 = 50,000
    expect(computeCommissionAmount(500000, policy, false)).toBe(50000);

    // Above cap: 10% of 1,000,000 = 100,000 -> capped at 50,000
    expect(computeCommissionAmount(1000000, policy, false)).toBe(50000);

    // Below minimum: 10% of 10,000 = 1,000 -> raised to 5,000
    expect(computeCommissionAmount(10000, policy, false)).toBe(5000);
  });

  it('preserves appliedCommissionMaximumFeeAmount in reservation snapshot resolution', async () => {
    const resolved = await resolveReservationCommissionPolicy({
      gamingCenterId: 'gc-1',
      appliedCommissionPolicyId: 'pol-1',
      appliedCommissionPolicyVersion: 2,
      appliedCommissionType: CommissionType.PERCENT,
      appliedCommissionPercentBps: 1000,
      appliedCommissionFixedAmount: null,
      appliedCommissionMinimumFeeAmount: 5000,
      appliedCommissionMaximumFeeAmount: 50000,
    });

    expect(resolved).toEqual(
      expect.objectContaining({
        percentBps: 1000,
        minimumFeeAmount: 5000,
        maximumFeeAmount: 50000,
        policySource: 'RESERVATION_SNAPSHOT',
      })
    );
  });

  it('validates maximumFeeAmount in upsertPolicySchema and rejects minimumFeeAmount > maximumFeeAmount', () => {
    expect(
      upsertPolicySchema.parse({
        body: {
          type: CommissionType.PERCENT,
          percentBps: 1000,
          minimumFeeAmount: 5000,
          maximumFeeAmount: 50000,
        },
      }).body.maximumFeeAmount
    ).toBe(50000);

    expect(() =>
      upsertPolicySchema.parse({
        body: {
          type: CommissionType.PERCENT,
          percentBps: 1000,
          minimumFeeAmount: 60000,
          maximumFeeAmount: 50000,
        },
      })
    ).toThrow();
  });
});
