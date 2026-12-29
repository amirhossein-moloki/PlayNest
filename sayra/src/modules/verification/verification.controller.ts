import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Response, NextFunction } from 'express';
import { AppRequest } from '../../types/express';
import { VerificationStation } from './verification.station';
import {
  submitVerificationSchema,
  approveVerificationSchema,
  rejectVerificationSchema,
  listVerificationsQuerySchema,
} from './verification.validators';
import { GamingCenterVerificationStatus } from '@prisma/client';
import { getStorageAdapter } from '../media/storage';
import { env } from '../../config/env';
import {
  KYC_RASTER_FORMATS,
  validateAndReencodeRasterImage,
} from '../../common/utils/image-validation';
import AppError from '../../common/errors/AppError';
import httpStatus from 'http-status';

const LICENSE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function resolveLocalLicensePath(gamingCenterId: string, licenseUrl: string | null | undefined): string | null {
  if (!licenseUrl || licenseUrl.includes('\0')) {
    return null;
  }

  let pathname = licenseUrl.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return null;
    }
  }

  const publicPath = env.MEDIA_LOCAL_PUBLIC_PATH.replace(/\/$/, '');
  const prefix = `${publicPath}/`;
  if (!pathname.startsWith(prefix)) {
    return null;
  }

  let storageKey: string;
  try {
    storageKey = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return null;
  }
  const expectedPrefix = `gamingCenters/${gamingCenterId}/verification/`;
  if (!storageKey.startsWith(expectedPrefix)) {
    return null;
  }

  const rootDir = path.resolve(env.MEDIA_LOCAL_ROOT);
  const resolved = path.resolve(rootDir, storageKey);
  if (!resolved.startsWith(`${rootDir}${path.sep}`)) {
    return null;
  }

  return resolved;
}

async function sendLicenseFile(
  res: Response,
  gamingCenterId: string,
  licenseUrl: string | null | undefined
) {
  const filePath = resolveLocalLicensePath(gamingCenterId, licenseUrl);
  if (!filePath) {
    throw new AppError('Business license file not found', httpStatus.NOT_FOUND);
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      throw new AppError('Business license file not found', httpStatus.NOT_FOUND);
    }
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    throw new AppError('Business license file not found', httpStatus.NOT_FOUND);
  }

  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', LICENSE_MIME_BY_EXT[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.sendFile(filePath, { dotfiles: 'deny' });
}

export const VerificationController = {
  // Center Manager: Submit KYC documents
  async submitVerification(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const gamingCenterId = req.params.gamingCenterId || (req.actor as any)?.gamingCenterId;
      if (!gamingCenterId) {
        throw new AppError('Gaming center ID is required', httpStatus.BAD_REQUEST);
      }

      const validated = submitVerificationSchema.parse(req.body);

      // Handle uploaded file if present
      if (req.file) {
        const sanitizedImage = await validateAndReencodeRasterImage(req.file.buffer, {
          allowedFormats: KYC_RASTER_FORMATS,
        });
        const adapter = getStorageAdapter();
        const storageKey = `gamingCenters/${gamingCenterId}/verification/license-${Date.now()}${sanitizedImage.ext}`;
        const uploadResult = await adapter.upload({
          key: storageKey,
          body: sanitizedImage.buffer,
          contentType: sanitizedImage.mime,
          cacheControl: 'private, no-store',
        });
        validated.businessLicenseUrl = uploadResult.url;
      }

      if (!validated.businessLicenseUrl) {
        throw new AppError('ارسال تصویر پروانه کسب الزامی است (حداکثر ۵ مگابایت)', httpStatus.BAD_REQUEST);
      }

      const result = await VerificationStation.submitVerification(
        gamingCenterId,
        {
          ownerFullName: validated.ownerFullName,
          phoneNumber: validated.phoneNumber,
          gamingCenterName: validated.gamingCenterName,
          businessLicenseUrl: validated.businessLicenseUrl,
          nationalCardUrl: validated.nationalCardUrl,
          idWithSelfieUrl: validated.idWithSelfieUrl,
        },
        req.actor,
        { ip: req.ip, userAgent: req.headers['user-agent'] as string }
      );
      return res.created(result);
    } catch (err) {
      next(err);
    }
  },

  // Center Manager: Get verification status
  async getVerificationStatus(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const gamingCenterId = req.params.gamingCenterId || (req.actor as any)?.gamingCenterId;
      if (!gamingCenterId) {
        throw new AppError('Gaming center ID is required', httpStatus.BAD_REQUEST);
      }
      const result = await VerificationStation.getVerificationStatus(gamingCenterId);
      return res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  // Center Manager: Stream latest business license image
  async getVerificationLicense(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const gamingCenterId = req.params.gamingCenterId || (req.actor as any)?.gamingCenterId;
      if (!gamingCenterId) {
        throw new AppError('Gaming center ID is required', httpStatus.BAD_REQUEST);
      }
      const result = await VerificationStation.getVerificationStatus(gamingCenterId);
      await sendLicenseFile(res, gamingCenterId, result.latestVerification?.businessLicenseUrl);
    } catch (err) {
      next(err);
    }
  },

  // Platform Admin: List verification submissions
  async listVerifications(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const query = listVerificationsQuerySchema.parse(req.query);
      const result = await VerificationStation.listVerifications({
        status: query.status as GamingCenterVerificationStatus | undefined,
        page: query.page,
        limit: query.limit,
      });
      return res.ok(result.items, {
        pagination: {
          page: result.pagination.page,
          pageSize: result.pagination.limit,
          totalItems: result.pagination.totalItems,
          totalPages: result.pagination.totalPages,
        },
      });
    } catch (err) {
      next(err);
    }
  },

  // Platform Admin: Get verification request details
  async getVerificationDetails(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const result = await VerificationStation.getVerificationDetails(id);
      return res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  // Platform Admin: Stream business license image for a verification request
  async getVerificationLicenseById(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const result = await VerificationStation.getVerificationDetails(id);
      await sendLicenseFile(res, result.gamingCenterId, result.businessLicenseUrl);
    } catch (err) {
      next(err);
    }
  },

  // Platform Admin: Approve verification
  async approveVerification(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const adminId = req.actor.id;
      const validated = approveVerificationSchema.parse(req.body);
      const result = await VerificationStation.approveVerification(
        id,
        adminId,
        req.actor,
        { ip: req.ip, userAgent: req.headers['user-agent'] as string },
        validated
      );
      return res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  // Platform Admin: Reject verification with reason
  async rejectVerification(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const adminId = req.actor.id;
      const validated = rejectVerificationSchema.parse(req.body);
      const result = await VerificationStation.rejectVerification(
        id,
        adminId,
        validated.rejectionReason,
        req.actor,
        { ip: req.ip, userAgent: req.headers['user-agent'] as string }
      );
      return res.ok(result);
    } catch (err) {
      next(err);
    }
  },
};
