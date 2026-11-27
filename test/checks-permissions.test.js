const test = require('node:test');
const assert = require('node:assert/strict');
const { runChecks } = require('../src/lib/checks');
const { authorize, canView } = require('../src/lib/permissions');

const header = { po_number: 'PO-1', po_date: '2026-11-15', vendor_name: 'ABC', total_paise: 12450000 };
const line = (q, p, t) => ({ sku: 'MC-001', description: 'x', quantity: q, unit_price_paise: p, line_total_paise: t });

// ---------- checks ----------
test('valid PO passes', () => {
  const c = runChecks(header, [line(500, 12000, 6000000), line(300, 9500, 2850000), line(200, 18000, 3600000)]);
  assert.equal(c.ok, true);
  assert.equal(c.lineItemsStatus, 'Totals match');
});

test('required header fields', () => {
  const c = runChecks({ po_number: '', po_date: null, vendor_name: ' ', total_paise: null }, []);
  assert.equal(c.ok, false);
  assert.deepEqual(Object.keys(c.fieldErrors).sort(), ['po_date', 'po_number', 'total_paise', 'vendor_name']);
});

test('qty and unit price must be positive', () => {
  const c = runChecks({ ...header, total_paise: 0 }, [line(0, 100, 0), line(1, -100, -100)]);
  assert.match(c.lineErrors[0].quantity, /positive/);
  assert.match(c.lineErrors[1].unit_price_paise, /positive/);
});

test('line maths within ₹1 (100 paise)', () => {
  assert.equal(runChecks({ ...header, total_paise: 6000100 }, [line(500, 12000, 6000100)]).ok, true); // off by exactly ₹1
  const c = runChecks({ ...header, total_paise: 6000101 }, [line(500, 12000, 6000101)]); // off by ₹1.01
  assert.match(c.lineErrors[0].line_total_paise, /Qty × price = ₹60,000\.00/);
});

test('PO maths: ₹1,42,500 printed vs ₹1,24,500 in lines is flagged', () => {
  const c = runChecks({ ...header, total_paise: 14250000 }, [line(500, 12000, 6000000), line(300, 9500, 2850000), line(200, 18000, 3600000)]);
  assert.equal(c.ok, false);
  assert.equal(c.lineItemsStatus, 'Totals do not match');
  assert.match(c.fieldErrors.total_paise, /₹1,24,500\.00.*₹1,42,500\.00/);
});

test('no line items -> "Line items not checked", never a silent pass', () => {
  const c = runChecks(header, []);
  assert.equal(c.lineItemsStatus, 'Line items not checked');
  assert.equal(c.calculatedTotalPaise, null);
});

// ---------- permissions ----------
const creator1 = { id: 1, roles: ['CREATOR'] };
const creator2 = { id: 2, roles: ['CREATOR'] };
const approver1 = { id: 3, roles: ['APPROVER'] };
const lead1 = { id: 4, roles: ['CREATOR', 'APPROVER'] };
const po = (status, creator = 1) => ({ id: 10, status, creator_id: creator });

test('creators see only their own POs (others -> 404, not revealed)', () => {
  assert.equal(authorize('view', creator1, po('DRAFT')).ok, true);
  assert.equal(authorize('view', creator2, po('DRAFT')).status, 404);
  assert.equal(authorize('view', creator2, po('SUBMITTED')).status, 404);
  assert.equal(authorize('edit', creator2, po('DRAFT')).status, 404);
  assert.equal(authorize('submit', creator2, po('DRAFT')).status, 404);
});

test('approvers see submitted/decided POs from everyone, but not drafts', () => {
  assert.equal(canView(approver1, po('SUBMITTED')), true);
  assert.equal(canView(approver1, po('APPROVED')), true);
  assert.equal(canView(approver1, po('DRAFT')), false);
});

test('approvers never edit PO contents', () => {
  assert.equal(authorize('edit', approver1, po('SUBMITTED')).status, 403);
  assert.equal(authorize('edit', approver1, po('REJECTED')).status, 403);
});

test('edit only while DRAFT or REJECTED; SUBMITTED/APPROVED locked (409)', () => {
  assert.equal(authorize('edit', creator1, po('DRAFT')).ok, true);
  assert.equal(authorize('edit', creator1, po('REJECTED')).ok, true);
  assert.equal(authorize('edit', creator1, po('SUBMITTED')).status, 409);
  assert.equal(authorize('edit', creator1, po('APPROVED')).status, 409);
  assert.equal(authorize('submit', creator1, po('SUBMITTED')).status, 409);
});

test('only approvers decide (403 for creators)', () => {
  assert.equal(authorize('approve', creator2, po('SUBMITTED')).status, 403);
  assert.equal(authorize('reject', creator1, po('SUBMITTED')).status, 403);
  assert.equal(authorize('approve', approver1, po('SUBMITTED')).ok, true);
});

test('nobody decides their own PO, even with both roles (lead1)', () => {
  assert.equal(authorize('approve', lead1, po('SUBMITTED', 4)).status, 403);
  assert.equal(authorize('reject', lead1, po('SUBMITTED', 4)).status, 403);
  assert.equal(authorize('approve', lead1, po('SUBMITTED', 1)).ok, true);
});

test('only SUBMITTED can be decided (second approve -> 409)', () => {
  assert.equal(authorize('approve', approver1, po('APPROVED')).status, 409);
  assert.equal(authorize('reject', approver1, po('REJECTED')).status, 409);
  assert.equal(authorize('approve', approver1, po('DRAFT')).status, 404); // a draft isn't visible to approvers
});

test('only Creators create; only never-submitted drafts can be deleted', () => {
  assert.equal(authorize('create', approver1, null).status, 403);
  assert.equal(authorize('create', lead1, null).ok, true);
  assert.equal(authorize('delete', creator1, po('DRAFT')).ok, true);
  assert.equal(authorize('delete', creator1, po('REJECTED')).status, 409);
});
