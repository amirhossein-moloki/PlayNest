import fs from 'fs';
import path from 'path';
import { describe, it, expect } from '@jest/globals';
import { GamingCenterFeature } from '@prisma/client';
import {
  ALLOWED_PUBLIC_AMENITIES,
  FEATURE_TO_AMENITY,
  buildAmenityWhereConditions,
  buildHasFoodServiceWhereCondition,
  deriveGamingCenterAmenities,
  normalizeCenterFeatures,
  parseFeatureQueryTokens,
  resolveCreateFeaturesAndFoodService,
  resolveUpdateFeaturesAndFoodService,
} from '../../../src/common/utils/gamingCenterFeatures';
import {
  createGamingCenterSchema,
  listGamingCentersSchema,
  updateGamingCenterSchema,
} from '../../../src/modules/gamingCenter/gamingCenter.validation';
import { listPublicGameCentersQuerySchema } from '../../../src/modules/public-gamecenters/public-gamecenters.validation';
import { searchGameCentersQuerySchema } from '../../../src/modules/search/search.validators';
import {
  startOnboardingSchema,
  updateFeaturesSchema,
} from '../../../src/modules/onboarding/onboarding.validators';

describe('gamingCenterFeatures utility & validators', () => {
  it('maps every GamingCenterFeature enum value to a PublicAmenityKey', () => {
    for (const feature of Object.values(GamingCenterFeature)) {
      const amenity = FEATURE_TO_AMENITY[feature];
      expect(amenity).toBeDefined();
      expect(ALLOWED_PUBLIC_AMENITIES).toContain(amenity);
    }
  });

  it('normalizes legacy hasFoodService = true into FOOD_SERVICE feature', () => {
    expect(normalizeCenterFeatures([], true)).toEqual([GamingCenterFeature.FOOD_SERVICE]);
    expect(
      normalizeCenterFeatures([GamingCenterFeature.BILLIARD, GamingCenterFeature.PARKING], true)
    ).toEqual([
      GamingCenterFeature.BILLIARD,
      GamingCenterFeature.PARKING,
      GamingCenterFeature.FOOD_SERVICE,
    ]);
    expect(normalizeCenterFeatures([GamingCenterFeature.CAFE], false)).toEqual([
      GamingCenterFeature.CAFE,
    ]);
  });

  it('derives public amenities from features, legacy hasFoodService, and relations', () => {
    const amenities = deriveGamingCenterAmenities({
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.WOMEN_ALLOWED],
      hasFoodService: true,
      vipHourlyRate: 150000,
      settings: { allowOnlineBooking: true },
      centerGames: [{ playMode: 'ONLINE' }],
      stationExtraControllers: [{ id: 'ec-1' }],
    });

    expect(amenities).toEqual(
      expect.arrayContaining([
        'billiard',
        'women_allowed',
        'food_service',
        'vip',
        'online_booking',
        'online_games',
        'extra_controllers',
      ])
    );
  });

  it('resolves create features and hasFoodService with features as primary source of truth', () => {
    expect(
      resolveCreateFeaturesAndFoodService({
        features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.CAFE],
      })
    ).toEqual({
      features: [GamingCenterFeature.BILLIARD, GamingCenterFeature.CAFE],
      hasFoodService: false,
    });

    expect(resolveCreateFeaturesAndFoodService({ hasFoodService: true })).toEqual({
      features: [GamingCenterFeature.FOOD_SERVICE],
      hasFoodService: true,
    });

    // When both are provided, `features` takes precedence and syncs `hasFoodService`
    expect(
      resolveCreateFeaturesAndFoodService({
        features: [GamingCenterFeature.PARKING],
        hasFoodService: true,
      })
    ).toEqual({
      features: [GamingCenterFeature.PARKING],
      hasFoodService: false,
    });

    expect(resolveCreateFeaturesAndFoodService({})).toEqual({
      features: [],
      hasFoodService: false,
    });
  });

  it('resolves update features while preserving existing features when only hasFoodService is toggled', () => {
    expect(
      resolveUpdateFeaturesAndFoodService(
        { hasFoodService: true },
        [GamingCenterFeature.BILLIARD, GamingCenterFeature.PARKING]
      )
    ).toEqual({
      features: [
        GamingCenterFeature.BILLIARD,
        GamingCenterFeature.PARKING,
        GamingCenterFeature.FOOD_SERVICE,
      ],
      hasFoodService: true,
    });

    expect(
      resolveUpdateFeaturesAndFoodService(
        { hasFoodService: false },
        [GamingCenterFeature.BILLIARD, GamingCenterFeature.FOOD_SERVICE]
      )
    ).toEqual({
      features: [GamingCenterFeature.BILLIARD],
      hasFoodService: false,
    });
  });

  it('builds Prisma AND conditions for multiple amenities', () => {
    const conditions = buildAmenityWhereConditions(['billiard', 'parking', 'food_service']);
    expect(conditions).toHaveLength(3);
    expect(conditions[0]).toEqual({ features: { has: GamingCenterFeature.BILLIARD } });
    expect(conditions[1]).toEqual({ features: { has: GamingCenterFeature.PARKING } });
    expect(conditions[2]).toEqual(buildHasFoodServiceWhereCondition(true));
  });

  it('parses feature query tokens case-insensitively and deduplicates', () => {
    expect(parseFeatureQueryTokens('billiard, parking,BILLIARD')).toEqual(['BILLIARD', 'PARKING']);
    expect(parseFeatureQueryTokens(['cafe', 'billiard'])).toEqual(['CAFE', 'BILLIARD']);
    expect(parseFeatureQueryTokens('')).toBeUndefined();
  });

  it('validates features in Zod schemas and rejects invalid enum values', () => {
    expect(
      createGamingCenterSchema.parse({
        name: 'Test Center',
        slug: 'test-center',
        ownerId: 'user-1',
        features: ['BILLIARD', 'PARKING'],
      }).features
    ).toEqual([GamingCenterFeature.BILLIARD, GamingCenterFeature.PARKING]);

    expect(() =>
      createGamingCenterSchema.parse({
        name: 'Test Center',
        slug: 'test-center',
        ownerId: 'user-1',
        features: ['INVALID_FEATURE'],
      })
    ).toThrow();

    expect(() =>
      updateGamingCenterSchema.parse({
        features: ['UNKNOWN'],
      })
    ).toThrow();

    expect(
      listGamingCentersSchema.parse({ features: 'billiard,women_allowed' }).features
    ).toEqual([GamingCenterFeature.BILLIARD, GamingCenterFeature.WOMEN_ALLOWED]);

    expect(
      listPublicGameCentersQuerySchema.parse({ amenities: 'billiard,cafe' }).amenities
    ).toEqual(['billiard', 'cafe']);

    expect(
      searchGameCentersQuerySchema.parse({ features: 'PARKING,CAFE' }).amenities
    ).toEqual(expect.arrayContaining(['parking', 'cafe']));

    expect(
      startOnboardingSchema.parse({
        gameCenterName: 'New Center',
        managerFullName: 'Ali',
        managerPhone: '09123456789',
        features: ['BILLIARD'],
      }).features
    ).toEqual([GamingCenterFeature.BILLIARD]);

    expect(
      updateFeaturesSchema.parse({ features: ['STREAMING_ROOM', 'FOOSBALL'] }).features
    ).toEqual([GamingCenterFeature.STREAMING_ROOM, GamingCenterFeature.FOOSBALL]);
  });

  it('includes SQL migration backfilling hasFoodService = true to FOOD_SERVICE feature', () => {
    const migrationPath = path.resolve(
      __dirname,
      '../../../prisma/migrations/20270123000000_add_gaming_center_features/migration.sql'
    );
    const sql = fs.readFileSync(migrationPath, 'utf8');
    expect(sql).toContain('CREATE TYPE "GamingCenterFeature" AS ENUM');
    expect(sql).toContain('UPDATE "GamingCenter"');
    expect(sql).toContain('\'FOOD_SERVICE\'::"GamingCenterFeature"');
    expect(sql).toContain('WHERE "hasFoodService" = true');
  });
});
