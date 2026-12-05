/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'fs/promises';
import path from 'path';
import request from 'supertest';
import { FinanceAdminRole, FinanceExportFormat, FinanceExportStatus, PaymentMethod, PaymentProvider, PaymentStatus, RefundMethod, RefundStatus, ReceivableStatus, SessionActorType, SettlementBatchStatus, UserRole, WithdrawalRequestStatus } from '@prisma/client';
import app from '../../../src/app';
import { prisma } from '../../../src/config/prisma';
import { generateAccessToken } from '../../../src/modules/auth/auth.tokens';
import { auditService } from '../../../src/modules/audit/audit.station';
import { queueFinanceExportJob } from '../../../src/jobs/producers/financeExport.producer';
import { FINANCE_EXPORT_STORAGE_DIR } from '../../../src/modules/platform-finance/export/finance.export.service';

jest.mock('../../../src/config/redis', () => ({
  get: jest.fn().mockImplementation(() => Promise.resolve(null)),
  set: jest.fn().mockImplementation(() => Promise.resolve('OK')),
  del: jest.fn().mockImplementation(() => Promise.resolve(1)),
}));

jest.mock('../../../src/jobs/producers/financeExport.producer', () => ({
  queueFinanceExportJob: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../src/modules/audit/audit.station', () => ({
  auditService: {
    log: jest.fn().mockResolvedValue(true),
    recordLog: jest.fn().mockResolvedValue(true),
  },
}));

function makeDelegateMock() {
  return {
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    aggregate: jest.fn().mockResolvedValue({
      _sum: {
        amount: 0,
        walletAmount: 0,
        gatewayFeeAmount: 0,
        originalAmount: 0,
        totalPrice: 0,
        customerPayableAmount: 0,
        discountAmount: 0,
        platformFundedDiscount: 0,
        walletBalance: 0,
        reservedBalance: 0,
        commissionAmount: 0,
        totalAmount: BigInt(0),
        remainingAmount: BigInt(0),
      },
      _count: { _all: 0 },
    }),
    groupBy: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'created-1', ...data })),
    update: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'updated-1', ...data })),
    upsert: jest.fn().mockImplementation(async ({ create }: any) => ({ id: 'upserted-1', ...create })),
  };
}

jest.mock('../../../src/config/prisma', () => {
  const mk = () => ({
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    aggregate: jest.fn().mockResolvedValue({
      _sum: {
        amount: 0,
        walletAmount: 0,
        gatewayFeeAmount: 0,
        originalAmount: 0,
        totalPrice: 0,
        customerPayableAmount: 0,
        discountAmount: 0,
        platformFundedDiscount: 0,
        walletBalance: 0,
        reservedBalance: 0,
        commissionAmount: 0,
        totalAmount: BigInt(0),
        remainingAmount: BigInt(0),
      },
      _count: { _all: 0 },
    }),
    groupBy: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'created-1', ...data })),
    update: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'updated-1', ...data })),
    upsert: jest.fn().mockImplementation(async ({ create }: any) => ({ id: 'upserted-1', ...create })),
  });
  const client: any = {
    platformAdmin: mk(),
    platformSetting: mk(),
    user: mk(),
    customerAccount: mk(),
    gamingCenter: mk(),
    payment: mk(),
    walletCharge: mk(),
    reservation: mk(),
    refund: mk(),
    withdrawalRequest: mk(),
    gamingCenterWithdrawalRequest: mk(),
    payout: mk(),
    earning: mk(),
    earningPayment: mk(),
    ledgerEntry: mk(),
    platformExpense: mk(),
    marketingCampaignSpend: mk(),
    gamingCenterReceivable: mk(),
    gamingCenterWalletTransaction: mk(),
    walletTransaction: mk(),
    reconciliationRecord: mk(),
    reconciliationRun: mk(),
    discountUsage: mk(),
    gamingCenterExpense: mk(),
    invoice: mk(),
    invoiceSequence: mk(),
    legalTaxEntity: mk(),
    taxRule: mk(),
    settlementBatch: mk(),
    financeExportJob: mk(),
    chartOfAccount: mk(),
    accountingPeriod: mk(),
    journalEntry: mk(),
    journalLine: mk(),
    accountingAdjustment: mk(),
    $extends: jest.fn().mockReturnThis(),
    $transaction: jest.fn(),
  };
  client.$transaction.mockImplementation(async (cb: any) => cb(client));
  return { prisma: client };
});

