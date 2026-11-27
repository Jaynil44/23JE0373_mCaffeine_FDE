// Turns extracted PO text (text layer or OCR) into structured fields.
// Pure functions: no I/O, so they are unit-tested directly (test/parse.test.js).
const { parseMoneyToPaise, parseQuantity } = require('./money');
const { findDate } = require('./dates');

// ---------- Is this text readable? ----------
// Judge whether the text makes sense, not how long it is: sample 4 has hundreds of
// characters of garbage. We measure (a) the share of "normal" characters, (b) the share of
// tokens that look like real words/numbers, and (c) whether PO-ish labels appear at all.
const NORMAL_CHAR = /[A-Za-z0-9₹.,:;\/#()&%@'"+\-–—_|*\s]/;
const LABELS = [
  /purchase\s+order/i, /\bp\.?\s?o\.?\s*(number|no\b|#)/i, /order\s+(no|number|date)/i,
  /\bvendor\b|\bsupplier\b/i, /\btotal\b/i, /\bqty\b|\bquantity\b/i, /\bdate\b/i,
  /\bdescription\b/i, /\b(unit\s+)?price\b|\brate\b/i, /\bamount\b/i,
];

function assessReadability(text) {
  const t = (text || '').trim();
  const chars = [...t.replace(/\s+/g, '')];
  if (chars.length < 20) return { readable: false, reason: 'almost no text', normalRatio: 0, wordRatio: 0, labels: 0 };
  const normal = chars.filter((c) => NORMAL_CHAR.test(c)).length;
  const normalRatio = normal / chars.length;
  const tokens = t.split(/\s+/).filter(Boolean);
  const wordLike = tokens.filter((w) => /^[A-Za-z][a-z]+[.,:]?$|^[A-Z]{2,}[.,:]?$|^[₹]?[\d,]+(\.\d+)?$|^[A-Z]{1,5}-[A-Z0-9-]+$/.test(w)).length;
  const wordRatio = wordLike / tokens.length;
  const labels = LABELS.filter((re) => re.test(t)).length;
  const readable = normalRatio >= 0.9 && wordRatio >= 0.5 && labels >= 3;
  let reason = 'ok';
  if (!readable) {
    reason = normalRatio < 0.9 ? 'mostly unusual symbols (garbled text layer)'
      : wordRatio < 0.5 ? 'few real words' : 'no purchase-order labels found';
  }
  return { readable, reason, normalRatio: +normalRatio.toFixed(2), wordRatio: +wordRatio.toFixed(2), labels };
}

// ---------- Header fields ----------
const PO_LABEL = /(?:purchase\s+order|p\.?\s?o\.?|order)\s*(?:number|no\.?|#)/i;
const PO_VALUE = /([A-Z0-9][A-Z0-9\-\/]*\d[A-Z0-9\-\/]*)/i; // must contain a digit
const MONEY_TOKEN = '(?:₹|Rs\\.?|INR)?\\s?-?\\d[\\d,]*(?:\\.\\d{1,2})?';

function normalisePoNumber(s) {
  if (!s) return null;
  const v = String(s).trim().toUpperCase().replace(/\s+/g, '');
  return v || null;
}

function findPoNumber(lines) {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(PO_LABEL);
    if (!m) continue;
    const after = lines[i].slice(m.index + m[0].length);
    // Value on the same line: "PO Number : PO-2026-001" / "P.O. # : PO-2026-003"
    const inline = after.match(new RegExp('^\\s*[:#\\-]?\\s*' + PO_VALUE.source, 'i'));
    if (inline) return normalisePoNumber(inline[1]);
    // Boxed grid (sample 4): labels on one line, values on the next
    const next = (lines[i + 1] || '').match(/\b([A-Z]{1,6}[-\/][A-Z0-9\-\/]*\d[A-Z0-9\-\/]*)\b/i);
    if (next) return normalisePoNumber(next[1]);
  }
  return null;
}

function findPoDate(lines) {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/\b(?:p\.?o\.?\s*|order\s+)?date\b/i);
    if (!m) continue;
    const inline = findDate(lines[i].slice(m.index));
    if (inline) return inline;
    const next = findDate(lines[i + 1] || '');
    if (next) return next;
  }
  return findDate(lines.join('\n'));
}

function cleanVendor(v) {
  if (!v) return null;
  let s = v.split(/\s{3,}/)[0]; // OCR keeps big gaps between side-by-side boxes
  // A second "Label : value" pair on the same line ("ABC Industries Delivery : Bhiwandi ...").
  // Cut at a known label, else at the single word right before the next colon.
  s = s.replace(/\s+(?:delivery|deliver\s+to|ship\s+to|payment(?:\s+terms)?|gstin|gst|date|phone|email|contact|terms)\b.*$/i, '');
  s = s.replace(/\s+\S+\s*:.*$/, '');
  s = s.replace(/[\s:|,-]+$/, '').trim();
  return s.length >= 2 ? s : null;
}

