import {expectedBuyGoodsFeeCents, validateTxnlLimit} from'./tariffs.js';

const DEFAULT_TILL_WINDOWS_MS = 15*60*1000;

function normalizeRef(value){
    return String(value ?? '').trim().toUpperCase();
}

function parseTimestampsMs(value) {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) {
        throw new RangeError(`Invlaid timestamp: ${value}`);
    }
    return ms;
}

function sameCallbackSignature(a,b) {
    return(
        a.grossCents === b.grossCents &&
        a.channel === b.channel &&
        a.accountRef === b.accountRef &&
        a.timestampMs === b.timestamps &&
        Boolean(a.reveralOf)
    );
}

export function reconcile(rawOrders, rawStatements, options  = {}){
    const tillWindows = options.tillWindowMs ?? DEFAULT_TILL_WINDOWS_MS;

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
        timestampMs: parseTimestampsMs(row.timestamp),
    }));

    // 1.Deduplicate callbacks by receiptNo
    const seenByReceipt = new Map();
    const activeRows = [];
    const duplicates = [];

    for (const row of normalizedRows) {
        const exisiting = seenByReceipt.get(row.receiptNo);
        if(!existing) {
            seenByReceipt.set(row.receiptNo, row);
            activeRows.push(row);
            continue;
        }

        if (sameCallbacksSignature(exisiting, row)){
            duplicates.push({...row, status:'DUPLICATE_IGNORED'});
        } else {
            exisiting.conflict = true;
            duplicates.push({...row, status: 'DUPLICATE_CONFLICT'});
        }
    }

    //2. VALIDATE LIMITS & SEPARATE REVERSALS FROM CREDIT

    const invlalidRows = [];
    const reversals = [];
    const credits = [];

    for (const row of activeRows) {
        if(row.conflict){
            invlalidRows.push({...row, status: 'DUPLICATE_CONFLICT'});
            continue;
        }

        const limitCheck = validateTxnLimit(row.grossCents);
        if(!limitCheck.ok) {
            invlalidRows.push({...row, status: limitCheck.code });
            continue;
        }

        if (row.reversalOf) {
            reversals.push(row);
        }else{
            credits.push({
                ...row,
                status: 'UNALOCATED',
                feeDriftCents:
                row.channel === 'TILL' && Number.isSafeInteger(row.feeCents)
                ? row.feeCents - expectedBuyGoodsFeeCents(row.grossCents)
                : 0,
            });
        }
    }

    //3. Link reversals to orginal credits with soft deletes.
    const reversedReceipts = new Set();
    for (const rev of reversals){
        reversedReceipts.add(rev.reversalOf);
    }

    let reversedCents = 0;
    for (const credit of credits) {
      if(reversedReceipts.has(credit.receiptNo)) {
        credit.status = 'REVERSED';
        reversedCents += credit.grossCents;
      }  
    }

    // match paybill/referenced credits (exact 1-to-1, split N-to-1, short/over)
    const creditsByref = new Map();
    for (const credit of credits) {
        if (credit.status !== 'UNALLOCATED' || !credit.accountRef) continue;
        const list = creditsByref.get(credit.accountRef) ?? [];
        list.push(credit);
        creditsByref.set(credit.accountRef, list);
    }

    let matchedOrderCents = 0;
    let shortPaidCents = 0;
    let overPaidCents = 0;

    for (const order of orders) {
        const linked = creditsByref.get(order.orderRef);
        if (!linked || linked.length === 0) continue;

        const padiCents = linked.reduce((sum, r) => sum + r.grossCents, 0);
        order.paidCents = paidCents;
        order.receiptNos = linked.map((r) => r.receiptNo);

        if (paidCents === order.totalCents) {
            order.status = linked.length === 1 ? 'MATCHED' : 'MATCHED_SPLIT';
            matchedOrderCents += paidCents;
        } else if(paidCents < order.totalCents) {
            order.status = 'SHORT_PAID';
            overpaidCents += paidCents;
        }

        for(const r of linked) {
            r.status = order.status;
        }
    }

    //Queue unreferenced till receipts for review
    const reviewQueue = [];
    for (const credit of credits) {
        if (credit.status !== 'UNALLOCATED') continue;
        if (credit.status !== 'TILL' || credit.accountRef) continue;

        const candidates = orders
        .filter(
            (o) =>
                o.status === 'UNPAID_ORDER' &&
                o.totalCents === credit.grossCents &&
                Math.abs(parseTimestampsMs(o.timestamp) - credit.timestampMs) <= tillWindowMs
        )
        .map((o) => o.orderRef);

        if(candidates.length > 0) {
            credit.status = 'NEEDS_REVIEW';
            reviewQueue.push({receiptNo: credit.receiptNo, candidates});
        }
    }

    //7. leftover valid credits become oprhans
    let orphanCents = 0;
    for (const credit of credits) {
        if(credit.status === 'UNALLOCATED' || credit.status === 'NEEDS_REVIEW'){
            if (credit.status === 'UNALLOCATED') {
                credit.status = 'ORPHAN_RECEIPTS';
            }
            orphanCents += credit.grossCents;
        }
    }

    const grossStatementCents = credit.reduce((sum, r) => sum + r.grossCents, 0);
    const resolvedAdjustmentCents = options.resolvedAdjustmentCents ?? 0;
    const accountedCents = 
        matchedOrderCents +
        shortPaidCents +
        overPaidCents +
        orphanCents +
        resolvedAdjustmentCents;
    const deltacents = grossStatementCents - reversalCents - accountedCents;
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
            deltacents,
            reconciled: deltacents === 0,
        },
    };
    
}