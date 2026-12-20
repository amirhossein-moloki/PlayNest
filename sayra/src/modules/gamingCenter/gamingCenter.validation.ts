import { z } from 'zod';
import { GamePlayMode, GamingCenterFeature } from '@prisma/client';
import { zodGameStationTypeOptional } from '../../common/utils/station-type';
import { baseFilterSchema, parseOptionalBoolean } from '../../common/validators/query.validators';
import { isValidCoordinatePair, parseSearchDeviceAlias } from '../../common/utils/searchText';
import { gamingCenterSlugSchema } from '../../common/utils/gamingCenterSlug';
import {
  ALLOWED_PUBLIC_AMENITIES,
  parseFeatureQueryTokens,
} from '../../common/utils/gamingCenterFeatures';

export const createGamingCenterSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters long'),
  slug: gamingCenterSlugSchema,
  ownerId: z.string().min(1, 'Owner ID is required'),
  games: z.array(z.string()).max(100, 'Games list cannot exceed 100 items').optional().default([]),
  features: z.array(z.nativeEnum(GamingCenterFeature)).optional(),
  hasFoodService: z.boolean().optional(),
});

export const updateGamingCenterSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters long').optional(),
  slug: gamingCenterSlugSchema.optional(),
  isActive: z.boolean().optional(),
  games: z.array(z.string()).max(100, 'Games list cannot exceed 100 items').optional(),
  features: z.array(z.nativeEnum(GamingCenterFeature)).optional(),
  hasFoodService: z.boolean().optional(),
});

export const updateGamingCenterFeaturesSchema = z
  .object({
    features: z.array(z.nativeEnum(GamingCenterFeature)).optional(),
    enable: z.array(z.nativeEnum(GamingCenterFeature)).optional(),
    disable: z.array(z.nativeEnum(GamingCenterFeature)).optional(),
    hasFoodService: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.features !== undefined ||
      data.enable !== undefined ||
      data.disable !== undefined ||
      data.hasFoodService !== undefined,
    {
      message: 'At least one of features, enable, disable, or hasFoodService must be provided',
    }
  );

export type UpdateGamingCenterFeaturesInput = z.infer<typeof updateGamingCenterFeaturesSchema>;

export const ALLOWED_GAMING_CENTER_INCLUDES = ['addresses', 'stations', 'ratings', 'settings', 'media', 'discounts'] as const;
export type GamingCenterIncludeField = (typeof ALLOWED_GAMING_CENTER_INCLUDES)[number];

export const ALLOWED_GAMING_CENTER_FIELDS = [
  'id',
  'name',
  'isActive',
  'slug',
  'description',
  'verificationStatus',
  'verifiedAt',
  'pcCount',
  'consoleCount',
  'openingTime',
  'closingTime',
  'closedDays',
  'timezone',
  'hourlyRate',
  'vipHourlyRate',
  'hasFoodService',
  'features',
  'games',
  'createdAt',
  'updatedAt',
] as const;
export type GamingCenterScalarField = (typeof ALLOWED_GAMING_CENTER_FIELDS)[number];

export const getGamingCenterDetailsSchema = z.object({
  include: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((val) => {
      if (!val) return undefined;
      const raw = Array.isArray(val) ? val.join(',') : val;
      return raw
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean) as GamingCenterIncludeField[];
    })
    .refine(
      (includes) =>
        !includes || includes.every((item) => ALLOWED_GAMING_CENTER_INCLUDES.includes(item)),
      {
        message: `Invalid include relation. Allowed relations are: ${ALLOWED_GAMING_CENTER_INCLUDES.join(', ')}`,
      }
    ),
  fields: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .transform((val) => {
      if (!val) return undefined;
      const raw = Array.isArray(val) ? val.join(',') : val;
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean) as GamingCenterScalarField[];
    })
    .refine(
      (fields) =>
        !fields || fields.every((item) => (ALLOWED_GAMING_CENTER_FIELDS as readonly string[]).includes(item)),
      {
        message: `Invalid field requested. Allowed fields are: ${ALLOWED_GAMING_CENTER_FIELDS.join(', ')}`,
      }
    ),
});

export type GetGamingCenterDetailsQuery = z.infer<typeof getGamingCenterDetailsSchema>;

const parseCommaStrings = (val: unknown): string[] | undefined => {
  if (val === undefined || val === null || val === '') return undefined;
  const arr = Array.isArray(val) ? val : [val];
  const tokens = arr
    .flatMap((item) => (typeof item === 'string' ? item.split(',') : []))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return tokens.length > 0 ? Array.from(new Set(tokens)) : undefined;
};

export const listGamingCentersSchema = baseFilterSchema
  .extend({
    city: z.string().trim().optional(),
    province: z.string().trim().optional(),
    district: z.string().trim().optional(),
    neighborhood: z.string().trim().optional(),
    game: z.string().trim().optional(),
    gameId: z.string().trim().optional(),
    gameSlug: z.string().trim().optional(),
    playMode: z.preprocess(
      (val) => (typeof val === 'string' ? val.trim().toUpperCase() : val),
      z.nativeEnum(GamePlayMode).optional()
    ),
    stationType: z.preprocess(
      (val) => (typeof val === 'string' ? parseSearchDeviceAlias(val) ?? val : val),
      zodGameStationTypeOptional()
    ),
    type: z.preprocess(
      (val) => (typeof val === 'string' ? parseSearchDeviceAlias(val) ?? val : val),
      zodGameStationTypeOptional()
    ),
    minStationCount: z.coerce.number().int().min(1).optional(),
    minHourlyRate: z.coerce.number().min(0).optional(),
    maxHourlyRate: z.coerce.number().min(0).optional(),
    minPrice: z.coerce.number().min(0).optional(),
    maxPrice: z.coerce.number().min(0).optional(),
    hasFoodService: parseOptionalBoolean(),
    isVip: parseOptionalBoolean(),
    features: z.preprocess(
      parseFeatureQueryTokens,
      z.array(z.nativeEnum(GamingCenterFeature)).optional()
    ),
    amenities: z.preprocess(
      parseCommaStrings,
      z.array(z.enum(ALLOWED_PUBLIC_AMENITIES)).optional()
    ),
    minRating: z.coerce.number().min(0).max(5).optional(),
    isOpen: parseOptionalBoolean(),
    availableNow: parseOptionalBoolean(),
    lat: z.coerce.number().finite().min(-90).max(90).optional(),
    lng: z.coerce.number().finite().min(-180).max(180).optional(),
    radiusKm: z.coerce.number().finite().min(0.5).max(200).optional(),
  })
  .superRefine((data, ctx) => {
    const hasLat = data.lat !== undefined;
    const hasLng = data.lng !== undefined;
    if (hasLat !== hasLng) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Both lat and lng must be provided together',
        path: [hasLat ? 'lng' : 'lat'],
      });
    } else if (hasLat && hasLng && !isValidCoordinatePair(data.lat, data.lng)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid coordinates provided',
        path: ['lat'],
      });
    }
  });

export type ListGamingCentersQuery = z.infer<typeof listGamingCentersSchema>;

export const mapGamingCentersQuerySchema = z.object({
  city: z
    .string({
      error: (issue) =>
        issue.input === undefined
          ? 'City query parameter is required'
          : 'City query parameter must be a string',
    })
    .trim()
    .min(1, 'City query parameter cannot be empty'),
});

export type MapGamingCentersQuery = z.infer<typeof mapGamingCentersQuerySchema>;
