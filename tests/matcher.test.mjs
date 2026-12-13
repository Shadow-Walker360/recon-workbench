import test from 'node:test';
import assert from 'node:assert/strict';

import {
  expectedBuyGoodsFeeCents,
  expectedBuyGoodsNetCents,
  validateTxnLimit,
} from '../js/tariffs.js';
import { extractReceiptId } from '../js/receipt.js';
import { parseKesToCents, normalizeEatTimestamp, normalizeStatementRecord } from '../js/ingest.js';
import { reconcile } from '../js/matcher.js';
import { createStore } from '../js/state.js';
import { generateBatch } from '../js/generator.js';

const at = (time = '10:00:00') => `2026-12-12T${time}+03:00`;

test('Buy Goods fee uses configured threshold, rate and cap', () => {
  assert.equal(expectedBuyGoodsFeeCents(50_000), 0);
  assert.equal(expectedBuyGoodsFeeCents(50_100), 276);
  assert.equal(expectedBuyGoodsFeeCents(1_000_000), 5_500);
  assert.equal(expectedBuyGoodsNetCents(1_000_000), 994_500);
  assert.equal(expectedBuyGoodsFeeCents(3_636_400), 20_000);
  assert.equal(expectedBuyGoodsFeeCents(5_000_000), 20_000);
  assert.throws(() => expectedBuyGoodsFeeCents(-1), RangeError);
});

test('transaction limits reject zero and values above KES 250,000', () => {
  assert.deepEqual(validateTxnLimit(0), { ok: false, code: 'ZERO_AMOUNT' });
  assert.deepEqual(validateTxnLimit(25_000_000), { ok: true, code: null });
  assert.deepEqual(validateTxnLimit(25_000_001), { ok: false, code: 'INVALID_LIMIT' });
});

test('receipt parser extracts a valid receipt and date parts', () => {
  const parsed = extractReceiptId('ULC4X9K2M1 Confirmed you have received KSH1,500.');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.receiptNo, 'ULC4X9K2M1');
  assert.deepEqual(parsed.dateParts, { year: 2026, month: 12, day: 12 });

  assert.equal(extractReceiptId('SG722NMVXQ').ok, true);
  assert.equal(extractReceiptId('UBV1234567').dateParts, null);
  assert.equal(extractReceiptId('REF-123').code, 'MALFORMED_RECEIPT');
});

test('KES parsing uses cents and rejects malformed or excessive amounts', () => {
  assert.equal(parseKesToCents('KSh 1,500.25'), 150_025);
  assert.equal(parseKesToCents(150_025), 150_025);
  assert.throws(() => parseKesToCents('1.234'), RangeError);
  assert.throws(() => parseKesToCents('-50'), RangeError);
});

test('timestamp normalizer validates compact Safaricom timestamps', () => {
  assert.equal(normalizeEatTimestamp('20261212100509'), '2026-12-12T07:05:09.000+00:00');
  assert.throws(() => normalizeEatTimestamp('20261332129999'), RangeError);
});

test('statement ingestion normalizes C2B data and masks phone numbers', () => {
  const result = normalizeStatementRecord({
    TransID: 'ULC4X9K2M1',
    TransAmount: '1,500.00',
    TransTime: '20261212100509',
    BillRefNumber: '=INV-10',
    MSISDN: '254712345678',
  }, 'C2B');

  assert.equal(result.ok, true);
  assert.equal(result.record.grossCents, 150_000);
  assert.equal(result.record.accountRef, "'=INV-10");
  assert.equal(result.record.payerMasked, '2547***678');
  assert.equal(result.record.channel, 'PAYBILL');
});

test('Buy Goods fee deduction is not mistaken for a short payment', () => {
  const result = reconcile(
    [{ orderRef: 'ORD-100', totalCents: 1_000_000, timestamp: at() }],
    [{
      receiptNo: 'ULC1000001',
      channel: 'TILL',
      accountRef: 'ORD-100',
      grossCents: 1_000_000,
      feeCents: 5_500,
      timestamp: at('10:02:00'),
    }],
  );

  assert.equal(result.orders[0].status, 'MATCHED');
  assert.equal(result.credits[0].feeDriftCents, 0);
  assert.equal(result.proof.reconciled, true);
  assert.equal(result.proof.deltaCents, 0);
});

test('one order can be settled by multiple individually valid receipts', () => {
  const result = reconcile(
    [{ orderRef: 'INV-420', totalCents: 42_000_000, timestamp: at() }],
    [
      {
        receiptNo: 'ULC2000001', channel: 'PAYBILL', accountRef: 'INV-420',
        grossCents: 25_000_000, timestamp: at('10:01:00'),
      },
      {
        receiptNo: 'ULC2000002', channel: 'PAYBILL', accountRef: 'INV-420',
        grossCents: 17_000_000, timestamp: at('10:03:00'),
      },
    ],
  );

  assert.equal(result.orders[0].status, 'MATCHED_SPLIT');
  assert.deepEqual(result.orders[0].receiptNos, ['ULC2000001', 'ULC2000002']);
  assert.equal(result.proof.matchedOrderCents, 42_000_000);
  assert.equal(result.proof.reconciled, true);
});

