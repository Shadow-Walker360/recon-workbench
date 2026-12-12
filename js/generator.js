import { expectedBuyGoodsFeeCents, MPESA_LIMITS } from './tariffs.js';
import { normalizeStatementRecord } from './ingest.js';

const SUFFIX_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export const DEFAULT_WEIGHTS = Object.freeze({
  duplicateCallback: 0.08,
  payloadConflict: 0.03,
  reversal: 0.05,
  shortPaid: 0.07,
  overpaid: 0.03,
  typoRef: 0.16,
  unreferencedTill: 0.12,
  midnightCutoff: 0.05,
});

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function formatEastIso(epochMs) {
  const eatMs = epochMs + 3 * 60 * 60 * 1000;
  return new Date(eatMs).toISOString().replace('Z', '+03:00');
}

function receiptPrefixFromEatIso(iso) {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  const yearChar = String.fromCharCode(81 + (year - 2022));
  const monthChar = String.fromCharCode(64 + month);
  const dayChar = day <= 9 ? String(day) : String.fromCharCode(55 + day);
  return `${yearChar}${monthChar}${dayChar}`;
}

function makeReceiptNo(prefix, seq) {
  let value = seq;
  let suffix = '';
  for (let i = 0; i < 7; i += 1) {
    suffix = SUFFIX_ALPHABET[value % SUFFIX_ALPHABET.length] + suffix;
    value = Math.floor(value / SUFFIX_ALPHABET.length);
  }
  return `${prefix}${suffix}`;
}

function formatKes(cents) {
  return (cents / 100).toFixed(2);
}

function mutateRefTypo(ref) {
  if (ref.includes('0')) return ref.replace('0', 'O');
  return `${ref}X`;
}

function pushNormalized(target, rejected, raw, source) {
  const result = normalizeStatementRecord(raw, source);
  if (result.ok) {
    target.push(result.record);
  } else {
    rejected.push({ raw, code: result.code, source });
  }
}

export function generateBatch(options = {}) {
  const seed = options.seed ?? 20261212;
  const orderCount = options.orderCount ?? 40;
  const weights = { ...DEFAULT_WEIGHTS, ...(options.weights ?? {}) };
  const rand = mulberry32(seed);

  const baseEpochMs = Date.parse(options.baseTimestamp ?? '2026-12-12T08:00:00+03:00');
  const orders = [];
  const statements = [];
  const rejected = [];
  let receiptSeq = 100_000 + (seed % 50_000);

  const nextReceipt = (iso) => {
    receiptSeq += 1;
    return makeReceiptNo(receiptPrefixFromEatIso(iso), receiptSeq);
  };

  for (let i = 0; i < orderCount; i += 1) {
    const orderMs = baseEpochMs + i * 11 * 60 * 1000;
    const orderIso = formatEastIso(orderMs);
    const isSplitOrder = i > 0 && i % 13 === 0;
    const isTill = !isSplitOrder && i % 3 === 0;
    const orderRef = `${isTill ? 'POS' : 'INV'}-${1000 + i}`;

    // Skewed toward small/mid tickets; split orders exceed the KES 250k rail cap.
    const totalCents = isSplitOrder
      ? 31_000_000 + Math.floor(rand() * 14_000_000)
      : (350 + Math.floor(rand() * rand() * 18_000)) * 100;

    orders.push({
      orderRef,
      channel: isTill ? 'TILL' : 'PAYBILL',
      totalCents,
      timestamp: orderIso,
    });

    const msisdn = `2547${String(10000000 + Math.floor(rand() * 89999999))}`;

    if (isSplitOrder) {
      const firstCents = Math.min(MPESA_LIMITS.maxTxnCents, totalCents - 100_000);
      const secondCents = totalCents - firstCents;
      const leg1Iso = formatEastIso(orderMs + 2 * 60 * 1000);
      const leg2Iso = formatEastIso(orderMs + 5 * 60 * 1000);

      for (const [legCents, legIso] of [
        [firstCents, leg1Iso],
        [secondCents, leg2Iso],
      ]) {
        pushNormalized(
          statements,
          rejected,
          {
            TransID: nextReceipt(legIso),
            TransAmount: formatKes(legCents),
            TransTime: legIso.slice(0, 19).replace(/[-T:]/g, ''),
            BillRefNumber: orderRef,
            MSISDN: msisdn,
            channel: 'PAYBILL',
          },
          'C2B'
        );
      }
      continue;
    }

    const roll = rand();
    const receiptIso =
      roll < weights.midnightCutoff
        ? '2026-12-13T00:04:00+03:00'
        : formatEastIso(orderMs + (1 + Math.floor(rand() * 8)) * 60 * 1000);

    // Receipt prefix reflects initiation day so midnight-cutoff rows test drift.
    const receiptNo = nextReceipt(orderIso);

    if (isTill) {
      const unreferenced = rand() < weights.unreferencedTill;
      pushNormalized(
        statements,
        rejected,
        {
          MpesaReceiptNumber: receiptNo,
          Amount: formatKes(totalCents),
          TransactionDate: receiptIso,
          accountRef: unreferenced ? '' : orderRef,
          feeCents: expectedBuyGoodsFeeCents(totalCents),
          MSISDN: msisdn,
          channel: 'TILL',
        },
        'STK'
      );
      continue;
    }

    let paidCents = totalCents;
    let billRef = orderRef;

    if (roll < weights.shortPaid) {
      paidCents = Math.max(10_000, totalCents - 50_000);
    } else if (roll < weights.shortPaid + weights.overpaid) {
      paidCents = totalCents + 25_000;
    } else if (roll < weights.shortPaid + weights.overpaid + weights.typoRef) {
      billRef = mutateRefTypo(orderRef);
    }

    const baseRow = {
      TransID: receiptNo,
      TransAmount: formatKes(paidCents),
      TransTime: receiptIso.slice(0, 19).replace(/[-T:]/g, ''),
      BillRefNumber: billRef,
      MSISDN: msisdn,
      channel: 'PAYBILL',
    };
    pushNormalized(statements, rejected, baseRow, 'C2B');

    const faultRoll = rand();
    if (faultRoll < weights.duplicateCallback) {
      pushNormalized(statements, rejected, baseRow, 'C2B');
    } else if (faultRoll < weights.duplicateCallback + weights.payloadConflict) {
      pushNormalized(
        statements,
        rejected,
        { ...baseRow, TransAmount: formatKes(paidCents + 10_000) },
        'C2B'
      );
    } else if (
      faultRoll <
      weights.duplicateCallback + weights.payloadConflict + weights.reversal
    ) {
      const revIso = formatEastIso(orderMs + 14 * 60 * 1000);
      pushNormalized(
        statements,
        rejected,
        {
          TransID: nextReceipt(revIso),
          TransAmount: formatKes(paidCents),
          TransTime: revIso.slice(0, 19).replace(/[-T:]/g, ''),
          BillRefNumber: billRef,
          reversalOf: receiptNo,
          MSISDN: msisdn,
          channel: 'PAYBILL',
        },
        'C2B'
      );
    }
  }

  return { seed, weights, orders, statements, rejected };
}
