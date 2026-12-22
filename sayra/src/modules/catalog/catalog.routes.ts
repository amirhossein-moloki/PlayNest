import { Router } from 'express';
import * as CatalogController from './catalog.controller';
import { validate } from '../../common/middleware/validate';
import {
  createDeviceCategorySchema,
  updateDeviceCategorySchema,
  createDeviceTypeSchema,
  updateDeviceTypeSchema,
  createDeviceCatalogSchema,
  updateDeviceCatalogSchema,
  createGameCatalogSchema,
  updateGameCatalogSchema,
  replaceGameAliasesSchema,
  mergeGamesSchema,
  catalogIdParamSchema,
} from './catalog.validator';
import { authMiddleware } from '../../common/middleware/auth';
import { requirePlatformAdmin } from '../../common/middleware/requirePlatformAdmin';
import { privateApiRateLimiter, publicApiRateLimiter } from '../../common/middleware/rateLimit';
import { asyncHandler } from '../../common/middleware/asyncHandler';
import multer from 'multer';

const catalogUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only images are allowed') as any); // eslint-disable-line @typescript-eslint/no-explicit-any
    }
  },
});

// ==========================================
// Platform Admin Catalog Router
// ==========================================
export const platformAdminCatalogRouter = Router();

// Protect all admin catalog routes with auth and requirePlatformAdmin
platformAdminCatalogRouter.use(authMiddleware, requirePlatformAdmin, privateApiRateLimiter);

// Device Categories (Dynamic Categories)
platformAdminCatalogRouter.post(
  '/device-categories',
  validate(createDeviceCategorySchema),
  asyncHandler(CatalogController.createDeviceCategory)
);
platformAdminCatalogRouter.get(
  '/device-categories',
  asyncHandler(CatalogController.getDeviceCategories)
);
platformAdminCatalogRouter.get(
  '/device-categories/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getDeviceCategoryById)
);
platformAdminCatalogRouter.patch(
  '/device-categories/:id',
  validate(updateDeviceCategorySchema),
  asyncHandler(CatalogController.updateDeviceCategory)
);
platformAdminCatalogRouter.delete(
  '/device-categories/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.deleteDeviceCategory)
);

// Device Types (Dynamic Types)
platformAdminCatalogRouter.post(
  '/device-types',
  validate(createDeviceTypeSchema),
  asyncHandler(CatalogController.createDeviceType)
);
platformAdminCatalogRouter.get(
  '/device-types',
  asyncHandler(CatalogController.getDeviceTypes)
);
platformAdminCatalogRouter.get(
  '/device-types/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getDeviceTypeById)
);
platformAdminCatalogRouter.patch(
  '/device-types/:id',
  validate(updateDeviceTypeSchema),
  asyncHandler(CatalogController.updateDeviceType)
);
platformAdminCatalogRouter.delete(
  '/device-types/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.deleteDeviceType)
);

// Devices
platformAdminCatalogRouter.post(
  '/devices',
  catalogUpload.single('file'),
  validate(createDeviceCatalogSchema),
  asyncHandler(CatalogController.createDevice)
);
platformAdminCatalogRouter.get(
  '/devices',
  asyncHandler(CatalogController.getDevices)
);
platformAdminCatalogRouter.get(
  '/devices/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getDeviceById)
);
platformAdminCatalogRouter.patch(
  '/devices/:id',
  catalogUpload.single('file'),
  validate(updateDeviceCatalogSchema),
  asyncHandler(CatalogController.updateDevice)
);
platformAdminCatalogRouter.delete(
  '/devices/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.deleteDevice)
);

// Games (Register static sub-paths BEFORE /games/:id)
platformAdminCatalogRouter.get(
  '/games/duplicates',
  asyncHandler(CatalogController.getDuplicateGames)
);
platformAdminCatalogRouter.post(
  '/games/merge',
  validate(mergeGamesSchema),
  asyncHandler(CatalogController.mergeGames)
);
platformAdminCatalogRouter.post(
  '/games',
  catalogUpload.single('file'),
  validate(createGameCatalogSchema),
  asyncHandler(CatalogController.createGame)
);
platformAdminCatalogRouter.get(
  '/games',
  asyncHandler(CatalogController.getGames)
);
platformAdminCatalogRouter.get(
  '/games/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getGameById)
);
platformAdminCatalogRouter.put(
  '/games/:id/aliases',
  validate(replaceGameAliasesSchema),
  asyncHandler(CatalogController.replaceGameAliases)
);
platformAdminCatalogRouter.patch(
  '/games/:id',
  catalogUpload.single('file'),
  validate(updateGameCatalogSchema),
  asyncHandler(CatalogController.updateGame)
);
platformAdminCatalogRouter.delete(
  '/games/:id',
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.deleteGame)
);

// ==========================================
// Public / Gaming Center Manager Catalog Router
// ==========================================
export const publicCatalogRouter = Router();

// Device Categories (Public / Manager - active only, ordered by sortOrder)
publicCatalogRouter.get(
  '/device-categories',
  publicApiRateLimiter,
  (req, _res, next) => {
    req.query.isActive = 'true';
    next();
  },
  asyncHandler(CatalogController.getDeviceCategories)
);

publicCatalogRouter.get(
  '/device-categories/:id',
  publicApiRateLimiter,
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getDeviceCategoryById)
);

// Device Types (Public / Manager)
publicCatalogRouter.get(
  '/device-types',
  publicApiRateLimiter,
  (req, _res, next) => {
    if (req.query.isActive === undefined) {
      req.query.isActive = 'true';
    }
    next();
  },
  asyncHandler(CatalogController.getDeviceTypes)
);

publicCatalogRouter.get(
  '/device-types/:id',
  publicApiRateLimiter,
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getDeviceTypeById)
);

// Allow authenticated users (managers, staff, admins) or public to view active catalog items
publicCatalogRouter.get(
  '/devices',
  publicApiRateLimiter,
  (req, _res, next) => {
    // Default to active devices unless explicitly permitted
    if (req.query.isActive === undefined) {
      req.query.isActive = 'true';
    }
    next();
  },
  asyncHandler(CatalogController.getDevices)
);

publicCatalogRouter.get(
  '/devices/:id',
  publicApiRateLimiter,
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getDeviceById)
);

publicCatalogRouter.get(
  '/games',
  publicApiRateLimiter,
  (req, _res, next) => {
    // Default to active games unless explicitly permitted
    if (req.query.isActive === undefined) {
      req.query.isActive = 'true';
    }
    next();
  },
  asyncHandler(CatalogController.getGames)
);

publicCatalogRouter.get(
  '/games/:id',
  publicApiRateLimiter,
  validate(catalogIdParamSchema),
  asyncHandler(CatalogController.getGameById)
);
