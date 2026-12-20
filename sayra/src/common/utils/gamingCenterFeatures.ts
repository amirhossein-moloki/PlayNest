import { GamePlayMode, GamingCenterFeature, Prisma } from '@prisma/client';

export const GAMING_CENTER_FEATURES = [
  GamingCenterFeature.MAFIA,
  GamingCenterFeature.WOMEN_ALLOWED,
  GamingCenterFeature.PARKING,
  GamingCenterFeature.CAFE,
  GamingCenterFeature.FOOD_SERVICE,
  GamingCenterFeature.BILLIARD,
  GamingCenterFeature.FOOSBALL,
  GamingCenterFeature.STREAMING_ROOM,
] as const;

export const ALLOWED_PUBLIC_AMENITIES = [
  'food_service',
  'vip',
  'online_booking',
  'online_games',
  'extra_controllers',
  'mafia',
  'women_allowed',
  'parking',
  'cafe',
  'billiard',
  'foosball',
  'streaming_room',
] as const;

export type PublicAmenityKey = (typeof ALLOWED_PUBLIC_AMENITIES)[number];

export const FEATURE_TO_AMENITY: Record<GamingCenterFeature, PublicAmenityKey> = {
  [GamingCenterFeature.MAFIA]: 'mafia',
  [GamingCenterFeature.WOMEN_ALLOWED]: 'women_allowed',
  [GamingCenterFeature.PARKING]: 'parking',
  [GamingCenterFeature.CAFE]: 'cafe',
  [GamingCenterFeature.FOOD_SERVICE]: 'food_service',
  [GamingCenterFeature.BILLIARD]: 'billiard',
  [GamingCenterFeature.FOOSBALL]: 'foosball',
  [GamingCenterFeature.STREAMING_ROOM]: 'streaming_room',
};

export const AMENITY_TO_FEATURE: Partial<Record<PublicAmenityKey, GamingCenterFeature>> = {
  mafia: GamingCenterFeature.MAFIA,
  women_allowed: GamingCenterFeature.WOMEN_ALLOWED,
  parking: GamingCenterFeature.PARKING,
  cafe: GamingCenterFeature.CAFE,
  food_service: GamingCenterFeature.FOOD_SERVICE,
  billiard: GamingCenterFeature.BILLIARD,
  foosball: GamingCenterFeature.FOOSBALL,
  streaming_room: GamingCenterFeature.STREAMING_ROOM,
};

export interface AmenityDerivableCenter {
  features?: readonly GamingCenterFeature[] | null;
  hasFoodService?: boolean | null;
  vipHourlyRate?: number | null;
  stations?: ReadonlyArray<{ isActive?: boolean | null; isVip?: boolean | null }> | null;
  settings?: { allowOnlineBooking?: boolean | null } | null;
  centerGames?: ReadonlyArray<{ playMode?: GamePlayMode | string }> | null;
  stationExtraControllers?: ReadonlyArray<unknown> | null;
}

/**
 * Normalizes a center's `features` array while preserving legacy `hasFoodService = true` records.
 */
export function normalizeCenterFeatures(
  features?: readonly GamingCenterFeature[] | null,
  hasFoodService?: boolean | null
): GamingCenterFeature[] {
  const set = new Set<GamingCenterFeature>(features ?? []);
  if (hasFoodService === true) {
    set.add(GamingCenterFeature.FOOD_SERVICE);
  }
  return Array.from(set);
}

/**
 * Single source of truth for deriving public amenity keys from a GamingCenter record.
 */
export function deriveGamingCenterAmenities(gc: AmenityDerivableCenter): PublicAmenityKey[] {
  const amenities = new Set<PublicAmenityKey>();

  const normalizedFeatures = normalizeCenterFeatures(gc.features, gc.hasFoodService);
  for (const feature of normalizedFeatures) {
    const amenity = FEATURE_TO_AMENITY[feature];
    if (amenity) {
      amenities.add(amenity);
    }
  }

  if (
    (gc.vipHourlyRate !== null && gc.vipHourlyRate !== undefined) ||
    (gc.stations || []).some((s) => s.isActive !== false && Boolean(s.isVip))
  ) {
    amenities.add('vip');
  }

  if (gc.settings?.allowOnlineBooking === true) {
    amenities.add('online_booking');
  }

  if (
    Array.isArray(gc.centerGames) &&
    gc.centerGames.some((cg) => cg.playMode === undefined || cg.playMode === GamePlayMode.ONLINE)
  ) {
    amenities.add('online_games');
  }

  if (Array.isArray(gc.stationExtraControllers) && gc.stationExtraControllers.length > 0) {
    amenities.add('extra_controllers');
  }

  return Array.from(amenities);
}

