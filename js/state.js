import { generateBatch } from './generator.js';
import { reconcile } from './matcher.js';

const STORAGE_KEY = 'recon_workbench_resolutions_v1';
export const RESOLUTION_ACTIONS = Object.freeze([
  'LINK_ORDER',
  'MARK_REVIEWED',
  'ADJUSTMENT',
]);

const EXCEPTION_STATUSES = new Set([
  'SHORT_PAID',
  'OVER_PAID',
  'ORPHAN_RECEIPT',
  'NEEDS_REVIEW',
  'UNPAID_ORDER',
  'DUPLICATE_CONFLICT',
  'INVALID_LIMIT',
  'ZERO_AMOUNT',
  'INVALID_ROW',
  'ORPHAN_REVERSAL',
  'REVERSAL_MISMATCH',
  'DUPLICATE_REVERSAL',
  'REVERSAL_BEFORE_ORIGINAL',
  'INVALID_MANUAL_ALLOCATION',
]);

function isValidResolution(value) {
  return value && typeof value === 'object' &&
    typeof value.id === 'string' &&
    Number.isSafeInteger(value.seed) &&
    typeof value.targetId === 'string' &&
    typeof value.linkedOrderRef === 'string' &&
    RESOLUTION_ACTIONS.includes(value.action) &&
    typeof value.note === 'string' &&
    value.note.trim().length >= 4 &&
    typeof value.recordedAt === 'string' &&
    Number.isSafeInteger(value.adjustmentCents ?? 0) &&
    (value.action === 'ADJUSTMENT'
      ? value.adjustmentCents !== 0
      : value.adjustmentCents === 0) &&
    (value.action !== 'LINK_ORDER' || value.linkedOrderRef.trim().length > 0);
}

function loadSavedResolutions(storage) {
  if (!storage) return [];
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(isValidResolution).map((entry) => Object.freeze({ ...entry }))
      : [];
  } catch {
    return [];
  }
}

function persistResolutions(storage, resolutions) {
  if (!storage) return;
  // Deliberately let storage errors surface: a resolution must not appear saved
  // when the durable audit record could not be written.
  storage.setItem(STORAGE_KEY, JSON.stringify(resolutions));
}

function makeId(sequence) {
  return `RES-${Date.now()}-${sequence}`;
}

