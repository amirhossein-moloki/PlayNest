import { smsWorker } from './sms.worker';
import { notificationsWorker } from './notifications.worker';
import { analyticsWorker } from './analytics.worker';
import { analyticsIngestionWorker } from './analyticsIngestion.worker';
import { cmsSyncMediaWorker } from './cmsSyncMedia.worker';
import { reservationExpiryWorker } from './reservationExpiry.worker';
import { waitlistExpiryWorker } from './waitlistExpiry.worker';
import { bookingHoldExpiryWorker } from './bookingHoldExpiry.worker';
import { advertisementExpiryWorker } from './advertisementExpiry.worker';
import { discountExpiryWorker } from './discountExpiry.worker';
import { reservationRemindersWorker } from './reservationReminders.worker';
import { integrationWebhookWorker } from './integrationWebhook.worker';
import { shortLinkClicksWorker } from './shortLinkClicks.worker';
import { commissionCalcQueueWorker, commissionCalcSweepWorker } from './commissionCalc.worker';
import { paymentRecalcQueueWorker, paymentRecalcSweepWorker } from './paymentRecalc.worker';
import { financeExportQueueWorker } from './financeExport.worker';
import logger from '../../config/logger';
import { startQueueMonitor, stopQueueMonitor } from '../monitoring/queue-monitor';

let workersInitialized = false;

export const initWorkers = () => {
  if (workersInitialized) return;
  workersInitialized = true;

  logger.info('Initializing background workers...');

  smsWorker.on('ready', () => logger.info('SMS Worker ready'));
  notificationsWorker.on('ready', () => logger.info('Notifications Worker ready'));
  analyticsWorker.on('ready', () => logger.info('Analytics Worker ready'));
  analyticsIngestionWorker.on('ready', () => logger.info('Analytics Ingestion Worker ready'));
  cmsSyncMediaWorker.on('ready', () => logger.info('CMS Sync Media Worker ready'));
  shortLinkClicksWorker.on('ready', () => logger.info('ShortLink Clicks Worker ready'));
  commissionCalcQueueWorker.on('ready', () => logger.info('Commission Calc Worker ready'));
  paymentRecalcQueueWorker.on('ready', () => logger.info('Payment Recalc Worker ready'));
  financeExportQueueWorker.on('ready', () => logger.info('Finance Export Worker ready'));

  reservationRemindersWorker.start();
  reservationExpiryWorker.start();
  waitlistExpiryWorker.start();
  bookingHoldExpiryWorker.start();
  advertisementExpiryWorker.start();
  discountExpiryWorker.start();
  integrationWebhookWorker.start();
  commissionCalcSweepWorker.start();
  paymentRecalcSweepWorker.start();
  startQueueMonitor();
};

export const stopWorkers = async () => {
  workersInitialized = false;
  stopQueueMonitor();
  await Promise.allSettled([
    advertisementExpiryWorker.stop(),
    discountExpiryWorker.stop(),
    reservationExpiryWorker.stop(),
    reservationRemindersWorker.stop(),
    waitlistExpiryWorker.stop(),
    bookingHoldExpiryWorker.stop(),
    integrationWebhookWorker.stop(),
    commissionCalcSweepWorker.stop(),
    paymentRecalcSweepWorker.stop(),
    notificationsWorker.close(),
    smsWorker.close(),
    analyticsWorker.close(),
    analyticsIngestionWorker.close(),
    cmsSyncMediaWorker.close(),
    shortLinkClicksWorker.close(),
    commissionCalcQueueWorker.close(),
    paymentRecalcQueueWorker.close(),
    financeExportQueueWorker.close(),
  ]);
};
