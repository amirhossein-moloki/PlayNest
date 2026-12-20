import { NextFunction, Request, Response } from 'express';
import { SessionActorType } from '@prisma/client';
import { resolveOptionalActor } from '../../common/middleware/auth';
import { mafiaService } from './mafia.service';
import {
  cancelMafiaBookingSchema,
  createMafiaBookingSchema,
  createMafiaSessionSchema,
  listMafiaBookingsQuerySchema,
  listMafiaSessionsQuerySchema,
  payMafiaBookingSchema,
  updateMafiaBookingStatusSchema,
  updateMafiaSessionSchema,
  updateMafiaSessionStatusSchema,
} from './mafia.validators';

export const mafiaController = {
  async createSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId } = req.params;
      const body = createMafiaSessionSchema.parse(req.body);
      const session = await mafiaService.createSession(gamingCenterId, body, req.actor!, {
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      res.created(session);
    } catch (err) {
      next(err);
    }
  },

  async listCenterSessions(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId } = req.params;
      const query = listMafiaSessionsQuerySchema.parse(req.query);
      const result = await mafiaService.listCenterSessions(gamingCenterId, query);
      res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  async getCenterSessionById(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId, sessionId } = req.params;
      const session = await mafiaService.getCenterSessionById(gamingCenterId, sessionId);
      res.ok(session);
    } catch (err) {
      next(err);
    }
  },

  async updateSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId, sessionId } = req.params;
      const body = updateMafiaSessionSchema.parse(req.body);
      const updated = await mafiaService.updateSession(
        gamingCenterId,
        sessionId,
        body,
        req.actor!,
        { ip: req.ip, userAgent: req.get('user-agent') }
      );
      res.ok(updated);
    } catch (err) {
      next(err);
    }
  },

  async updateSessionStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId, sessionId } = req.params;
      const body = updateMafiaSessionStatusSchema.parse(req.body);
      const updated = await mafiaService.updateSessionStatus(
        gamingCenterId,
        sessionId,
        body,
        req.actor!,
        { ip: req.ip, userAgent: req.get('user-agent') }
      );
      res.ok(updated);
    } catch (err) {
      next(err);
    }
  },

  async deleteSession(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId, sessionId } = req.params;
      await mafiaService.deleteSession(gamingCenterId, sessionId, req.actor!, {
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      res.noContent();
    } catch (err) {
      next(err);
    }
  },

  async listCenterBookings(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId } = req.params;
      const query = listMafiaBookingsQuerySchema.parse(req.query);
      const result = await mafiaService.listCenterBookings(gamingCenterId, query);
      res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  async updateBookingStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId, bookingId } = req.params;
      const body = updateMafiaBookingStatusSchema.parse(req.body);
      const updated = await mafiaService.updateBookingStatus(
        gamingCenterId,
        bookingId,
        body,
        req.actor!,
        { ip: req.ip, userAgent: req.get('user-agent') }
      );
      res.ok(updated);
    } catch (err) {
      next(err);
    }
  },

  async listPublicSessions(req: Request, res: Response, next: NextFunction) {
    try {
      const gamingCenterId = req.params.gamingCenterId;
      const query = listMafiaSessionsQuerySchema.parse(req.query);
      const result = await mafiaService.listPublicSessions(gamingCenterId, query);
      res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  async createPublicBooking(req: Request, res: Response, next: NextFunction) {
    try {
      const { gamingCenterId, sessionId } = req.params;
      const body = createMafiaBookingSchema.parse(req.body);
      const actor = await resolveOptionalActor(req);
      const customerAccountId =
        actor?.actorType === SessionActorType.CUSTOMER ? actor.id : undefined;

      const result = await mafiaService.createBooking(sessionId, body, {
        gamingCenterId,
        customerAccountId,
      });
      res.created(result);
    } catch (err) {
      next(err);
    }
  },

  async createCustomerBooking(req: Request, res: Response, next: NextFunction) {
    try {
      const { sessionId } = req.params;
      const body = createMafiaBookingSchema.parse(req.body);
      const result = await mafiaService.createBooking(sessionId, body, {
        customerAccountId: req.actor!.id,
      });
      res.created(result);
    } catch (err) {
      next(err);
    }
  },

  async payBooking(req: Request, res: Response, next: NextFunction) {
    try {
      const { bookingId } = req.params;
      const body = payMafiaBookingSchema.parse(req.body);
      const actor = req.actor ?? (await resolveOptionalActor(req));
      const customerAccountId =
        actor?.actorType === SessionActorType.CUSTOMER ? actor.id : undefined;

      const result = await mafiaService.payBooking(bookingId, body, {
        customerAccountId,
      });
      res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  async getBookingById(req: Request, res: Response, next: NextFunction) {
    try {
      const { bookingId } = req.params;
      const customerAccountId =
        req.actor?.actorType === SessionActorType.CUSTOMER ? req.actor.id : undefined;
      const booking = await mafiaService.getBookingById(bookingId, { customerAccountId });
      res.ok(booking);
    } catch (err) {
      next(err);
    }
  },

  async listCustomerBookings(req: Request, res: Response, next: NextFunction) {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Math.min(50, Number(req.query.limit) || 20);
      const result = await mafiaService.listCustomerBookings(req.actor!.id, page, limit);
      res.ok(result);
    } catch (err) {
      next(err);
    }
  },

  async cancelBooking(req: Request, res: Response, next: NextFunction) {
    try {
      const { bookingId } = req.params;
      const body = cancelMafiaBookingSchema.parse(req.body || {});
      const actor = req.actor ?? (await resolveOptionalActor(req));
      const customerAccountId =
        actor?.actorType === SessionActorType.CUSTOMER ? actor.id : undefined;

      const updated = await mafiaService.cancelCustomerBooking(bookingId, body, {
        customerAccountId,
      });
      res.ok(updated);
    } catch (err) {
      next(err);
    }
  },
};
