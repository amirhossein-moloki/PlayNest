import { paymentRecalcQueue } from '../queues';
import { getRequestContext } from '../../common/context/request-context';
import logger from '../../config/logger';

export interface PaymentRecalcJobData {
  gamingCenterId: string;
  paymentId: string;
  reason?: string;
  correlationId?: string;
}

export const queuePaymentRecalculation = async (data: PaymentRecalcJobData) => {
  try {
    const context = getRequestContext();
    await paymentRecalcQueue.add('recalc-payment', {
      ...data,
      correlationId: context.correlationId,
    });
  } catch (err) {
    logger.warn({ err, paymentId: data.paymentId }, 'Failed to enqueue payment recalculation job');
  }
};
