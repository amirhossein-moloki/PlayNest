import logger from '../../config/logger';
import { env } from '../../config/env';
import { discountsStation } from '../../modules/discounts/discounts.station';
import { runWithSystemContext } from '../../common/context/request-context';
import { withDistributedLock } from '../../common/utils/distributedLock';

export class DiscountExpiryWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private processing = false;
  private pollIntervalMs: number;
  private batchSize: number;
  private enabled: boolean;

  constructor(options?: { pollIntervalMs?: number; batchSize?: number; enabled?: boolean }) {
    this.pollIntervalMs = options?.pollIntervalMs ?? env.DISCOUNT_EXPIRY_POLL_INTERVAL_MS;
    this.batchSize = options?.batchSize ?? env.DISCOUNT_EXPIRY_BATCH_SIZE;
    this.enabled = options?.enabled ?? env.DISCOUNT_EXPIRY_ENABLED;
  }

  public start(): void {
    if (this.running) return;

    if (!this.enabled) {
      logger.info('Discount Expiry Worker is disabled via configuration.');
      return;
    }

    this.running = true;
    logger.info({
      msg: 'Discount Expiry Worker started',
      pollIntervalMs: this.pollIntervalMs,
      batchSize: this.batchSize,
    });

    this.scheduleNextTick(0);
  }

  public async stop(): Promise<void> {
    if (!this.running) return;

    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    while (this.processing) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    logger.info('Discount Expiry Worker stopped.');
  }

  public isRunning(): boolean {
    return this.running;
  }

  public async tick(now: Date = new Date()) {
    const empty = {
      reapedHoldsCount: 0,
      activatedCampaignsCount: 0,
      expiredCampaignsByTimeCount: 0,
      expiredCampaignsByUsageCount: 0,
      expiredDiscountsCount: 0,
      errorCount: 0,
    };

    if (this.processing) return empty;
    this.processing = true;

    try {
      const lockOutcome = await withDistributedLock(
        'discount-expiry',
        Math.max(this.pollIntervalMs * 2, env.WORKER_LOCK_TTL_MS),
        async () =>
          runWithSystemContext('DiscountExpiryWorker', async () => {
            const syncResult = await discountsStation.syncLifecycleState(now, this.batchSize);
            const totalChanged =
              syncResult.reapedHoldsCount +
              syncResult.activatedCampaignsCount +
              syncResult.expiredCampaignsByTimeCount +
              syncResult.expiredCampaignsByUsageCount +
              syncResult.expiredDiscountsCount;

            if (totalChanged > 0) {
              logger.info({
                msg: 'Discount & campaign lifecycle tick completed',
                ...syncResult,
              });
            }

            return { ...syncResult, errorCount: 0 };
          })
      );

      return lockOutcome.acquired && lockOutcome.result ? lockOutcome.result : empty;
    } catch (error) {
      logger.error({
        msg: 'Error during discount expiry worker tick',
        error,
      });
      return { ...empty, errorCount: 1 };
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

export const discountExpiryWorker = new DiscountExpiryWorker();
