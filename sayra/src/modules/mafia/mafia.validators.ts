import { z } from 'zod';
import { MafiaBookingStatus, MafiaSessionStatus, PaymentMethod, PaymentProvider } from '@prisma/client';
import { parseOptionalBoolean } from '../../common/validators/query.validators';

const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
const dateRegex = /^\d{4}-\d{2}-\d{2}$/;

export const createMafiaSessionSchema = z
  .object({
    title: z.string().trim().min(2, 'Title must be at least 2 characters').max(120),
    description: z.string().trim().max(1000).optional().nullable(),
    sessionDate: z.string().regex(dateRegex, 'sessionDate must be YYYY-MM-DD'),
    startTime: z.string().regex(timeRegex, 'startTime must be HH:mm'),
    endTime: z.string().regex(timeRegex, 'endTime must be HH:mm'),
    totalCapacity: z.number().int().min(1).max(200),
    minPlayers: z.number().int().min(1).max(200).optional().default(6),
    pricePerPerson: z.number().int().min(0),
    currency: z.string().length(3).optional().default('IRR'),
    isActive: z.boolean().optional().default(true),
  })
  .refine((d) => d.minPlayers <= d.totalCapacity, {
    message: 'minPlayers cannot exceed totalCapacity',
    path: ['minPlayers'],
  });

export const updateMafiaSessionSchema = z
  .object({
    title: z.string().trim().min(2).max(120).optional(),
    description: z.string().trim().max(1000).optional().nullable(),
    sessionDate: z.string().regex(dateRegex, 'sessionDate must be YYYY-MM-DD').optional(),
    startTime: z.string().regex(timeRegex, 'startTime must be HH:mm').optional(),
    endTime: z.string().regex(timeRegex, 'endTime must be HH:mm').optional(),
    totalCapacity: z.number().int().min(1).max(200).optional(),
    minPlayers: z.number().int().min(1).max(200).optional(),
    pricePerPerson: z.number().int().min(0).optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (d) =>
      d.minPlayers === undefined ||
      d.totalCapacity === undefined ||
      d.minPlayers <= d.totalCapacity,
    {
      message: 'minPlayers cannot exceed totalCapacity',
      path: ['minPlayers'],
    }
  );

export const updateMafiaSessionStatusSchema = z
  .object({
    status: z.nativeEnum(MafiaSessionStatus).optional(),
    isActive: z.boolean().optional(),
    cancellationReason: z.string().trim().max(500).optional(),
  })
  .refine((d) => d.status !== undefined || d.isActive !== undefined, {
    message: 'Either status or isActive must be provided',
  });

export const listMafiaSessionsQuerySchema = z.object({
  status: z.nativeEnum(MafiaSessionStatus).optional(),
  isActive: parseOptionalBoolean(),
  dateFrom: z.string().regex(dateRegex).optional(),
  dateTo: z.string().regex(dateRegex).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const listMafiaBookingsQuerySchema = z.object({
  mafiaSessionId: z.string().min(1).optional(),
  status: z.nativeEnum(MafiaBookingStatus).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const updateMafiaBookingStatusSchema = z.object({
  status: z.enum([
    MafiaBookingStatus.CONFIRMED,
    MafiaBookingStatus.CANCELLED,
    MafiaBookingStatus.COMPLETED,
    MafiaBookingStatus.NO_SHOW,
  ]),
  cancellationReason: z.string().trim().max(500).optional(),
});

export const createMafiaBookingSchema = z.object({
  seatsCount: z.number().int().min(1).max(50),
  customerName: z.string().trim().min(2, 'Customer name is required').max(120),
  customerPhone: z.string().regex(/^(\+98|0)?9\d{9}$/, 'Invalid Iranian phone number'),
  notes: z.string().trim().max(500).optional(),
  holdMinutes: z.number().int().min(5).max(60).optional().default(15),
});

export const payMafiaBookingSchema = z.object({
  method: z.nativeEnum(PaymentMethod).optional().default(PaymentMethod.ONLINE),
  provider: z.nativeEnum(PaymentProvider).optional().default(PaymentProvider.MANUAL),
  referenceCode: z.string().trim().max(120).optional(),
  idempotencyKey: z.string().trim().max(120).optional(),
});

export const cancelMafiaBookingSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  customerPhone: z.string().regex(/^(\+98|0)?9\d{9}$/).optional(),
});

export type CreateMafiaSessionInput = z.infer<typeof createMafiaSessionSchema>;
export type UpdateMafiaSessionInput = z.infer<typeof updateMafiaSessionSchema>;
export type UpdateMafiaSessionStatusInput = z.infer<typeof updateMafiaSessionStatusSchema>;
export type ListMafiaSessionsQuery = z.infer<typeof listMafiaSessionsQuerySchema>;
export type ListMafiaBookingsQuery = z.infer<typeof listMafiaBookingsQuerySchema>;
export type UpdateMafiaBookingStatusInput = z.infer<typeof updateMafiaBookingStatusSchema>;
export type CreateMafiaBookingInput = z.infer<typeof createMafiaBookingSchema>;
export type PayMafiaBookingInput = z.infer<typeof payMafiaBookingSchema>;
export type CancelMafiaBookingInput = z.infer<typeof cancelMafiaBookingSchema>;
