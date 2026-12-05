import { Worker, Job } from 'bullmq';
import { PaymentStatus, RefundStatus } from '@prisma/client';
import { PAYMENT_RECALC_QUEUE_NAME } from '../queues';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import logger from '../../config/logger';
import { runWithSystemContext } from '../../common/context/request-context';
import { withDistributedLock } from '../../common/utils/distributedLock';
import { ReconciliationStation } from '../../modules/payments/reconciliation.station';
import { PaymentsRepo } from '../../modules/payments/payments.repo';
import { PaymentRecalcJobData } from '../producers/paymentRecalc.producer';

export const paymentRecalcQueueWorker = new Worker(
  PAYMENT_RECALC_QUEUE_NAME,
  async (job: Job<PaymentRecalcJobData>) => {
    const { gamingCenterId, paymentId, correlationId } = job.data;
    return runWithSystemContext(
      'PaymentRecalcQueueWorker',
      async () => {
        logger.info({ msg: 'Processing payment reconciliation job', jobId: job.id, paymentId });
        return ReconciliationStation.reconcilePayment({ gamingCenterId, paymentId });
      },
      {
        correlationId: correlationId || undefined,
        requestId: job.id !== undefined ? String(job.id) : undefined,
      }
    );
  },
  {
    connection: {
      url: env.REDIS_URL,
    },
  }
);

/**
 * Periodic worker that reaps stale initiated payments with stranded wallet deductions
 * and flags ambiguous refunds / unconfirmed payments for operator review.
 */
export class PaymentRecalcSweepWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private processing = false;
  private pollIntervalMs: number;

  constructor(options?: { pollIntervalMs?: number }) {
    this.pollIntervalMs = options?.pollIntervalMs ?? 120_000;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNextTick(15_000);
  }

  public async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    while (this.processing) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  public async tick() {
    if (this.processing) return { staleReaped: 0, ambiguousRefunds: 0 };
    this.processing = true;
    try {
      const lockOutcome = await withDistributedLock(
        'payment-recalc-sweep',
        Math.max(this.pollIntervalMs * 2, env.WORKER_LOCK_TTL_MS),
        async () =>
          runWithSystemContext('PaymentRecalcSweepWorker', async () => {
            const cutoff = new Date(Date.now() - 20 * 60 * 1000);
            const stalePayments = await prisma.payment.findMany({
              where: {
                status: PaymentStatus.INITIATED,
                walletAmount: { gt: 0 },
                createdAt: { lt: cutoff },
              },
              select: {
                id: true,
                reservation: { select: { customerAccountId: true } },
                groupBooking: { select: { customerAccountId: true } },
              },
              take: 50,
            });

            const customerIds = new Set<string>();
            for (const p of stalePayments) {
              const cid = p.reservation?.customerAccountId || p.groupBooking?.customerAccountId;
              if (cid) customerIds.add(cid);
            }
            for (const cid of customerIds) {
              await PaymentsRepo.reapStaleCustomerInitiatedPayments(cid).catch(() => {});
            }

            const ambiguousRefunds = await prisma.refund.count({
              where: { status: RefundStatus.AMBIGUOUS },
            });
            if (ambiguousRefunds > 0) {
              logger.warn({ ambiguousRefunds }, 'Detected AMBIGUOUS refunds requiring review');
            }

            return { staleReaped: customerIds.size, ambiguousRefunds };
          })
      );
      return lockOutcome.acquired && lockOutcome.result
        ? lockOutcome.result
        : { staleReaped: 0, ambiguousRefunds: 0 };
    } catch (err) {
      logger.error({ msg: 'PaymentRecalcSweepWorker tick failed', err });
      return { staleReaped: 0, ambiguousRefunds: 0 };
    } finally {
      this.processing = false;
    }
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      await this.tick();
      if (this.running) {
        this.scheduleNextTick(this.pollIntervalMs);
      }
    }, delayMs);
  }
}

export const paymentRecalcSweepWorker = new PaymentRecalcSweepWorker();
