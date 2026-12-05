import { Router } from 'express';
import { asyncHandler } from '../../common/middleware/asyncHandler';
import { authMiddleware } from '../../common/middleware/auth';
import {
  platformFinanceExportRateLimiter,
  platformFinanceRateLimiter,
} from '../../common/middleware/rateLimit';
import { requirePlatformAdmin } from '../../common/middleware/requirePlatformAdmin';
import { validate } from '../../common/middleware/validate';
import { PlatformFinanceController } from './finance.controller';
import { requireFinancePermission } from './finance.security';
import {
  closeAccountingPeriodSchema,
  commissionsReportQuerySchema,
  createExportSchema,
  createJournalEntrySchema,
  createPlatformExpenseSchema,
  createSettlementBatchSchema,
  customerFinanceDetailSchema,
  customersFinanceQuerySchema,
  exportIdParamSchema,
  finalizeSettlementBatchSchema,
  gamingCenterFinanceDetailSchema,
  gamingCentersFinanceQuerySchema,
  issueCreditNoteSchema,
  issueInvoiceSchema,
  monthlyYearlyReportQuerySchema,
  overviewQuerySchema,
  recordGatewaySettlementSchema,
  refundsReportQuerySchema,
  resolveNoShowSchema,
  reverseJournalEntrySchema,
  runReconciliationSchema,
  settlementDetailSchema,
  settlementsReportQuerySchema,
  transactionsReportQuerySchema,
  upsertLegalTaxEntitySchema,
  upsertTaxRuleSchema,
} from './finance.validators';

const router = Router();

router.use(authMiddleware, requirePlatformAdmin, platformFinanceRateLimiter);

router.get(
  '/definitions',
  requireFinancePermission('FINANCE_SUMMARY_READ'),
  asyncHandler(PlatformFinanceController.getDefinitions)
);

router.get(
  '/overview',
  requireFinancePermission('FINANCE_SUMMARY_READ'),
  validate(overviewQuerySchema),
  asyncHandler(PlatformFinanceController.getOverview)
);

router.get(
  '/gaming-centers',
  requireFinancePermission('FINANCE_SUMMARY_READ'),
  validate(gamingCentersFinanceQuerySchema),
  asyncHandler(PlatformFinanceController.listGamingCenters)
);

router.get(
  '/gaming-centers/:id',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(gamingCenterFinanceDetailSchema),
  asyncHandler(PlatformFinanceController.getGamingCenterDetail)
);

router.get(
  '/customers',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(customersFinanceQuerySchema),
  asyncHandler(PlatformFinanceController.listCustomers)
);

router.get(
  '/customers/:id',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(customerFinanceDetailSchema),
  asyncHandler(PlatformFinanceController.getCustomerDetail)
);

router.get(
  '/commissions',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(commissionsReportQuerySchema),
  asyncHandler(PlatformFinanceController.listCommissions)
);

router.get(
  '/settlements',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(settlementsReportQuerySchema),
  asyncHandler(PlatformFinanceController.listSettlements)
);

router.post(
  '/settlements/batches',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(createSettlementBatchSchema),
  asyncHandler(PlatformFinanceController.createSettlementBatch)
);

router.post(
  '/settlements/batches/:id/finalize',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(finalizeSettlementBatchSchema),
  asyncHandler(PlatformFinanceController.finalizeSettlementBatch)
);

router.get(
  '/settlements/:id',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(settlementDetailSchema),
  asyncHandler(PlatformFinanceController.getSettlementDetail)
);

router.get(
  '/transactions',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(transactionsReportQuerySchema),
  asyncHandler(PlatformFinanceController.listTransactions)
);

router.get(
  '/refunds',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  validate(refundsReportQuerySchema),
  asyncHandler(PlatformFinanceController.listRefunds)
);

router.get(
  '/reports/monthly',
  requireFinancePermission('FINANCE_SUMMARY_READ'),
  validate(monthlyYearlyReportQuerySchema),
  asyncHandler(PlatformFinanceController.getMonthlyReport)
);

