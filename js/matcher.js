import { expectedBuyGoodsFeeCents, validateTxnLimit } from './tariffs.js';

const DEFAULT_TILL_WINDOW_MS = 15 * 60 * 1000;

function normalizeRef(value) {
  return String(value ?? '').trim().toUpperCase();
}

function parseTimestampMs(value) {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new RangeError(`Invalid timestamp: ${value}`);
  }
  return ms;
}

function sameCallbackSignature(a, b) {
  return (
    a.grossCents === b.grossCents &&
    a.channel === b.channel &&
    a.accountRef === b.accountRef &&
    a.timestampMs === b.timestampMs &&
    Boolean(a.reversalOf) === Boolean(b.reversalOf)
  );
}

export function reconcile(rawOrders, rawStatements, options = {}) {
  const tillWindowMs = options.tillWindowMs ?? DEFAULT_TILL_WINDOW_MS;

  const orders = rawOrders.map((o) => ({
    ...o,
    orderRef: normalizeRef(o.orderRef),
    status: 'UNPAID_ORDER',
    receiptNos: [],
    paidCents: 0,
  }));

  const normalizedRows = rawStatements.map((row, index) => ({
    ...row,
    _index: index,
    receiptNo: normalizeRef(row.receiptNo),
    accountRef: normalizeRef(row.accountRef),
    reversalOf: row.reversalOf ? normalizeRef(row.reversalOf) : null,
    timestampMs: parseTimestampMs(row.timestamp),
  }));

  // 1. Deduplicate callbacks by receiptNo
  const seenByReceipt = new Map();
  const activeRows = [];
  const duplicates = [];

  for (const row of normalizedRows) {
    const existing = seenByReceipt.get(row.receiptNo);
    if (!existing) {
      seenByReceipt.set(row.receiptNo, row);
      activeRows.push(row);
      continue;
    }

    if (sameCallbackSignature(existing, row)) {
      duplicates.push({ ...row, status: 'DUPLICATE_IGNORED' });
    } else {
      existing.conflict = true;
      duplicates.push({ ...row, status: 'DUPLICATE_CONFLICT' });
    }
  }

  // 2. Validate limits & separate reversals from credits
  const invalidRows = [];
  const reversals = [];
  const credits = [];

  for (const row of activeRows) {
    if (row.conflict) {
      invalidRows.push({ ...row, status: 'DUPLICATE_CONFLICT' });
      continue;
    }

    const limitCheck = validateTxnLimit(row.grossCents);
    if (!limitCheck.ok) {
      invalidRows.push({ ...row, status: limitCheck.code });
      continue;
    }

    if (row.reversalOf) {
      reversals.push(row);
    } else {
      credits.push({
        ...row,
        status: 'UNALLOCATED',
        feeDriftCents:
          row.channel === 'TILL' && Number.isSafeInteger(row.feeCents)
            ? row.feeCents - expectedBuyGoodsFeeCents(row.grossCents)
            : 0,
      });
    }
  }

  // 3. Link reversals to original credits
  const reversedReceipts = new Set();
  for (const rev of reversals) {
    reversedReceipts.add(rev.reversalOf);
  }

  let reversedCents = 0;
  for (const credit of credits) {
    if (reversedReceipts.has(credit.receiptNo)) {
      credit.status = 'REVERSED';
      reversedCents += credit.grossCents;
    }
  }

  // 4. Match referenced credits (1-to-1, split N-to-1, short, over)
  const creditsByRef = new Map();
  for (const credit of credits) {
    if (credit.status !== 'UNALLOCATED' || !credit.accountRef) continue;
    const list = creditsByRef.get(credit.accountRef) ?? [];
    list.push(credit);
    creditsByRef.set(credit.accountRef, list);
  }

  let matchedOrderCents = 0;
  let shortPaidCents = 0;
  let overpaidCents = 0;

  for (const order of orders) {
    const linked = creditsByRef.get(order.orderRef);
    if (!linked || linked.length === 0) continue;

    const paidCents = linked.reduce((sum, r) => sum + r.grossCents, 0);
    order.paidCents = paidCents;
    order.receiptNos = linked.map((r) => r.receiptNo);

    if (paidCents === order.totalCents) {
      order.status = linked.length === 1 ? 'MATCHED' : 'MATCHED_SPLIT';
      matchedOrderCents += paidCents;
    } else if (paidCents < order.totalCents) {
      order.status = 'SHORT_PAID';
      shortPaidCents += paidCents;
    } else {
      order.status = 'OVER_PAID';
      overpaidCents += paidCents;
    }

    for (const r of linked) {
      r.status = order.status;
    }
  }

  // 5. Queue unreferenced TILL receipts for review
  const reviewQueue = [];
  for (const credit of credits) {
    if (credit.status !== 'UNALLOCATED') continue;
    if (credit.channel !== 'TILL' || credit.accountRef) continue;

    const candidates = orders
      .filter(
        (o) =>
          o.status === 'UNPAID_ORDER' &&
          o.totalCents === credit.grossCents &&
          Math.abs(parseTimestampMs(o.timestamp) - credit.timestampMs) <= tillWindowMs
      )
      .map((o) => o.orderRef);

    if (candidates.length > 0) {
      credit.status = 'NEEDS_REVIEW';
      reviewQueue.push({ receiptNo: credit.receiptNo, candidates });
    }
  }

  // 6. Leftover valid credits become orphans
  let orphanCents = 0;
  for (const credit of credits) {
    if (credit.status === 'UNALLOCATED' || credit.status === 'NEEDS_REVIEW') {
      if (credit.status === 'UNALLOCATED') {
        credit.status = 'ORPHAN_RECEIPT';
      }
      orphanCents += credit.grossCents;
    }
  }

  const grossStatementCents = credits.reduce((sum, r) => sum + r.grossCents, 0);
  const resolvedAdjustmentCents = options.resolvedAdjustmentCents ?? 0;
  const accountedCents =
    matchedOrderCents +
    shortPaidCents +
    overpaidCents +
    orphanCents +
    resolvedAdjustmentCents;
  const deltaCents = grossStatementCents - reversedCents - accountedCents;

  return {
    orders,
    credits,
    reversals,
    duplicates,
    invalidRows,
    reviewQueue,
    proof: {
      grossStatementCents,
      reversedCents,
      matchedOrderCents,
      shortPaidCents,
      overpaidCents,
      orphanCents,
      resolvedAdjustmentCents,
      deltaCents,
      reconciled: deltaCents === 0,
    },
  };
}
