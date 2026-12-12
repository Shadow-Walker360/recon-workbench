export const MPESA_LIMITS = Object.freeze({
    maxTxnCents: 250_000_00,
    maxDailyCents: 500_000_00,
    maxWalletCents: 500_000_00,
});

export const BUY_GOODS_MDR = Object.freeze({
    freeUpToCents: 50_00, //KES 500
    rate: 0.0055, //0.55%
    capCents: 20_000, //KES 200
});

function assertCents(value, label) {
    if (!Number.isSafeInteger(value) || value < 0 ){
        throw new RangeError(`${label} must be a non-negative integer  in cents`);
    }
}

export function expectedBuyGoodsFeeCents(grossCents){
    assertCents(grossCents, 'grossCents');
    if (grossCents <= BUY_GOODS_MDR.freeUpToCents) return 0;
    return Math.min(Math.round(grossCents * BUY_GOODS_MDR.rate), BUY_GOODS_MDR.capCents);
}

export function expectedBuyGoodsNetCents(grossCents) {
    return grossCents - expectedBuyGoodsFeeCents(grossCents);
}

export function validateTxnLimit(grossCents) {
    assertCents(grossCents, 'grossCents');
    if(grossCents === 0){
        return {ok: false, code: 'ZERO_AMOUNT' };
    }
    if(grossCents > MPESA_LIMITS.maxTxnCents){
        return {ok: false, code: 'INVALID_LIMIT'};
    }
    return { ok: true, code: null };
}