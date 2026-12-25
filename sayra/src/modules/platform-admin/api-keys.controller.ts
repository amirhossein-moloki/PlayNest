import { Response, NextFunction } from 'express';
import { z } from 'zod';
import { AppRequest } from '../../types/express';
import { ApiKeysService } from './api-keys.service';

export const createApiKeySchema = z.object({
  body: z.object({
    name: z.string().trim().min(1).max(120),
    expiresAt: z.string().datetime().optional().nullable(),
  }),
});

export const ApiKeysController = {
  async list(_req: AppRequest, res: Response, next: NextFunction) {
    try {
      const items = await ApiKeysService.list();
      res.ok(items);
    } catch (err) {
      next(err);
    }
  },

  async create(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const { name, expiresAt } = req.body as { name: string; expiresAt?: string | null };
      const created = await ApiKeysService.create({
        name,
        platformAdminId: req.actor.id,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      });
      res.created(created);
    } catch (err) {
      next(err);
    }
  },

  async revoke(req: AppRequest, res: Response, next: NextFunction) {
    try {
      const updated = await ApiKeysService.revoke(req.params.id);
      res.ok(updated);
    } catch (err) {
      next(err);
    }
  },
};
