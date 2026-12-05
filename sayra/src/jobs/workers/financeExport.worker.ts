import { Worker, Job } from 'bullmq';
import { FINANCE_EXPORT_QUEUE_NAME } from '../queues';
import { env } from '../../config/env';
import logger from '../../config/logger';
import { runWithSystemContext } from '../../common/context/request-context';
import { Metrics } from '../../common/metrics/metrics';
import { FinanceExportJobData } from '../producers/financeExport.producer';
import { financeExportService } from '../../modules/platform-finance/export/finance.export.service';

export const financeExportQueueWorker = new Worker(
  FINANCE_EXPORT_QUEUE_NAME,
  async (job: Job<FinanceExportJobData>) => {
    const { exportJobId, correlationId } = job.data;

    return runWithSystemContext(
      'FinanceExportWorker',
      async () => {
        logger.info({ msg: 'Processing finance export job', jobId: job.id, exportJobId });
        try {
          return await financeExportService.processFinanceExportJob(exportJobId);
        } catch (error) {
          Metrics.recordWorkerError(
            FINANCE_EXPORT_QUEUE_NAME,
            error instanceof Error ? error.message : String(error)
          );
          logger.error({ msg: 'Finance export job failed', jobId: job.id, exportJobId, error });
          throw error;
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
