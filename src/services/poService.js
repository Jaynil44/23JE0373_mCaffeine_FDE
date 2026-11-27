// Every PO read/write goes through here. Each state change:
//   1. runs in a transaction,
//   2. re-reads the PO (FOR UPDATE where we then change it),
//   3. calls authorize() from lib/permissions.js on the fresh row,
//   4. uses a conditional UPDATE ... WHERE status = ... so races cannot slip through,
//   5. writes one action_history row for submit / resubmit / approve / reject.
const db = require('../db');
const { authorize, isApprover } = require('../lib/permissions');
const { runChecks } = require('../lib/checks');
const { HttpError } = require('../errors');

const UNIQUE_VIOLATION = '23505';
const DUPLICATE_MSG = (n) => `PO number ${n} already exists. Each PO number can only be used once.`;

function enforce(decision) {
  if (!decision.ok) throw new HttpError(decision.status, decision.message);
}

async function loadPo(client, id, { forUpdate = false } = {}) {
  if (!/^\d{1,9}$/.test(String(id))) return null;
  const { rows } = await client.query(`SELECT * FROM pos WHERE id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}

async function loadLines(client, poId) {
  const { rows } = await client.query(
    'SELECT sku, description, quantity, unit_price_paise, line_total_paise FROM line_items WHERE po_id = $1 ORDER BY line_no',
    [poId],
  );
  return rows;
}

async function insertLines(client, poId, lines) {
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    await client.query(
      `INSERT INTO line_items (po_id, line_no, sku, description, quantity, unit_price_paise, line_total_paise)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [poId, i + 1, l.sku || null, l.description || null, l.quantity, l.unit_price_paise, l.line_total_paise],
    );
  }
}

// ---------- Create (upload or manual) ----------
// Returns { id, duplicateOf } . A duplicate PO number is caught by the DB unique constraint;
// the draft is then saved without a number so the upload (and its stored PDF) isn't lost.
async function createDraft(user, fields, meta) {
  enforce(authorize('create', user, null));
  const attempt = (poNumber) => db.tx(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO pos (po_number, po_date, vendor_name, total_paise, creator_id, pdf_path, original_filename,
                        extraction_method, extraction_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [poNumber, fields.po_date, fields.vendor_name, fields.total_paise, user.id, meta.pdf_path || null,
        meta.original_filename || null, meta.method, meta.message || null],
    );
    await insertLines(c, rows[0].id, fields.line_items || []);
    return rows[0].id;
  });
  try {
    return { id: await attempt(fields.po_number), duplicateOf: null };
  } catch (err) {
    if (err.code !== UNIQUE_VIOLATION || !fields.po_number) throw err;
    return { id: await attempt(null), duplicateOf: fields.po_number };
  }
}

// ---------- Read ----------
async function getPoForView(user, id) {
  const po = await loadPo(db, id);
  enforce(authorize('view', user, po));
  const [lines, history, creator] = await Promise.all([
    loadLines(db, po.id),
    db.query(
      `SELECT h.action, h.remark, h.created_at, u.display_name, u.username
       FROM action_history h JOIN users u ON u.id = h.actor_id WHERE h.po_id = $1 ORDER BY h.created_at, h.id`,
      [po.id],
    ).then((r) => r.rows),
    db.query('SELECT display_name, username FROM users WHERE id = $1', [po.creator_id]).then((r) => r.rows[0]),
  ]);
  return { po, lines, history, creator };
}

// Rule 4 + 7: creators list only their own POs; approvers see SUBMITTED POs from everyone.
async function listForUser(user) {
  const result = { mine: [], queue: [], decided: [] };
  const cols = `p.id, p.po_number, p.po_date, p.vendor_name, p.total_paise, p.status, p.creator_id,
                p.extraction_method, p.updated_at, u.display_name AS creator_name`;
  if (user.roles.includes('CREATOR')) {
    result.mine = (await db.query(
      `SELECT ${cols} FROM pos p JOIN users u ON u.id = p.creator_id WHERE p.creator_id = $1 ORDER BY p.updated_at DESC`,
      [user.id],
    )).rows;
  }
  if (isApprover(user)) {
    result.queue = (await db.query(
      `SELECT ${cols} FROM pos p JOIN users u ON u.id = p.creator_id WHERE p.status = 'SUBMITTED' ORDER BY p.updated_at ASC`,
    )).rows;
    result.decided = (await db.query(
      `SELECT ${cols} FROM pos p JOIN users u ON u.id = p.creator_id
       WHERE p.status IN ('APPROVED','REJECTED') ORDER BY p.decided_at DESC NULLS LAST LIMIT 20`,
    )).rows;
  }
  return result;
}

