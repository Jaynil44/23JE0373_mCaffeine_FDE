// Money is stored and computed as integer paise (BigInt-safe range, never floats).
// "₹1,24,500.00", "Rs. 124500", "INR 1,24,500", "124,500" all -> 12450000.

const CURRENCY = /^(?:₹|rs\.?|inr|r\$)\s*/i;

// Returns integer paise, or null if the text is not a valid amount.
function parseMoneyToPaise(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    input = input.toFixed(2); // tolerate numeric input from JSON; converted via string, not float maths
  }
  let s = String(input).trim();
  if (!s) return null;
  let negative = false;
  if (s.startsWith('-')) { negative = true; s = s.slice(1).trim(); }
  s = s.replace(CURRENCY, '').replace(/\s+/g, '').replace(/\/-$/, ''); // "Rs. 500/-"
  if (s.startsWith('-')) { negative = true; s = s.slice(1); }
  // Commas only as digit-group separators (Indian 1,24,500 or Western 124,500)
  if (!/^\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?$|^\d+(?:\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.replace(/,/g, '').split('.');
  const paise = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  if (!Number.isSafeInteger(paise)) return null;
  return negative ? -paise : paise;
}

// Quantity: whole numbers only ("1,200" -> 1200). Returns null if invalid.
function parseQuantity(input) {
  if (input === null || input === undefined) return null;
  const s = String(input).trim().replace(/,/g, '');
  if (!/^-?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && Math.abs(n) <= 2147483647 ? n : null; // fits the INTEGER column
}

// 12450000 -> "1,24,500.00" (Indian digit grouping)
function formatPaise(paise, { symbol = true } = {}) {
  if (paise === null || paise === undefined || paise === '') return '';
  const n = BigInt(paise);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const rupees = (abs / 100n).toString();
  const p = (abs % 100n).toString().padStart(2, '0');
  const last3 = rupees.slice(-3);
  const rest = rupees.slice(0, -3);
  const grouped = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + last3 : last3;
  return (neg ? '-' : '') + (symbol ? '₹' : '') + grouped + '.' + p;
}

module.exports = { parseMoneyToPaise, parseQuantity, formatPaise };
