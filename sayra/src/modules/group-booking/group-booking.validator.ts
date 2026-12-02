import { z } from 'zod';
import { ReservationSource, ReservationStatus } from '@prisma/client';
import { idSchema, CUID_MESSAGE } from '../../common/validators/common.validators';

export const extraControllerSelectionSchema = z.object({
  extraControllerId: idSchema(CUID_MESSAGE),
  quantity: z.number().int().positive('Extra controller quantity must be at least 1').max(100),
});

export const groupBookingItemSchema = z.object({
  stationId: idSchema(CUID_MESSAGE),
  staffId: idSchema(CUID_MESSAGE).optional(),
  extraControllers: z.array(extraControllerSelectionSchema).optional(),
});

export const customerSchema = z.object({
  fullName: z.string().min(2, 'Full name must be at least 2 characters'),
  phone: z.string().min(10, 'Phone must be at least 10 characters'),
  email: z.string().email('Invalid email address').optional(),
});

const discountTypeSelectionEnum = z.enum(['CAMPAIGN', 'DIRECT_DISCOUNT', 'NONE']);

function validateGroupDiscountSelectionFields(
  data: {
    voucherCode?: string | null;
    selectedDiscountId?: string | null;
    selectedType?: 'CAMPAIGN' | 'DIRECT_DISCOUNT' | 'NONE';
    campaignId?: string | null;
  },
  ctx: z.RefinementCtx
) {
  const code = data.voucherCode?.trim() || null;
  const selectedId = data.selectedDiscountId?.trim() || null;
  const campaignId = data.campaignId?.trim() || null;

  if (campaignId && selectedId && campaignId !== selectedId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'campaignId and selectedDiscountId cannot refer to different discounts.',
      path: ['campaignId'],
    });
  }

  if (data.selectedType === 'NONE' && (code || selectedId || campaignId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Cannot provide voucherCode, selectedDiscountId, or campaignId when selectedType is NONE.',
      path: ['selectedType'],
    });
  }

  if (data.selectedType === 'DIRECT_DISCOUNT' && (code || campaignId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Cannot combine DIRECT_DISCOUNT with voucherCode or campaignId.',
      path: ['selectedType'],
    });
  }
}

export const createPublicGroupReservationSchema = z.object({
  headers: z.object({
    'idempotency-key': z.string().min(16).max(128).optional(),
  }).passthrough().optional(),
  params: z.object({
    gamingCenterSlug: z.string(),
  }),
  body: z
    .object({
      startTime: z.string().datetime(),
      durationMinutes: z.number().int().min(15).max(1440).optional().default(60),
      items: z.array(groupBookingItemSchema).min(1, 'At least one station item is required'),
      customer: customerSchema,
      note: z.string().max(500).optional(),
      voucherCode: z.string().trim().optional().nullable(),
      selectedDiscountId: z.string().trim().min(1).max(100).optional().nullable(),
      selectedType: discountTypeSelectionEnum.optional(),
      campaignId: z.string().trim().min(1).max(100).optional().nullable(),
      useWallet: z.boolean().optional(),
      provider: z.string().optional(),
    })
    .superRefine(validateGroupDiscountSelectionFields),
});

export const checkoutGroupReservationSchema = z.object({
  headers: z.object({
    'idempotency-key': z.string().min(16).max(128).optional(),
  }).passthrough().optional(),
  params: z.object({
    gamingCenterSlug: z.string(),
  }),
  body: z
    .object({
      startTime: z.string().datetime(),
      durationMinutes: z.number().int().min(15).max(1440).optional().default(60),
      items: z.array(groupBookingItemSchema).min(1, 'At least one station item is required'),
      customer: customerSchema,
      note: z.string().max(500).optional(),
      voucherCode: z.string().trim().optional().nullable(),
      selectedDiscountId: z.string().trim().min(1).max(100).optional().nullable(),
      selectedType: discountTypeSelectionEnum.optional(),
      campaignId: z.string().trim().min(1).max(100).optional().nullable(),
      provider: z.string().optional(),
      useWallet: z.boolean().optional(),
    })
    .superRefine(validateGroupDiscountSelectionFields),
});

export const createGroupBookingSchema = z.object({
  params: z.object({
    gamingCenterId: z.string(),
  }),
  body: z
    .object({
      startTime: z.string().datetime(),
      durationMinutes: z.number().int().min(15).max(1440).optional().default(60),
      items: z.array(groupBookingItemSchema).min(1, 'At least one station item is required'),
      customer: customerSchema,
      note: z.string().max(500).optional(),
      source: z.nativeEnum(ReservationSource).optional(),
      voucherCode: z.string().trim().optional().nullable(),
      selectedDiscountId: z.string().trim().min(1).max(100).optional().nullable(),
      selectedType: discountTypeSelectionEnum.optional(),
      campaignId: z.string().trim().min(1).max(100).optional().nullable(),
      useWallet: z.boolean().optional(),
      provider: z.string().optional(),
    })
    .superRefine(validateGroupDiscountSelectionFields),
});

export const listGroupBookingQuerySchema = z.object({
  params: z.object({
    gamingCenterId: z.string(),
  }),
  query: z.object({
    page: z.coerce.number().int().positive().optional().default(1),
    pageSize: z.coerce.number().int().positive().max(100).optional().default(20),
    status: z.nativeEnum(ReservationStatus).optional(),
    customerProfileId: idSchema(CUID_MESSAGE).optional(),
    customerAccountId: idSchema(CUID_MESSAGE).optional(),
    dateFrom: z.string().datetime().optional(),
    dateTo: z.string().datetime().optional(),
  }),
});

export const groupBookingIdParamSchema = z.object({
  params: z.object({
    gamingCenterId: z.string(),
    id: idSchema(CUID_MESSAGE),
  }),
});

export const cancelGroupBookingSchema = z.object({
  params: z.object({
    gamingCenterId: z.string(),
    id: idSchema(CUID_MESSAGE),
  }),
  body: z.object({
    reason: z.string().max(500).optional(),
  }).optional(),
});

export type CreatePublicGroupReservationInput = z.infer<typeof createPublicGroupReservationSchema>['body'];
export type CreateGroupBookingInput = z.infer<typeof createGroupBookingSchema>['body'];
export type ListGroupBookingQuery = z.infer<typeof listGroupBookingQuerySchema>['query'];
