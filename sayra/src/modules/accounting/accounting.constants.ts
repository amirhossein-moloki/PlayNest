import { AccountNormalBalance, ChartAccountType } from '@prisma/client';

export const ACCOUNT_CODES = {
  BANK: '1010',
  GATEWAY_CLEARING: '1020',
  GAMING_CENTER_RECEIVABLE: '1210',
  CUSTOMER_RECEIVABLE: '1220',
  CUSTOMER_WALLET_LIABILITY: '2010',
  UNEARNED_BOOKING_LIABILITY: '2020',
  GAMING_CENTER_PAYABLE: '2030',
  REFUND_PAYABLE: '2040',
  TAX_PAYABLE: '2110',
  COMMISSION_REVENUE: '4010',
  PLATFORM_SUBSIDY_EXPENSE: '5010',
  GATEWAY_FEE_EXPENSE: '5020',
  PLATFORM_EXPENSE: '5030',
} as const;

export type AccountCode = (typeof ACCOUNT_CODES)[keyof typeof ACCOUNT_CODES];

export interface ChartAccountSeed {
  code: AccountCode;
  name: string;
  persianName: string;
  type: ChartAccountType;
  normalBalance: AccountNormalBalance;
  description: string;
}

export const SYSTEM_CHART_OF_ACCOUNTS: ReadonlyArray<ChartAccountSeed> = [
  {
    code: ACCOUNT_CODES.BANK,
    name: 'Platform Bank Accounts',
    persianName: 'حساب‌های بانکی پلتفرم',
    type: ChartAccountType.ASSET,
    normalBalance: AccountNormalBalance.DEBIT,
    description: 'Settled cash in PlayNest bank accounts.',
  },
  {
    code: ACCOUNT_CODES.GATEWAY_CLEARING,
    name: 'Payment Gateway Clearing',
    persianName: 'حساب تسویه درگاه‌های پرداخت',
    type: ChartAccountType.ASSET,
    normalBalance: AccountNormalBalance.DEBIT,
    description: 'Verified online gateway collections awaiting or cleared via PSP settlement.',
  },
  {
    code: ACCOUNT_CODES.GAMING_CENTER_RECEIVABLE,
    name: 'Gaming Center Receivables',
    persianName: 'حساب دریافتنی از گیم‌نت‌ها',
    type: ChartAccountType.ASSET,
    normalBalance: AccountNormalBalance.DEBIT,
    description: 'Amounts owed by gaming centers to PlayNest (e.g., post-withdrawal refund shortfalls).',
  },
  {
    code: ACCOUNT_CODES.CUSTOMER_RECEIVABLE,
    name: 'Customer Receivables',
    persianName: 'حساب دریافتنی از مشتریان',
    type: ChartAccountType.ASSET,
    normalBalance: AccountNormalBalance.DEBIT,
    description: 'Amounts owed by customers (e.g., chargeback or adjustment receivables).',
  },
  {
    code: ACCOUNT_CODES.CUSTOMER_WALLET_LIABILITY,
    name: 'Customer Wallet Liability',
    persianName: 'بدهی کیف پول مشتریان',
    type: ChartAccountType.LIABILITY,
    normalBalance: AccountNormalBalance.CREDIT,
    description: 'Custodial customer wallet balances held on PlayNest.',
  },
  {
    code: ACCOUNT_CODES.UNEARNED_BOOKING_LIABILITY,
    name: 'Unearned Booking Clearing Liability',
    persianName: 'پیش‌دریافت رزروهای تکمیل‌نشده',
    type: ChartAccountType.LIABILITY,
    normalBalance: AccountNormalBalance.CREDIT,
    description: 'Customer payments collected for reservations not yet completed or refunded.',
  },
  {
    code: ACCOUNT_CODES.GAMING_CENTER_PAYABLE,
    name: 'Gaming Center Payable',
    persianName: 'بدهی قابل پرداخت به گیم‌نت‌ها',
    type: ChartAccountType.LIABILITY,
    normalBalance: AccountNormalBalance.CREDIT,
    description: 'Net service revenue owed to gaming centers after PlayNest commission deduction.',
  },
  {
    code: ACCOUNT_CODES.REFUND_PAYABLE,
    name: 'Pending Bank Refunds Payable',
    persianName: 'بدهی بازپرداخت‌های در انتظار واریز',
    type: ChartAccountType.LIABILITY,
    normalBalance: AccountNormalBalance.CREDIT,
    description: 'Approved external refunds awaiting disbursement.',
  },
  {
    code: ACCOUNT_CODES.TAX_PAYABLE,
    name: 'Taxes & VAT Payable',
    persianName: 'مالیات و ارزش افزوده پرداختنی',
    type: ChartAccountType.LIABILITY,
    normalBalance: AccountNormalBalance.CREDIT,
    description: 'Confirmed VAT/tax liabilities payable to tax authorities.',
  },
  {
    code: ACCOUNT_CODES.COMMISSION_REVENUE,
    name: 'Platform Commission Revenue',
    persianName: 'درآمد کمیسیون پلتفرم',
    type: ChartAccountType.REVENUE,
    normalBalance: AccountNormalBalance.CREDIT,
    description: 'Earned intermediary commission revenue recognized on reservation completion.',
  },
  {
    code: ACCOUNT_CODES.PLATFORM_SUBSIDY_EXPENSE,
    name: 'Platform Campaign Subsidy Expense',
    persianName: 'هزینه یارانه تخفیف کمپین‌های پلتفرم',
    type: ChartAccountType.EXPENSE,
    normalBalance: AccountNormalBalance.DEBIT,
    description: 'Platform-funded promotional discount subsidies credited to gaming centers.',
  },
  {
    code: ACCOUNT_CODES.GATEWAY_FEE_EXPENSE,
    name: 'Gateway & Banking Fee Expense',
    persianName: 'هزینه کارمزد درگاه و انتقال بانکی',
    type: ChartAccountType.EXPENSE,
    normalBalance: AccountNormalBalance.DEBIT,
    description: 'PSP transaction fees and bank transfer fees incurred by PlayNest.',
  },
  {
    code: ACCOUNT_CODES.PLATFORM_EXPENSE,
    name: 'Platform Operating Expenses',
    persianName: 'هزینه‌های عملیاتی شرکت PlayNest',
    type: ChartAccountType.EXPENSE,
    normalBalance: AccountNormalBalance.DEBIT,
    description: 'Direct PlayNest company operating expenses (SMS, servers, payroll, marketing, legal).',
  },
];
