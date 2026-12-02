/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  CampaignScopeType,
  CampaignStatus,
  CampaignTargetAudience,
  DiscountCodeType,
  DiscountFundingSource,
  DiscountTargetType,
  DiscountValueType,
  GamePlayMode,
  GameStationType,
  GamingCenterVerificationStatus,
} from '@prisma/client';
import { prisma } from '../../../../src/config/prisma';
import { gamingCenterRepository } from '../../../../src/modules/gamingCenter/gamingCenter.repository';
import { PublicGameCentersRepo } from '../../../../src/modules/public-gamecenters/public-gamecenters.repo';
import { SearchService } from '../../../../src/modules/search/search.service';
import {
  getStationById,
  getStationsForGamingCenter,
} from '../../../../src/modules/station/station.station';
import { discountsStation } from '../../../../src/modules/discounts/discounts.station';

describe('Public Cards, Search & Station Lists — Platform Admin AUTOMATIC Campaigns', () => {
  const gcId = 'cmx4r153c001tz788i4fxt6qs';
  const otherGcId = 'gc-other-999';
  const stationPcId = 'st-grando-pc-1';
  const stationPs5Id = 'st-grando-ps5-1';
  const now = new Date();
  const past = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const future = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  const makeShiriniCampaign = (overrides: Record<string, any> = {}) => ({
    id: 'cmx66kfyn000b5dxliqx9xvzt',
    gamingCenterId: null,
    title: 'شرینی',
    name: 'شرینی',
    code: null,
    codeType: DiscountCodeType.AUTOMATIC,
    valueType: DiscountValueType.PERCENTAGE,
    discountType: DiscountValueType.PERCENTAGE,
    value: 99,
    discountValue: 99,
    maxDiscountAmount: null,
    minOrderAmount: null,
    minReservationAmount: null,
    scopeType: CampaignScopeType.GLOBAL,
    targetType: DiscountTargetType.GAMING_CENTER,
    targetId: null,
    applicableGamecenterIds: [],
    applicableDeviceTypes: [],
    applicableStationIds: [],
    targetAudience: CampaignTargetAudience.ALL_USERS,
    applicableDaysOfWeek: [],
    dailyStartTime: null,
    dailyEndTime: null,
    totalUsageLimit: null,
    maxUsageCount: null,
    currentUsageCount: 0,
    totalBudget: null,
    usedBudget: 0,
    fundingSource: DiscountFundingSource.PLATFORM,
    status: CampaignStatus.ACTIVE,
    isActive: true,
    deletedAt: null,
    startAt: past,
    endAt: future,
    ...overrides,
  });

  const makeGrandoCenterRecord = (overrides: Record<string, any> = {}) => ({
    id: gcId,
    name: 'گیمنت گرندو',
    slug: 'grando',
    description: 'Grando Gaming Center',
    isActive: true,
    verificationStatus: GamingCenterVerificationStatus.APPROVED,
    pcCount: 10,
    consoleCount: 2,
    openingTime: '00:00',
    closingTime: '23:59',
    closedDays: [],
    timezone: 'Asia/Tehran',
    hourlyRate: 15000000,
    vipHourlyRate: null,
    hasFoodService: false,
    games: ['FC 26'],
    createdAt: past,
    updatedAt: past,
    addresses: [
      {
        province: 'Tehran',
        city: 'Tehran',
        district: 'Vanak',
        addressLine: 'Vanak Sq',
        lat: 35.7575,
        lng: 51.4099,
        isPrimary: true,
        createdAt: past,
      },
    ],
    stations: [
      {
        id: stationPcId,
        gamingCenterId: gcId,
        name: 'VIP-PC-1',
        stationType: GameStationType.PC,
        hourlyPrice: 15000000,
        isVip: false,
        isActive: true,
        stationGames: [],
      },
    ],
    settings: {
      workStartTime: '00:00',
      workEndTime: '23:59',
      timeZone: 'Asia/Tehran',
      cancellationHours: 2,
      cancellationWindowMinutes: 120,
      allowOnlineBooking: true,
    },
    schedules: [],
    media: [],
    discounts: [],
    discountCampaigns: [], // Platform Admin campaign has gamingCenterId: null so relation is empty!
    closures: [],
    centerGames: [
      {
        id: 'cg-1',
        gameCatalogId: 'game-fc26',
        playMode: GamePlayMode.ONLINE,
        platforms: [GameStationType.PC],
      },
    ],
    stationExtraControllers: [],
    ratings: [],
    ...overrides,
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(prisma.discountCampaign, 'findMany').mockResolvedValue([]);
    jest.spyOn(prisma.discount, 'findMany').mockResolvedValue([]);
    jest.spyOn(prisma.rating as any, 'groupBy').mockResolvedValue([] as any);
    jest.spyOn(prisma.rating, 'findMany').mockResolvedValue([] as any);
    jest.spyOn(prisma.rating, 'aggregate').mockResolvedValue({
      _avg: { rating: null },
      _sum: { rating: null },
      _count: { _all: 0, comment: 0 },
    } as any);
    jest.spyOn(prisma.gameStation as any, 'groupBy').mockResolvedValue([] as any);
    jest.spyOn(prisma.gameStation, 'findMany').mockResolvedValue([] as any);
    jest.spyOn(prisma.gameStation, 'findUnique').mockResolvedValue(null as any);
    jest.spyOn(prisma.gameStation, 'count').mockResolvedValue(0);
    jest.spyOn(prisma.gameCatalog, 'findMany').mockResolvedValue([] as any);
    jest.spyOn(prisma.gamingCenterGame, 'findMany').mockResolvedValue([] as any);
    jest.spyOn(prisma.stationExtraController, 'count').mockResolvedValue(0);
    jest.spyOn(prisma.stationExtraController, 'findMany').mockResolvedValue([] as any);
    jest.spyOn(prisma.deviceType, 'findFirst').mockResolvedValue(null as any);
    jest.spyOn(prisma.gamingCenterSlugHistory, 'findUnique').mockResolvedValue(null);
    jest
      .spyOn(discountsStation, 'calculateApplicableDiscount')
      .mockResolvedValue({ applicableDiscount: null, discountAmount: 0 });
  });

  it('surfaces global Platform Admin AUTOMATIC 99% campaign ("شرینی") across GET /gamingCenters, /gamingCenters/:id, /public/gamecenters, /public/search/gamecenters, and /stations', async () => {
    const shirini = makeShiriniCampaign();
    const grando = makeGrandoCenterRecord();

    jest.spyOn(prisma.discountCampaign, 'findMany').mockResolvedValue([shirini as any]);
    jest.spyOn(prisma.gamingCenter, 'findMany').mockResolvedValue([grando as any]);
    jest.spyOn(prisma.gamingCenter, 'findFirst').mockResolvedValue(grando as any);
    jest.spyOn(prisma.gamingCenter, 'count').mockResolvedValue(1);
    jest.spyOn(prisma.gameStation as any, 'groupBy').mockResolvedValue([
      {
        gamingCenterId: gcId,
        stationType: GameStationType.PC,
        _count: { _all: 1 },
        _min: { hourlyPrice: 15000000 },
      },
    ] as any);
    jest.spyOn(prisma.gameStation, 'findMany').mockResolvedValue(grando.stations as any);
    jest.spyOn(prisma.gameStation, 'findFirst').mockResolvedValue(grando.stations[0] as any);
    jest.spyOn(prisma.gameStation, 'findUnique').mockResolvedValue(grando.stations[0] as any);
    jest.spyOn(prisma.gameStation, 'count').mockResolvedValue(1);

    // 1. GET /api/v1/gamingCenters
    const v1List = await gamingCenterRepository.findAll({ page: 1, limit: 10, sortOrder: 'desc' });
    expect(v1List.data).toHaveLength(1);
    expect(v1List.data[0].hasDiscount).toBe(true);
    expect(v1List.data[0].has_discount).toBe(true);
    expect(v1List.data[0].pricing).toEqual({
      originalPrice: 15000000,
      discountPercentage: 99,
      discountAmount: 14850000,
      finalPrice: 150000,
      hasDiscount: true,
    });

    // 2. GET /api/v1/gamingCenters/:id
    const v1Detail = (await gamingCenterRepository.findById(gcId)) as any;
    expect(v1Detail.hasDiscount).toBe(true);
    expect(v1Detail.pricing).toEqual({
      originalPrice: 15000000,
      discountPercentage: 99,
      discountAmount: 14850000,
      finalPrice: 150000,
      hasDiscount: true,
    });

    // 3. GET /api/v1/public/gamecenters (list, detail, rankings)
    const v2List = await PublicGameCentersRepo.findMany({ page: 1, limit: 10 } as any);
    expect(v2List.data).toHaveLength(1);
    expect(v2List.data[0].pricing).toMatchObject({
      startingHourlyRate: 15000000,
      originalPrice: 15000000,
      discountPercentage: 99,
      discountAmount: 14850000,
      finalPrice: 150000,
      hasDiscount: true,
    });

    const v2Detail = await PublicGameCentersRepo.findByIdOrSlug('grando');
    expect(v2Detail?.pricing.hasDiscount).toBe(true);
    expect(v2Detail?.pricing.finalPrice).toBe(150000);

    const v2Rankings = await PublicGameCentersRepo.getRankings({
      page: 1,
      limit: 10,
      includeNewlyRegistered: true,
    } as any);
    const rankedOrNew = [...v2Rankings.ranked, ...v2Rankings.newlyRegistered];
    expect(rankedOrNew).toHaveLength(1);
    expect(rankedOrNew[0].pricing.hasDiscount).toBe(true);
    expect(rankedOrNew[0].pricing.finalPrice).toBe(150000);

    // 4. GET /api/v1/public/search/gamecenters (with hasDiscount=true filter and matched game station finalPrice)
    jest.spyOn(prisma.gameCatalog, 'findMany').mockResolvedValue([
      {
        id: 'game-fc26',
        slug: 'fc-26',
        title: 'EA Sports FC 26',
        titleFa: 'اف سی ۲۶',
        titleEn: 'FC 26',
        category: 'SPORTS',
        coverImageUrl: null,
        supportsOnline: true,
        supportedPlatforms: [GameStationType.PC],
        popularityScore: 100,
        isActive: true,
        aliases: [],
      } as any,
    ]);
    const searchRes = await SearchService.searchGameCenters({
      page: 1,
      limit: 10,
      hasDiscount: true,
      gameId: 'game-fc26',
      sort: 'relevance',
      minAvailableStations: 1,
      includeFacets: false,
    } as any);
    expect(searchRes.data).toHaveLength(1);
    expect(searchRes.data[0].pricing).toMatchObject({
      startingHourlyRate: 15000000,
      originalPrice: 15000000,
      discountPercentage: 99,
      discountAmount: 14850000,
      finalPrice: 150000,
      hasDiscount: true,
    });
    expect(searchRes.data[0].matchedGames?.[0]?.stations?.[0]?.finalPrice).toBe(150000);

    // 5. GET /api/v1/public/gamingCenters/:slug/stations & GET station by id
    const stationsList = await getStationsForGamingCenter(gcId, { page: 1, limit: 20 } as any);
    expect(stationsList.data).toHaveLength(1);
    expect((stationsList.data[0] as any).pricing).toMatchObject({
      originalPrice: 15000000,
      discountPercentage: 99,
      discountAmount: 14850000,
      finalPrice: 150000,
      hasDiscount: true,
    });

    const singleStation = await getStationById(stationPcId, gcId);
    expect(singleStation.pricing).toMatchObject({
      originalPrice: 15000000,
      discountPercentage: 99,
      discountAmount: 14850000,
      finalPrice: 150000,
      hasDiscount: true,
    });
  });

  it('does NOT show PROMO_CODE campaigns, wrong gaming center scopes, targeted audience campaigns, exhausted budgets/limits, or unmet minOrderAmount as automatic card discounts', async () => {
    const grando = makeGrandoCenterRecord();
    jest.spyOn(prisma.gamingCenter, 'findFirst').mockResolvedValue(grando as any);
    jest.spyOn(prisma.gameStation, 'findMany').mockResolvedValue(grando.stations as any);
    jest.spyOn(prisma.gameStation, 'count').mockResolvedValue(1);

    const promoOnly = makeShiriniCampaign({ id: 'camp-promo', codeType: DiscountCodeType.PROMO_CODE, code: 'SHIRINI' });
    const otherCenterScope = makeShiriniCampaign({
      id: 'camp-other-gc',
      scopeType: CampaignScopeType.SPECIFIC_GAMECENTERS,
      applicableGamecenterIds: [otherGcId],
    });
    const newUsersOnly = makeShiriniCampaign({
      id: 'camp-new-users',
      targetAudience: CampaignTargetAudience.NEW_USERS,
    });
    const exhaustedUsage = makeShiriniCampaign({
      id: 'camp-usage-full',
      totalUsageLimit: 5,
      currentUsageCount: 5,
    });
    const insufficientBudget = makeShiriniCampaign({
      id: 'camp-low-budget',
      totalBudget: 1000000, // 99% of 15M = 14,850,000 > remaining 1M
      usedBudget: 0,
    });
    const highMinOrder = makeShiriniCampaign({
      id: 'camp-min-order',
      minOrderAmount: 20000000,
    });

    jest.spyOn(prisma.discountCampaign, 'findMany').mockResolvedValue([
      promoOnly,
      otherCenterScope,
      newUsersOnly,
      exhaustedUsage,
      insufficientBudget,
      highMinOrder,
    ] as any);

    const v2Detail = await PublicGameCentersRepo.findByIdOrSlug('grando');
    expect(v2Detail?.pricing.hasDiscount).toBe(false);
    expect(v2Detail?.pricing.discountAmount).toBe(0);
    expect(v2Detail?.pricing.finalPrice).toBe(15000000);

    const stationsList = await getStationsForGamingCenter(gcId, { page: 1, limit: 20 } as any);
    expect((stationsList.data[0] as any).pricing.hasDiscount).toBe(false);
    expect((stationsList.data[0] as any).pricing.finalPrice).toBe(15000000);
  });

  it('respects device-type scoping per station (applies campaign to PLAYSTATION_5 stations only and excludes PC stations)', async () => {
    const ps5Campaign = makeShiriniCampaign({
      id: 'camp-ps5-only',
      scopeType: CampaignScopeType.SPECIFIC_DEVICE_TYPES,
      applicableDeviceTypes: [GameStationType.PLAYSTATION_5],
      discountValue: 50,
      value: 50,
    });
    const stations = [
      {
        id: stationPcId,
        gamingCenterId: gcId,
        name: 'PC-1',
        stationType: GameStationType.PC,
        hourlyPrice: 100000,
        isVip: false,
        isActive: true,
      },
      {
        id: stationPs5Id,
        gamingCenterId: gcId,
        name: 'PS5-1',
        stationType: GameStationType.PLAYSTATION_5,
        hourlyPrice: 200000,
        isVip: true,
        isActive: true,
      },
    ];
    const centerWithPcOnly = makeGrandoCenterRecord({
      hourlyRate: 100000,
      stations: [stations[0]],
    });

    jest.spyOn(prisma.discountCampaign, 'findMany').mockResolvedValue([ps5Campaign as any]);
    jest.spyOn(prisma.gameStation, 'findMany').mockResolvedValue(stations as any);
    jest.spyOn(prisma.gameStation, 'count').mockResolvedValue(2);

    // Station list: PC gets 0% discount, PS5 gets 50% discount
    const stationRes = await getStationsForGamingCenter(gcId, { page: 1, limit: 20 } as any);
    const pcOut = stationRes.data.find((s: any) => s.id === stationPcId) as any;
    const ps5Out = stationRes.data.find((s: any) => s.id === stationPs5Id) as any;
    expect(pcOut.pricing.hasDiscount).toBe(false);
    expect(pcOut.pricing.finalPrice).toBe(100000);
    expect(ps5Out.pricing.hasDiscount).toBe(true);
    expect(ps5Out.pricing.discountPercentage).toBe(50);
    expect(ps5Out.pricing.discountAmount).toBe(100000);
    expect(ps5Out.pricing.finalPrice).toBe(100000);

    // A center with ONLY PC stations must NOT show hasDiscount for a PLAYSTATION_5-only campaign
    jest.spyOn(prisma.gamingCenter, 'findFirst').mockResolvedValue(centerWithPcOnly as any);
    const pcOnlyDetail = await PublicGameCentersRepo.findByIdOrSlug('grando');
    expect(pcOnlyDetail?.pricing.hasDiscount).toBe(false);
    expect(pcOnlyDetail?.pricing.finalPrice).toBe(100000);
  });

  it('picks the higher discount when comparing a GameNet direct Discount against a Platform Admin AUTOMATIC campaign', async () => {
    const camp25 = makeShiriniCampaign({
      id: 'camp-25',
      discountValue: 25,
      value: 25,
    });
    const direct10 = {
      id: 'disc-direct-10',
      gamingCenterId: gcId,
      targetType: DiscountTargetType.GAMING_CENTER,
      targetId: gcId,
      valueType: DiscountValueType.PERCENTAGE,
      value: 10,
      startAt: past,
      endAt: future,
      isActive: true,
    };
    const center = makeGrandoCenterRecord({
      hourlyRate: 100000,
      stations: [
        {
          id: stationPcId,
          gamingCenterId: gcId,
          name: 'PC-1',
          stationType: GameStationType.PC,
          hourlyPrice: 100000,
          isVip: false,
          isActive: true,
        },
      ],
      discounts: [direct10],
    });

    jest.spyOn(prisma.discountCampaign, 'findMany').mockResolvedValue([camp25 as any]);
    jest.spyOn(prisma.discount, 'findMany').mockResolvedValue([direct10 as any]);
    jest.spyOn(prisma.gamingCenter, 'findFirst').mockResolvedValue(center as any);
    jest.spyOn(prisma.gameStation, 'findMany').mockResolvedValue(center.stations as any);
    jest.spyOn(prisma.gameStation, 'count').mockResolvedValue(1);

    const detail = await PublicGameCentersRepo.findByIdOrSlug('grando');
    expect(detail?.pricing).toMatchObject({
      originalPrice: 100000,
      discountPercentage: 25,
      discountAmount: 25000,
      finalPrice: 75000,
      hasDiscount: true,
    });

    const stationList = await getStationsForGamingCenter(gcId, { page: 1, limit: 20 } as any);
    expect((stationList.data[0] as any).pricing).toMatchObject({
      originalPrice: 100000,
      discountPercentage: 25,
      discountAmount: 25000,
      finalPrice: 75000,
      hasDiscount: true,
    });
  });
});
