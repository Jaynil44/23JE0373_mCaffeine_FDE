const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMoneyToPaise, parseQuantity, formatPaise } = require('../src/lib/money');
const { parseDate, findDate, formatDate } = require('../src/lib/dates');

test('all money formats from the brief parse to the same integer paise', () => {
  for (const s of ['₹1,24,500.00', 'Rs. 124500', 'INR 1,24,500', '124,500', 'Rs 1,24,500.00', '₹ 124500.0', '124500']) {
    assert.equal(parseMoneyToPaise(s), 12450000, s);
  }
});

test('money keeps paise exactly (no float drift)', () => {
  assert.equal(parseMoneyToPaise('₹245.50'), 24550);
  assert.equal(parseMoneyToPaise('0.10'), 10);
  assert.equal(parseMoneyToPaise('19,99,999.99'), 199999999);
  assert.equal(parseMoneyToPaise('Rs. 500/-'), 50000);
});

test('invalid money is rejected, negatives are kept negative for the checks to flag', () => {
  for (const s of ['', 'abc', '1.234', '12,34,5', '1..2', null, undefined]) assert.equal(parseMoneyToPaise(s), null, String(s));
  assert.equal(parseMoneyToPaise('-120.00'), -12000);
});

test('quantity is a whole number, commas allowed', () => {
  assert.equal(parseQuantity('1,200'), 1200);
  assert.equal(parseQuantity('500'), 500);
  assert.equal(parseQuantity('2.5'), null);
  assert.equal(parseQuantity('EE'), null);
  assert.equal(parseQuantity('3000000000'), null); // larger than the INTEGER column
  assert.equal(parseQuantity('2147483647'), 2147483647);
});

test('formatPaise uses Indian grouping', () => {
  assert.equal(formatPaise(12450000), '₹1,24,500.00');
  assert.equal(formatPaise(25420000), '₹2,54,200.00');
  assert.equal(formatPaise(9500, { symbol: false }), '95.00');
  assert.equal(formatPaise(1000000000), '₹1,00,00,000.00');
});

test('all date formats from the brief are day-month-year and store as ISO', () => {
  for (const s of ['15-11-2026', '15/11/2026', '15.11.2026', '15 Nov 2026', '15 November 2026', '15-Nov-2026', '2026-11-15']) {
    assert.equal(parseDate(s), '2026-11-15', s);
  }
  assert.equal(parseDate('05/01/2026'), '2026-01-05'); // 5 Jan, not May 1
});

test('impossible dates are rejected', () => {
  for (const s of ['31-02-2026', '15-13-2026', 'tomorrow', '']) assert.equal(parseDate(s), null, s);
});

test('dates are found inside text and shown as DD-MM-YYYY', () => {
  assert.equal(findDate('PO Date : 20.11.2026'), '2026-11-20');
  assert.equal(formatDate('2026-11-15'), '15-11-2026');
});
