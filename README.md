# Recon Workbench — reconciliation engine MVP

This repository contains the JavaScript reconciliation domain engine and its automated tests. It is **not a complete deployable POS application**: the supplied archive has no browser UI, API server, database, authentication, deployment configuration, or production import/export workflow.

## Requirements

- Node.js 20 or newer
- npm (no third-party runtime dependencies)

## Run

```bash
npm test
```

Generate a deterministic sample batch from Node:

```js
import { generateBatch } from './js/generator.js';
import { reconcile } from './js/matcher.js';

const batch = generateBatch({ seed: 20261212, orderCount: 40 });
const result = reconcile(batch.orders, batch.statements);

console.log(result.proof);
```

## Money and timestamp conventions

- All internal monetary values are integer **cents**, never floating-point KES.
- Text amounts passed to `parseKesToCents` are KES strings, for example `"1,250.50"` becomes `125050`.
- Numeric amounts passed to `parseKesToCents` are already cents.
- Safaricom compact timestamps are interpreted as Africa/Nairobi (UTC+03:00). ISO timestamps with an explicit timezone retain that instant.
- Phone numbers are masked before being returned by the ingestion normalizer.
- Spreadsheet formula-leading values are escaped by `sanitizeCell`.

## Reconciliation rules

- A receipt number represents one immutable callback payload. Identical callbacks are ignored; conflicting payloads are quarantined and block a clean reconciliation result.
- A single order may be settled by multiple individually valid receipts.
- Transaction limits are checked per receipt, not against the aggregate order total.
- Buy Goods fee expectations are calculated separately from gross payment matching.
- Reversals must uniquely reference an existing credit, match its gross amount, and occur after the original credit. An invalid reversal does not cancel the original credit.
- Unreferenced TILL credits are queued for human review and remain unallocated until an explicit `LINK_ORDER` resolution is recorded.
- `proof.balanced` is true only when the accounting delta is zero and no blocking invalid rows remain.
- `proof.reconciled` additionally requires that no valid receipts remain unallocated or awaiting human review.

## Tariff and limit basis

The code currently uses a Buy Goods merchant fee of 0.55%, free collections up to KES 500, and a KES 200 cap. The KES 500 free band was announced under Safaricom's PATA MORE campaign in August 2026; Kenya News Agency reported the increase from KES 200 to KES 500. Safaricom's published Buy Goods guide confirms the 0.55% rate and KES 200 cap, although the version indexed during this review still shows the older KES 200 free band. See [Kenya News Agency's PATA MORE announcement](https://www.kenyanews.go.ke/%E2%80%8E%E2%80%8Esafaricom-launches-pata-more-campaign/) and [Safaricom's Buy Goods guide](https://www.safaricom.co.ke/images/Downloads/Buy-goods-guides.pdf).

The per-transaction ceiling is KES 250,000, consistent with [Safaricom's published M-PESA limit announcement](https://www.safaricom.co.ke/media-center-landing/press-releases/safaricom-gets-approval-to-increase-m-pesa-transaction-limits-to-ksh-250-000). The KES 500,000 daily and wallet constants are reference limits only; this engine does not enforce aggregate daily throughput or account-balance limits.

These values are a starting configuration, not a substitute for confirming the exact tariff, merchant product, account configuration, and statement treatment that apply to the business being reconciled. Recheck provider terms before live use and version every tariff change.

## Resolution storage warning

`createStore` accepts a Web Storage-compatible object (`getItem` / `setItem`). This is useful for a local prototype and tests, but browser storage is not a production audit database. It can be cleared, modified by the client, unavailable in private mode, or lost with the browser profile. The code intentionally does not expose a destructive "clear history" operation.

## Required before a real production launch

1. Build a backend API and durable database for batches, source rows, users, permissions, and append-only resolution events.
2. Add authentication, role-based authorization, session security, CSRF protection where applicable, rate limiting, and server-side validation. Never trust a browser-computed reconciliation or adjustment.
3. Persist raw source files and their hashes, ingestion metadata, parser version, tariff version, reconciliation run ID, and immutable audit events.
4. Add maker-checker approval for manual allocations and financial adjustments; prevent a user from approving their own sensitive action.
5. Add CSV/XLSX import with file size/type limits, encoding handling, duplicate-file detection, safe exports, and reconciliation run rollback/replay controls.
6. Add operational monitoring, structured logs with sensitive data redacted, backups, restore tests, retention rules, and incident procedures.
7. Run integration tests against representative redacted provider statements and business-specific edge cases; obtain finance/compliance sign-off.
8. Deploy behind HTTPS with secrets managed outside source control and a documented release/rollback process.

## Important accounting boundary

This engine reconciles the supplied gross transaction records. It does not connect to Safaricom, initiate payments, verify callbacks cryptographically, calculate taxes, settle bank deposits, or replace a formal accounting ledger. Those capabilities require separate, authenticated integrations and business rules.
