# Tax, Legal Identity & E-Invoicing Readiness

Implementation: `sayra/src/modules/platform-finance/finance.tax-invoice.service.ts`

## 1. Strict Anti-Fabrication Policy

This codebase **never** hardcodes unverified tax/VAT percentages or dummy corporate tax identifiers.
- When `LegalTaxEntity` is incomplete (`taxRegistrationStatus` or `vatStatus` is `UNKNOWN` / `PENDING_VERIFICATION`), OR when no active `TaxRule` with `isConfirmedByOwner = true` matches the effective timestamp:
  - `taxDeterminationStatus` is stored as `UNKNOWN_PENDING_TAX_PROFILE`.
  - `taxRateBps` and `taxAmount` remain `null` (not `0` unless explicitly `isExempt = true` in a confirmed rule!).
  - Financial reports never claim a confirmed tax filing figure from unconfirmed transactions.

---

## 2. Legal & Tax Entity Registry (`LegalTaxEntity`)

Supported owner scopes (`ownerType`):
- `PLATFORM` (PlayNest company legal identity)
- `GAMING_CENTER` (principal seller identity for each gaming center)
- `CUSTOMER` (individual / corporate buyer identity)

### Validation & Encryption (`finance.security.ts`)
- **Iranian IBAN (`Sheba`)**: Validated via `validateIranianIban` (ISO 7064 Mod 97-10 on `IR` + 24 digits).
- **National ID / Code**: `validateIranianNationalId` checks 10-digit personal national ID mod-11 check digit, and 11-digit legal national ID format.
- **Postal Code**: 10-digit regex `^\d{10}$`.
- **Field-Level Encryption**: National ID, Economic Code, Tax File Number, and Verified Bank IBAN are encrypted with `AES-256-GCM` (`aadScope = "${ownerType}:${ownerId}"`), alongside SHA-256 lookup hashes and masked display strings (`nationalIdMasked`, `economicCodeMasked`, `verifiedBankIbanMasked`).
- **Access Control**: Unmasked decryption requires `FINANCE_TAX_PII_UNMASKED` (`SUPER_ADMIN` only) and writes `FINANCE_UNMASKED_TAX_PII_ACCESSED` to `AuditLog`.

---

## 3. Versioned Tax Rules (`TaxRule`)

- `POST /api/v1/platform-admin/finance/tax-rules` automatically creates a monotonically increasing `version` per `code`.
- Required fields: `code`, `name`, `appliesTo` (`SERVICE | COMMISSION | ADVERTISEMENT | ALL`), `effectiveFrom`, optional `effectiveTo`, `rateBps` (basis points, e.g., `1000` = 10%), `isExempt`, and **`isConfirmedByOwner`** (`boolean`, default `false`).
- `determineTax(...)` only applies rules where `isActive = true` AND `isConfirmedByOwner = true` AND `effectiveFrom <= issuedAt` AND (`effectiveTo IS NULL` OR `effectiveTo > issuedAt`).

---

## 4. Two-Tier Marketplace Invoicing (`Invoice` & `CreditNote`)

1. **`CUSTOMER_SERVICE` Invoice (B2C / Service Sale)**:
   - **Seller (`sellerEntity`)**: The `GamingCenter`'s `LegalTaxEntity` (`issuedOnBehalfOfGamingCenterId` set to the center ID).
   - **Facilitator (`facilitatorEntity`)**: PlayNest's `PLATFORM` `LegalTaxEntity` (facilitating invoicing on the center's behalf).
   - **Buyer**: Customer profile (`buyerEntityId` if onboarded, plus `buyerSnapshotJson`).
   - **Amount**: Reservation `originalAmount`, `discountAmount`, `customerPayableAmount`.

2. **`COMMISSION_B2B` Invoice (Platform Fee)**:
   - **Seller (`sellerEntity`)**: PlayNest (`PLATFORM` `LegalTaxEntity`).
   - **Buyer (`buyerEntity`)**: The `GamingCenter`'s `LegalTaxEntity`.
   - **Amount**: `Earning.commissionAmount` (for `ACCRUED` or `CHARGED` earnings).

3. **`CreditNote` (Returns / Cancellations / Adjustments)**:
   - Issued immutably against an existing non-void/non-canceled `Invoice` via `POST /invoices/:id/credit-notes` (optionally linked to `Refund.id`), never mutating historical invoice totals silently.

4. **Sequential Numbering & Iranian Moadian Outbox (`InvoiceSequence`, `EInvoiceOutbox`)**:
   - Atomic transaction increments `InvoiceSequence.lastSequence` per `(legalTaxEntityId, issuerScope, invoiceType, fiscalYear)`.
   - Every issued `Invoice` / `CreditNote` enqueues an `EInvoiceOutbox` row (`PENDING`) ready for future Moadian TSP/tax agency adapter integration (`taxAgencyUniqueId`, `taxAgencyReferenceId`).
