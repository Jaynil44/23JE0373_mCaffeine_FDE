const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { extractTextLayer, findEmbeddedJpegs } = require('../src/lib/pdfText');
const { assessReadability, parsePo } = require('../src/lib/parsePo');
const { runChecks } = require('../src/lib/checks');

const sample = (f) => fs.readFileSync(path.join(__dirname, '..', 'samples', f));
const header = (p) => ({ po_number: p.po_number, po_date: p.po_date, vendor_name: p.vendor_name, total_paise: p.total_paise });

test('sample 1: all header fields, 5 lines, wrapped description merged, checks pass', async () => {
  const { text } = await extractTextLayer(sample('sample_1_digital.pdf'));
  assert.equal(assessReadability(text).readable, true);
  const p = parsePo(text);
  assert.deepEqual(header(p), { po_number: 'PO-2026-001', po_date: '2026-11-15', vendor_name: 'ABC Industries', total_paise: 25420000 });
  assert.equal(p.line_items.length, 5);
  assert.deepEqual(p.line_items[3], {
    sku: 'MC-027', description: 'Coffee Body Scrub with Arabica Extract and Walnut Shell 250g',
    quantity: 150, unit_price_paise: 21000, line_total_paise: 3150000,
  });
  assert.deepEqual(p.line_items[4], { sku: 'HY-118', description: 'Vitamin C Face Serum 30ml', quantity: 400, unit_price_paise: 24550, line_total_paise: 9820000 });
  const c = runChecks(p, p.line_items);
  assert.equal(c.ok, true, c.messages.join('; '));
  assert.equal(c.lineItemsStatus, 'Totals match');
});

test('sample 2: "P.O. #", INR amounts, dotted date; PO total mismatch is flagged', async () => {
  const p = parsePo((await extractTextLayer(sample('sample_2_mismatch.pdf'))).text);
  assert.deepEqual(header(p), { po_number: 'PO-2026-003', po_date: '2026-11-20', vendor_name: 'XYZ Cosmetics LLP', total_paise: 14250000 });
  assert.equal(p.line_items.length, 3);
  const c = runChecks(p, p.line_items);
  assert.equal(c.ok, false);
  assert.equal(c.calculatedTotalPaise, 12450000);
  assert.match(c.fieldErrors.total_paise, /add up to ₹1,24,500\.00, but the PO total is ₹1,42,500\.00/);
});

test('sample 3: same PO number as sample 1 ("15 Nov 2026" date)', async () => {
  const p = parsePo((await extractTextLayer(sample('sample_3_resent.pdf'))).text);
  assert.equal(p.po_number, 'PO-2026-001');
  assert.equal(p.po_date, '2026-11-15');
  assert.equal(p.line_items.length, 5);
});

test('sample 4: garbled text layer is detected as unreadable (not judged by length)', async () => {
  const { text } = await extractTextLayer(sample('sample_4_garbled.pdf'));
  assert.ok(text.replace(/\s/g, '').length > 300, 'sample 4 has plenty of (garbage) text');
  const r = assessReadability(text);
  assert.equal(r.readable, false);
  assert.ok(r.normalRatio < 0.5);
  assert.equal(findEmbeddedJpegs(sample('sample_4_garbled.pdf')).length, 1, 'one page image for OCR');
  assert.equal(findEmbeddedJpegs(sample('sample_1_digital.pdf')).length, 0);
});

test('sample 4 OCR text (recorded fixture) goes through the same parser and checks', () => {
  const ocrText = fs.readFileSync(path.join(__dirname, 'fixtures', 'sample_4_ocr.txt'), 'utf8');
  assert.equal(assessReadability(ocrText).readable, true);
  const p = parsePo(ocrText);
  assert.deepEqual(header(p), { po_number: 'PO-2026-005', po_date: '2026-11-22', vendor_name: 'Green Leaf Naturals', total_paise: 19140000 });
  assert.equal(p.line_items.length, 4);
  assert.deepEqual(p.line_items[2], { sku: 'MC-042', description: 'Coffee Lip Balm 4.5g', quantity: 1200, unit_price_paise: 2850, line_total_paise: 3420000 });
  assert.equal(runChecks(p, p.line_items).ok, true);
});

test('OCR misreads are caught: unreadable qty keeps the row but blocks submit', () => {
  const text = 'Purchase Order No. Order Date\nPO-9 01/01/2026\nSUPPLIER\nAcme\nSr. Item Code Description Qty Rate Amount\n'
    + '1 HY-305 Toner 150ml EE 88.00 52,800.00\nGrand Total Rs. 52,800.00';
  const p = parsePo(text);
  assert.equal(p.line_items.length, 1);
  assert.equal(p.line_items[0].quantity, null);
  assert.match(p.warnings.join(' '), /quantity could not be read/);
  assert.equal(runChecks(p, p.line_items).ok, false);
});

test('label variants: "Order No.", "Purchase Order No.", "Grand Total"', () => {
  const t = 'PURCHASE ORDER\nOrder No. : ab-77/2026 Date: 01.02.2026\nSupplier : Foo Bar Ltd\nSKU Description Qty Price Amount\n'
    + 'MC-1 Thing 2 Rs. 10.00 Rs. 20.00\nGrand Total : Rs. 20';
  const p = parsePo(t);
  assert.equal(p.po_number, 'AB-77/2026');
  assert.equal(p.po_date, '2026-02-01');
  assert.equal(p.vendor_name, 'Foo Bar Ltd');
  assert.equal(p.total_paise, 2000);
  assert.equal(p.line_items.length, 1);
});

test('empty / near-empty text is unreadable', () => {
  assert.equal(assessReadability('').readable, false);
  assert.equal(assessReadability('   \n  ').readable, false);
  assert.equal(assessReadability('lorem ipsum dolor sit amet consectetur adipiscing elit sed do').readable, false); // words but no PO labels
});
