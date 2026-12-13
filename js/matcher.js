import { expectedBuyGoodsFeeCents, validateTxnLimit } from './tariffs.js';
import { extractReceiptId } from './receipt.js';

const DEFAULT_TILL_WINDOW_MS = 15 * 60 * 1000;

function normalizeRef(value) {
  return String(value ?? '').trim().toUpperCase();
}

function addSafe(total, amount, label) {
  const next = total + amount;
  if (!Number.isSafeInteger(next)) throw new RangeError(`${label} exceeds safe integer range`);
  return next;
}

function timestampMs(value, label = 'timestamp') {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`Invalid ${label}: ${value}`);
  return ms;
}

function sameCallbackSignature(a, b) {
  return a.grossCents === b.grossCents &&
    a.channel === b.channel &&
    a.accountRef === b.accountRef &&
    a.timestampMs === b.timestampMs &&
    a.reversalOf === b.reversalOf;
}

function invalidRow(row, status) {
  return { ...row, status };
}

export function reconcile(rawOrders = [], rawStatements = [], options = {}) {
  if (!Array.isArray(rawOrders) || !Array.isArray(rawStatements)) {
    throw new TypeError('reconcile expects orders and statement rows to be arrays');
  }
  const tillWindowMs = options.tillWindowMs ?? DEFAULT_TILL_WINDOW_MS;
  if (!Number.isSafeInteger(tillWindowMs) || tillWindowMs < 0) {
    throw new RangeError('tillWindowMs must be a non-negative integer');
  }

  const orderRefs = new Set();
  const orders = rawOrders.map((order, index) => {
    if (!order || typeof order !== 'object') throw new TypeError(`Invalid order at index ${index}`);
    const orderRef = normalizeRef(order.orderRef);
    if (!orderRef) throw new RangeError(`Order ${index} is missing orderRef`);
    if (orderRefs.has(orderRef)) throw new RangeError(`Duplicate orderRef: ${orderRef}`);
    orderRefs.add(orderRef);
    if (!Number.isSafeInteger(order.totalCents) || order.totalCents <= 0) {
      throw new RangeError(`Order ${orderRef} totalCents must be a positive integer`);
    }
    return {
      ...order,
      orderRef,
      timestampMs: timestampMs(order.timestamp, `order timestamp for ${orderRef}`),
      status: 'UNPAID_ORDER',
      receiptNos: [],
      paidCents: 0,
    };
  });

  const invalidRows = [];
  const normalizedRows = [];
  rawStatements.forEach((row, index) => {
    try {
      if (!row || typeof row !== 'object') throw new TypeError('row must be an object');
      const receipt = extractReceiptId(row.receiptNo);
      if (!receipt.ok) throw new RangeError('invalid receiptNo');
      const receiptNo = receipt.receiptNo;
      const channel = normalizeRef(row.channel);
      if (!['PAYBILL', 'TILL'].includes(channel)) throw new RangeError('invalid channel');
      if (!Number.isSafeInteger(row.grossCents) || row.grossCents < 0) {
        throw new RangeError('grossCents must be non-negative integer cents');
      }
      if (row.feeCents !== undefined &&
          (!Number.isSafeInteger(row.feeCents) || row.feeCents < 0)) {
        throw new RangeError('feeCents must be non-negative integer cents');
      }
      const ms = timestampMs(row.timestamp);
      const reversal = row.reversalOf ? extractReceiptId(row.reversalOf) : null;
      if (row.reversalOf && !reversal.ok) throw new RangeError('invalid reversalOf receipt');
      normalizedRows.push({
        ...row,
        _index: index,
        receiptNo,
        channel,
        accountRef: normalizeRef(row.accountRef),
        reversalOf: reversal?.receiptNo ?? null,
        timestampMs: ms,
      });
    } catch (error) {
      invalidRows.push({ ...row, status: 'INVALID_ROW', error: error.message, _index: index });
    }
  });

  // A receipt number must identify one immutable transaction payload.
  const seen = new Map();
  const duplicates = [];
  for (const row of normalizedRows) {
    const prior = seen.get(row.receiptNo);
    if (!prior) {
      seen.set(row.receiptNo, row);
    } else if (sameCallbackSignature(prior, row)) {
      duplicates.push({ ...row, status: 'DUPLICATE_IGNORED' });
    } else {
      prior.conflict = true;
      duplicates.push({ ...row, status: 'DUPLICATE_CONFLICT' });
    }
  }

  const credits = [];
  const reversals = [];
  for (const row of seen.values()) {
    if (row.conflict) {
      invalidRows.push(invalidRow(row, 'DUPLICATE_CONFLICT'));
      continue;
    }
    const limit = validateTxnLimit(row.grossCents);
    if (!limit.ok) {
      invalidRows.push(invalidRow(row, limit.code));
      continue;
    }
    if (row.reversalOf) {
      reversals.push({ ...row, status: 'REVERSAL_PENDING' });
    } else {
      credits.push({
        ...row,
        status: 'UNALLOCATED',
        feeDriftCents: row.channel === 'TILL' && Number.isSafeInteger(row.feeCents)
          ? row.feeCents - expectedBuyGoodsFeeCents(row.grossCents)
          : 0,
      });
    }
  }

  // Reversal events are valid only when they uniquely reference an existing credit
  // and reverse its full gross amount. Invalid reversals never erase a credit.
  const creditsByReceipt = new Map(credits.map((credit) => [credit.receiptNo, credit]));
  const reversalCounts = new Map();
  for (const reversal of reversals) {
    reversalCounts.set(reversal.reversalOf, (reversalCounts.get(reversal.reversalOf) ?? 0) + 1);
  }
  let reversedCents = 0;
  const reversedReceipts = new Set();
  for (const reversal of reversals) {
    const original = creditsByReceipt.get(reversal.reversalOf);
    const count = reversalCounts.get(reversal.reversalOf);
    if (!original || count !== 1 || original.grossCents !== reversal.grossCents ||
        reversal.timestampMs < original.timestampMs) {
      reversal.status = !original ? 'ORPHAN_REVERSAL' :
        count !== 1 ? 'DUPLICATE_REVERSAL' :
          reversal.timestampMs < original.timestampMs ? 'REVERSAL_BEFORE_ORIGINAL' : 'REVERSAL_MISMATCH';
      invalidRows.push(invalidRow(reversal, reversal.status));
      continue;
    }
    original.status = 'REVERSED';
    reversal.status = 'REVERSAL_APPLIED';
    reversedReceipts.add(original.receiptNo);
    reversedCents = addSafe(reversedCents, original.grossCents, 'Reversal total');
  }

  const manualAllocations = options.manualAllocations ?? {};
  if (!manualAllocations || typeof manualAllocations !== 'object' || Array.isArray(manualAllocations)) {
    throw new TypeError('manualAllocations must be an object keyed by receipt number');
  }
  const orderRefSet = new Set(orders.map((order) => order.orderRef));
  const creditsByRef = new Map();
  for (const credit of credits) {
    if (credit.status !== 'UNALLOCATED') continue;
    const manualRef = normalizeRef(manualAllocations[credit.receiptNo]);
    if (!credit.accountRef && manualRef) {
      if (credit.channel !== 'TILL' || !orderRefSet.has(manualRef)) {
        credit.status = 'INVALID_MANUAL_ALLOCATION';
        invalidRows.push(invalidRow(credit, 'INVALID_MANUAL_ALLOCATION'));
        continue;
      }
      credit.accountRef = manualRef;
      credit.manuallyLinked = true;
    }
    if (!credit.accountRef) continue;
    if (!orderRefSet.has(credit.accountRef)) continue;
    const list = creditsByRef.get(credit.accountRef) ?? [];
    list.push(credit);
    creditsByRef.set(credit.accountRef, list);
  }

  let matchedOrderCents = 0;
  let shortPaidCents = 0;
  let overpaidCents = 0;
  for (const order of orders) {
    const linked = creditsByRef.get(order.orderRef);
    if (!linked?.length) continue;
    const paidCents = linked.reduce((sum, row) => sum + row.grossCents, 0);
    if (!Number.isSafeInteger(paidCents)) throw new RangeError('Aggregate payment exceeds safe integer range');
    order.paidCents = paidCents;
    order.receiptNos = linked.map((row) => row.receiptNo);
    if (paidCents === order.totalCents) {
      order.status = linked.length === 1 ? 'MATCHED' : 'MATCHED_SPLIT';
      matchedOrderCents = addSafe(matchedOrderCents, paidCents, 'Matched total');
    } else if (paidCents < order.totalCents) {
      order.status = 'SHORT_PAID';
      shortPaidCents = addSafe(shortPaidCents, paidCents, 'Short-paid total');
    } else {
      order.status = 'OVER_PAID';
      overpaidCents = addSafe(overpaidCents, paidCents, 'Overpaid total');
    }
    for (const credit of linked) credit.status = order.status;
  }

  const reviewQueue = [];
  for (const credit of credits) {
    if (credit.status !== 'UNALLOCATED' || credit.channel !== 'TILL' || credit.accountRef) continue;
    const candidates = orders
      .filter((order) => order.status === 'UNPAID_ORDER' &&
        order.totalCents === credit.grossCents &&
        Math.abs(order.timestampMs - credit.timestampMs) <= tillWindowMs)
      .map((order) => order.orderRef);
    if (candidates.length) {
      credit.status = 'NEEDS_REVIEW';
      reviewQueue.push({ receiptNo: credit.receiptNo, candidates });
    }
  }

  let orphanCents = 0;
  for (const credit of credits) {
    if (credit.status === 'UNALLOCATED') credit.status = 'ORPHAN_RECEIPT';
    if (credit.status === 'ORPHAN_RECEIPT' || credit.status === 'NEEDS_REVIEW') {
      orphanCents = addSafe(orphanCents, credit.grossCents, 'Unallocated total');
    }
  }

  const grossStatementCents = credits.reduce((sum, row) => {
    const total = sum + row.grossCents;
    if (!Number.isSafeInteger(total)) throw new RangeError('Statement total exceeds safe integer range');
    return total;
  }, 0);
  const resolvedAdjustmentCents = options.resolvedAdjustmentCents ?? 0;
  if (!Number.isSafeInteger(resolvedAdjustmentCents)) {
    throw new RangeError('resolvedAdjustmentCents must be an integer');
  }
  const accountedCents = [
    matchedOrderCents, shortPaidCents, overpaidCents, orphanCents, resolvedAdjustmentCents,
  ].reduce((sum, amount) => addSafe(sum, amount, 'Accounted total'), 0);
  const deltaCents = grossStatementCents - reversedCents - accountedCents;
  if (!Number.isSafeInteger(deltaCents)) throw new RangeError('Reconciliation delta exceeds safe integer range');
  const hasBlockingExceptions = invalidRows.length > 0;
  return {
    orders: orders.map(({ timestampMs: _timestampMs, ...order }) => order),
    credits: credits.map(({ timestampMs: _timestampMs, ...credit }) => credit),
    reversals,
    duplicates,
    invalidRows,
    reviewQueue,
    proof: {
      grossStatementCents,
      reversedCents,
      netStatementCents: grossStatementCents - reversedCents,
      matchedOrderCents,
      shortPaidCents,
      overpaidCents,
      orphanCents,
      resolvedAdjustmentCents,
      accountedCents,
      deltaCents,
      balanced: deltaCents === 0 && !hasBlockingExceptions,
      unallocatedCents: orphanCents,
      reconciled: deltaCents === 0 && !hasBlockingExceptions && orphanCents === 0,
    },
  };
}
