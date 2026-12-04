import { Response } from 'express';
import { CampaignStatus, SessionActorType } from '@prisma/client';
import { AppRequest } from '../../types/express';
import { discountsStation } from './discounts.station';
import { invalidatePublicCacheByPrefix } from '../../common/utils/publicCache';
import { recordGamingCenterChangeEvent } from '../integrations/outbox.service';

function emitPricingChange(gamingCenterId?: string | null) {
  if (gamingCenterId) {
    void invalidatePublicCacheByPrefix(`public:avail:${gamingCenterId}:`);
    void recordGamingCenterChangeEvent({
      gamingCenterId,
      eventType: 'GAMING_CENTER_PRICING_CHANGED',
      changedFields: ['pricing', 'discounts'],
    });
    return;
  }
  void invalidatePublicCacheByPrefix('public:gc:');
  void invalidatePublicCacheByPrefix('public:gamecenters:');
  void invalidatePublicCacheByPrefix('public:search:');
  void invalidatePublicCacheByPrefix('public:avail:');
}
import {
  CreateCampaignInput,
  CreateDiscountInput,
  ListDiscountQuery,
  UpdateCampaignInput,
  UpdateDiscountInput,
  UpdateDiscountStatusInput,
  ValidatePromoCodeInput,
  GetAvailableDiscountsInput,
  CalculateDiscountSelectionInput,
  ReserveDiscountInput,
  ReleaseDiscountInput,
  RedeemDiscountInput,
} from './discounts.dto';

export const createCampaign = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as CreateCampaignInput;

  const createdByUserId =
    req.actor?.actorType === SessionActorType.USER ? req.actor.id : null;

  const campaign = await discountsStation.createCampaign(
    gamingCenterId || null,
    createdByUserId,
    body,
    req.actor,
    { ip: req.ip, userAgent: req.get('user-agent') }
  );

  emitPricingChange(gamingCenterId);
  res.created(campaign);
};

export const getCampaignById = async (req: AppRequest, res: Response) => {
  const { gamingCenterId, id } = req.params;
  const campaign = await discountsStation.getCampaignById(id, gamingCenterId);
  res.ok(campaign);
};

export const listCampaigns = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const query = req.query as Record<string, string | undefined>;
  const validStatuses = new Set<string>(Object.values(CampaignStatus));
  const result = await discountsStation.listCampaigns(gamingCenterId, {
    page: query.page ? Number(query.page) : 1,
    pageSize: query.pageSize ? Number(query.pageSize) : 20,
    isActive: query.isActive === 'true' ? true : query.isActive === 'false' ? false : undefined,
    status: query.status && validStatuses.has(query.status) ? (query.status as CampaignStatus) : undefined,
  });
  res.ok(result.data, { pagination: result.meta });
};

export const updateCampaign = async (req: AppRequest, res: Response) => {
  const { gamingCenterId, id } = req.params;
  const body = req.body as UpdateCampaignInput;

  const campaign = await discountsStation.updateCampaign(
    id,
    gamingCenterId,
    body,
    req.actor,
    { ip: req.ip, userAgent: req.get('user-agent') }
  );

  emitPricingChange(gamingCenterId);
  res.ok(campaign);
};

export const validatePromoCode = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as ValidatePromoCodeInput;

  const resolvedCustomerAccountId =
    req.actor?.actorType === SessionActorType.CUSTOMER
      ? req.actor.id
      : body.customerAccountId;

  const result = await discountsStation.validateAndApplyPromoCode(
    gamingCenterId,
    body.code,
    body.stationId,
    body.basePrice,
    resolvedCustomerAccountId,
    body.startTime ? new Date(body.startTime) : new Date(),
    false,
    undefined,
    {
      durationHours: body.durationHours,
      durationMinutes: body.durationMinutes,
    }
  );

  res.ok({
    valid: true,
    campaignId: result.campaign.id,
    campaignName: result.campaign.title || result.campaign.name,
    code: result.campaign.code,
    originalPrice: result.originalAmount,
    discountAmount: result.discountAmount,
    fundingSource: result.fundingSource,
    platformFundedDiscount: result.platformFundedDiscount,
    customerPayableAmount: result.customerPayableAmount,
  });
};

export const createDiscount = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as CreateDiscountInput;

  const createdByUserId =
    req.actor?.actorType === SessionActorType.USER ? req.actor.id : null;

  const discount = await discountsStation.createDiscount(
    gamingCenterId,
    createdByUserId,
    body,
    req.actor,
    { ip: req.ip, userAgent: req.get('user-agent') }
  );

  emitPricingChange(gamingCenterId);
  res.created(discount);
};

export const getDiscountById = async (req: AppRequest, res: Response) => {
  const { gamingCenterId, id } = req.params;
  const discount = await discountsStation.getDiscountById(id, gamingCenterId);
  res.ok(discount);
};

export const listDiscounts = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const query = req.query as unknown as ListDiscountQuery;
  const result = await discountsStation.listDiscounts(gamingCenterId, query);
  res.ok(result.data, { pagination: result.meta });
};

export const updateDiscount = async (req: AppRequest, res: Response) => {
  const { gamingCenterId, id } = req.params;
  const body = req.body as UpdateDiscountInput;

  const discount = await discountsStation.updateDiscount(
    id,
    gamingCenterId,
    body,
    req.actor,
    { ip: req.ip, userAgent: req.get('user-agent') }
  );

  emitPricingChange(gamingCenterId);
  res.ok(discount);
};

export const updateDiscountStatus = async (req: AppRequest, res: Response) => {
  const { gamingCenterId, id } = req.params;
  const body = req.body as UpdateDiscountStatusInput;

  const discount = await discountsStation.updateDiscountStatus(
    id,
    gamingCenterId,
    body,
    req.actor,
    { ip: req.ip, userAgent: req.get('user-agent') }
  );

  emitPricingChange(gamingCenterId);
  res.ok(discount);
};

export const deleteDiscount = async (req: AppRequest, res: Response) => {
  const { gamingCenterId, id } = req.params;

  const deleted = await discountsStation.deleteDiscount(
    id,
    gamingCenterId,
    req.actor,
    { ip: req.ip, userAgent: req.get('user-agent') }
  );

  emitPricingChange(gamingCenterId);
  res.ok(deleted);
};

export const getAvailableDiscounts = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as GetAvailableDiscountsInput;

  const result = await discountsStation.getAvailableDiscounts(
    gamingCenterId,
    body,
    req.actor
  );

  res.ok(result);
};

export const calculateDiscountSelection = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as CalculateDiscountSelectionInput;

  const result = await discountsStation.calculateDiscountSelection(
    gamingCenterId,
    body,
    req.actor
  );

  res.ok(result);
};

export const reserveDiscount = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as ReserveDiscountInput;

  const result = await discountsStation.reserveDiscount(
    gamingCenterId,
    body,
    req.actor
  );

  res.ok(result);
};

export const releaseDiscount = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as ReleaseDiscountInput;

  const result = await discountsStation.releaseDiscount(body, undefined, {
    actor: req.actor,
    gamingCenterId,
    allowRedeemed: false,
  });

  res.ok({ success: true, usage: result });
};

export const redeemDiscount = async (req: AppRequest, res: Response) => {
  const { gamingCenterId } = req.params;
  const body = req.body as RedeemDiscountInput;

  const result = await discountsStation.redeemDiscount(
    body.reservationId,
    body,
    undefined,
    {
      actor: req.actor,
      gamingCenterId,
    }
  );

  res.ok({ success: true, usage: result });
};

