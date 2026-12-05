import crypto from 'crypto';
import {
  EInvoiceOutboxStatus,
  InvoiceStatus,
  InvoiceType,
  LegalEntityType,
  Prisma,
  TaxRegistrationStatus,
  VatApplicabilityStatus,
} from '@prisma/client';
import { formatInTimeZone } from 'date-fns-tz';
import jalaali from 'jalaali-js';
import httpStatus from 'http-status';
import AppError from '../../common/errors/AppError';
import { prisma } from '../../config/prisma';
import { auditService } from '../audit/audit.station';
import {
  decryptSensitiveField,
  encryptSensitiveField,
  hashSensitiveField,
  maskEconomicCode,
  maskIban,
  maskNationalId,
} from './finance.security';
import { toSafeMoneyNumber } from './wallet-reconciliation.util';

function getCurrentJalaliYear(date: Date = new Date()): number {
  const ymd = formatInTimeZone(date, 'Asia/Tehran', 'yyyy-MM-dd');
  const [gy, gm, gd] = ymd.split('-').map(Number);
  return jalaali.toJalaali(gy, gm, gd).jy;
}

export interface UpsertLegalTaxEntityInput {
  entityType: LegalEntityType;
  legalName: string;
  tradeName?: string;
  nationalId?: string;
  economicCode?: string;
  registrationNumber?: string;
  legalAddress?: string;
  postalCode?: string;
  contactPhone?: string;
  taxRegistrationStatus?: TaxRegistrationStatus;
  vatStatus?: VatApplicabilityStatus;
  taxFileNumber?: string;
  taxOfficeCode?: string;
  taxAgencyContractUniqueId?: string;
  verifiedBankIban?: string;
  verifiedBankAccountHolder?: string;
  verifiedBankName?: string;
  validFrom?: string;
  validTo?: string;
  markVerified?: boolean;
  supportingDocuments?: Array<Record<string, unknown>>;
}

export function serializeLegalTaxEntity(
  entity: Record<string, unknown> | null,
  includeUnmasked: boolean,
  aadScope: string
) {
  if (!entity) return null;
  const out: Record<string, unknown> = {
    id: entity.id,
    ownerType: entity.ownerType,
    ownerId: entity.ownerId,
    entityType: entity.entityType,
    legalName: entity.legalName,
    tradeName: entity.tradeName,
    nationalIdMasked: entity.nationalIdMasked ?? null,
    economicCodeMasked: entity.economicCodeMasked ?? null,
    taxFileNumberMasked: entity.taxFileNumberMasked ?? null,
    verifiedBankIbanMasked: entity.verifiedBankIbanMasked ?? null,
    verifiedBankAccountHolder: entity.verifiedBankAccountHolder ?? null,
    verifiedBankName: entity.verifiedBankName ?? null,
    registrationNumber: entity.registrationNumber ?? null,
    legalAddress: entity.legalAddress ?? null,
    postalCode: entity.postalCode ?? null,
    contactPhone: entity.contactPhone ?? null,
    taxRegistrationStatus: entity.taxRegistrationStatus,
    vatStatus: entity.vatStatus,
    taxOfficeCode: entity.taxOfficeCode ?? null,
    taxAgencyContractUniqueId: entity.taxAgencyContractUniqueId ?? null,
    validFrom: entity.validFrom ?? null,
    validTo: entity.validTo ?? null,
    verifiedAt: entity.verifiedAt ?? null,
    supportingDocuments: entity.supportingDocuments ?? null,
    updatedAt: entity.updatedAt,
  };

  if (includeUnmasked) {
    if (typeof entity.nationalIdEncrypted === 'string') {
      out.nationalId = decryptSensitiveField(entity.nationalIdEncrypted, aadScope);
    }
    if (typeof entity.economicCodeEncrypted === 'string') {
      out.economicCode = decryptSensitiveField(entity.economicCodeEncrypted, aadScope);
    }
    if (typeof entity.taxFileNumberEncrypted === 'string') {
      out.taxFileNumber = decryptSensitiveField(entity.taxFileNumberEncrypted, aadScope);
    }
    if (typeof entity.verifiedBankIbanEncrypted === 'string') {
      out.verifiedBankIban = decryptSensitiveField(entity.verifiedBankIbanEncrypted, aadScope);
    }
  }
  return out;
}