function findVendor(lines) {
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/\b(?:vendor|supplier)(?:\s+name)?\s*[:\-]\s*(.+)$/i);
    if (m) {
      const v = cleanVendor(m[1]);
      if (v) return v;
    }
    // Heading on its own line ("SUPPLIER" / "SUPPLIER    DELIVER TO"): name is on the next line
    if (/^\s*(?:vendor|supplier)\b/i.test(lines[i]) && !/:/.test(lines[i])) {
      const v = cleanVendor(lines[i + 1] || '');
      if (v) return v;
    }
  }
  return null;
}

const TOTAL_LABEL = /\b(?:p\.?o\.?\s*total|grand\s+total|total\s+amount|net\s+total|total\s+value|total)\b/i;
function findTotal(lines) {
  // Prefer explicit labels in priority order; "Grand Total" / "PO TOTAL" over a bare "Total".
  const priority = [/p\.?o\.?\s*total/i, /grand\s+total/i, /total\s+(?:amount|value)|net\s+total/i, /\btotal\b/i];
  for (const re of priority) {
    for (const line of lines) {
      if (/sub\s*-?total/i.test(line) && !/grand/i.test(line)) continue;
      const m = line.match(re);
      if (!m) continue;
      const after = line.slice(m.index + m[0].length);
      const money = after.match(new RegExp(MONEY_TOKEN));
      if (money) {
        const p = parseMoneyToPaise(money[0]);
        if (p !== null) return p;
      }
    }
  }
  return null;
}

// ---------- Line items ----------
// Row = [optional Sr. no] SKU  description  qty  unit-price  line-total
const SKU = '([A-Z]{1,6}-?\\d{1,6}[A-Z0-9\\-]*)';
const ROW = new RegExp(
  '^(?:\\d{1,3}[.)]?\\s+)?' + SKU + '\\s+(.+?)\\s+(-?\\d[\\d,]*)\\s+(' + MONEY_TOKEN + ')\\s+(' + MONEY_TOKEN + ')\\s*$', 'i');
// Fallback when the quantity cell is unreadable (OCR): keep the row, leave qty empty for the user.
const ROW_NO_QTY = new RegExp(
  '^(?:\\d{1,3}[.)]?\\s+)?' + SKU + '\\s+(.+?)\\s+(' + MONEY_TOKEN + ')\\s+(' + MONEY_TOKEN + ')\\s*$', 'i');
const STOP = /^(?:terms|notes?|amount\s+in\s+words|authori[sz]ed|for\s+pep|signature)\b/i;

function parseLineItems(lines, warnings) {
  const items = [];
  let inTable = false;
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (TOTAL_LABEL.test(line) && new RegExp(MONEY_TOKEN + '\\s*$').test(line) && items.length) break;
    if (STOP.test(line) && items.length) break;
    let m = line.match(ROW);
    if (m) {
      inTable = true;
      items.push({
        sku: m[1].toUpperCase(),
        description: m[2].trim(),
        quantity: parseQuantity(m[3]),
        unit_price_paise: parseMoneyToPaise(m[4]),
        line_total_paise: parseMoneyToPaise(m[5]),
      });
      continue;
    }
    m = line.match(ROW_NO_QTY);
    if (m && /^[A-Z]{1,6}-?\d/i.test(m[1]) && /-/.test(m[1])) {
      inTable = true;
      items.push({
        sku: m[1].toUpperCase(),
        description: m[2].trim(),
        quantity: null,
        unit_price_paise: parseMoneyToPaise(m[3]),
        line_total_paise: parseMoneyToPaise(m[4]),
      });
      warnings.push(`Line ${items.length} (${m[1]}): quantity could not be read; please enter it.`);
      continue;
    }
    // A wrapped description: text-only line directly under an item row (sample 1, MC-027)
    if (inTable && items.length && !new RegExp(MONEY_TOKEN + '\\s*$').test(line) && line.length <= 80
      && /[A-Za-z]/.test(line) && !/:/.test(line)) {
      items[items.length - 1].description += ' ' + line;
    }
  }
  return items;
}

// Main entry: text -> { po_number, po_date, vendor_name, total_paise, line_items, warnings }
function parsePo(text) {
  // NUL / control chars from odd PDFs would be rejected by Postgres; drop them first.
  // eslint-disable-next-line no-control-regex
  const lines = String(text || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').split(/\r?\n/).map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const warnings = [];
  const result = {
    po_number: findPoNumber(lines),
    po_date: findPoDate(lines),
    vendor_name: findVendor(lines),
    total_paise: findTotal(lines),
    line_items: parseLineItems(lines, warnings),
    warnings,
  };
  for (const [k, label] of [['po_number', 'PO number'], ['po_date', 'PO date'], ['vendor_name', 'vendor'], ['total_paise', 'PO total']]) {
    if (result[k] === null) warnings.push(`Could not find the ${label} in the PDF; please enter it.`);
  }
  if (!result.line_items.length) warnings.push('No line items found in the PDF.');
  return result;
}

module.exports = { assessReadability, parsePo, normalisePoNumber };
