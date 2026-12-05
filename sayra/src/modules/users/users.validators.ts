import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { baseFilterSchema } from '../../common/validators/query.validators';
import { idSchema } from '../../common/validators/common.validators';
import { normalizePhone } from '../../common/utils/phone';

const TENANT_STAFF_ROLES = [UserRole.MANAGER, UserRole.SUPERVISOR, UserRole.STAFF] as const;

export const createUserSchema = z.object({
  body: z.object({
    fullName: z.string().min(3, 'Full name must be at least 3 characters long'),
    phone: z
      .string()
      .regex(/^09[0-9]{9}$/, 'Invalid Iranian phone number format')
      .transform((value) => normalizePhone(value)),
    role: z.enum(TENANT_STAFF_ROLES),
    isPublic: z.boolean().optional(),
    publicName: z.string().optional(),
    bio: z.string().optional(),
    avatarUrl: z.string().url().optional(),
  }),
});

export const updateUserSchema = z.object({
  body: z.object({
    fullName: z.string().min(3, 'Full name must be at least 3 characters long').optional(),
    role: z.enum(TENANT_STAFF_ROLES).optional(),
    isActive: z.boolean().optional(),
    isPublic: z.boolean().optional(),
    publicName: z.string().optional(),
    bio: z.string().optional(),
    avatarUrl: z.string().url().optional(),
  }),
  params: z.object({
    userId: idSchema('Invalid user ID format'),
  })
});

export const listUsersSchema = baseFilterSchema.extend({
  role: z.nativeEnum(UserRole).optional(),
  isPublic: z.preprocess(
    (val) => (val === 'true' ? true : val === 'false' ? false : undefined),
    z.boolean().optional()
  ),
  stationId: z.string().optional(),
});

export type CreateUserInput = z.infer<typeof createUserSchema>['body'];
export type UpdateUserInput = z.infer<typeof updateUserSchema>['body'];
export type ListUsersQuery = z.infer<typeof listUsersSchema>;