describe('Platform Admin Finance API & Security Suite (/api/v1/platform-admin/finance & /api/platform-admin/finance)', () => {
  const prismaAny = prisma as any;
  const createdTempFiles: string[] = [];

  const superAdminToken = generateAccessToken({
    sessionId: 'sess-super',
    actorId: 'pa-super',
    actorType: SessionActorType.PLATFORM_ADMIN,
    mfaVerified: true,
  });
  const auditorToken = generateAccessToken({
    sessionId: 'sess-auditor',
    actorId: 'pa-auditor',
    actorType: SessionActorType.PLATFORM_ADMIN,
    mfaVerified: true,
  });
  const viewerToken = generateAccessToken({
    sessionId: 'sess-viewer',
    actorId: 'pa-viewer',
    actorType: SessionActorType.PLATFORM_ADMIN,
    mfaVerified: true,
  });
  const regularUserToken = generateAccessToken({
    sessionId: 'sess-user',
    actorId: 'usr-1',
    actorType: SessionActorType.USER,
    roles: [UserRole.MANAGER],
  });
  const customerToken = generateAccessToken({
    sessionId: 'sess-cust',
    actorId: 'cust-1',
    actorType: SessionActorType.CUSTOMER,
  });

  function resetDefaultMocks() {
    for (const key of Object.keys(prismaAny)) {
      const delegate = prismaAny[key];
      if (!delegate || typeof delegate !== 'object') continue;
      if (delegate.findUnique?.mockReset) delegate.findUnique.mockResolvedValue(null);
      if (delegate.findFirst?.mockReset) delegate.findFirst.mockResolvedValue(null);
      if (delegate.findMany?.mockReset) delegate.findMany.mockResolvedValue([]);
      if (delegate.count?.mockReset) delegate.count.mockResolvedValue(0);
      if (delegate.groupBy?.mockReset) delegate.groupBy.mockResolvedValue([]);
      if (delegate.aggregate?.mockReset) {
        delegate.aggregate.mockResolvedValue({
          _sum: {
            amount: 0,
            walletAmount: 0,
            gatewayFeeAmount: 0,
            originalAmount: 0,
            totalPrice: 0,
            customerPayableAmount: 0,
            discountAmount: 0,
            platformFundedDiscount: 0,
            walletBalance: 0,
            reservedBalance: 0,
            commissionAmount: 0,
            totalAmount: BigInt(0),
            remainingAmount: BigInt(0),
          },
          _count: { _all: 0 },
        });
      }
      if (delegate.create?.mockReset) {
        delegate.create.mockImplementation(async ({ data }: any) => ({
          id: `${key}-1`,
          createdAt: new Date(),
          ...data,
        }));
      }
      if (delegate.update?.mockReset) {
        delegate.update.mockImplementation(async ({ where, data }: any) => ({
          id: where?.id || `${key}-1`,
          ...data,
        }));
      }
      if (delegate.upsert?.mockReset) {
        delegate.upsert.mockImplementation(async ({ create }: any) => ({
          id: `${key}-1`,
          ...create,
        }));
      }
    }

    prismaAny.platformSetting.findUnique.mockResolvedValue({
      id: 'default',
      maintenanceMode: false,
    });

    prismaAny.platformAdmin.findUnique.mockImplementation(async ({ where }: any) => {
      if (where?.id === 'pa-super') {
        return {
          id: 'pa-super',
          fullName: 'Super Finance Admin',
          isActive: true,
          isSuperuser: true,
          financeRole: FinanceAdminRole.SUPER_ADMIN,
          totpEnabled: true,
          totpSetupCompleted: true,
        };
      }
      if (where?.id === 'pa-auditor') {
        return {
          id: 'pa-auditor',
          fullName: 'Finance Auditor',
          isActive: true,
          isSuperuser: true,
          financeRole: FinanceAdminRole.FINANCE_AUDITOR,
          totpEnabled: true,
          totpSetupCompleted: true,
        };
      }
      if (where?.id === 'pa-viewer') {
        return {
          id: 'pa-viewer',
          fullName: 'Finance Viewer',
          isActive: true,
          isSuperuser: true,
          financeRole: FinanceAdminRole.FINANCE_VIEWER,
          totpEnabled: true,
          totpSetupCompleted: true,
        };
      }
      return null;
    });

    prismaAny.user.findUnique.mockResolvedValue({
      id: 'usr-1',
      role: UserRole.MANAGER,
      gamingCenterId: 'gc-1',
      isActive: true,
    });

    prismaAny.customerAccount.findUnique.mockResolvedValue({
      id: 'cust-1',
      phone: '09121234567',
      fullName: 'Customer One',
      walletBalance: 100000,
      reservedBalance: 0,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });

    prismaAny.accountingPeriod.findUnique.mockResolvedValue({
      id: 'per-2026-12',
      code: '2026-12',
      year: 2026,
      month: 12,
      status: 'OPEN',
    });

    prismaAny.chartOfAccount.findMany.mockResolvedValue([
      { id: 'coa-1010', code: '1010', name: 'Bank', persianName: 'بانک', type: 'ASSET', normalBalance: 'DEBIT' },
      { id: 'coa-5030', code: '5030', name: 'Expense', persianName: 'هزینه', type: 'EXPENSE', normalBalance: 'DEBIT' },
    ]);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    resetDefaultMocks();
  });

  afterAll(async () => {
    for (const f of createdTempFiles) {
      await fs.unlink(f).catch(() => {});
    }
  });

  describe('RBAC, Auth & Both Prefix Mounts', () => {
    it('rejects unauthenticated requests (401) and non-PLATFORM_ADMIN actors (403)', async () => {
      const noAuth = await request(app).get('/api/v1/platform-admin/finance/overview');
      expect(noAuth.status).toBe(401);

      const asUser = await request(app)
        .get('/api/v1/platform-admin/finance/overview')
        .set('Authorization', `Bearer ${regularUserToken}`);
      expect(asUser.status).toBe(403);

      const asCustomer = await request(app)
        .get('/api/platform-admin/finance/overview')
        .set('Authorization', `Bearer ${customerToken}`);
      expect(asCustomer.status).toBe(403);
    });

    it('enforces granular FinanceAdminRole permissions (VIEWER vs AUDITOR vs SUPER_ADMIN)', async () => {
      // VIEWER can read summary (/overview)
      const viewerOverview = await request(app)
        .get('/api/v1/platform-admin/finance/overview')
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(viewerOverview.status).toBe(200);

      // VIEWER cannot read detail ledger (/transactions) or export (/exports) or mutate (/expenses)
      const viewerTx = await request(app)
        .get('/api/v1/platform-admin/finance/transactions')
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(viewerTx.status).toBe(403);

      const viewerExport = await request(app)
        .get('/api/v1/platform-admin/finance/exports?reportType=OVERVIEW&format=csv')
        .set('Authorization', `Bearer ${viewerToken}`);
      expect(viewerExport.status).toBe(403);

      const viewerExpense = await request(app)
        .post('/api/v1/platform-admin/finance/expenses')
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({
          category: 'SMS_NOTIFICATION',
          amount: 100000,
          expenseDate: '2026-12-01T10:00:00Z',
        });
      expect(viewerExpense.status).toBe(403);

      // AUDITOR can read /transactions and export, but cannot mutate (/expenses or PUT /legal-entities)
      const auditorTx = await request(app)
        .get('/api/v1/platform-admin/finance/transactions')
        .set('Authorization', `Bearer ${auditorToken}`);
      expect(auditorTx.status).toBe(200);

      const auditorMutate = await request(app)
        .post('/api/v1/platform-admin/finance/expenses')
        .set('Authorization', `Bearer ${auditorToken}`)
        .send({
          category: 'SMS_NOTIFICATION',
          amount: 100000,
          expenseDate: '2026-12-01T10:00:00Z',
        });
      expect(auditorMutate.status).toBe(403);

      // SUPER_ADMIN can mutate & read both /api/v1/platform-admin/finance and /api/platform-admin/finance
      const superOverviewAlias = await request(app)
        .get('/api/platform-admin/finance/overview?currency=IRT')
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(superOverviewAlias.status).toBe(200);
      expect(superOverviewAlias.body.data.currency).toBe('IRT');

      const superExpense = await request(app)
        .post('/api/platform-admin/finance/expenses')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          category: 'SMS_NOTIFICATION',
          amount: 500000,
          taxAmount: 0,
          expenseDate: '2026-12-01T10:00:00Z',
          description: 'Kavenegar SMS recharge',
        });
      expect(superExpense.status).toBe(201);
      expect(auditService.recordLog).toHaveBeenCalled();
    });
  });

  describe('Core Finance Endpoints A–K, Monthly/Yearly Invariant & PII Masking', () => {
    it('serves /definitions and /overview KPIs with audit logging', async () => {
      prismaAny.payment.groupBy
        .mockResolvedValueOnce([
          {
            method: PaymentMethod.ONLINE,
            provider: PaymentProvider.ZIBAL,
            _sum: { amount: 1000000, walletAmount: 200000, gatewayFeeAmount: 5000 },
            _count: { _all: 2 },
          },
          {
            method: PaymentMethod.CASH,
            provider: PaymentProvider.MANUAL,
            _sum: { amount: 300000, walletAmount: 0, gatewayFeeAmount: 0 },
            _count: { _all: 1 },
          },
        ])
        .mockResolvedValueOnce([{ reservationId: 'res-1' }, { reservationId: 'res-2' }]);
      prismaAny.earning.aggregate
        .mockResolvedValueOnce({ _sum: { commissionAmount: 100000 } })
        .mockResolvedValueOnce({ _sum: { commissionAmount: 100000 } });

      const defRes = await request(app)
        .get('/api/v1/platform-admin/finance/definitions')
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(defRes.status).toBe(200);
      expect(defRes.body.data.definitions.commissionNetRevenue).toBeDefined();

      const ovRes = await request(app)
        .get('/api/v1/platform-admin/finance/overview?period=2026-12&currency=IRR')
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(ovRes.status).toBe(200);
      expect(ovRes.body.data.metrics.customerPaidTotal).toBe(1300000);
      expect(ovRes.body.data.metrics.gatewayPaidTotal).toBe(800000);
      expect(ovRes.body.data.metrics.walletPaidTotal).toBe(200000);
      expect(ovRes.body.data.metrics.platformCashInflowTotal).toBe(800000);
      expect(ovRes.body.data.metrics.netCustomerPaidAfterRefundsTotal).toBe(1300000);
      expect(ovRes.body.data.metrics.inPersonSalesTotal).toBe(300000);
      expect(ovRes.body.data.metrics.commissionNetRevenue).toBe(100000);
    });

    it('lists gaming centers & masks customer PII by default on /customers', async () => {
      prismaAny.gamingCenter.findMany.mockResolvedValue([
        {
          id: 'gc-1',
          name: 'Alpha GameNet',
          slug: 'alpha-gamenet',
          isActive: true,
          verificationStatus: 'APPROVED',
          walletBalance: 900000,
          reservedBalance: 0,
          createdAt: new Date(),
          manager: { id: 'usr-1', fullName: 'Manager One', phone: '09129998877' },
          addresses: [{ province: 'Tehran', city: 'Tehran', addressLine: 'Valiasr St' }],
          legalTaxEntity: null,
        },
      ]);
      prismaAny.gamingCenter.count.mockResolvedValue(1);

      const gcRes = await request(app)
        .get('/api/v1/platform-admin/finance/gaming-centers?period=2026-12')
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(gcRes.status).toBe(200);
      expect(gcRes.body.data.items).toHaveLength(1);
      expect(gcRes.body.data.items[0].identity.name).toBe('Alpha GameNet');

      prismaAny.customerAccount.findMany.mockResolvedValue([
        {
          id: 'cust-1',
          phone: '09121234567',
          fullName: 'Sara Ahmadi',
          walletBalance: 250000,
          reservedBalance: 0,
          createdAt: new Date(),
          legalTaxEntity: {
            nationalIdMasked: '00******78',
            taxRegistrationStatus: 'VERIFIED_ACTIVE',
          },
        },
      ]);
      prismaAny.customerAccount.count.mockResolvedValue(1);

      // Even SUPER_ADMIN gets masked phone unless includeTaxPii=true is explicitly passed
      const custRes = await request(app)
        .get('/api/v1/platform-admin/finance/customers')
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(custRes.status).toBe(200);
      expect(custRes.body.data.items[0].identity.phone).toBe('0912***567');
      expect(custRes.body.data.items[0].identity.taxIdentity.privacyProtected).toBe(true);
    });

    it('serves /commissions, /settlements, /transactions, /refunds cleanly', async () => {
      prismaAny.earning.findMany.mockResolvedValue([]);
      prismaAny.earning.count.mockResolvedValue(0);
      const commRes = await request(app)
        .get('/api/v1/platform-admin/finance/commissions')
        .set('Authorization', `Bearer ${auditorToken}`);
      expect(commRes.status).toBe(200);

      prismaAny.gamingCenterWithdrawalRequest.findMany.mockResolvedValue([
        {
          id: 'gcw-1',
          gamingCenterId: 'gc-1',
          amount: 500000,
          status: WithdrawalRequestStatus.PAID,
          paymentReference: 'BANK-REF-7788',
          receiptUrl: null,
          bankDetails: { sheba: 'IR120170000000123456789012', cardNumber: '6037991122334455' },
          paidAt: new Date(),
          createdAt: new Date(),
          gamingCenter: { id: 'gc-1', name: 'Alpha', walletBalance: 400000 },
          reviewerAdmin: { id: 'pa-super', fullName: 'Super Admin' },
          payouts: [],
        },
      ]);
      prismaAny.gamingCenterWithdrawalRequest.count.mockResolvedValue(1);

      const settRes = await request(app)
        .get('/api/v1/platform-admin/finance/settlements')
        .set('Authorization', `Bearer ${auditorToken}`);
      expect(settRes.status).toBe(200);
      expect(settRes.body.data.items[0].bankDetailsMasked.shebaMasked).toBe('IR12******************9012');

      prismaAny.refund.findMany.mockResolvedValue([
        {
          id: 'ref-1',
          paymentId: 'pay-1',
          amount: 200000,
          refundMethod: RefundMethod.WALLET,
          destinationType: 'WALLET',
          destinationReference: 'cust-1',
          status: RefundStatus.SUCCESSFUL,
          reason: 'Canceled',
          reservationId: 'res-1',
          reversedCommissionAmount: 20000,
          createdAt: new Date(),
          refundedAt: new Date(),
          processedAt: new Date(),
          providerRefundId: null,
          bankReference: null,
          gamingCenter: { id: 'gc-1', name: 'Alpha' },
          payment: { id: 'pay-1', amount: 200000, provider: 'ZIBAL', method: 'ONLINE', reservationId: 'res-1' },
          customerAccount: { id: 'cust-1', fullName: 'Sara' },
        },
      ]);
      prismaAny.refund.count.mockResolvedValue(1);

      const refRes = await request(app)
        .get('/api/v1/platform-admin/finance/refunds')
        .set('Authorization', `Bearer ${auditorToken}`);
      expect(refRes.status).toBe(200);
      expect(refRes.body.data.items[0].reversedCommissionAmount).toBe(20000);
    });

    it('enforces strict monthly-to-yearly invariance: sum(months) === yearly.totals', async () => {
      // Simulate distinct payment totals across months by returning constant per bucket (12 * 100k = 1.2M)
      prismaAny.payment.groupBy.mockImplementation(async ({ by }: any) => {
        if (Array.isArray(by) && by.includes('reservationId')) {
          return [{ reservationId: 'res-m' }];
        }
        return [
          {
            method: PaymentMethod.ONLINE,
            provider: PaymentProvider.ZIBAL,
            _sum: { amount: 100000, walletAmount: 0, gatewayFeeAmount: 0 },
            _count: { _all: 1 },
          },
        ];
      });
      prismaAny.earning.aggregate.mockResolvedValue({ _sum: { commissionAmount: 10000 } });

      const yrRes = await request(app)
        .get('/api/v1/platform-admin/finance/reports/yearly?year=2026&calendar=gregorian')
        .set('Authorization', `Bearer ${auditorToken}`);

      expect(yrRes.status).toBe(200);
      const months = yrRes.body.data.months as Array<any>;
      const totals = yrRes.body.data.totals as any;
      expect(months).toHaveLength(12);

      const sumPaid = months.reduce((acc, m) => acc + m.customerPaidTotal, 0);
      const sumComm = months.reduce((acc, m) => acc + m.commissionNetRevenue, 0);
      expect(sumPaid).toBe(totals.customerPaidTotal);
      expect(sumComm).toBe(totals.commissionNetRevenue);
      expect(totals.customerPaidTotal).toBe(1200000);
      expect(totals.commissionNetRevenue).toBe(120000);
    });

    it('exports CSV and XLSX directly, enforces export job creation & authenticated download', async () => {
      const csvRes = await request(app)
        .get('/api/v1/platform-admin/finance/exports?reportType=OVERVIEW&format=csv&period=2026-12')
        .set('Authorization', `Bearer ${auditorToken}`);
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers['content-type']).toContain('text/csv');
      expect(csvRes.headers['x-content-type-options']).toBe('nosniff');
      expect(csvRes.text).toContain('metric,value,currency,periodLabel');

      const xlsxRes = await request(app)
        .get('/api/v1/platform-admin/finance/exports?reportType=OVERVIEW&format=xlsx&period=2026-12')
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .set('Authorization', `Bearer ${auditorToken}`);
      expect(xlsxRes.status).toBe(200);
      expect(Buffer.isBuffer(xlsxRes.body)).toBe(true);
      expect(xlsxRes.body.subarray(0, 4).toString('binary')).toBe('PK\x03\x04');

      // Async export job creation queues BullMQ job
      prismaAny.financeExportJob.create.mockResolvedValueOnce({
        id: 'exp-async-1',
        reportType: 'TRANSACTIONS',
        format: FinanceExportFormat.XLSX,
        status: FinanceExportStatus.PENDING,
        currency: 'IRR',
        requestedByAdminId: 'pa-auditor',
      });
      const asyncRes = await request(app)
        .post('/api/v1/platform-admin/finance/exports')
        .set('Authorization', `Bearer ${auditorToken}`)
        .send({
          reportType: 'TRANSACTIONS',
          format: 'XLSX',
          async: true,
          filters: { period: '2026-12' },
        });
      expect(asyncRes.status).toBe(202);
      expect(queueFinanceExportJob).toHaveBeenCalledWith('exp-async-1');

      // Sync export job writes artifact and allows authenticated download, denies unauthenticated
      let savedJob: any = null;
      prismaAny.financeExportJob.create.mockImplementationOnce(async ({ data }: any) => {
        savedJob = { id: 'exp-sync-1', ...data };
        if (data.filePath) createdTempFiles.push(data.filePath);
        return savedJob;
      });
      const syncRes = await request(app)
        .post('/api/v1/platform-admin/finance/exports')
        .set('Authorization', `Bearer ${auditorToken}`)
        .send({
          reportType: 'OVERVIEW',
          format: 'CSV',
          async: false,
          filters: { period: '2026-12' },
        });
      expect(syncRes.status).toBe(201);
      expect(syncRes.body.data.mode).toBe('SYNC');
      expect(savedJob?.filePath).toContain(path.resolve(FINANCE_EXPORT_STORAGE_DIR));

      const unauthDownload = await request(app).get('/api/v1/platform-admin/finance/exports/exp-sync-1/download');
      expect(unauthDownload.status).toBe(401);

      prismaAny.financeExportJob.findUnique.mockResolvedValueOnce(savedJob);
      const authDownload = await request(app)
        .get('/api/v1/platform-admin/finance/exports/exp-sync-1/download')
        .set('Authorization', `Bearer ${auditorToken}`);
      expect(authDownload.status).toBe(200);
      expect(authDownload.headers['content-disposition']).toContain('attachment;');
      expect(authDownload.text).toContain('customerPaidTotal');
    });

    it('records gateway settlement to bank and finalizes settlement batch with FIFO offset & payout', async () => {
      prismaAny.chartOfAccount.findMany.mockResolvedValue([
        { id: 'coa-1010', code: '1010', name: 'Platform Bank Accounts', type: 'ASSET', normalBalance: 'DEBIT' },
        { id: 'coa-1020', code: '1020', name: 'Payment Gateway Clearing', type: 'ASSET', normalBalance: 'DEBIT' },
        { id: 'coa-1210', code: '1210', name: 'Gaming Center Receivables', type: 'ASSET', normalBalance: 'DEBIT' },
        { id: 'coa-2030', code: '2030', name: 'Gaming Center Payable', type: 'LIABILITY', normalBalance: 'CREDIT' },
        { id: 'coa-5020', code: '5020', name: 'Gateway & Banking Fee Expense', type: 'EXPENSE', normalBalance: 'DEBIT' },
      ]);
      prismaAny.accountingPeriod.findUnique.mockResolvedValue({
        id: 'period-2026-12',
        code: '2026-12',
        year: 2026,
        month: 12,
        status: 'OPEN',
      });

      const forbiddenGw = await request(app)
        .post('/api/v1/platform-admin/finance/accounting/gateway-settlements')
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({ settlementId: 'gw-1', grossAmount: 900000 });
      expect(forbiddenGw.status).toBe(403);

      const invalidFee = await request(app)
        .post('/api/v1/platform-admin/finance/accounting/gateway-settlements')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ settlementId: 'gw-err', grossAmount: 100000, gatewayFeeAmount: 200000 });
      expect(invalidFee.status).toBe(400);

      const gwRes = await request(app)
        .post('/api/v1/platform-admin/finance/accounting/gateway-settlements')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({
          settlementId: 'gw-2026-12-05',
          grossAmount: 900000,
          gatewayFeeAmount: 5000,
          bankReference: 'SHAPARAK-001',
          settledAt: '2026-12-05T10:00:00.000Z',
        });
      expect(gwRes.status).toBe(201);
      expect(gwRes.body.data.netBankAmount).toBe(895000);

      prismaAny.settlementBatch.findUnique.mockResolvedValueOnce({
        id: 'batch-1',
        batchCode: 'SB-ALPHA-1',
        gamingCenterId: 'gc-alpha',
        periodStart: new Date('2026-12-01T00:00:00.000Z'),
        periodEnd: new Date('2026-12-31T23:59:59.000Z'),
        status: SettlementBatchStatus.DRAFT,
        grossSalesTotal: BigInt(1000000),
        commissionTotal: BigInt(100000),
        netPayableTotal: BigInt(900000),
        receivableOffset: BigInt(700000),
        finalPayoutAmount: BigInt(200000),
        paidAmount: BigInt(0),
        currency: 'IRR',
        approvedAt: null,
        paidAt: null,
        notes: null,
        items: [],
      });
      prismaAny.gamingCenter.findUnique.mockResolvedValueOnce({
        id: 'gc-alpha',
        walletBalance: 900000,
        reservedBalance: 0,
      });
      prismaAny.gamingCenterReceivable.findMany.mockResolvedValueOnce([
        {
          id: 'rec-1',
          gamingCenterId: 'gc-alpha',
          originalAmount: BigInt(700000),
          settledAmount: BigInt(0),
          remainingAmount: BigInt(700000),
          status: ReceivableStatus.OPEN,
          createdAt: new Date('2026-12-05T09:00:00.000Z'),
        },
      ]);
      prismaAny.settlementBatch.update.mockResolvedValueOnce({
        id: 'batch-1',
        batchCode: 'SB-ALPHA-1',
        gamingCenterId: 'gc-alpha',
        status: SettlementBatchStatus.PAID,
        grossSalesTotal: BigInt(1000000),
        commissionTotal: BigInt(100000),
        netPayableTotal: BigInt(900000),
        receivableOffset: BigInt(700000),
        finalPayoutAmount: BigInt(200000),
        paidAmount: BigInt(200000),
        currency: 'IRR',
        items: [],
        payouts: [
          {
            id: 'payout-1',
            amount: BigInt(200000),
            bankTransferFee: BigInt(0),
            bankReference: 'BANK-PAY-200K',
            status: 'PAID',
          },
        ],
      });

      const finalizeRes = await request(app)
        .post('/api/v1/platform-admin/finance/settlements/batches/batch-1/finalize')
        .set('Authorization', `Bearer ${superAdminToken}`)
        .send({ payNow: true, bankReference: 'BANK-PAY-200K' });
      expect(finalizeRes.status).toBe(200);
      expect(finalizeRes.body.data.status).toBe(SettlementBatchStatus.PAID);
      expect(finalizeRes.body.data.receivableOffset).toBe(700000);
      expect(finalizeRes.body.data.finalPayoutAmount).toBe(200000);
      expect(finalizeRes.body.data.paidAmount).toBe(200000);
    });
  });
});
