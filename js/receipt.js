const RECEIPT_RE = /\b([A-Z][A-L][1-9A-V][A-Z0-9]{7})\b/;
const DAY_CHARS = '123456789ABCDEFGHIJKLMNOPQRSTUV';

export function decodeReceiptDateParts(code) {
    if (!/^[A-Z][A-L][1-9A-V][A-Z0-9]{7}$/.test(code)) return null;
    const year = 2022 + (code.charCodeAt(0)- 81);
    const month = code.charCodeAt(1) - 64;
    const day = DAY_CHARS.indexOf(code[2]) + 1;
    if (year < 2007 || day <1) return null;
    return{ year, month, day };
}

export function extractReceiptId(input) {
    const clean = String(input ?? '').trim().toUpperCase();
    const match = clean.match(RECEIPT_RE);
    if (!match) return {ok: false, receiptNo: null, dateParts: null, code: 'MALFORMED_RECEIPT'};
    const receiptNo = match[1];
    return{
        ok:true,
        receiptNo,
        dateParts: decodeReceiptDateParts(receiptNo),
        code: null,
    };
}