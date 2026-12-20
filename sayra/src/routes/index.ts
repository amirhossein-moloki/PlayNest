import { Router } from 'express';
import healthRouter from './health.routes';
import authRouter from '../modules/auth/auth.routes';
import gamingCenterRouter from '../modules/gamingCenter/gamingCenter.routes';
import platformAdminRouter from '../modules/platform-admin/platform-admin.routes';
import { platformFinanceRouter } from '../modules/platform-finance/finance.routes';
import {
  platformAdminCatalogRouter,
  publicCatalogRouter,
} from '../modules/catalog/catalog.routes';
import { locationsRouter } from '../modules/locations/locations.routes';
import { onboardingRouter } from '../modules/onboarding/onboarding.routes';
import { gamingCenterVerificationRouter } from '../modules/verification/verification.routes';

// Import the new station routers
import {
  privateStationRouter,
  publicStationRouter,
} from '../modules/station/station.routes';
import staffRouter from '../modules/users/users.routes';
import shiftsRouter from '../modules/staffShifts/staffShifts.routes';
import { privateSchedulesRouter, publicSchedulesRouter } from '../modules/schedules/schedules.routes';
import { privateClosuresRouter, publicClosuresRouter } from '../modules/closures/closures.routes';
import availabilityRouter from '../modules/availability/availability.routes';
import reservationRoutes from '../modules/reservation/reservation.routes';
import publicReservationRoutes from '../modules/reservation/reservation.public.routes';
import {
  privateGroupBookingRouter,
  publicGroupBookingRouter,
} from '../modules/group-booking/group-booking.routes';
import * as StationController from '../modules/station/station.controller';
import { publicApiRateLimiter, publicAnalyticsRateLimiter } from '../common/middleware/rateLimit';
import { asyncHandler } from '../common/middleware/asyncHandler';
import { resolveGamingCenterParam } from '../common/middleware/resolveGamingCenterParam';
import { cmsRouter } from '../modules/cms/cms.routes';
import { cmsAdminUiRouter } from '../modules/cms/admin-ui.routes';
import { dashboardAdminUiRouter } from '../modules/analytics/dashboard-ui.routes';
import {
  publicAddressesRouter,
  publicLinksRouter,
  publicMediaRouter,
  publicPagesRouter,
  publicGamingCenterRouter,
  publicGamingCentersRouter,
  publicAdvertisementsRouter,
} from '../modules/public/public.routes';
import { publicGameCentersV2Router } from '../modules/public-gamecenters/public-gamecenters.routes';
import { publicSearchRouter } from '../modules/search/search.routes';
import { advertisementRouter } from '../modules/advertisement/advertisement.routes';
import { paymentsRoutes, paymentsManagementRouter } from '../modules/payments/payments.routes';
import { paymentsCallbackRouter } from '../modules/payments/payments.callback.routes';
import { directPaymentsRouter } from '../modules/payments/payments.direct.routes';
import { webhooksRoutes } from '../modules/webhooks/webhooks.routes';
import { customersRouter } from '../modules/customers/customers.routes';
import {
  privateReviewsRouter,
  publicReviewsRouter,
} from '../modules/ratings/ratings.routes';
import { settingsRouter } from '../modules/settings/settings.routes';
import { commissionsRoutes } from '../modules/commissions/commissions.routes';
import { gamingCenterWalletRoutes } from '../modules/gaming-center-wallet/gamingCenterWallet.routes';
import auditRoutes from '../modules/audit/audit.routes';
import { analyticsRoutes } from '../modules/analytics/analytics.routes';
import { expenseRoutes } from '../modules/analytics/expense.routes';
import { AnalyticsController } from '../modules/analytics/analytics.controller';
import { gamingSessionsRoutes } from '../modules/gamingSessions/gamingSessions.routes';
import { resolveGamingCenterBySlug } from '../common/middleware/resolveGamingCenterBySlug';
import { customerPanelRouter } from '../modules/customer-panel/customer-panel.routes';
import {
  userRouter as ticketUserRouter,
  supportRouter as ticketSupportRouter,
  adminRouter as ticketAdminRouter,
} from '../modules/tickets/tickets.routes';
import notificationsRouter from '../modules/notifications/notifications.routes';
import { discountsRoutes } from '../modules/discounts/discounts.routes';
import {
  adminWaitlistRouter,
  customerWaitlistRouter,
  publicWaitlistRouter,
} from '../modules/waitlist/waitlist.routes';
import { iranCalendarRouter } from '../modules/iran-calendar/iran-calendar.routes';
import {
  customerMafiaRouter,
  privateMafiaRouter,
  publicMafiaBookingsRouter,
  publicMafiaRouter,
} from '../modules/mafia/mafia.routes';
import cdnRouter from '../modules/cdn/cdn.routes';
import {
  gamingCenterShortLinkCampaignsRouter,
  gamingCenterShortLinksRouter,
  platformAdminShortLinkCampaignsRouter,
  platformAdminShortLinksRouter,
  scopedShortLinkCampaignsRouter,
  scopedShortLinksRouter,
  shortLinkRedirectRouter,
} from '../modules/short-links/shortLinks.routes';

