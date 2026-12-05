import { commissionCalcQueue } from '../queues';
import { getRequestContext } from '../../common/context/request-context';
import logger from '../../config/logger';

export interface CommissionCalcJobData {
  reservationId: string;
  reason?: string;
  correlationId?: string;
}

export const queueCommissionCalculation = async (reservationId: string, reason?: string) => {
  try {
    const context = getRequestContext();
    await commissionCalcQueue.add(
      'calculate-commission',
      {
        reservationId,
        reason,
        correlationId: context.correlationId,
      } satisfies CommissionCalcJobData,
      {
        jobId: `commission_${reservationId}_${Date.now()}`,
      }
    );
  } catch (err) {
    logger.warn({ err, reservationId }, 'Failed to enqueue commission calculation retry job');
  }
};