/**
 * Resolves `features` and legacy `hasFoodService` on creation.
 * `features` is the primary source of truth: if both are provided, `features` takes precedence
 * and `hasFoodService` is synced to `features.includes(FOOD_SERVICE)`.
 */
export function resolveCreateFeaturesAndFoodService(input: {
  features?: readonly GamingCenterFeature[];
  hasFoodService?: boolean;
}): { features: GamingCenterFeature[]; hasFoodService: boolean } {
  if (input.features !== undefined) {
    const features = Array.from(new Set(input.features));
    return {
      features,
      hasFoodService: features.includes(GamingCenterFeature.FOOD_SERVICE),
    };
  }

  if (input.hasFoodService !== undefined) {
    return {
      features: input.hasFoodService ? [GamingCenterFeature.FOOD_SERVICE] : [],
      hasFoodService: input.hasFoodService,
    };
  }

  return {
    features: [],
    hasFoodService: false,
  };
}

/**
 * Resolves `features` and legacy `hasFoodService` on update.
 * `features` is the primary source of truth: if both are provided, `features` takes precedence
 * and `hasFoodService` is synced to `features.includes(FOOD_SERVICE)`.
 * If only `hasFoodService` is provided, `FOOD_SERVICE` is added/removed while preserving other features.
 */
export function resolveUpdateFeaturesAndFoodService(
  input: {
    features?: readonly GamingCenterFeature[];
    hasFoodService?: boolean;
  },
  existingFeatures: readonly GamingCenterFeature[] = []
): { features?: GamingCenterFeature[]; hasFoodService?: boolean } {
  if (input.features !== undefined) {
    const features = Array.from(new Set(input.features));
    return {
      features,
      hasFoodService: features.includes(GamingCenterFeature.FOOD_SERVICE),
    };
  }

  if (input.hasFoodService !== undefined) {
    const set = new Set<GamingCenterFeature>(existingFeatures);
    if (input.hasFoodService) {
      set.add(GamingCenterFeature.FOOD_SERVICE);
    } else {
      set.delete(GamingCenterFeature.FOOD_SERVICE);
    }
    return {
      features: Array.from(set),
      hasFoodService: input.hasFoodService,
    };
  }

  return {};
}

/**
 * Builds a backward-compatible Prisma filter for `hasFoodService`.
 */
export function buildHasFoodServiceWhereCondition(
  hasFoodService: boolean
): Prisma.GamingCenterWhereInput {
  if (hasFoodService) {
    return {
      OR: [
        { features: { has: GamingCenterFeature.FOOD_SERVICE } },
        { hasFoodService: true },
      ],
    };
  }

  return {
    AND: [
      { NOT: { features: { has: GamingCenterFeature.FOOD_SERVICE } } },
      { hasFoodService: false },
    ],
  };
}

/**
 * Single source of truth for building Prisma AND conditions from PublicAmenityKey filters.
 * Multiple amenities use AND semantics (center must satisfy every requested amenity).
 */
export function buildAmenityWhereConditions(
  amenities: readonly PublicAmenityKey[],
  options: { checkCenterGames?: boolean } = {}
): Prisma.GamingCenterWhereInput[] {
  const conditions: Prisma.GamingCenterWhereInput[] = [];
  const checkCenterGames = options.checkCenterGames !== false;

  for (const amenity of amenities) {
    if (amenity === 'food_service') {
      conditions.push(buildHasFoodServiceWhereCondition(true));
      continue;
    }

    const mappedFeature = AMENITY_TO_FEATURE[amenity];
    if (mappedFeature) {
      conditions.push({ features: { has: mappedFeature } });
      continue;
    }

    switch (amenity) {
    case 'vip':
      conditions.push({
        OR: [
          { vipHourlyRate: { not: null } },
          { stations: { some: { isActive: true, isVip: true } } },
        ],
      });
      break;
    case 'online_booking':
      conditions.push({ settings: { allowOnlineBooking: true } });
      break;
    case 'online_games':
      if (checkCenterGames) {
        conditions.push({ centerGames: { some: { playMode: GamePlayMode.ONLINE } } });
      }
      break;
    case 'extra_controllers':
      conditions.push({ stationExtraControllers: { some: { isActive: true } } });
      break;
    }
  }

  return conditions;
}

/**
 * Parses comma-separated or array query parameter values into uppercase feature tokens.
 */
export function parseFeatureQueryTokens(val: unknown): string[] | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const arr = Array.isArray(val) ? val : [val];
  const tokens = arr
    .flatMap((item) => (typeof item === 'string' ? item.split(',') : []))
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  return tokens.length > 0 ? Array.from(new Set(tokens)) : undefined;
}