test('identical callbacks collapse; conflicting receipt payloads block reconciliation', () => {
  const row = {
    receiptNo: 'ULC3000001', channel: 'PAYBILL', accountRef: 'INV-500',
    grossCents: 500_000, timestamp: at('10:01:00'),
  };
  const result = reconcile(
    [{ orderRef: 'INV-500', totalCents: 500_000, timestamp: at() }],
    [
      row,
      { ...row },
      { ...row, grossCents: 200_000 },
    ],
  );

  assert.equal(result.duplicates.filter((item) => item.status === 'DUPLICATE_IGNORED').length, 1);
  assert.equal(result.duplicates.filter((item) => item.status === 'DUPLICATE_CONFLICT').length, 1);
  assert.equal(result.orders[0].status, 'UNPAID_ORDER');
  assert.equal(result.invalidRows[0].status, 'DUPLICATE_CONFLICT');
  assert.equal(result.proof.grossStatementCents, 0);
  assert.equal(result.proof.reconciled, false);
});

test('a valid reversal cancels its original credit and leaves the order unpaid', () => {
  const result = reconcile(
    [{ orderRef: 'INV-600', totalCents: 500_000, timestamp: at() }],
    [
      {
        receiptNo: 'ULC4000001', channel: 'PAYBILL', accountRef: 'INV-600',
        grossCents: 500_000, timestamp: at('10:01:00'),
      },
      {
        receiptNo: 'ULC4000002', channel: 'PAYBILL', accountRef: 'INV-600',
        grossCents: 500_000, reversalOf: 'ULC4000001', timestamp: at('10:05:00'),
      },
    ],
  );

  assert.equal(result.orders[0].status, 'UNPAID_ORDER');
  assert.equal(result.credits[0].status, 'REVERSED');
  assert.equal(result.reversals[0].status, 'REVERSAL_APPLIED');
  assert.equal(result.proof.reversedCents, 500_000);
  assert.equal(result.proof.netStatementCents, 0);
  assert.equal(result.proof.reconciled, true);
});

test('unreferenced TILL receipts remain unallocated and enter the review queue', () => {
  const result = reconcile(
    [{ orderRef: 'POS-700', totalCents: 150_000, timestamp: at('14:00:00') }],
    [{
      receiptNo: 'ULC5000001', channel: 'TILL', accountRef: '',
      grossCents: 150_000, timestamp: at('14:04:00'),
    }],
  );

  assert.equal(result.orders[0].status, 'UNPAID_ORDER');
  assert.equal(result.credits[0].status, 'NEEDS_REVIEW');
  assert.deepEqual(result.reviewQueue, [
    { receiptNo: 'ULC5000001', candidates: ['POS-700'] },
  ]);
  assert.equal(result.proof.orphanCents, 150_000);
  assert.equal(result.proof.balanced, true);
  assert.equal(result.proof.reconciled, false);
});

test('short-paid and overpaid orders are classified using gross receipts', () => {
  const result = reconcile(
    [
      { orderRef: 'INV-SHORT', totalCents: 100_000, timestamp: at() },
      { orderRef: 'INV-OVER', totalCents: 100_000, timestamp: at() },
    ],
    [
      { receiptNo: 'ULC6000001', channel: 'PAYBILL', accountRef: 'INV-SHORT', grossCents: 70_000, timestamp: at('10:01:00') },
      { receiptNo: 'ULC6000002', channel: 'PAYBILL', accountRef: 'INV-OVER', grossCents: 130_000, timestamp: at('10:02:00') },
    ],
  );
  assert.equal(result.orders[0].status, 'SHORT_PAID');
  assert.equal(result.orders[1].status, 'OVER_PAID');
  assert.equal(result.proof.shortPaidCents, 70_000);
  assert.equal(result.proof.overpaidCents, 130_000);
  assert.equal(result.proof.reconciled, true);
});

test('store persists append-only resolution records and filters/searches safely', () => {
  const memory = new Map();
  const storage = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value),
  };
  const store = createStore({ seed: 1234, orderCount: 8, storage });
  const first = store.getSnapshot();
  const target = first.items[0];
  const resolution = store.resolveItem({
    targetId: target.id,
    action: 'MARK_REVIEWED',
    note: 'Reviewed against source statement',
  });

  assert.equal(store.getSnapshot().resolutions.length, 1);
  assert.equal(store.getSnapshot().items.find((item) => item.id === target.id).resolution.id, resolution.id);
  assert.equal(JSON.parse(memory.get('recon_workbench_resolutions_v1')).length, 1);
  assert.throws(() => store.resolveItem({
    targetId: target.id, action: 'DELETE', note: 'This action is invalid',
  }), RangeError);

  store.setSearch(target.primaryRef.slice(0, 3));
  assert.ok(store.getSnapshot().visibleItems.length >= 1);
});