export const taxInvoiceService = {
  async upsertLegalTaxEntity(
    ownerType: 'PLATFORM' | 'GAMING_CENTER' | 'CUSTOMER',
    ownerId: string,
    input: UpsertLegalTaxEntityInput,
    adminId: string
  ) {
    if (ownerType === 'GAMING_CENTER') {
      const gc = await prisma.gamingCenter.findUnique({ where: { id: ownerId }, select: { id: true } });
      if (!gc) {
        throw new AppError('GamingCenter not found.', httpStatus.NOT_FOUND);
      }
    } else if (ownerType === 'CUSTOMER') {
      const cust = await prisma.customerAccount.findUnique({
        where: { id: ownerId },
        select: { id: true },
      });
      if (!cust) {
        throw new AppError('CustomerAccount not found.', httpStatus.NOT_FOUND);
      }
    }

    const aadScope = `${ownerType}:${ownerId}`;
    const data: Prisma.LegalTaxEntityUncheckedCreateInput = {
      ownerType,
      ownerId,
      gamingCenterId: ownerType === 'GAMING_CENTER' ? ownerId : null,
      customerAccountId: ownerType === 'CUSTOMER' ? ownerId : null,
      entityType: input.entityType,
      legalName: input.legalName,
      tradeName: input.tradeName ?? null,
      registrationNumber: input.registrationNumber ?? null,
      legalAddress: input.legalAddress ?? null,
      postalCode: input.postalCode ?? null,
      contactPhone: input.contactPhone ?? null,
      taxRegistrationStatus: input.taxRegistrationStatus ?? TaxRegistrationStatus.PENDING_VERIFICATION,
      vatStatus: input.vatStatus ?? VatApplicabilityStatus.PENDING_VERIFICATION,
      taxOfficeCode: input.taxOfficeCode ?? null,
      taxAgencyContractUniqueId: input.taxAgencyContractUniqueId ?? null,
      verifiedBankAccountHolder: input.verifiedBankAccountHolder ?? null,
      verifiedBankName: input.verifiedBankName ?? null,
      validFrom: input.validFrom ? new Date(input.validFrom) : null,
      validTo: input.validTo ? new Date(input.validTo) : null,
      supportingDocuments: (input.supportingDocuments ?? undefined) as Prisma.InputJsonValue | undefined,
      ...(input.markVerified ? { verifiedAt: new Date(), verifiedByAdminId: adminId } : {}),
    };

    if (input.nationalId) {
      data.nationalIdEncrypted = encryptSensitiveField(input.nationalId, aadScope);
      data.nationalIdMasked = maskNationalId(input.nationalId);
      data.nationalIdHash = hashSensitiveField(input.nationalId);
    }
    if (input.economicCode) {
      data.economicCodeEncrypted = encryptSensitiveField(input.economicCode, aadScope);
      data.economicCodeMasked = maskEconomicCode(input.economicCode);
      data.economicCodeHash = hashSensitiveField(input.economicCode);
    }
    if (input.taxFileNumber) {
      data.taxFileNumberEncrypted = encryptSensitiveField(input.taxFileNumber, aadScope);
      data.taxFileNumberMasked = maskEconomicCode(input.taxFileNumber);
    }
    if (input.verifiedBankIban) {
      const normalizedIban = input.verifiedBankIban.replace(/\s+/g, '').toUpperCase();
      data.verifiedBankIbanEncrypted = encryptSensitiveField(normalizedIban, aadScope);
      data.verifiedBankIbanMasked = maskIban(normalizedIban);
    }

    const entity = await prisma.$transaction(async (tx) => {
      const upserted = await tx.legalTaxEntity.upsert({
        where: { ownerType_ownerId: { ownerType, ownerId } },
        create: data,
        update: {
          entityType: data.entityType,
          legalName: data.legalName,
          tradeName: data.tradeName,
          registrationNumber: data.registrationNumber,
          legalAddress: data.legalAddress,
          postalCode: data.postalCode,
          contactPhone: data.contactPhone,
          taxRegistrationStatus: data.taxRegistrationStatus,
          vatStatus: data.vatStatus,
          taxOfficeCode: data.taxOfficeCode,
          taxAgencyContractUniqueId: data.taxAgencyContractUniqueId,
          verifiedBankAccountHolder: data.verifiedBankAccountHolder,
          verifiedBankName: data.verifiedBankName,
          validFrom: data.validFrom,
          validTo: data.validTo,
          supportingDocuments: data.supportingDocuments,
          ...(data.nationalIdEncrypted
            ? {
                nationalIdEncrypted: data.nationalIdEncrypted,
                nationalIdMasked: data.nationalIdMasked,
                nationalIdHash: data.nationalIdHash,
              }
            : {}),
          ...(data.economicCodeEncrypted
            ? {
                economicCodeEncrypted: data.economicCodeEncrypted,
                economicCodeMasked: data.economicCodeMasked,
                economicCodeHash: data.economicCodeHash,
              }
            : {}),
          ...(data.taxFileNumberEncrypted
            ? {
                taxFileNumberEncrypted: data.taxFileNumberEncrypted,
                taxFileNumberMasked: data.taxFileNumberMasked,
              }
            : {}),
          ...(data.verifiedBankIbanEncrypted
            ? {
                verifiedBankIbanEncrypted: data.verifiedBankIbanEncrypted,
                verifiedBankIbanMasked: data.verifiedBankIbanMasked,
              }
            : {}),
          ...(input.markVerified ? { verifiedAt: new Date(), verifiedByAdminId: adminId } : {}),
        },
      });

      await tx.taxProfile.create({
        data: {
          legalTaxEntityId: upserted.id,
          taxRegistrationStatus: upserted.taxRegistrationStatus,
          vatStatus: upserted.vatStatus,
          isConfirmedByOwner: Boolean(input.markVerified),
          effectiveFrom: upserted.validFrom ?? new Date(),
          effectiveTo: upserted.validTo ?? null,
          notes: `Updated by admin ${adminId}`,
        },
      });

      return upserted;
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      gamingCenterId: ownerType === 'GAMING_CENTER' ? ownerId : null,
      customerId: ownerType === 'CUSTOMER' ? ownerId : null,
      action: 'LEGAL_TAX_ENTITY_UPSERTED',
      entity: 'LegalTaxEntity',
      entityId: entity.id,
      newData: serializeLegalTaxEntity(entity as unknown as Record<string, unknown>, false, aadScope),
    });

    return serializeLegalTaxEntity(entity as unknown as Record<string, unknown>, false, aadScope);
  },

  async getLegalTaxEntity(
    ownerType: 'PLATFORM' | 'GAMING_CENTER' | 'CUSTOMER',
    ownerId: string,
    includeUnmasked = false
  ) {
    const entity = await prisma.legalTaxEntity.findUnique({
      where: { ownerType_ownerId: { ownerType, ownerId } },
    });
    if (!entity) return null;
    return serializeLegalTaxEntity(
      entity as unknown as Record<string, unknown>,
      includeUnmasked,
      `${ownerType}:${ownerId}`
    );
  },

  async listTaxRules() {
    return prisma.taxRule.findMany({
      orderBy: [{ code: 'asc' }, { version: 'desc' }],
    });
  },

  async upsertTaxRule(
    input: {
      code: string;
      name: string;
      appliesTo: 'SERVICE' | 'COMMISSION' | 'ADVERTISEMENT' | 'ALL';
      rateBps?: number | null;
      isExempt?: boolean;
      isConfirmedByOwner?: boolean;
      effectiveFrom: string;
      effectiveTo?: string | null;
      legalBasisNote?: string;
    },
    adminId: string
  ) {
    const latest = await prisma.taxRule.findFirst({
      where: { code: input.code },
      orderBy: { version: 'desc' },
    });
    const nextVersion = (latest?.version ?? 0) + 1;

    const rule = await prisma.taxRule.create({
      data: {
        code: input.code,
        name: input.name,
        appliesTo: input.appliesTo,
        rateBps: input.isExempt ? 0 : (input.rateBps ?? null),
        isExempt: Boolean(input.isExempt),
        isConfirmedByOwner: Boolean(input.isConfirmedByOwner),
        effectiveFrom: new Date(input.effectiveFrom),
        effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
        version: nextVersion,
        isActive: true,
        legalBasisNote: input.legalBasisNote ?? null,
      },
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      action: 'TAX_RULE_CREATED',
      entity: 'TaxRule',
      entityId: rule.id,
      newData: rule,
    });

    return rule;
  },

  /**
   * Resolves applicable tax strictly from confirmed versioned TaxRules and seller LegalTaxEntity.
   * Never fabricates or guesses VAT when owner confirmation or tax profile is missing.
   */
  async determineTax(params: {
    appliesTo: 'SERVICE' | 'COMMISSION';
    sellerEntity: { vatStatus: VatApplicabilityStatus; taxRegistrationStatus: TaxRegistrationStatus } | null;
    taxableAmount: number;
    atDate: Date;
    tx?: Prisma.TransactionClient;
  }): Promise<{
    taxDeterminationStatus: 'CONFIRMED' | 'EXEMPT' | 'UNKNOWN_PENDING_TAX_PROFILE';
    taxRuleId: string | null;
    taxRateBps: number | null;
    taxAmount: number | null;
    taxableAmount: number;
    exemptAmount: number;
  }> {
    const client = params.tx || prisma;
    const rule = await client.taxRule.findFirst({
      where: {
        isActive: true,
        isConfirmedByOwner: true,
        appliesTo: { in: [params.appliesTo, 'ALL'] },
        effectiveFrom: { lte: params.atDate },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: params.atDate } }],
      },
      orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }],
    });

    if (
      !params.sellerEntity ||
      params.sellerEntity.vatStatus === VatApplicabilityStatus.UNKNOWN ||
      params.sellerEntity.vatStatus === VatApplicabilityStatus.PENDING_VERIFICATION
    ) {
      return {
        taxDeterminationStatus: 'UNKNOWN_PENDING_TAX_PROFILE',
        taxRuleId: rule?.id ?? null,
        taxRateBps: null,
        taxAmount: null,
        taxableAmount: 0,
        exemptAmount: 0,
      };
    }

    if (
      params.sellerEntity.vatStatus === VatApplicabilityStatus.EXEMPT ||
      params.sellerEntity.vatStatus === VatApplicabilityStatus.ZERO_RATED ||
      rule?.isExempt
    ) {
      return {
        taxDeterminationStatus: 'EXEMPT',
        taxRuleId: rule?.id ?? null,
        taxRateBps: 0,
        taxAmount: 0,
        taxableAmount: 0,
        exemptAmount: params.taxableAmount,
      };
    }

    if (!rule || rule.rateBps === null || rule.rateBps === undefined) {
      return {
        taxDeterminationStatus: 'UNKNOWN_PENDING_TAX_PROFILE',
        taxRuleId: null,
        taxRateBps: null,
        taxAmount: null,
        taxableAmount: 0,
        exemptAmount: 0,
      };
    }

    const taxAmount = Math.round((params.taxableAmount * rule.rateBps) / 10_000);
    return {
      taxDeterminationStatus: 'CONFIRMED',
      taxRuleId: rule.id,
      taxRateBps: rule.rateBps,
      taxAmount,
      taxableAmount: params.taxableAmount,
      exemptAmount: 0,
    };
  },

  async nextInvoiceNumber(
    tx: Prisma.TransactionClient,
    params: {
      legalTaxEntityId?: string | null;
      issuerScope: string;
      invoiceType: InvoiceType;
      fiscalYear: number;
      prefix: string;
    }
  ) {
    const seq = await tx.invoiceSequence.upsert({
      where: {
        issuerScope_invoiceType_fiscalYear: {
          issuerScope: params.issuerScope,
          invoiceType: params.invoiceType,
          fiscalYear: params.fiscalYear,
        },
      },
      create: {
        legalTaxEntityId: params.legalTaxEntityId ?? null,
        issuerScope: params.issuerScope,
        invoiceType: params.invoiceType,
        fiscalYear: params.fiscalYear,
        prefix: params.prefix,
        lastNumber: 1,
      },
      update: {
        lastNumber: { increment: 1 },
      },
    });
    const invoiceNumber = `${params.prefix}-${params.fiscalYear}-${String(seq.lastNumber).padStart(6, '0')}`;
    return { invoiceNumber, sequenceNo: seq.lastNumber };
  },

  /**
   * Issues an immutable invoice:
   * - CUSTOMER_SERVICE: issued IN THE NAME OF THE GAMING CENTER (PlayNest facilitates on its behalf)
   * - COMMISSION_B2B: issued by PlayNest to the GamingCenter for platform commission
   */
  async issueInvoice(
    input: {
      invoiceType: InvoiceType;
      reservationId?: string;
      earningId?: string;
      fiscalYear?: number;
      notes?: string;
    },
    adminId: string
  ) {
    const now = new Date();
    const fiscalYear = input.fiscalYear ?? getCurrentJalaliYear(now);

    const invoice = await prisma.$transaction(async (tx) => {
      if (input.invoiceType === InvoiceType.CUSTOMER_SERVICE) {
        if (!input.reservationId) {
          throw new AppError('reservationId is required for CUSTOMER_SERVICE invoice.', httpStatus.BAD_REQUEST);
        }
        const reservation = await tx.reservation.findUnique({
          where: { id: input.reservationId },
          include: {
            gamingCenter: true,
            customerAccount: true,
          },
        });
        if (!reservation) {
          throw new AppError('Reservation not found.', httpStatus.NOT_FOUND);
        }

        const existing = await tx.invoice.findFirst({
          where: {
            reservationId: reservation.id,
            invoiceType: InvoiceType.CUSTOMER_SERVICE,
            status: { in: [InvoiceStatus.ISSUED, InvoiceStatus.DRAFT] },
          },
          include: { lines: true },
        });
        if (existing) return existing;

        const sellerEntity = await tx.legalTaxEntity.findUnique({
          where: {
            ownerType_ownerId: { ownerType: 'GAMING_CENTER', ownerId: reservation.gamingCenterId },
          },
        });
        const buyerEntity = await tx.legalTaxEntity.findUnique({
          where: {
            ownerType_ownerId: { ownerType: 'CUSTOMER', ownerId: reservation.customerAccountId },
          },
        });

        const subtotal = Math.round(
          reservation.originalAmount > 0 ? reservation.originalAmount : reservation.totalPrice
        );
        const discount = Math.round(reservation.discountAmount || 0);
        const netBeforeTax = Math.max(0, subtotal - discount);

        const taxEval = await this.determineTax({
          appliesTo: 'SERVICE',
          sellerEntity,
          taxableAmount: netBeforeTax,
          atDate: reservation.completedAt || reservation.startTime || now,
          tx,
        });

        const taxAmt = taxEval.taxAmount ?? 0;
        const totalAmount = netBeforeTax + taxAmt;
        const { invoiceNumber, sequenceNo } = await this.nextInvoiceNumber(tx, {
          legalTaxEntityId: sellerEntity?.id ?? null,
          issuerScope: `GAMING_CENTER:${reservation.gamingCenterId}`,
          invoiceType: InvoiceType.CUSTOMER_SERVICE,
          fiscalYear,
          prefix: `GC-${reservation.gamingCenterId.slice(-5).toUpperCase()}`,
        });

        const sellerSnapshot = {
          issuedOnBehalfOfGamingCenterId: reservation.gamingCenterId,
          facilitatedBy: 'PlayNest Marketplace',
          legalName: sellerEntity?.legalName || reservation.gamingCenter.name,
          tradeName: sellerEntity?.tradeName || reservation.gamingCenter.name,
          entityType: sellerEntity?.entityType ?? LegalEntityType.UNKNOWN,
          nationalIdMasked: sellerEntity?.nationalIdMasked ?? null,
          economicCodeMasked: sellerEntity?.economicCodeMasked ?? null,
          taxRegistrationStatus: sellerEntity?.taxRegistrationStatus ?? TaxRegistrationStatus.UNKNOWN,
          vatStatus: sellerEntity?.vatStatus ?? VatApplicabilityStatus.UNKNOWN,
          taxAgencyContractUniqueId: sellerEntity?.taxAgencyContractUniqueId ?? null,
        };

        const buyerSnapshot = {
          customerAccountId: reservation.customerAccountId,
          fullName: buyerEntity?.legalName || reservation.customerAccount.fullName || 'Customer',
          nationalIdMasked: buyerEntity?.nationalIdMasked ?? null,
        };

        const snapshotHash = crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              invoiceNumber,
              sellerSnapshot,
              buyerSnapshot,
              subtotal,
              discount,
              taxEval,
              totalAmount,
            })
          )
          .digest('hex');

        const created = await tx.invoice.create({
          data: {
            invoiceNumber,
            fiscalYear,
            sequenceNo,
            invoiceType: InvoiceType.CUSTOMER_SERVICE,
            status: InvoiceStatus.ISSUED,
            sellerEntityId: sellerEntity?.id ?? null,
            buyerEntityId: buyerEntity?.id ?? null,
            issuedOnBehalfOfGamingCenterId: reservation.gamingCenterId,
            customerAccountId: reservation.customerAccountId,
            reservationId: reservation.id,
            sellerSnapshot: sellerSnapshot as Prisma.InputJsonValue,
            buyerSnapshot: buyerSnapshot as Prisma.InputJsonValue,
            snapshotHash,
            subtotalBeforeDiscount: BigInt(subtotal),
            discountAmount: BigInt(discount),
            taxableAmount: BigInt(taxEval.taxableAmount),
            exemptAmount: BigInt(taxEval.exemptAmount),
            taxRateBps: taxEval.taxRateBps,
            taxAmount: taxEval.taxAmount !== null ? BigInt(taxEval.taxAmount) : null,
            totalAmount: BigInt(totalAmount),
            currency: 'IRR',
            taxDeterminationStatus: taxEval.taxDeterminationStatus,
            issuedAt: now,
            notes: input.notes ?? null,
            lines: {
              create: [
                {
                  lineNumber: 1,
                  itemCode: reservation.stationId,
                  title: `رزرو ایستگاه بازی (${reservation.totalHours} ساعت)`,
                  quantity: 1,
                  unitPrice: BigInt(subtotal),
                  discountAmount: BigInt(discount),
                  taxableAmount: BigInt(taxEval.taxableAmount),
                  exemptAmount: BigInt(taxEval.exemptAmount),
                  taxRateBps: taxEval.taxRateBps,
                  taxAmount: taxEval.taxAmount !== null ? BigInt(taxEval.taxAmount) : null,
                  lineTotal: BigInt(totalAmount),
                },
              ],
            },
          },
          include: { lines: true },
        });

        await tx.taxCalculation.create({
          data: {
            invoiceId: created.id,
            taxRuleId: taxEval.taxRuleId,
            sourceType: 'INVOICE',
            sourceId: created.id,
            taxableAmount: BigInt(taxEval.taxableAmount),
            exemptAmount: BigInt(taxEval.exemptAmount),
            appliedRateBps: taxEval.taxRateBps,
            taxAmount: taxEval.taxAmount !== null ? BigInt(taxEval.taxAmount) : null,
            determinationStatus: taxEval.taxDeterminationStatus,
            currency: 'IRR',
          },
        });

        await tx.eInvoiceOutbox.create({
          data: {
            invoiceId: created.id,
            status:
              taxEval.taxDeterminationStatus === 'CONFIRMED' &&
              sellerEntity?.taxRegistrationStatus === TaxRegistrationStatus.REGISTERED
                ? EInvoiceOutboxStatus.PENDING
                : EInvoiceOutboxStatus.NOT_APPLICABLE,
            payload: {
              invoiceNumber: created.invoiceNumber,
              taxDeterminationStatus: taxEval.taxDeterminationStatus,
              note: 'Staged for future Samane Moadian integration; not transmitted.',
            },
          },
        });

        return created;
      }

      if (input.invoiceType === InvoiceType.COMMISSION_B2B) {
        if (!input.earningId) {
          throw new AppError('earningId is required for COMMISSION_B2B invoice.', httpStatus.BAD_REQUEST);
        }
        const earning = await tx.earning.findUnique({
          where: { id: input.earningId },
          include: { gamingCenter: true },
        });
        if (!earning) {
          throw new AppError('Earning record not found.', httpStatus.NOT_FOUND);
        }
        const existing = await tx.invoice.findFirst({
          where: {
            earningId: earning.id,
            invoiceType: InvoiceType.COMMISSION_B2B,
            status: { in: [InvoiceStatus.ISSUED, InvoiceStatus.DRAFT] },
          },
          include: { lines: true },
        });
        if (existing) return existing;

        const platformEntity = await tx.legalTaxEntity.findFirst({
          where: { ownerType: 'PLATFORM' },
        });
        const gcEntity = await tx.legalTaxEntity.findUnique({
          where: {
            ownerType_ownerId: { ownerType: 'GAMING_CENTER', ownerId: earning.gamingCenterId },
          },
        });

        const taxEval = await this.determineTax({
          appliesTo: 'COMMISSION',
          sellerEntity: platformEntity,
          taxableAmount: earning.commissionAmount,
          atDate: earning.chargedAt || earning.calculatedAt || now,
          tx,
        });
        const taxAmt = taxEval.taxAmount ?? 0;
        const totalAmount = earning.commissionAmount + taxAmt;

        const { invoiceNumber, sequenceNo } = await this.nextInvoiceNumber(tx, {
          legalTaxEntityId: platformEntity?.id ?? null,
          issuerScope: 'PLATFORM',
          invoiceType: InvoiceType.COMMISSION_B2B,
          fiscalYear,
          prefix: 'PN-COMM',
        });

        const sellerSnapshot = {
          legalName: platformEntity?.legalName || 'PlayNest (Pending Legal Verification)',
          entityType: platformEntity?.entityType ?? LegalEntityType.UNKNOWN,
          nationalIdMasked: platformEntity?.nationalIdMasked ?? null,
          economicCodeMasked: platformEntity?.economicCodeMasked ?? null,
          taxRegistrationStatus: platformEntity?.taxRegistrationStatus ?? TaxRegistrationStatus.UNKNOWN,
          vatStatus: platformEntity?.vatStatus ?? VatApplicabilityStatus.UNKNOWN,
        };
        const buyerSnapshot = {
          gamingCenterId: earning.gamingCenterId,
          legalName: gcEntity?.legalName || earning.gamingCenter.name,
          nationalIdMasked: gcEntity?.nationalIdMasked ?? null,
          economicCodeMasked: gcEntity?.economicCodeMasked ?? null,
        };
        const snapshotHash = crypto
          .createHash('sha256')
          .update(JSON.stringify({ invoiceNumber, sellerSnapshot, buyerSnapshot, earningId: earning.id, totalAmount }))
          .digest('hex');

        const created = await tx.invoice.create({
          data: {
            invoiceNumber,
            fiscalYear,
            sequenceNo,
            invoiceType: InvoiceType.COMMISSION_B2B,
            status: InvoiceStatus.ISSUED,
            sellerEntityId: platformEntity?.id ?? null,
            buyerEntityId: gcEntity?.id ?? null,
            issuedOnBehalfOfGamingCenterId: earning.gamingCenterId,
            reservationId: earning.reservationId,
            earningId: earning.id,
            sellerSnapshot: sellerSnapshot as Prisma.InputJsonValue,
            buyerSnapshot: buyerSnapshot as Prisma.InputJsonValue,
            snapshotHash,
            subtotalBeforeDiscount: BigInt(earning.commissionAmount),
            discountAmount: BigInt(0),
            taxableAmount: BigInt(taxEval.taxableAmount),
            exemptAmount: BigInt(taxEval.exemptAmount),
            taxRateBps: taxEval.taxRateBps,
            taxAmount: taxEval.taxAmount !== null ? BigInt(taxEval.taxAmount) : null,
            totalAmount: BigInt(totalAmount),
            currency: earning.currency,
            taxDeterminationStatus: taxEval.taxDeterminationStatus,
            issuedAt: now,
            notes: input.notes ?? null,
            lines: {
              create: [
                {
                  lineNumber: 1,
                  itemCode: earning.id,
                  title: `کارمزد خدمات پلتفرم رزرو ${earning.reservationId}`,
                  quantity: 1,
                  unitPrice: BigInt(earning.commissionAmount),
                  discountAmount: BigInt(0),
                  taxableAmount: BigInt(taxEval.taxableAmount),
                  exemptAmount: BigInt(taxEval.exemptAmount),
                  taxRateBps: taxEval.taxRateBps,
                  taxAmount: taxEval.taxAmount !== null ? BigInt(taxEval.taxAmount) : null,
                  lineTotal: BigInt(totalAmount),
                },
              ],
            },
          },
          include: { lines: true },
        });

        await tx.eInvoiceOutbox.create({
          data: {
            invoiceId: created.id,
            status: EInvoiceOutboxStatus.NOT_APPLICABLE,
            payload: {
              invoiceNumber: created.invoiceNumber,
              taxDeterminationStatus: taxEval.taxDeterminationStatus,
            },
          },
        });

        return created;
      }

      throw new AppError(`Unsupported direct invoiceType: ${input.invoiceType}`, httpStatus.BAD_REQUEST);
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      gamingCenterId: invoice.issuedOnBehalfOfGamingCenterId,
      action: 'INVOICE_ISSUED',
      entity: 'Invoice',
      entityId: invoice.id,
      newData: {
        invoiceNumber: invoice.invoiceNumber,
        invoiceType: invoice.invoiceType,
        totalAmount: toSafeMoneyNumber(invoice.totalAmount),
        taxDeterminationStatus: invoice.taxDeterminationStatus,
      },
    });

    return serializeInvoice(invoice);
  },

  async issueCreditNote(
    invoiceId: string,
    input: { amount: number; reason: string; refundId?: string },
    adminId: string
  ) {
    const now = new Date();
    const fiscalYear = getCurrentJalaliYear(now);
    const creditNote = await prisma.$transaction(async (tx) => {
      const original = await tx.invoice.findUnique({ where: { id: invoiceId } });
      if (!original) {
        throw new AppError('Original invoice not found.', httpStatus.NOT_FOUND);
      }
      if (original.status === InvoiceStatus.VOID || original.status === InvoiceStatus.CANCELED) {
        throw new AppError('Cannot issue credit note against void/canceled invoice.', httpStatus.CONFLICT);
      }
      const origTotal = toSafeMoneyNumber(original.totalAmount);
      if (input.amount > origTotal) {
        throw new AppError('Credit note amount exceeds original invoice total.', httpStatus.BAD_REQUEST);
      }

      const { invoiceNumber, sequenceNo } = await this.nextInvoiceNumber(tx, {
        legalTaxEntityId: original.sellerEntityId,
        issuerScope: original.issuedOnBehalfOfGamingCenterId
          ? `GAMING_CENTER:${original.issuedOnBehalfOfGamingCenterId}`
          : 'PLATFORM',
        invoiceType: InvoiceType.CREDIT_NOTE,
        fiscalYear,
        prefix: 'CN',
      });

      const creditInvoice = await tx.invoice.create({
        data: {
          invoiceNumber,
          fiscalYear,
          sequenceNo,
          invoiceType: InvoiceType.CREDIT_NOTE,
          status: InvoiceStatus.ISSUED,
          sellerEntityId: original.sellerEntityId,
          buyerEntityId: original.buyerEntityId,
          issuedOnBehalfOfGamingCenterId: original.issuedOnBehalfOfGamingCenterId,
          customerAccountId: original.customerAccountId,
          reservationId: original.reservationId,
          originalInvoiceId: original.id,
          sellerSnapshot: original.sellerSnapshot as Prisma.InputJsonValue,
          buyerSnapshot: original.buyerSnapshot as Prisma.InputJsonValue,
          snapshotHash: crypto
            .createHash('sha256')
            .update(JSON.stringify({ invoiceNumber, originalId: original.id, amount: input.amount, reason: input.reason }))
            .digest('hex'),
          subtotalBeforeDiscount: BigInt(input.amount),
          discountAmount: BigInt(0),
          taxableAmount: BigInt(0),
          exemptAmount: BigInt(0),
          taxRateBps: original.taxRateBps,
          taxAmount: null,
          totalAmount: BigInt(input.amount),
          currency: original.currency,
          taxDeterminationStatus: original.taxDeterminationStatus,
          issuedAt: now,
          notes: input.reason,
        },
      });

      const cn = await tx.creditNote.create({
        data: {
          creditNoteNumber: `CRN-${invoiceNumber}`,
          invoiceId: original.id,
          creditInvoiceId: creditInvoice.id,
          refundId: input.refundId ?? null,
          reason: input.reason,
          amount: BigInt(input.amount),
          taxAmount: null,
          currency: original.currency,
          issuedAt: now,
          issuedByAdminId: adminId,
        },
      });

      if (input.amount === origTotal) {
        await tx.invoice.update({
          where: { id: original.id },
          data: { status: InvoiceStatus.CANCELED, canceledAt: now },
        });
      } else {
        await tx.invoice.update({
          where: { id: original.id },
          data: { status: InvoiceStatus.CORRECTED },
        });
      }

      return cn;
    });

    await auditService.recordLog({
      platformAdminId: adminId,
      action: 'CREDIT_NOTE_ISSUED',
      entity: 'CreditNote',
      entityId: creditNote.id,
      newData: {
        creditNoteNumber: creditNote.creditNoteNumber,
        invoiceId,
        amount: toSafeMoneyNumber(creditNote.amount),
        reason: creditNote.reason,
      },
    });

    return {
      ...creditNote,
      amount: toSafeMoneyNumber(creditNote.amount),
      taxAmount: creditNote.taxAmount !== null ? toSafeMoneyNumber(creditNote.taxAmount) : null,
    };
  },
};

