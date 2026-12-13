export const MPESA_LIMITS = Object.freeze({
  maxTxnCents: 25_000_000, // KES 250,000 published M-PESA per-transaction ceiling.
  maxDailyCents: 50_000_000, // KES 500,000 reference value; aggregate enforcement is not implemented.
  maxWalletCents: 50_000_000, // KES 500,000 reference value; balance enforcement is not implemented.
});

export const BUY_GOODS_MDR = Object.freeze({
  freeUpToCents: 50_000, // KES 500; PATA MORE free-collection band (Aug 2026).
  rate: 0.0055, // 0.55%; verify merchant-specific treatment.
  capCents: 20_000, // KES 200; verify merchant-specific treatment.
});

function assertCents(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer in cents`);
  }
}

export function expectedBuyGoodsFeeCents(grossCents) {
  assertCents(grossCents, 'grossCents');
  if (grossCents <= BUY_GOODS_MDR.freeUpToCents) return 0;
  return Math.min(
    Math.round(grossCents * BUY_GOODS_MDR.rate),
    BUY_GOODS_MDR.capCents,
  );
}

export function expectedBuyGoodsNetCents(grossCents) {
  assertCents(grossCents, 'grossCents');
  return grossCents - expectedBuyGoodsFeeCents(grossCents);
}

export function validateTxnLimit(grossCents) {
  assertCents(grossCents, 'grossCents');
  if (grossCents === 0) return { ok: false, code: 'ZERO_AMOUNT' };
  if (grossCents > MPESA_LIMITS.maxTxnCents) {
    return { ok: false, code: 'INVALID_LIMIT' };
  }
  return { ok: true, code: null };
}
