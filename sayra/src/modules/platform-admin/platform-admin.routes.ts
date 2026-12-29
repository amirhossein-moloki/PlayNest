import { Router } from 'express';
import { authMiddleware } from '../../common/middleware/auth';
import { requirePlatformAdmin } from '../../common/middleware/requirePlatformAdmin';
import { PlatformAdminController } from './platform-admin.controller';
import { ApiKeysController, createApiKeySchema } from './api-keys.controller';
import { PlatformCampaignsController } from './campaigns.controller';
import { PlatformSettingsController } from './settings.controller';
import { PlatformAnalyticsController } from './analytics.controller';
import { VerificationController } from '../verification/verification.controller';
import { platformAdminDashboardTemplate } from './platform-admin-ui.templates';
import { platformAnalyticsDashboardTemplate } from './platform-analytics-ui.templates';
import { platformAdminAuthPageTemplate } from './platform-admin-auth-ui.templates';
import { asyncHandler } from '../../common/middleware/asyncHandler';
import { PlatformAdRequestsController } from './ad-requests.controller';
import { PlatformMediaController } from './media.controller';
import { PlatformWithdrawalsController } from './withdrawals.controller';
import { PlatformGamingCenterWithdrawalsController } from './gaming-center-withdrawals.controller';
import { validate } from '../../common/middleware/validate';
import * as CatalogController from '../catalog/catalog.controller';
import {
  createDeviceCategorySchema,
  updateDeviceCategorySchema,
  createDeviceTypeSchema,
  updateDeviceTypeSchema,
  catalogIdParamSchema,
} from '../catalog/catalog.validator';
import {
  listPlatformWithdrawalsSchema,
  getPlatformWithdrawalDetailsSchema,
  approvePlatformWithdrawalSchema,
  rejectPlatformWithdrawalSchema,
  updatePlatformWithdrawalPaymentSchema,
} from './withdrawals.validators';
import {
  listPlatformGamingCenterWithdrawalsSchema,
  getPlatformGamingCenterWithdrawalDetailsSchema,
  approvePlatformGamingCenterWithdrawalSchema,
  rejectPlatformGamingCenterWithdrawalSchema,
  updatePlatformGamingCenterWithdrawalPaymentSchema,
} from '../gaming-center-wallet/gamingCenterWallet.validators';
import * as commissionsController from '../commissions/commissions.controller';
import {
  upsertPolicySchema,
  recordCommissionPaymentSchema,
  waiveCommissionSchema,
  listPlatformCommissionsQuerySchema,
} from '../commissions/commissions.validators';
import multer from 'multer';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';

const router = Router();

const mediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new AppError('Invalid file type. Allowed formats: JPEG, PNG, WEBP, GIF, AVIF.', httpStatus.BAD_REQUEST) as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    }
  },
});

// Public Platform Admin 2FA Login & Mandatory Setup Page
router.get('/login', (_req, res) => {
  res.type('html').send(
    platformAdminAuthPageTemplate({
      redirectTo: '/api/v1/platform-admin/dashboard',
      mode: 'dashboard',
    })
  );
});

// UI Dashboard route
router.get('/dashboard', (_req, res) => {
  res.type('html').send(platformAdminDashboardTemplate());
});

// UI Standalone Platform Analytics Dashboard route
router.get('/analytics/dashboard', (_req, res) => {
  res.type('html').send(platformAnalyticsDashboardTemplate());
});

// Secure all platform admin routes
router.use(authMiddleware, requirePlatformAdmin);

// API Keys Management (for AI / machine-to-machine Platform Admin access)
router.get('/api-keys', asyncHandler(ApiKeysController.list));
router.post('/api-keys', validate(createApiKeySchema), asyncHandler(ApiKeysController.create));
router.delete('/api-keys/:id', asyncHandler(ApiKeysController.revoke));

// Platform Campaigns Management
router.get('/campaigns', asyncHandler(PlatformCampaignsController.listCampaigns));
router.post('/campaigns', asyncHandler(PlatformCampaignsController.createCampaign));
router.patch('/campaigns/:id', asyncHandler(PlatformCampaignsController.updateCampaign));
router.delete('/campaigns/:id', asyncHandler(PlatformCampaignsController.deleteCampaign));

// Platform Global Settings Management
router.get('/settings', asyncHandler(PlatformSettingsController.getSettings));
router.put('/settings', asyncHandler(PlatformSettingsController.updateSettings));