export function serializeInvoice(inv: Record<string, any>) {
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    fiscalYear: inv.fiscalYear,
    sequenceNo: inv.sequenceNo,
    invoiceType: inv.invoiceType,
    status: inv.status,
    issuedOnBehalfOfGamingCenterId: inv.issuedOnBehalfOfGamingCenterId,
    customerAccountId: inv.customerAccountId,
    reservationId: inv.reservationId,
    earningId: inv.earningId,
    originalInvoiceId: inv.originalInvoiceId,
    sellerSnapshot: inv.sellerSnapshot,
    buyerSnapshot: inv.buyerSnapshot,
    snapshotHash: inv.snapshotHash,
    subtotalBeforeDiscount: toSafeMoneyNumber(inv.subtotalBeforeDiscount),
    discountAmount: toSafeMoneyNumber(inv.discountAmount),
    taxableAmount: toSafeMoneyNumber(inv.taxableAmount),
    exemptAmount: toSafeMoneyNumber(inv.exemptAmount),
    taxRateBps: inv.taxRateBps,
    taxAmount: inv.taxAmount !== null && inv.taxAmount !== undefined ? toSafeMoneyNumber(inv.taxAmount) : null,
    totalAmount: toSafeMoneyNumber(inv.totalAmount),
    currency: inv.currency,
    taxDeterminationStatus: inv.taxDeterminationStatus,
    issuedAt: inv.issuedAt,
    canceledAt: inv.canceledAt,
    notes: inv.notes,
    lines: Array.isArray(inv.lines)
      ? inv.lines.map((l: Record<string, any>) => ({
          id: l.id,
          lineNumber: l.lineNumber,
          itemCode: l.itemCode,
          title: l.title,
          quantity: l.quantity,
          unitPrice: toSafeMoneyNumber(l.unitPrice),
          discountAmount: toSafeMoneyNumber(l.discountAmount),
          taxableAmount: toSafeMoneyNumber(l.taxableAmount),
          exemptAmount: toSafeMoneyNumber(l.exemptAmount),
          taxRateBps: l.taxRateBps,
          taxAmount: l.taxAmount !== null && l.taxAmount !== undefined ? toSafeMoneyNumber(l.taxAmount) : null,
          lineTotal: toSafeMoneyNumber(l.lineTotal),
        }))
      : undefined,
  };
}
