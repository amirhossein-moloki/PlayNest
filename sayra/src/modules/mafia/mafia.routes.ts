import { Router } from 'express';
import { SessionActorType, UserRole } from '@prisma/client';
import { asyncHandler } from '../../common/middleware/asyncHandler';
import { authMiddleware } from '../../common/middleware/auth';
import { publicApiRateLimiter, privateApiRateLimiter } from '../../common/middleware/rateLimit';
import { requireActorType } from '../../common/middleware/requireActorType';
import { requireRole } from '../../common/middleware/requireRole';
import { tenantGuard } from '../../common/middleware/tenantGuard';
import { mafiaController } from './mafia.controller';

// 1. Gaming Center Panel (/api/v1/gamingCenters/:gamingCenterId/mafia)
export const privateMafiaRouter = Router({ mergeParams: true });
privateMafiaRouter.use(authMiddleware, tenantGuard);

privateMafiaRouter.post(
  '/sessions',
  requireRole([UserRole.MANAGER, UserRole.ADMIN]),
  asyncHandler(mafiaController.createSession)
);
privateMafiaRouter.get(
  '/sessions',
  requireRole([UserRole.MANAGER, UserRole.ADMIN, UserRole.STAFF]),
  asyncHandler(mafiaController.listCenterSessions)
);
privateMafiaRouter.get(
  '/sessions/:sessionId',
  requireRole([UserRole.MANAGER, UserRole.ADMIN, UserRole.STAFF]),
  asyncHandler(mafiaController.getCenterSessionById)
);
privateMafiaRouter.patch(
  '/sessions/:sessionId',
  requireRole([UserRole.MANAGER, UserRole.ADMIN]),
  asyncHandler(mafiaController.updateSession)
);
privateMafiaRouter.patch(
  '/sessions/:sessionId/status',
  requireRole([UserRole.MANAGER, UserRole.ADMIN]),
  asyncHandler(mafiaController.updateSessionStatus)
);
privateMafiaRouter.delete(
  '/sessions/:sessionId',
  requireRole([UserRole.MANAGER, UserRole.ADMIN]),
  asyncHandler(mafiaController.deleteSession)
);

privateMafiaRouter.get(
  '/bookings',
  requireRole([UserRole.MANAGER, UserRole.ADMIN, UserRole.STAFF]),
  asyncHandler(mafiaController.listCenterBookings)
);
privateMafiaRouter.patch(
  '/bookings/:bookingId/status',
  requireRole([UserRole.MANAGER, UserRole.ADMIN, UserRole.STAFF]),
  asyncHandler(mafiaController.updateBookingStatus)
);

// 2. Public Gaming Center Mafia Sessions (/api/v1/public/gamingCenters/:gamingCenterSlug/mafia)
export const publicMafiaRouter = Router({ mergeParams: true });
publicMafiaRouter.get(
  '/sessions',
  publicApiRateLimiter,
  asyncHandler(mafiaController.listPublicSessions)
);
publicMafiaRouter.post(
  '/sessions/:sessionId/book',
  publicApiRateLimiter,
  asyncHandler(mafiaController.createPublicBooking)
);

// 3. Public Mafia Bookings (/api/v1/public/mafia/bookings)
export const publicMafiaBookingsRouter = Router();
publicMafiaBookingsRouter.get(
  '/:bookingId',
  publicApiRateLimiter,
  asyncHandler(mafiaController.getBookingById)
);
publicMafiaBookingsRouter.post(
  '/:bookingId/pay',
  publicApiRateLimiter,
  asyncHandler(mafiaController.payBooking)
);
publicMafiaBookingsRouter.post(
  '/:bookingId/cancel',
  publicApiRateLimiter,
  asyncHandler(mafiaController.cancelBooking)
);

// 4. Authenticated Customer Mafia (/api/v1/customer/mafia)
export const customerMafiaRouter = Router();
customerMafiaRouter.use(
  authMiddleware,
  requireActorType(SessionActorType.CUSTOMER),
  privateApiRateLimiter
);
customerMafiaRouter.post(
  '/sessions/:sessionId/book',
  asyncHandler(mafiaController.createCustomerBooking)
);
customerMafiaRouter.get('/bookings', asyncHandler(mafiaController.listCustomerBookings));
customerMafiaRouter.get('/bookings/:bookingId', asyncHandler(mafiaController.getBookingById));
customerMafiaRouter.post('/bookings/:bookingId/pay', asyncHandler(mafiaController.payBooking));
customerMafiaRouter.post('/bookings/:bookingId/cancel', asyncHandler(mafiaController.cancelBooking));
