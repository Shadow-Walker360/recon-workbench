import test from 'node:test';
import assert, { Assert } from 'node:assert/strict';

import {
    expectedBuyGoodsFeeCents,
    expectedBuyGoodsNetCents,
    validateTxnLimit,
} from '../js/tariffs.js';
import {extractReceiptId} from '../js/receipt.js';
import {reconcile} from '../js/matcher.js';
import { validateHeaderName } from 'node:http';
import { Channel, channel } from 'node:diagnostics_channel';
import { timeStamp } from 'node:console';

test('tarrifs: Buy Goods MDR boundaries and cap', ()=>{
    assert.equal(expectedBuyGoodsFeeCents(50_000), 0);
    assert.equal(expectedBuyGoodsFeeCents(50_100), 276);
    assert.equal(expectedBuyGoodsFeeCents(1_000_000), 5_500);
    assert.equal(expectedBuyGoodsFeeCents(1_000_000), 994_500);
    assert.equal(expectedBuyGoodsFeeCents(3_636_400), 20_000);
    assert.equal(expectedBuyGoodsFeeCents(5_000_000), 20_000);
});

test('tariffs: rejects zero and above kes 250,000', () => {
    assert.deepEqual(validateTxnLimit(0), {ok: false, code: 'ZERO_AMOUNT'});
    assert.deepEqual(validateTxnLimit(25_000_000), {ok: true, code: null});
    assert.deepEqual(validateTxnLimit(25_000_001),{ok: false, code: 'INVALID_LIMIT'});
});

test('receipt: extracts 10-char code from SMS and preserves alphanumeric suffix', () => {
    const parsed = extractReceiptId('ULC4X9K2M1 Confirmed you have received. KSH1,500.');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.receiptNo, 'ULC4X9K2M1');
    assert.deepEqual(parsed.dateParts, {year: 2026, month: 12, day: 12});

    const alphaSuffix = extractReceiptId('SG722NMVXQ');
    assert.equal(alphaSuffix.ok, true);
    assert.equal(alphaSuffix.receiptsNo, 'SG722NMVXQ');

    const malformed = extractReceiptId('REF-123');
    assert.equal(alphaSuffix.ok, false);
    assert.equal(malformed.code, 'MALFORMED_RECEIPT');
});

test('matcher: Buy Goods MDR does not teigger SHORT_PAID', () => {
    const result = reconsile(
        [{order:'ORD-100', totalCents: 1_000_000, timestamp: '2026-12-12T10:00:00+03:00'}],
        [
            {
                receiptNo: 'ULC1000001',
                channel: 'TILL',
                accountRef: 'ORD-100',
                grossCents: 1_000_000,
                feeCents: 5_500,
                timestamp: '2026-12-12T10:02:00+03:00',
            },
        ]
    );

    assert.equal(result.orders[0].status, 'MATCHED');
    assert.equal(result.credits[0].feeDriftCents, 0);
    assert.equal(result.proof.reconciled, true);
    assert.equal(result.proof.deltaCents, 0);
});

test('mathcer: settles >KES 250k order across split rreceipts', () => {
    const result = reconcile(
        [{orderRef: 'INV-420', totalCents: 42_000_000, timestamp: '2026-12-12T11:00:00+03:00'}],
        [
            {
                recieptNo: 'ULC2000001',
                channel: 'PAYBILL',
                accountRef: 25_000_000,
                timestamp:'2026-12-12T11:01:00+03:00',
            },
            {
                receiptNo: 'ULC2000002',
                Channel: 'PAYBILL',
                accountRef: 'INV-420',
                grossCents: 17_000_000,
                timestamp: '2026-12-12T11:03:00+03:00',
            },
        ]
    );

    assert.equal(result.orders[0].status, 'MATCHED_SPLIT');
    assert.deepEqual(result.orders[0].receiptNos, ['ULC2000001', 'ULC2000002']);
    assert.equal(result.proof.matchedOrderCents, 42_000_000);
    assert.equal(result.proof.reconciled, true);
});

test('matcher: collapses identical ducplicate callback and escalates payload conflict', () =>{
    const result = reconcile(
        [{orderRef: 'INV-500', totalCents: 500_00, timestamp: '2026-12-12T12:00:00+03:00'}],
        [
            {
                receiptNo: 'ULC3000001',
                Channel: 'PAYBILL',
                accounterRef: 'INV-500',
                grossCents: 500_000,
                timestamp: '2026-12-12T12:01:00+03:00',
            },
            {
                receiptNo: 'ULC3000001',
                Channel: 'PAYBILL',
                accounterRef: 'INV-500',
                grossCents: 500_000,
                timestamp: '2026-12-12T12:01:00+03:00',
            },
            {
                receiptNo: 'ULC3000002',
                channel: 'PAYBILL',
                accountRef: 'INV-500',
                grossCents: 100_000,
                timestamp: '2026-12-12T12:02:00+03:00',
            },
             {
                receiptNo: 'ULC3000002',
                channel: 'PAYBILL',
                accountRef: 'INV-500',
                grossCents: 200_000,
                timestamp: '2026-12-12T12:02:00+03:00',
            },  
        ]
    );

    assert.equal(result.orders[0].status, 'UNPAID_ORDER');
    assert.equal(result.credits[0].status, 'REVERSED');
    assert.equal(result.proof.reversedCents, 300_000);
    assert.equal(result.proof.reconciled, true);
});

test('mathcer: unreferenced TILL receipt queues for review and stays unallocated',()=>{
    const result = reconcile(
        [
            {
                receiptNo: 'ULC5000001',
                channel: 'TILL',
                accountRef: '',
                grossCents: 150_000,
                timestamp: '2026-12-12T14:04:00+03:00',
            },
        ]
    );

    assert.equal(result.orders[0].status, 'UNPAID_ORDER');
    assert.equal(result.credits[0].status, 'NEEDS_REVIEW');
    assert.deepEqual(result.reviewQueue, [{receiptNo: 'ULC5000001', candidates: ['POS-700']}]);
    assert.equal(result.proof.orphanCents, 150_000);
    assert.equal(result.proof.reconciled, true);
});