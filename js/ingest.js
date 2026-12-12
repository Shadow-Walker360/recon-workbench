import { extractReceiptId } from './receipt.js';

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const EAT_TZ_RE = /(z|[+-]\d{2}:?\d{2})$/i;

export function parseKesToCents(raw) {
  if (Number.isSafeInteger(raw) && raw >= 0) return raw;
  const cleaned = String(raw ?? '')
    .replace(/\bKSH\b|\bKES\b/gi, '')
    .replace(/,/g, '')
    .trim();

  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    throw new RangeError(`Invalid KES amount: ${raw}`);
  }

  const [whole, frac = ''] = cleaned.split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`Amount exceeds safe integer range: ${raw}`);
  }
  return cents;
}

export { parseKesToCents as parsekeysToCents };

export function normalizeEatTimestamp(raw) {
  const value = String(raw ?? '').trim();
  if (!value) throw new RangeError('Missing timestamp');

  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (compact) {
    const [, y, mo, d, h, mi, sec] = compact;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${sec}+03:00`;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) {
      const check = new Date(ms + 3 * 3600_000);
      if (
        check.getUTCFullYear() === Number(y) &&
        check.getUTCMonth() + 1 === Number(mo) &&
        check.getUTCDate() === Number(d) &&
        check.getUTCHours() === Number(h) &&
        check.getUTCMinutes() === Number(mi) &&
        check.getUTCSeconds() === Number(sec)
      ) {
        return iso;
      }
    }
    throw new RangeError(`invalid timestamp: ${raw}`);
  }

  let iso = value.replace(' ', 'T');
  if (!EAT_TZ_RE.test(iso)) iso += '+03:00';

  if (Number.isNaN(Date.parse(iso))) {
    throw new RangeError(`invalid timestamp: ${raw}`);
  }
  return iso;
}

export function maskMsisdn(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length < 7) return 'UNKNOWN';
  return `${digits.slice(0, 4)}***${digits.slice(-3)}`;
}

export function sanitizeCell(raw) {
  const value = String(raw ?? '').trim();
  return FORMULA_PREFIX_RE.test(value) ? `'${value}` : value;
}

function getEatDateParts(iso) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));

  const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
  return { year: map.year, month: map.month, day: map.day };
}

function hasReceiptDateDrift(dateParts, iso) {
  if (!dateParts) return false;
  const eat = getEatDateParts(iso);
  return (
    dateParts.year !== eat.year ||
    dateParts.month !== eat.month ||
    dateParts.day !== eat.day
  );
}

export function normalizeStatementRecord(raw, source) {
  const receiptField =
    source === 'STK'
      ? raw.MpesaReceiptNumber
      : source === 'C2B'
        ? (raw.TransID ?? raw.TransId)
        : (raw['Receipt No.'] ?? raw['receipt No.'] ?? raw.receiptNo);

  const parsedReceipt = extractReceiptId(receiptField);
  if (!parsedReceipt.ok) {
    return { ok: false, code: parsedReceipt.code, source };
  }

  const amountField =
    source === 'STK'
      ? raw.Amount
      : source === 'C2B'
        ? raw.TransAmount
        : (raw['Paid In'] ?? raw.grossCents);

  const tsField =
    source === 'STK'
      ? raw.TransactionDate
      : source === 'C2B'
        ? raw.TransTime
        : (raw['Completion Time'] ?? raw.timestamp);

  const timestamp = normalizeEatTimestamp(tsField);
  const channel = String(raw.channel ?? (source === 'C2B' ? 'PAYBILL' : 'TILL'))
    .trim()
    .toUpperCase();

  const reversalParsed = raw.reversalOf ? extractReceiptId(raw.reversalOf) : null;

  return {
    ok: true,
    record: {
      source,
      channel,
      receiptNo: parsedReceipt.receiptNo,
      accountRef: sanitizeCell(raw.BillRefNumber ?? raw.accountRef ?? ''),
      grossCents: parseKesToCents(amountField),
      feeCents: raw.feeCents == null ? undefined : parseKesToCents(raw.feeCents),
      reversalOf: reversalParsed?.ok ? reversalParsed.receiptNo : null,
      timestamp,
      payerMasked: maskMsisdn(raw.MSISDN ?? raw.phone),
      hasReceiptDateDrift: hasReceiptDateDrift(parsedReceipt.dateParts, timestamp),
    },
  };
}
