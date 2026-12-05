/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect } from '@jest/globals';
import { GamingCenterWalletTransactionType, WalletTransactionType } from '@prisma/client';
import {
  buildMonthlyBuckets,
  resolveReportRange,
} from '../../../../src/modules/platform-finance/finance.dates';
import { convertCurrencyAmount } from '../../../../src/modules/platform-finance/finance.report.service';
import {
  reconcileCustomerWalletTransactions,
  reconcileGamingCenterWalletTransactions,
} from '../../../../src/modules/platform-finance/wallet-reconciliation.util';
import {
  escapeCsvCell,
  serializeRowsToCsv,
} from '../../../../src/modules/platform-finance/export/finance.export.service';
import { buildXlsxWorkbook } from '../../../../src/modules/platform-finance/export/xlsx.builder';
import {
  decryptSensitiveField,
  encryptSensitiveField,
  maskBankDetails,
  maskEconomicCode,
  maskIban,
  maskNationalId,
  maskPhone,
  validateIranianIban,
  validateIranianNationalId,
} from '../../../../src/modules/platform-finance/finance.security';

function computeValidIranianNationalId(firstNineDigits: string): string {
  const digits = firstNineDigits.split('').map(Number);
  const sum = digits.reduce((acc, d, idx) => acc + d * (10 - idx), 0);
  const rem = sum % 11;
  const check = rem < 2 ? rem : 11 - rem;
  return `${firstNineDigits}${check}`;
}

function computeValidIranianIban(bbanDigits24: string): string {
  // Move 'IR00' -> 182700 to end and find check = 98 - (num % 97)
  const numericStr = `${bbanDigits24}182700`;
  let mod = 0;
  for (let i = 0; i < numericStr.length; i += 1) {
    mod = (mod * 10 + Number(numericStr[i])) % 97;
  }
  const checkDigits = String(98 - mod).padStart(2, '0');
  return `IR${checkDigits}${bbanDigits24}`;
}