// ---------- Edit (DRAFT / REJECTED only) ----------
// Returns { duplicateOf } when the new PO number collided and was not saved.
async function saveEdits(user, id, fields) {
  const save = (keepNumber) => db.tx(async (c) => {
    const po = await loadPo(c, id, { forUpdate: true });
    enforce(authorize('edit', user, po));
    const number = keepNumber ? po.po_number : fields.po_number;
    const res = await c.query(
      `UPDATE pos SET po_number = $2, po_date = $3, vendor_name = $4, total_paise = $5, updated_at = now()
       WHERE id = $1 AND status IN ('DRAFT','REJECTED')`,
      [po.id, number, fields.po_date, fields.vendor_name, fields.total_paise],
    );
    if (res.rowCount !== 1) throw new HttpError(409, 'This PO is locked and can no longer be edited.');
    await c.query('DELETE FROM line_items WHERE po_id = $1', [po.id]);
    await insertLines(c, po.id, fields.line_items);
  });
  try {
    await save(false);
    return { duplicateOf: null };
  } catch (err) {
    if (err.code !== UNIQUE_VIOLATION) throw err;
    await save(true); // keep everything else the user typed, leave the old PO number
    return { duplicateOf: fields.po_number };
  }
}

// ---------- Submit / resubmit ----------
// Checks run HERE, on what is stored in the DB, whatever the browser sent or skipped.
async function submit(user, id) {
  return db.tx(async (c) => {
    const po = await loadPo(c, id, { forUpdate: true });
    enforce(authorize('submit', user, po));
    const lines = await loadLines(c, po.id);
    const checks = runChecks(po, lines);
    if (!checks.ok) {
      throw new HttpError(400, 'This PO can\'t be submitted yet. Fix the highlighted problems first.', { checks });
    }
    const action = po.status === 'REJECTED' ? 'RESUBMIT' : 'SUBMIT';
    const res = await c.query(
      `UPDATE pos SET status = 'SUBMITTED', updated_at = now() WHERE id = $1 AND status IN ('DRAFT','REJECTED')`,
      [po.id],
    );
    if (res.rowCount !== 1) throw new HttpError(409, 'This PO was already submitted.');
    await c.query('INSERT INTO action_history (po_id, actor_id, action) VALUES ($1, $2, $3)', [po.id, user.id, action]);
    return { action };
  });
}

// ---------- Approve / reject ----------
async function decide(user, id, decision, reasonRaw) {
  const action = decision === 'approve' ? 'APPROVE' : 'REJECT';
  // Rule 2 first: a non-approver gets 403 without us even looking the PO up.
  if (!isApprover(user)) throw new HttpError(403, 'Only Approvers can approve or reject POs.');
  // Only a real non-empty string counts as a reason ({"reason":{}} must not become "[object Object]").
  // eslint-disable-next-line no-control-regex
  const reason = typeof reasonRaw === 'string' ? reasonRaw.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 1000) : '';
  return db.tx(async (c) => {
    const po = await loadPo(c, id);
    enforce(authorize(decision, user, po)); // 404 / 403 own PO / 409 not SUBMITTED
    if (action === 'REJECT' && !reason) throw new HttpError(400, 'A rejection needs a reason.'); // rule 6
    // Rule 5, atomic: only one of two simultaneous clicks can move SUBMITTED -> APPROVED/REJECTED.
    // creator_id <> $2 repeats rule 3 inside the same statement.
    const res = await c.query(
      `UPDATE pos SET status = $3, decided_by = $2, decided_at = now(), updated_at = now(),
              rejection_reason = CASE WHEN $3 = 'REJECTED' THEN $4 ELSE rejection_reason END
       WHERE id = $1 AND status = 'SUBMITTED' AND creator_id <> $2`,
      [po.id, user.id, action === 'APPROVE' ? 'APPROVED' : 'REJECTED', reason || null],
    );
    if (res.rowCount !== 1) throw new HttpError(409, 'This PO has already been decided.');
    await c.query('INSERT INTO action_history (po_id, actor_id, action, remark) VALUES ($1, $2, $3, $4)',
      [po.id, user.id, action, reason || null]);
    return { action };
  });
}

// ---------- Delete a never-submitted draft (e.g. an accidental duplicate upload) ----------
async function deleteDraft(user, id) {
  return db.tx(async (c) => {
    const po = await loadPo(c, id, { forUpdate: true });
    enforce(authorize('delete', user, po));
    const h = await c.query('SELECT 1 FROM action_history WHERE po_id = $1 LIMIT 1', [po.id]);
    if (h.rowCount) throw new HttpError(409, 'This PO has history and can\'t be deleted.');
    await c.query('DELETE FROM pos WHERE id = $1 AND status = \'DRAFT\'', [po.id]);
    return { pdfPath: po.pdf_path };
  });
}

async function getPdfPath(user, id) {
  const po = await loadPo(db, id);
  enforce(authorize('view', user, po));
  if (!po.pdf_path) throw new HttpError(404, 'No PDF was uploaded for this PO.');
  return po.pdf_path;
}

module.exports = { createDraft, getPoForView, listForUser, saveEdits, submit, decide, deleteDraft, getPdfPath, DUPLICATE_MSG };