test('batch generator is deterministic for a fixed seed', () => {
  assert.deepEqual(generateBatch({ seed: 99, orderCount: 5 }), generateBatch({ seed: 99, orderCount: 5 }));
});

test('manual review can link an unreferenced TILL receipt to a valid order', () => {
  const result = reconcile(
    [{ orderRef: 'POS-701', totalCents: 150_000, timestamp: at('14:00:00') }],
    [{
      receiptNo: 'ULC5100001', channel: 'TILL', accountRef: '',
      grossCents: 150_000, timestamp: at('14:04:00'),
    }],
    { manualAllocations: { ULC5100001: 'POS-701' } },
  );

  assert.equal(result.orders[0].status, 'MATCHED');
  assert.equal(result.credits[0].accountRef, 'POS-701');
  assert.equal(result.credits[0].manuallyLinked, true);
  assert.equal(result.proof.reconciled, true);
});

test('invalid reversal references do not cancel the original payment', () => {
  const result = reconcile(
    [{ orderRef: 'INV-REV', totalCents: 500_000, timestamp: at() }],
    [
      {
        receiptNo: 'ULC4100001', channel: 'PAYBILL', accountRef: 'INV-REV',
        grossCents: 500_000, timestamp: at('10:01:00'),
      },
      {
        receiptNo: 'ULC4100002', channel: 'PAYBILL', accountRef: 'INV-REV',
        grossCents: 400_000, reversalOf: 'ULC4100001', timestamp: at('10:05:00'),
      },
    ],
  );

  assert.equal(result.credits[0].status, 'MATCHED');
  assert.equal(result.orders[0].status, 'MATCHED');
  assert.equal(result.invalidRows[0].status, 'REVERSAL_MISMATCH');
  assert.equal(result.proof.reversedCents, 0);
  assert.equal(result.proof.reconciled, false);
});

test('negative and malformed transaction amounts are quarantined, not silently accepted', () => {
  const result = reconcile([], [
    { receiptNo: 'ULC4200001', channel: 'PAYBILL', accountRef: '', grossCents: -100, timestamp: at() },
  ]);
  assert.equal(result.invalidRows[0].status, 'INVALID_ROW');
  assert.equal(result.proof.reconciled, false);
});

test('matcher quarantines malformed receipt identifiers', () => {
  const result = reconcile([], [{
    receiptNo: 'NOT-A-RECEIPT',
    channel: 'PAYBILL',
    accountRef: '',
    grossCents: 500_00,
    timestamp: at(),
  }]);
  assert.equal(result.invalidRows[0].status, 'INVALID_ROW');
  assert.equal(result.proof.reconciled, false);
});

test('store records a manual TILL allocation and applies it on the next snapshot', () => {
  const store = createStore({ seed: 1, orderCount: 40 });
  const before = store.getSnapshot();
  const tillCredit = before.items.find((item) =>
    item.kind === 'CREDIT' && item.channel === 'TILL' && item.secondaryRef === '-');
  assert.ok(tillCredit, 'seed fixture should include an unreferenced TILL credit');

  const order = before.reviewQueue.find((item) => item.receiptNo === tillCredit.primaryRef);
  const candidateOrderRef = order?.candidates[0] ?? 'POS-1024';
  const resolution = store.resolveItem({
    targetId: tillCredit.id,
    action: 'LINK_ORDER',
    linkedOrderRef: candidateOrderRef,
    note: 'Matched to till slip and order record',
  });
  assert.equal(resolution.action, 'LINK_ORDER');

  const after = store.getSnapshot();
  const updatedCredit = after.items.find((item) => item.id === tillCredit.id);
  assert.equal(updatedCredit.secondaryRef, candidateOrderRef);
  assert.equal(updatedCredit.resolution.action, 'LINK_ORDER');
  assert.equal(after.proof.balanced, true);

  store.resolveItem({
    targetId: tillCredit.id,
    action: 'MARK_REVIEWED',
    note: 'Second review confirms original allocation',
  });
  const afterAcknowledgement = store.getSnapshot().items.find((item) => item.id === tillCredit.id);
  assert.equal(afterAcknowledgement.secondaryRef, candidateOrderRef);
  assert.equal(afterAcknowledgement.status, 'MATCHED');
});

test('returned resolution snapshots cannot mutate the append-only in-memory history', () => {
  const store = createStore({ seed: 1234, orderCount: 8 });
  const target = store.getSnapshot().items[0];
  store.resolveItem({ targetId: target.id, action: 'MARK_REVIEWED', note: 'Verified original evidence' });
  const snapshot = store.getSnapshot();
  snapshot.resolutions[0].note = 'tampered from caller';
  const history = store.getResolutionHistory();
  assert.equal(history[0].note, 'Verified original evidence');
});