describe('Platform Finance Core Calculations, Security & Export Builders', () => {
  describe('Date range & Jalali/Gregorian bucket resolution', () => {
    it('resolves Gregorian YYYY-MM period in Asia/Tehran and builds contiguous monthly buckets', () => {
      const range = resolveReportRange({
        year: 2026,
        calendar: 'gregorian',
        timezone: 'Asia/Tehran',
      });
      const buckets = buildMonthlyBuckets(range);

      expect(buckets).toHaveLength(12);
      expect(buckets[0].from.getTime()).toBe(range.from.getTime());
      expect(buckets[11].to.getTime()).toBe(range.to.getTime());
      for (let i = 1; i < buckets.length; i += 1) {
        expect(buckets[i].from.getTime()).toBe(buckets[i - 1].to.getTime());
      }
    });

    it('resolves Jalali year=1405 into 12 contiguous Persian months without gaps', () => {
      const range = resolveReportRange({
        year: 1405,
        calendar: 'jalali',
        timezone: 'Asia/Tehran',
      });
      const buckets = buildMonthlyBuckets(range);

      expect(buckets).toHaveLength(12);
      expect(buckets[0].label).toBe('1405-01');
      expect(buckets[11].label).toBe('1405-12');
      expect(buckets[0].from.getTime()).toBe(range.from.getTime());
      expect(buckets[11].to.getTime()).toBe(range.to.getTime());
    });

    it('rejects invalid timezone or inverted date ranges', () => {
      expect(() => resolveReportRange({ timezone: 'Mars/Phobos' })).toThrow();
      expect(() =>
        resolveReportRange({ from: '2026-12-10', to: '2026-12-01' })
      ).toThrow();
    });
  });

  describe('Currency conversion IRR <-> IRT', () => {
    it('converts Rial to Toman cleanly while preserving base IRR when requested', () => {
      expect(convertCurrencyAmount(1500000, 'IRR')).toBe(1500000);
      expect(convertCurrencyAmount(1500000, 'IRT')).toBe(150000);
    });
  });

  describe('Wallet ledger reconciliation without hold/release double-counting', () => {
    it('reconciles customer deposits, hold, release, paid withdrawal, and refund accurately', () => {
      const txs = [
        { type: WalletTransactionType.DEPOSIT, amount: 500000, walletDelta: null, reservedDelta: null },
        { type: WalletTransactionType.WITHDRAWAL_HOLD, amount: -200000, walletDelta: null, reservedDelta: null },
        { type: WalletTransactionType.WITHDRAWAL_REFUND, amount: 200000, walletDelta: null, reservedDelta: null },
        { type: WalletTransactionType.WITHDRAWAL_HOLD, amount: -100000, walletDelta: 0, reservedDelta: 100000 },
        { type: WalletTransactionType.WITHDRAWAL_PAID, amount: -100000, walletDelta: -100000, reservedDelta: -100000 },
        { type: WalletTransactionType.REFUND, amount: 50000, walletDelta: 50000, reservedDelta: 0 },
      ];

      const res = reconcileCustomerWalletTransactions(txs, 450000, 0);
      expect(res.expectedWalletBalance).toBe(450000);
      expect(res.expectedReservedBalance).toBe(0);
      expect(res.isReconciled).toBe(true);
    });

    it('detects manual/out-of-band GamingCenter balance discrepancy cleanly', () => {
      const gcTxs = [
        {
          type: GamingCenterWalletTransactionType.RESERVATION_SETTLEMENT,
          amount: 900000,
          walletDelta: 900000,
          reservedDelta: 0,
        },
        {
          type: GamingCenterWalletTransactionType.SETTLEMENT_REVERSAL,
          amount: -200000,
          walletDelta: -200000,
          reservedDelta: 0,
        },
      ];

      // Expected wallet = 700,000; stored tampered to 850,000 -> +150,000 discrepancy
      const mismatch = reconcileGamingCenterWalletTransactions(gcTxs, 850000, 0);
      expect(mismatch.isReconciled).toBe(false);
      expect(mismatch.expectedWalletBalance).toBe(700000);
      expect(mismatch.walletBalanceDiscrepancy).toBe(150000);
    });
  });

  describe('CSV & XLSX Export Security and Format Integrity', () => {
    it('neutralizes spreadsheet formula injection on string cells while keeping negative numbers numeric', () => {
      expect(escapeCsvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
      expect(escapeCsvCell('+cmd|calc')).toBe("'+cmd|calc");
      expect(escapeCsvCell('-1+1')).toBe("'-1+1");
      expect(escapeCsvCell('@SUM(1,2)')).toBe(`"'@SUM(1,2)"`);
      expect(escapeCsvCell('\t=1+1')).toBe("'\t=1+1");
      expect(escapeCsvCell('\r=1+1')).toContain("'\r=1+1");
      // Numeric values stay clean unquoted numbers
      expect(escapeCsvCell(-50000)).toBe('-50000');

      const csvBuf = serializeRowsToCsv(
        ['label', 'amount'],
        [['=HYPERLINK("http://evil")', -50000]]
      );
      const csvText = csvBuf.toString('utf8');
      expect(csvText).toContain(`"'=HYPERLINK(""http://evil"")"`);
      expect(csvText).toContain(',-50000');
    });

    it('builds valid OOXML Store-ZIP .xlsx workbook with Metadata and Data sheets', () => {
      const xlsx = buildXlsxWorkbook([
        { name: 'Metadata', headers: ['key', 'value'], rows: [['currency', 'IRR']] },
        {
          name: 'ReportData',
          headers: ['name', 'formulaTest', 'amount'],
          rows: [['Alpha Center', '=1+1', 1200000]],
        },
      ]);

      // ZIP local file header magic bytes PK\x03\x04
      expect(xlsx.subarray(0, 4).toString('binary')).toBe('PK\x03\x04');
      const rawText = xlsx.toString('utf8');
      expect(rawText).toContain('[Content_Types].xml');
      expect(rawText).toContain('xl/workbook.xml');
      expect(rawText).toContain('xl/worksheets/sheet1.xml');
      expect(rawText).toContain('xl/worksheets/sheet2.xml');
      expect(rawText).toContain('&apos;=1+1');
      expect(rawText).toContain('<v>1200000</v>');
    });
  });

  describe('Iranian Validators, AES-256-GCM Encryption & PII Masking', () => {
    it('validates Iranian IBAN (ISO 7064 Mod 97-10) and National ID (Mod 11)', () => {
      const validIban = computeValidIranianIban('017000000012345678901234'.slice(0, 22));
      expect(validateIranianIban(validIban)).toBe(true);
      expect(validateIranianIban('IR000000000000000000000000')).toBe(false);
      expect(validateIranianIban('DE89370400440532013000')).toBe(false);

      const validNatId = computeValidIranianNationalId('001234567');
      expect(validateIranianNationalId(validNatId)).toBe(true);
      expect(validateIranianNationalId('1111111111')).toBe(false); // repeated digit check
    });

    it('encrypts & decrypts sensitive fields with AAD binding and masks PII accurately', () => {
      const secretIban = 'IR120170000000123456789012';
      const encrypted = encryptSensitiveField(secretIban, 'GAMING_CENTER:gc-1');

      expect(encrypted).not.toContain(secretIban);
      expect(decryptSensitiveField(encrypted, 'GAMING_CENTER:gc-1')).toBe(secretIban);
      expect(() => decryptSensitiveField(encrypted, 'GAMING_CENTER:gc-2')).toThrow();

      expect(maskNationalId('0012345678')).toBe('00******78');
      expect(maskEconomicCode('411122223333')).toBe('411*******33');
      expect(maskIban('IR120170000000123456789012')).toBe('IR12******************9012');
      expect(maskPhone('09123456789')).toBe('0912***789');

      const maskedBank = maskBankDetails({
        sheba: 'IR120170000000123456789012',
        cardNumber: '6037991122334455',
        ownerName: 'Ali Rezaei',
      });
      expect(maskedBank?.shebaMasked).toBe('IR12******************9012');
      expect(maskedBank?.cardNumberMasked).toBe('603799******4455');
    });
  });
});
