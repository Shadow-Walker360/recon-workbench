const RECEIPT_RE = /\b([A-Z][A-L][1-9A-V][A-Z0-9]{7})\b/;
const DAY_CHARS = '123456789ABCDEFGHIJKLMNOPQRSTUV';

export function decodeReceiptDateParts(code) {
  if (typeof code !== 'string' || !/^[A-Z][A-L][1-9A-V][A-Z0-9]{7}$/.test(code)) {
    return null;
  }
  const year = 2022 + (code.charCodeAt(0) - 81);
  const month = code.charCodeAt(1) - 64;
  const day = DAY_CHARS.indexOf(code[2]) + 1;
  if (year < 2007 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() + 1 !== month ||
    calendarDate.getUTCDate() !== day
  ) return null;
  return { year, month, day };
}

export function extractReceiptId(input) {
  const clean = String(input ?? '').trim().toUpperCase();
  const match = clean.match(RECEIPT_RE);
  if (!match) {
    return { ok: false, receiptNo: null, dateParts: null, code: 'MALFORMED_RECEIPT' };
  }
  const receiptNo = match[1];
  return {
    ok: true,
    receiptNo,
    dateParts: decodeReceiptDateParts(receiptNo),
    code: null,
  };
}
