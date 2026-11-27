// Dates: accept 15-11-2026, 15/11/2026, 15.11.2026, 15 Nov 2026 (always day-month-year)
// and ISO 2026-11-15. Store ISO (YYYY-MM-DD), display DD-MM-YYYY.

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

const DMY_NUMERIC = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/;
const DMY_TEXT = /\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?[\s,-]+(\d{4})\b/;
const ISO = /\b(\d{4})-(\d{2})-(\d{2})\b/;

function toIso(y, m, d) {
  if (!(y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null; // rejects 31-02-2026
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// Parse a single date value (a form field). Returns ISO string or null.
function parseDate(input) {
  if (!input) return null;
  const s = String(input).trim();
  let m = s.match(new RegExp('^' + ISO.source.replace(/\\b/g, '') + '$'));
  if (m) return toIso(+m[1], +m[2], +m[3]);
  return findDate(s, true);
}

// Find the first date inside free text. Returns ISO or null.
function findDate(text, whole = false) {
  if (!text) return null;
  const s = String(text);
  const wrap = (re) => (whole ? new RegExp('^\\s*' + re.source + '\\s*$') : re);
  let m = s.match(wrap(DMY_NUMERIC));
  if (m) return toIso(+m[3], +m[2], +m[1]);
  m = s.match(wrap(DMY_TEXT));
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()] || MONTHS[m[2].toLowerCase().slice(0, 3)];
    if (mon) return toIso(+m[3], mon, +m[1]);
  }
  if (!whole) {
    m = s.match(ISO);
    if (m) return toIso(+m[1], +m[2], +m[3]);
  }
  return null;
}

// "2026-11-15" (or a Date from pg) -> "15-11-2026"
function formatDate(value) {
  if (!value) return '';
  let iso = value;
  if (value instanceof Date) {
    iso = `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(value);
}

module.exports = { parseDate, findDate, formatDate };