// Gaming Centers Management
router.get('/gaming-centers', asyncHandler(PlatformAdminController.getAllGamingCenters));
router.post('/gaming-centers', asyncHandler(PlatformAdminController.createGamingCenter));
router.get('/gaming-centers/:id', asyncHandler(PlatformAdminController.getGamingCenterById));
router.patch('/gaming-centers/:id', asyncHandler(PlatformAdminController.updateGamingCenter));
router.delete('/gaming-centers/:id', asyncHandler(PlatformAdminController.hardDeleteGamingCenter));
router.patch('/gaming-centers/:id/status', asyncHandler(PlatformAdminController.updateGamingCenterStatus));

// Advertisements Management across all centers
router.get('/ad-requests', asyncHandler(PlatformAdRequestsController.listAdRequests));
router.post(
  '/ad-requests',
  (req, res, next) => {
    mediaUpload.fields([
      { name: 'file', maxCount: 1 },
      { name: 'banner', maxCount: 1 },
      { name: 'bannerImage', maxCount: 1 },
    ])(req, res, (err) => {
      if (err) return next(err);
      const files = req.files as Record<string, Express.Multer.File[]> | undefined;
      if (files) {
        req.file = files.file?.[0] || files.banner?.[0] || files.bannerImage?.[0] || undefined;
      }
      next();
    });
  },
  asyncHandler(PlatformAdRequestsController.createAdRequest)
);
router.get('/ad-requests/:id', asyncHandler(PlatformAdRequestsController.getAdRequestById));
router.patch('/ad-requests/:id/status', asyncHandler(PlatformAdRequestsController.updateAdRequestStatus));
router.delete('/ad-requests/:id', asyncHandler(PlatformAdRequestsController.deleteAdRequest));

// Media Upload for Platform Super Admin
router.post('/media/upload', mediaUpload.single('file'), asyncHandler(PlatformMediaController.uploadMedia));

// KYC Verification Management
router.get('/verifications', asyncHandler(VerificationController.listVerifications));
router.get('/verifications/:id', asyncHandler(VerificationController.getVerificationDetails));
router.get('/verifications/:id/license', asyncHandler(VerificationController.getVerificationLicenseById));
router.post('/verifications/:id/approve', asyncHandler(VerificationController.approveVerification));
router.post('/verifications/:id/reject', asyncHandler(VerificationController.rejectVerification));

// Users Management across all centers
router.get('/users', asyncHandler(PlatformAdminController.listUsers));
router.post('/users', asyncHandler(PlatformAdminController.createUser));
router.patch('/users/:id', asyncHandler(PlatformAdminController.updateUser));
router.delete('/users/:id', asyncHandler(PlatformAdminController.deleteUser));
router.patch('/users/:id/status', asyncHandler(PlatformAdminController.updateUserStatus));
router.post('/users/:id/reset-password', asyncHandler(PlatformAdminController.resetUserPassword));
router.post('/users/:id/revoke-sessions', asyncHandler(PlatformAdminController.revokeUserSessions));

// Customers Management across all centers
router.get('/customers', asyncHandler(PlatformAdminController.listCustomers));

// Withdrawals Management
router.get(
  '/withdrawals',
  validate(listPlatformWithdrawalsSchema),
  asyncHandler(PlatformWithdrawalsController.listWithdrawals)
);
router.get('/withdrawals/overdue', asyncHandler(PlatformWithdrawalsController.getOverdueWithdrawals));
router.get(
  '/withdrawals/:id',
  validate(getPlatformWithdrawalDetailsSchema),
  asyncHandler(PlatformWithdrawalsController.getWithdrawalById)
);
router.post(
  '/withdrawals/:id/approve',
  validate(approvePlatformWithdrawalSchema),
  asyncHandler(PlatformWithdrawalsController.approveWithdrawal)
);
router.post(
  '/withdrawals/:id/reject',
  validate(rejectPlatformWithdrawalSchema),
  asyncHandler(PlatformWithdrawalsController.rejectWithdrawal)
);
router.patch(
  '/withdrawals/:id/payment',
  validate(updatePlatformWithdrawalPaymentSchema),
  asyncHandler(PlatformWithdrawalsController.updateWithdrawalPayment)
);

