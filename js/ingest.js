import { extractReceiptId } from './receipt.js';

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const EAT_TZ_RE = /(z|[+-]\d{2}:?\d{2})$/i;

export function parseKesToCents(raw) {
  // Numeric inputs are already integer cents. Text inputs are KES decimal amounts.
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      throw new RangeError('Numeric amount must be a non-negative integer in cents');
    }
    return raw;
  }

  const cleaned = String(raw ?? '')
    .replace(/\bKSH\b|\bKES\b/gi, '')
    .replace(/,/g, '')
    .trim();

  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
    throw new RangeError(`Invalid KES amount: ${raw}`);
  }

  const [whole, fraction = ''] = cleaned.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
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
  let iso;
  if (compact) {
    const [, year, month, day, hour, minute, second] = compact;
    iso = `${year}-${month}-${day}T${hour}:${minute}:${second}+03:00`;
  } else {
    iso = value.replace(' ', 'T');
    if (!EAT_TZ_RE.test(iso)) iso += '+03:00';
  }

  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new RangeError(`Invalid timestamp: ${raw}`);
  const date = new Date(ms);
  if (compact) {
    const [, y, mo, d, h, mi, s] = compact;
    const eat = new Date(ms + 3 * 60 * 60 * 1000);
    if (
      eat.getUTCFullYear() !== Number(y) ||
      eat.getUTCMonth() + 1 !== Number(mo) ||
      eat.getUTCDate() !== Number(d) ||
      eat.getUTCHours() !== Number(h) ||
      eat.getUTCMinutes() !== Number(mi) ||
      eat.getUTCSeconds() !== Number(s)
    ) throw new RangeError(`Invalid timestamp: ${raw}`);
  }
  return date.toISOString().replace('Z', '+00:00');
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
  const values = Object.fromEntries(parts.map((part) => [part.type, Number(part.value)]));
  return { year: values.year, month: values.month, day: values.day };
}

function hasReceiptDateDrift(dateParts, iso) {
  if (!dateParts) return false;
  const eat = getEatDateParts(iso);
  return dateParts.year !== eat.year || dateParts.month !== eat.month || dateParts.day !== eat.day;
}

export function normalizeStatementRecord(raw, source) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'INVALID_ROW', source };
    }
    if (!['STK', 'C2B', 'STATEMENT'].includes(source)) {
      return { ok: false, code: 'UNSUPPORTED_SOURCE', source };
    }

    const receiptField = source === 'STK'
      ? raw.MpesaReceiptNumber
      : source === 'C2B'
        ? (raw.TransID ?? raw.TransId)
        : (raw['Receipt No.'] ?? raw['receipt No.'] ?? raw.receiptNo);
    const parsedReceipt = extractReceiptId(receiptField);
    if (!parsedReceipt.ok) return { ok: false, code: parsedReceipt.code, source };

    const amountField = source === 'STK'
      ? raw.Amount
      : source === 'C2B'
        ? raw.TransAmount
        : (raw['Paid In'] ?? raw.grossCents);
    const tsField = source === 'STK'
      ? raw.TransactionDate
      : source === 'C2B'
        ? raw.TransTime
        : (raw['Completion Time'] ?? raw.timestamp);

    const timestamp = normalizeEatTimestamp(tsField);
    const channel = String(raw.channel ?? (source === 'C2B' ? 'PAYBILL' : 'TILL'))
      .trim().toUpperCase();
    if (!['PAYBILL', 'TILL'].includes(channel)) {
      return { ok: false, code: 'INVALID_CHANNEL', source };
    }

    let reversalOf = null;
    if (raw.reversalOf) {
      const reversalParsed = extractReceiptId(raw.reversalOf);
      if (!reversalParsed.ok) return { ok: false, code: 'INVALID_REVERSAL_REFERENCE', source };
      reversalOf = reversalParsed.receiptNo;
    }

    const grossCents = parseKesToCents(amountField);
    const feeCents = raw.feeCents == null ? undefined : parseKesToCents(raw.feeCents);
    return {
      ok: true,
      record: {
        source,
        channel,
        receiptNo: parsedReceipt.receiptNo,
        accountRef: sanitizeCell(raw.BillRefNumber ?? raw.accountRef ?? ''),
        grossCents,
        ...(feeCents === undefined ? {} : { feeCents }),
        reversalOf,
        timestamp,
        payerMasked: maskMsisdn(raw.MSISDN ?? raw.phone),
        hasReceiptDateDrift: hasReceiptDateDrift(parsedReceipt.dateParts, timestamp),
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: error instanceof RangeError ? 'INVALID_STATEMENT_FIELD' : 'NORMALIZATION_FAILED',
      source,
      message: error.message,
    };
  }
}
