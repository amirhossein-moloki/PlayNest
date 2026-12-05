import { financeExportQueue } from '../queues';
import { getRequestContext } from '../../common/context/request-context';
import logger from '../../config/logger';

export interface FinanceExportJobData {
  exportJobId: string;
  correlationId?: string;
}

export const queueFinanceExportJob = async (exportJobId: string) => {
  try {
    const context = getRequestContext();
    await financeExportQueue.add(
      'process-finance-export',
      {
        exportJobId,
        correlationId: context.correlationId,
      } satisfies FinanceExportJobData,
      {
        jobId: `finance_export_${exportJobId}`,
      }
    );
  } catch (err) {
    logger.warn({ err, exportJobId }, 'Failed to enqueue finance export job');
  }
};