// Gaming Center Withdrawals Management
router.get(
  '/gaming-center-withdrawals',
  validate(listPlatformGamingCenterWithdrawalsSchema),
  asyncHandler(PlatformGamingCenterWithdrawalsController.listWithdrawals)
);
router.get(
  '/gaming-center-withdrawals/overdue',
  asyncHandler(PlatformGamingCenterWithdrawalsController.getOverdueWithdrawals)
);
router.get(
  '/gaming-center-withdrawals/:id',
  validate(getPlatformGamingCenterWithdrawalDetailsSchema),
  asyncHandler(PlatformGamingCenterWithdrawalsController.getWithdrawalById)
);
router.post(
  '/gaming-center-withdrawals/:id/approve',
  validate(approvePlatformGamingCenterWithdrawalSchema),
  asyncHandler(PlatformGamingCenterWithdrawalsController.approveWithdrawal)
);
router.post(
  '/gaming-center-withdrawals/:id/reject',
  validate(rejectPlatformGamingCenterWithdrawalSchema),
  asyncHandler(PlatformGamingCenterWithdrawalsController.rejectWithdrawal)
);
router.patch(
  '/gaming-center-withdrawals/:id/payment',
  validate(updatePlatformGamingCenterWithdrawalPaymentSchema),
  asyncHandler(PlatformGamingCenterWithdrawalsController.updateWithdrawalPayment)
);

// Reservations Management across all centers
router.get('/reservations', asyncHandler(PlatformAdminController.listReservations));
router.post('/reservations/:id/cancel', asyncHandler(PlatformAdminController.cancelReservation));
router.post('/reservations/:id/confirm', asyncHandler(PlatformAdminController.confirmReservation));
router.post('/reservations/:id/start', asyncHandler(PlatformAdminController.startReservation));
router.post('/reservations/:id/complete', asyncHandler(PlatformAdminController.completeReservation));
router.post('/reservations/:id/no-show', asyncHandler(PlatformAdminController.markNoShowReservation));

// Aggregated Platform Analytics & Reports
router.get('/analytics/reports', asyncHandler(PlatformAnalyticsController.getReports));

// Operational Overview across all centers
router.get('/operations/overview', asyncHandler(PlatformAdminController.getOperationsOverview));

// Financials Overview across all centers
router.get('/financials/overview', asyncHandler(PlatformAdminController.getFinancialsOverview));
router.get('/financials/payments', asyncHandler(PlatformAdminController.listPayments));
router.get('/financials/refunds', asyncHandler(PlatformAdminController.listRefunds));
router.post('/financials/refunds/:id/retry', asyncHandler(PlatformAdminController.retryRefund));
router.post('/financials/payments/:id/reconcile', asyncHandler(PlatformAdminController.reconcilePayment));
router.get('/financials/export', asyncHandler(PlatformAdminController.exportFinancialCsv));

// Platform Commissions Management
router.get(
  '/gaming-centers/:gamingCenterId/commission-policy',
  asyncHandler(commissionsController.platformGetPolicy)
);
router.put(
  '/gaming-centers/:gamingCenterId/commission-policy',
  validate(upsertPolicySchema),
  asyncHandler(commissionsController.platformUpsertPolicy)
);
router.get(
  '/commissions',
  validate(listPlatformCommissionsQuerySchema),
  asyncHandler(commissionsController.platformListEarnings)
);
router.post(
  '/commissions/:earningId/pay',
  validate(recordCommissionPaymentSchema),
  asyncHandler(commissionsController.platformPayCommission)
);
router.post(
  '/commissions/:earningId/waive',
  validate(waiveCommissionSchema),
  asyncHandler(commissionsController.platformWaiveCommission)
);

// System-wide Audit Logs
router.get('/audit-logs', asyncHandler(PlatformAdminController.listAuditLogs));

// Dynamic Device Categories Management (also accessible at /platform-admin/catalog/device-categories)
router.get('/device-categories', asyncHandler(CatalogController.getDeviceCategories));
router.post('/device-categories', validate(createDeviceCategorySchema), asyncHandler(CatalogController.createDeviceCategory));
router.get('/device-categories/:id', validate(catalogIdParamSchema), asyncHandler(CatalogController.getDeviceCategoryById));
router.patch('/device-categories/:id', validate(updateDeviceCategorySchema), asyncHandler(CatalogController.updateDeviceCategory));
router.delete('/device-categories/:id', validate(catalogIdParamSchema), asyncHandler(CatalogController.deleteDeviceCategory));

// Dynamic Device Types Management (also accessible at /platform-admin/catalog/device-types)
router.get('/device-types', asyncHandler(CatalogController.getDeviceTypes));
router.post('/device-types', validate(createDeviceTypeSchema), asyncHandler(CatalogController.createDeviceType));
router.get('/device-types/:id', validate(catalogIdParamSchema), asyncHandler(CatalogController.getDeviceTypeById));
router.patch('/device-types/:id', validate(updateDeviceTypeSchema), asyncHandler(CatalogController.updateDeviceType));
router.delete('/device-types/:id', validate(catalogIdParamSchema), asyncHandler(CatalogController.deleteDeviceType));

export default router;
