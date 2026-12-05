import { Worker, Job } from 'bullmq';
import { ReservationPaymentState, ReservationStatus } from '@prisma/client';
import { COMMISSION_CALC_QUEUE_NAME } from '../queues';
import { env } from '../../config/env';
import { prisma } from '../../config/prisma';
import logger from '../../config/logger';
import { runWithSystemContext } from '../../common/context/request-context';
import { withDistributedLock } from '../../common/utils/distributedLock';
import { commissionsStation } from '../../modules/commissions/commissions.station';
import { CommissionCalcJobData } from '../producers/commissionCalc.producer';

export const commissionCalcQueueWorker = new Worker(
  COMMISSION_CALC_QUEUE_NAME,
  async (job: Job<CommissionCalcJobData>) => {
    const { reservationId, correlationId } = job.data;
    return runWithSystemContext(
      'CommissionCalcQueueWorker',
      async () => {
        logger.info({ msg: 'Retrying commission calculation job', jobId: job.id, reservationId });
        try {
          await commissionsStation.calculateCommission(reservationId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (typeof prisma?.reservation?.update === 'function') {
            await Promise.resolve(
              prisma.reservation.update({
                where: { id: reservationId },
                data: {
                  commissionCalculationStatus: 'FAILED',
                  commissionCalculationError: msg.slice(0, 500),
                },
              })
            ).catch(() => {});
          }
          throw err;
        }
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
 * Periodic recovery sweeper: finds COMPLETED + PAID reservations that are missing
 * an Earning record (e.g. from transient DB error or prior failed settlement) and retries them.
 */
export class CommissionCalcSweepWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private processing = false;
  private pollIntervalMs: number;
  private batchSize: number;

  constructor(options?: { pollIntervalMs?: number; batchSize?: number }) {
    this.pollIntervalMs = options?.pollIntervalMs ?? 60_000;
    this.batchSize = options?.batchSize ?? 50;
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNextTick(5_000);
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
    if (this.processing) return { checked: 0, settled: 0, failed: 0 };
    this.processing = true;
    const summary = { checked: 0, settled: 0, failed: 0 };
    try {
      const lockOutcome = await withDistributedLock(
        'commission-calc-sweep',
        Math.max(this.pollIntervalMs * 2, env.WORKER_LOCK_TTL_MS),
        async () =>
          runWithSystemContext('CommissionCalcSweepWorker', async () => {
            const candidates = await prisma.reservation.findMany({
              where: {
                status: ReservationStatus.COMPLETED,
                paymentState: ReservationPaymentState.PAID,
                earning: { is: null },
              },
              select: { id: true },
              take: this.batchSize,
              orderBy: { completedAt: 'asc' },
            });
            summary.checked = candidates.length;

            for (const c of candidates) {
              try {
                await commissionsStation.calculateCommission(c.id);
                summary.settled++;
              } catch (err) {
                summary.failed++;
                const errMsg = err instanceof Error ? err.message : String(err);
                await Promise.resolve(
                  prisma.reservation.update({
                    where: { id: c.id },
                    data: {
                      commissionCalculationStatus: 'FAILED',
                      commissionCalculationError: errMsg.slice(0, 500),
                    },
                  })
                ).catch(() => {});
              }
            }
            return summary;
          })
      );
      return lockOutcome.acquired && lockOutcome.result ? lockOutcome.result : summary;
    } catch (err) {
      logger.error({ msg: 'CommissionCalcSweepWorker tick failed', err });
      return summary;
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

export const commissionCalcSweepWorker = new CommissionCalcSweepWorker();