const router = Router();

// --- Existing Routes ---
router.use('/health', healthRouter);
router.use('/cdn', cdnRouter);
router.use('/auth', authRouter);
router.use('/locations', locationsRouter);
router.use('/onboarding', onboardingRouter);
router.use('/gamingCenters/:gamingCenterId/verification', gamingCenterVerificationRouter);
router.use('/platform-admin/finance', platformFinanceRouter);
router.use('/platform-admin', platformAdminRouter);
router.use('/platform-admin/catalog', platformAdminCatalogRouter);
router.use('/catalog', publicCatalogRouter);
router.use('/gamingCenters', gamingCenterRouter);

// --- GameStation Module Routes ---
// Device categories direct endpoints
router.get(
  '/gamingCenters/:gamingCenterId/device-categories',
  publicApiRateLimiter,
  resolveGamingCenterParam,
  asyncHandler(StationController.getDeviceCategories)
);
router.get(
  '/public/gamingCenters/:gamingCenterSlug/device-categories',
  publicApiRateLimiter,
  resolveGamingCenterBySlug,
  asyncHandler(StationController.getDeviceCategories)
);

// Mount the private router under the gamingCenter-specific path
router.use('/gamingCenters/:gamingCenterId/stations', privateStationRouter);

// Mount the public router under the public gamingCenter path
router.use('/public/gamingCenters/:gamingCenterSlug/stations', publicStationRouter);

// --- Staff Module Routes ---
router.use('/gamingCenters/:gamingCenterId/staff', staffRouter);

// --- Schedules Module Routes ---
router.use('/gamingCenters/:gamingCenterId/schedules', privateSchedulesRouter);
router.use('/public/gamingCenters/:gamingCenterSlug/schedules', resolveGamingCenterBySlug, publicSchedulesRouter);

// --- Closures Module Routes ---
router.use('/gamingCenters/:gamingCenterId/closures', privateClosuresRouter);
router.use('/public/gamingCenters/:gamingCenterSlug/closures', resolveGamingCenterBySlug, publicClosuresRouter);

// --- Shifts Module Routes ---
// Nested under staff for clarity
router.use('/gamingCenters/:gamingCenterId/staff/:userId/staffShifts', shiftsRouter);

// --- Availability Module Routes ---
router.use(
  '/public/gamingCenters/:gamingCenterSlug/availability',
  resolveGamingCenterBySlug,
  availabilityRouter
);

// --- Reservation Module Routes ---
router.use('/gamingCenters/:gamingCenterId/reservation', reservationRoutes);
router.use('/public/gamingCenters/:gamingCenterSlug/reservation', publicReservationRoutes);

// --- Group Booking / Group Reservation Routes ---
router.use('/gamingCenters/:gamingCenterId/group-reservations', privateGroupBookingRouter);
router.use('/public/gamingCenters/:gamingCenterSlug/group-reservations', publicGroupBookingRouter);

// --- Customers Module Routes ---
router.use('/gamingCenters/:gamingCenterId/customers', customersRouter);

// --- Reviews Module Routes ---
router.use('/gamingCenters/:gamingCenterId/ratings', privateReviewsRouter);

// Public GamingCenter Root & Reviews
router.use('/public/gamecenters', publicGameCentersV2Router);
router.use('/public/search', publicSearchRouter);
router.use('/public/cdn', cdnRouter);
router.use('/public/gaming-centers', publicGamingCentersRouter);
router.use('/public/gamingCenters', publicGamingCentersRouter);
router.use('/public/gamingCenters/:gamingCenterSlug', publicGamingCenterRouter);
router.use('/public/gamingCenters/:gamingCenterSlug', publicReviewsRouter);

// --- Settings Module Routes ---
router.use('/gamingCenters/:gamingCenterId/settings', settingsRouter);