router.get(
  '/reports/yearly',
  requireFinancePermission('FINANCE_SUMMARY_READ'),
  validate(monthlyYearlyReportQuerySchema),
  asyncHandler(PlatformFinanceController.getYearlyReport)
);

// Registered before /exports/:id so "jobs" is never parsed as an :id parameter
router.get(
  '/exports/jobs',
  requireFinancePermission('FINANCE_EXPORT'),
  asyncHandler(PlatformFinanceController.listExportJobs)
);

router.get(
  '/exports',
  requireFinancePermission('FINANCE_EXPORT'),
  platformFinanceExportRateLimiter,
  PlatformFinanceController.getOrRunExport
);

router.post(
  '/exports',
  requireFinancePermission('FINANCE_EXPORT'),
  platformFinanceExportRateLimiter,
  validate(createExportSchema),
  asyncHandler(PlatformFinanceController.createExportJob)
);

router.get(
  '/exports/:id',
  requireFinancePermission('FINANCE_EXPORT'),
  validate(exportIdParamSchema),
  asyncHandler(PlatformFinanceController.getExportJob)
);

router.get(
  '/exports/:id/download',
  requireFinancePermission('FINANCE_EXPORT'),
  platformFinanceExportRateLimiter,
  validate(exportIdParamSchema),
  asyncHandler(PlatformFinanceController.downloadExportJob)
);

router.get(
  '/legal-entities/:ownerType/:ownerId',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  asyncHandler(PlatformFinanceController.getLegalTaxEntity)
);

router.put(
  '/legal-entities/:ownerType/:ownerId',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(upsertLegalTaxEntitySchema),
  asyncHandler(PlatformFinanceController.upsertLegalTaxEntity)
);

router.get(
  '/tax-rules',
  requireFinancePermission('FINANCE_SUMMARY_READ'),
  asyncHandler(PlatformFinanceController.listTaxRules)
);

router.post(
  '/tax-rules',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(upsertTaxRuleSchema),
  asyncHandler(PlatformFinanceController.upsertTaxRule)
);

router.post(
  '/invoices',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(issueInvoiceSchema),
  asyncHandler(PlatformFinanceController.issueInvoice)
);

router.post(
  '/invoices/:id/credit-notes',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(issueCreditNoteSchema),
  asyncHandler(PlatformFinanceController.issueCreditNote)
);

router.post(
  '/expenses',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(createPlatformExpenseSchema),
  asyncHandler(PlatformFinanceController.createPlatformExpense)
);

router.get(
  '/accounting/chart-of-accounts',
  requireFinancePermission('FINANCE_SUMMARY_READ'),
  asyncHandler(PlatformFinanceController.getChartOfAccounts)
);

router.get(
  '/accounting/trial-balance',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  asyncHandler(PlatformFinanceController.getTrialBalance)
);

router.post(
  '/accounting/journal-entries',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(createJournalEntrySchema),
  asyncHandler(PlatformFinanceController.createJournalEntry)
);

router.post(
  '/accounting/journal-entries/:id/reverse',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(reverseJournalEntrySchema),
  asyncHandler(PlatformFinanceController.reverseJournalEntry)
);

router.post(
  '/accounting/periods/:code/close',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(closeAccountingPeriodSchema),
  asyncHandler(PlatformFinanceController.closeAccountingPeriod)
);

router.post(
  '/accounting/gateway-settlements',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(recordGatewaySettlementSchema),
  asyncHandler(PlatformFinanceController.recordGatewaySettlement)
);

router.post(
  '/reconciliation/run',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(runReconciliationSchema),
  asyncHandler(PlatformFinanceController.runReconciliation)
);

router.get(
  '/reconciliation/runs',
  requireFinancePermission('FINANCE_DETAIL_READ'),
  asyncHandler(PlatformFinanceController.listReconciliationRuns)
);

router.post(
  '/reservations/:id/resolve-no-show',
  requireFinancePermission('FINANCE_MUTATE'),
  validate(resolveNoShowSchema),
  asyncHandler(PlatformFinanceController.resolveNoShow)
);

export const platformFinanceRouter = router;
export default platformFinanceRouter;
