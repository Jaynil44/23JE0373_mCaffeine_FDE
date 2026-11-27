// PO checks. Run on the server when a PO page is shown, and again inside the submit
// transaction on the data stored in the DB, so whatever the browser sent cannot skip them.
// All money is integer paise. Tolerance "within ₹1" = 100 paise.
const { formatPaise } = require('./money');

const TOLERANCE_PAISE = 100;

function runChecks(po, lines) {
  const fieldErrors = {}; // header field -> message
  const lineErrors = lines.map(() => ({})); // per line: field -> message
  const messages = []; // human-readable summary

  // 1. Required fields
  if (!po.po_number || !String(po.po_number).trim()) fieldErrors.po_number = 'PO number is required.';
  if (!po.po_date) fieldErrors.po_date = 'PO date is required (DD-MM-YYYY).';
  if (!po.vendor_name || !String(po.vendor_name).trim()) fieldErrors.vendor_name = 'Vendor is required.';
  if (po.total_paise === null || po.total_paise === undefined || po.total_paise === '') {
    fieldErrors.total_paise = 'PO total is required.';
  } else if (Number(po.total_paise) <= 0) {
    fieldErrors.total_paise = 'PO total must be more than zero.';
  }

  // 2 + 3. Valid numbers and line maths
  let sum = 0;
  let sumComplete = true;
  lines.forEach((l, i) => {
    const e = lineErrors[i];
    const qty = l.quantity === null || l.quantity === undefined ? null : Number(l.quantity);
    const price = l.unit_price_paise === null || l.unit_price_paise === undefined ? null : Number(l.unit_price_paise);
    const total = l.line_total_paise === null || l.line_total_paise === undefined ? null : Number(l.line_total_paise);
    if (!l.sku && !l.description) e.description = 'SKU or description is required.';
    if (qty === null) e.quantity = 'Quantity is required (whole number).';
    else if (!(qty > 0)) e.quantity = 'Quantity must be positive.';
    if (price === null) e.unit_price_paise = 'Unit price is required.';
    else if (!(price > 0)) e.unit_price_paise = 'Unit price must be positive.';
    if (total === null) { e.line_total_paise = 'Line total is required.'; sumComplete = false; }
    else sum += total;
    if (qty > 0 && price > 0 && total !== null) {
      const expected = qty * price;
      if (Math.abs(expected - total) > TOLERANCE_PAISE) {
        e.line_total_paise = `Qty × price = ${formatPaise(expected)}, but line total says ${formatPaise(total)}.`;
      }
    }
    for (const msg of Object.values(e)) messages.push(`Line ${i + 1}: ${msg}`);
  });

  // 4. PO maths
  let lineItemsStatus;
  if (!lines.length) {
    lineItemsStatus = 'Line items not checked'; // never pass silently when there are no lines
  } else if (!sumComplete || fieldErrors.total_paise) {
    lineItemsStatus = 'Totals not compared (missing values)';
  } else if (Math.abs(sum - Number(po.total_paise)) > TOLERANCE_PAISE) {
    fieldErrors.total_paise = `Line items add up to ${formatPaise(sum)}, but the PO total is ${formatPaise(po.total_paise)}.`;
    lineItemsStatus = 'Totals do not match';
  } else {
    lineItemsStatus = 'Totals match';
  }

  for (const msg of Object.values(fieldErrors)) messages.unshift(msg);
  return {
    ok: messages.length === 0,
    fieldErrors,
    lineErrors,
    messages,
    calculatedTotalPaise: lines.length ? sum : null,
    lineItemsStatus,
  };
}

module.exports = { runChecks, TOLERANCE_PAISE };