export function createStore(options = {}) {
  const storage = options.storage ?? null;
  let batch = generateBatch({
    seed: options.seed ?? 20261212,
    orderCount: options.orderCount ?? 40,
  });
  let filter = 'EXCEPTIONS';
  let search = '';
  let selectedId = null;
  let resolutions = loadSavedResolutions(storage);

  function batchResolutions() {
    return resolutions.filter((entry) => entry.seed === batch.seed);
  }

  function computedAdjustmentCents() {
    return batchResolutions().reduce((sum, entry) => {
      const total = sum + (entry.adjustmentCents ?? 0);
      if (!Number.isSafeInteger(total)) throw new RangeError('Resolution adjustments exceed safe integer range');
      return total;
    }, 0);
  }

  function evaluate() {
    const latestResolutionByTarget = new Map();
    for (const entry of batchResolutions()) {
      latestResolutionByTarget.set(entry.targetId, entry);
    }
    const manualAllocations = {};
    // Later acknowledgement/adjustment events must not silently undo a prior
    // allocation. A later LINK_ORDER event can explicitly reassign it.
    for (const entry of batchResolutions()) {
      if (entry.action === 'LINK_ORDER' && entry.targetId.startsWith('TXN:')) {
        manualAllocations[entry.targetId.slice(4)] = entry.linkedOrderRef;
      }
    }
    const result = reconcile(batch.orders, batch.statements, {
      resolvedAdjustmentCents: computedAdjustmentCents(),
      manualAllocations,
    });

    const items = [
      ...result.credits.map((credit) => ({
        id: `TXN:${credit.receiptNo}`,
        kind: 'CREDIT',
        primaryRef: credit.receiptNo,
        secondaryRef: credit.accountRef || '-',
        channel: credit.channel,
        amountCents: credit.grossCents,
        feeDriftCents: credit.feeDriftCents,
        timestamp: credit.timestamp,
        payerMasked: credit.payerMasked ?? 'UNKNOWN',
        receiptDateDrift: Boolean(credit.hasReceiptDateDrift),
        status: credit.status,
      })),
      ...result.orders.filter((order) => order.status === 'UNPAID_ORDER').map((order) => ({
        id: `ORD:${order.orderRef}`,
        kind: 'ORDER',
        primaryRef: order.orderRef,
        secondaryRef: 'NO_RECEIPT',
        channel: order.channel,
        amountCents: order.totalCents,
        feeDriftCents: 0,
        timestamp: order.timestamp,
        payerMasked: '-',
        receiptDateDrift: false,
        status: order.status,
      })),
      ...result.invalidRows.map((row, index) => ({
        id: `INV:${row.receiptNo ?? 'ROW'}:${row._index ?? index}`,
        kind: 'INVALID',
        primaryRef: row.receiptNo ?? `ROW-${row._index ?? index}`,
        secondaryRef: row.accountRef || '-',
        channel: row.channel ?? 'UNKNOWN',
        amountCents: Number.isSafeInteger(row.grossCents) ? row.grossCents : 0,
        feeDriftCents: 0,
        timestamp: row.timestamp ?? '',
        payerMasked: row.payerMasked ?? 'UNKNOWN',
        receiptDateDrift: false,
        status: row.status,
        error: row.error,
      })),
    ].map((item) => {
      const resolution = latestResolutionByTarget.get(item.id) ?? null;
      return {
        ...item,
        resolution: resolution ? { ...resolution } : null,
        isException: EXCEPTION_STATUSES.has(item.status) && !resolution,
      };
    });

    const query = search.trim().toUpperCase();
    const visibleItems = items.filter((item) => {
      if (filter === 'EXCEPTIONS' && !item.isException) return false;
      if (filter === 'RESOLVED' && !item.resolution) return false;
      if (!['ALL', 'EXCEPTIONS', 'RESOLVED'].includes(filter) && item.status !== filter) return false;
      if (!query) return true;
      return [item.primaryRef, item.secondaryRef, item.status]
        .some((value) => String(value).toUpperCase().includes(query));
    });

    return {
      seed: batch.seed,
      rejectedCount: batch.rejected.length,
      proof: result.proof,
      reviewQueue: result.reviewQueue,
      items,
      visibleItems,
      resolutions: batchResolutions().map((entry) => ({ ...entry })),
      filter,
      search,
      selectedItem: items.find((item) => item.id === selectedId) ?? visibleItems[0] ?? null,
    };
  }

  return {
    getSnapshot: evaluate,
    setFilter(nextFilter) {
      filter = String(nextFilter ?? 'EXCEPTIONS').toUpperCase();
    },
    setSearch(nextSearch) {
      search = String(nextSearch ?? '');
    },
    selectItem(id) {
      selectedId = id == null ? null : String(id);
    },
    regenerate(seed, orderCount = 40) {
      batch = generateBatch({ seed, orderCount });
      selectedId = null;
    },
    resolveItem({ targetId, action, linkedOrderRef = '', note = '', adjustmentCents = 0 }) {
      const cleanTargetId = String(targetId ?? '').trim();
      const cleanAction = String(action ?? '').trim().toUpperCase();
      const cleanNote = String(note ?? '').trim();
      const cleanLinkedOrderRef = String(linkedOrderRef ?? '').trim().toUpperCase();

      if (!cleanTargetId || !evaluate().items.some((item) => item.id === cleanTargetId)) {
        throw new RangeError('Resolution target does not exist in the active batch');
      }
      if (!RESOLUTION_ACTIONS.includes(cleanAction)) {
        throw new RangeError(`Unsupported resolution action: ${cleanAction}`);
      }
      if (cleanNote.length < 4) {
        throw new RangeError('Resolution note must be at least 4 characters');
      }
      if (!Number.isSafeInteger(adjustmentCents)) {
        throw new RangeError('adjustmentCents must be an integer in cents');
      }
      if (cleanAction === 'LINK_ORDER') {
        const target = evaluate().items.find((item) => item.id === cleanTargetId);
        if (!cleanTargetId.startsWith('TXN:') || target?.kind !== 'CREDIT' ||
            target.channel !== 'TILL' || target.secondaryRef !== '-') {
          throw new RangeError('LINK_ORDER is only available for an unreferenced TILL credit');
        }
        if (!batch.orders.some((order) => order.orderRef.toUpperCase() === cleanLinkedOrderRef)) {
          throw new RangeError('LINK_ORDER requires an existing linkedOrderRef');
        }
      }
      if (cleanAction !== 'ADJUSTMENT' && adjustmentCents !== 0) {
        throw new RangeError('Only ADJUSTMENT resolutions may change the accounting adjustment');
      }
      if (cleanAction === 'ADJUSTMENT' && adjustmentCents === 0) {
        throw new RangeError('ADJUSTMENT requires a non-zero adjustmentCents value');
      }

      const entry = Object.freeze({
        id: makeId(resolutions.length + 1),
        seed: batch.seed,
        targetId: cleanTargetId,
        action: cleanAction,
        linkedOrderRef: cleanLinkedOrderRef,
        note: cleanNote,
        adjustmentCents: cleanAction === 'ADJUSTMENT' ? adjustmentCents : 0,
        recordedAt: new Date().toISOString(),
      });
      const next = [...resolutions, entry];
      persistResolutions(storage, next);
      resolutions = next;
      return entry;
    },
    getResolutionHistory() {
      return batchResolutions().map((entry) => ({ ...entry }));
    },
  };
}