// --- Commissions Module Routes ---
router.use('/gamingCenters/:gamingCenterId/commissions', commissionsRoutes);

// --- Gaming Center Wallet Module Routes ---
router.use('/gamingCenters/:gamingCenterId/wallet', gamingCenterWalletRoutes);

// --- Discounts Module Routes ---
router.use('/gamingCenters/:gamingCenterId/discounts', discountsRoutes);

// --- Waitlist Module Routes ---
router.use('/gamingCenters/:gamingCenterId/waitlist', adminWaitlistRouter);
router.use('/customer/waitlist', customerWaitlistRouter);
router.use('/public/gamingCenters/:gamingCenterSlug/waitlist', resolveGamingCenterBySlug, publicWaitlistRouter);

// --- Audit Module Routes ---
router.use('/gamingCenters/:gamingCenterId/audit-logs', auditRoutes);

// --- Notifications Module Routes ---
router.use('/notifications', notificationsRouter);

// --- Customer Panel Routes ---
router.use('/customer', customerPanelRouter);

// --- Ticket Module Routes ---
router.use('/tickets', ticketUserRouter);
router.use('/support/tickets', ticketSupportRouter);
router.use('/admin/tickets', ticketAdminRouter);

// --- Analytics Module Routes ---
router.use('/gamingCenters/:gamingCenterId/analytics', analyticsRoutes);
router.use('/gamingCenters/:gamingCenterId/expenses', expenseRoutes);
router.use('/gamingCenters/:gamingCenterId', dashboardAdminUiRouter);
router.use('/admin', dashboardAdminUiRouter);

// --- Advertisement Module Routes ---
router.use('/gamingCenters/:gamingCenterId/advertisements', advertisementRouter);

// --- Gaming Sessions Module Routes ---
router.use('/gamingCenters/:gamingCenterId/reservation/:reservationId/sessions', gamingSessionsRoutes);

// --- Payments Module Routes ---
router.use('/payments', paymentsCallbackRouter);
router.use('/payments', directPaymentsRouter);
router.use('/gamingCenters/:gamingCenterId/reservation', paymentsRoutes); // This will be scoped within the reservation
router.use('/gamingCenters/:gamingCenterId/payments', paymentsManagementRouter);

// --- CMS Module Routes ---
router.use('/gamingCenters/:gamingCenterId', cmsRouter);

// --- CMS Admin UI ---
router.use('/admin', cmsAdminUiRouter);

// --- Public Advertisement Slider Routes ---
router.use('/public/advertisements', publicAdvertisementsRouter);

// --- Public CMS Routes ---
router.use('/public/gamingCenters/:gamingCenterSlug/pages', publicPagesRouter);
router.use('/public/gamingCenters/:gamingCenterSlug/media', publicMediaRouter);
router.use('/public/gamingCenters/:gamingCenterSlug/links', publicLinksRouter);
router.use('/public/gamingCenters/:gamingCenterSlug/addresses', publicAddressesRouter);

// --- Public Analytics Event Collector ---
router.post('/public/analytics/events', publicAnalyticsRateLimiter, AnalyticsController.collectEvent);
router.post('/public/gamingCenters/:gamingCenterSlug/analytics/events', publicAnalyticsRateLimiter, AnalyticsController.collectEvent);

// --- Webhooks Module ---
router.use(webhooksRoutes);

// --- Iranian Official Calendar Module ---
router.use('/iran-calendar', iranCalendarRouter);

// --- Mafia Sessions & Bookings Module ---
router.use('/gamingCenters/:gamingCenterId/mafia', privateMafiaRouter);
router.use(
  '/public/gamingCenters/:gamingCenterSlug/mafia',
  resolveGamingCenterBySlug,
  publicMafiaRouter
);
router.use('/public/mafia/bookings', publicMafiaBookingsRouter);
router.use('/customer/mafia', customerMafiaRouter);

// --- Short Links, Redirects, Campaigns & Domain Security Module ---
router.use('/short-links/r', shortLinkRedirectRouter);
router.use('/short-links', scopedShortLinksRouter);
router.use('/short-link-campaigns', scopedShortLinkCampaignsRouter);
router.use('/gamingCenters/:gamingCenterId/short-links', gamingCenterShortLinksRouter);
router.use('/gamingCenters/:gamingCenterId/short-link-campaigns', gamingCenterShortLinkCampaignsRouter);
router.use('/platform-admin/short-links', platformAdminShortLinksRouter);
router.use('/platform-admin/short-link-campaigns', platformAdminShortLinkCampaignsRouter);


export default router;
