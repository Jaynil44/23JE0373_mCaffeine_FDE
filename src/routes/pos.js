// PO routes. Thin: parse input -> call poService (where the rules are enforced) -> respond.
// Every route here sits behind requireLogin (401). Browsers get HTML + redirects; clients that
// send "Accept: application/json" (curl, scripts/verify.sh) get JSON with the same status codes.
const express = require('express');
const multer = require('multer');
const svc = require('../services/poService');
const { extractPo } = require('../services/extract');
const storage = require('../storage');
const { parseMoneyToPaise, parseQuantity, formatPaise } = require('../lib/money');
const { parseDate, formatDate } = require('../lib/dates');
const { normalisePoNumber } = require('../lib/parsePo');
const { runChecks } = require('../lib/checks');
const { authorize } = require('../lib/permissions');
const { HttpError } = require('../errors');
const log = require('../logger');

const MAX_PDF_BYTES = 5 * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PDF_BYTES, files: 1 } });

const wantsJson = (req) => req.accepts(['html', 'json']) === 'json';
const setFlash = (res, kind, text) => res.cookie('flash', JSON.stringify({ kind, text }), { signed: true, httpOnly: true, sameSite: 'lax', maxAge: 60000 });

// Turn the edit form into typed values. Unparseable input becomes null (then flagged by the
// checks) and is reported back so the user knows why a field emptied.
// Only plain strings count as input: arrays/objects (po_number[]=x, JSON {"a":{}}) become ''.
// Control characters (incl. NUL, which Postgres rejects) are removed and length is capped.
function text(v, max = 500) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}
const echo = (v) => (v.length > 40 ? v.slice(0, 40) + '…' : v); // never copy long input into messages/cookies

function parseForm(body) {
  const notes = [];
  const dateIn = text(body.po_date, 100);
  const poDate = parseDate(dateIn);
  if (dateIn && !poDate) notes.push(`Date "${echo(dateIn)}" wasn't understood; use DD-MM-YYYY.`);
  const totalIn = text(body.total, 100);
  const total = parseMoneyToPaise(totalIn);
  if (totalIn && total === null) notes.push(`PO total "${echo(totalIn)}" isn't a valid amount.`);
  const rawLines = (Array.isArray(body.lines) ? body.lines : Object.values(body.lines && typeof body.lines === 'object' ? body.lines : {})).slice(0, 200);
  const lineItems = [];
  for (const raw of rawLines) {
    if (!raw || typeof raw !== 'object') continue;
    const l = { sku: text(raw.sku, 64), description: text(raw.description, 500), quantity: text(raw.quantity, 30), unit_price: text(raw.unit_price, 30), line_total: text(raw.line_total, 30) };
    if (!Object.values(l).some(Boolean)) continue;
    const n = lineItems.length + 1;
    const item = {
      sku: l.sku.toUpperCase() || null,
      description: l.description || null,
      quantity: parseQuantity(l.quantity),
      unit_price_paise: parseMoneyToPaise(l.unit_price),
      line_total_paise: parseMoneyToPaise(l.line_total),
    };
    if (l.quantity && item.quantity === null) notes.push(`Line ${n}: quantity "${echo(l.quantity)}" must be a whole number up to 2,147,483,647.`);
    if (l.unit_price && item.unit_price_paise === null) notes.push(`Line ${n}: unit price "${echo(l.unit_price)}" isn't a valid amount.`);
    if (l.line_total && item.line_total_paise === null) notes.push(`Line ${n}: line total "${echo(l.line_total)}" isn't a valid amount.`);
    lineItems.push(item);
  }
  return {
    fields: {
      po_number: normalisePoNumber(text(body.po_number, 64)),
      po_date: poDate,
      vendor_name: text(body.vendor_name, 200) || null,
      total_paise: total,
      line_items: lineItems,
    },
    notes,
  };
}

async function renderPo(req, res, id, { status = 200, banner = null } = {}) {
  const { po, lines, history, creator } = await svc.getPoForView(req.user, id);
  const checks = runChecks(po, lines);
  res.status(status).render('po', {
    title: po.po_number || `Draft #${po.id}`,
    po, lines, history, creator, checks, banner,
    canEdit: authorize('edit', req.user, po).ok,
    canDelete: authorize('delete', req.user, po).ok && !history.length,
    canDecide: authorize('approve', req.user, po).ok,
    ownPoAwaitingOthers: po.status === 'SUBMITTED' && Number(po.creator_id) === Number(req.user.id) && req.user.roles.includes('APPROVER'),
    formatPaise, formatDate,
  });
}

module.exports = function poRoutes(cfg) {
  const r = express.Router();

  r.get('/', async (req, res, next) => {
    try {
      const lists = await svc.listForUser(req.user);
      if (wantsJson(req)) return res.json(lists);
      res.render('dashboard', { title: 'Purchase orders', lists, formatPaise, formatDate });
    } catch (e) { next(e); }
  });

  r.get('/pos/new', (req, res, next) => {
    try {
      const d = authorize('create', req.user, null);
      if (!d.ok) throw new HttpError(d.status, d.message);
      res.render('upload', { title: 'New PO', ocrEnabled: cfg.ocrEnabled });
    } catch (e) { next(e); }
  });

  // Upload journey: browser -> multer (memory, 5 MB) -> PDF check -> read text/OCR ->
  // Supabase Storage (original PDF) -> Postgres (draft + lines) -> redirect to review form.
  r.post('/pos/upload', (req, res, next) => {
    const d = authorize('create', req.user, null);
    if (!d.ok) return next(new HttpError(d.status, d.message)); // before reading 5 MB of body
    upload.single('pdf')(req, res, async (err) => {
      try {
        if (err) {
          if (err.code === 'LIMIT_FILE_SIZE') throw new HttpError(413, 'That file is larger than 5 MB.');
          throw new HttpError(400, 'Upload failed. Please choose one PDF file.');
        }
        if (!req.file) throw new HttpError(400, 'Please choose a PDF file to upload.');
        if (req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new HttpError(400, 'That file is not a PDF.');
        const t0 = Date.now();
        const result = await extractPo(req.file.buffer, cfg);
        const pdfPath = await storage.uploadPdf(req.file.buffer);
        let created;
        try {
          created = await svc.createDraft(req.user, result.parsed, {
            pdf_path: pdfPath,
            original_filename: req.file.originalname.slice(0, 200),
            method: result.method,
            message: result.message,
          });
        } catch (dbErr) {
          storage.removePdf(pdfPath).catch((e) => log.warn('orphan PDF cleanup failed', { message: e.message }));
          throw dbErr;
        }
        log.info('PO uploaded', { po: created.id, user: req.user.username, method: result.method, duplicate: !!created.duplicateOf, ms: Date.now() - t0 });
        if (created.duplicateOf) {
          setFlash(res, 'error', `${svc.DUPLICATE_MSG(created.duplicateOf)} This upload was kept as a draft without a PO number. If it is a re-sent copy, delete this draft.`);
        }
        if (wantsJson(req)) {
          return res.status(201).json({ id: created.id, extraction_method: result.method, duplicate_of: created.duplicateOf, parsed: result.parsed, message: result.message });
        }
        res.redirect(303, `/pos/${created.id}`);
      } catch (e) { next(e); }
    });
  });

  // Manual entry (no PDF, or the creator prefers typing)
  r.post('/pos/manual', async (req, res, next) => {
    try {
      const created = await svc.createDraft(req.user, { po_number: null, po_date: null, vendor_name: null, total_paise: null, line_items: [] },
        { method: 'manual', message: 'Entered by hand.' });
      if (wantsJson(req)) return res.status(201).json({ id: created.id });
      res.redirect(303, `/pos/${created.id}`);
    } catch (e) { next(e); }
  });

  r.get('/pos/:id', async (req, res, next) => {
    try {
      if (wantsJson(req)) {
        const data = await svc.getPoForView(req.user, req.params.id);
        return res.json({ ...data, checks: runChecks(data.po, data.lines) });
      }
      await renderPo(req, res, req.params.id);
    } catch (e) { next(e); }
  });

  // Save edits; intent=submit also submits after saving.
  r.post('/pos/:id', async (req, res, next) => {
    try {
      const { fields, notes } = parseForm(req.body);
      const { duplicateOf } = await svc.saveEdits(req.user, req.params.id, fields);
      const problems = [...notes];
      if (duplicateOf) problems.unshift(`${svc.DUPLICATE_MSG(duplicateOf)} The PO number was not changed.`);
      if (req.body.intent === 'submit' && !problems.length) {
        return submitAndRespond(req, res);
      }
      if (wantsJson(req)) return res.status(problems.length ? 400 : 200).json({ ok: !problems.length, problems });
      if (problems.length) setFlash(res, 'error', problems.join(' '));
      else setFlash(res, 'ok', req.body.intent === 'submit' ? 'Saved.' : 'Draft saved.');
      res.redirect(303, `/pos/${req.params.id}`);
    } catch (e) { next(e); }
  });

  async function submitAndRespond(req, res) {
    try {
      const { action } = await svc.submit(req.user, req.params.id);
      if (wantsJson(req)) return res.json({ ok: true, status: 'SUBMITTED', action });
      setFlash(res, 'ok', action === 'RESUBMIT' ? 'Resubmitted for approval.' : 'Submitted for approval.');
      res.redirect(303, `/pos/${req.params.id}`);
    } catch (e) {
      if (e.status === 400 && e.extra.checks && !wantsJson(req)) {
        return renderPo(req, res, req.params.id, { status: 400, banner: e.message });
      }
      throw e;
    }
  }

  r.post('/pos/:id/submit', (req, res, next) => submitAndRespond(req, res).catch(next));

  for (const decision of ['approve', 'reject']) {
    r.post(`/pos/:id/${decision}`, async (req, res, next) => {
      try {
        const { action } = await svc.decide(req.user, req.params.id, decision, req.body.reason);
        log.info(`PO ${action}`, { po: req.params.id, user: req.user.username });
        if (wantsJson(req)) return res.json({ ok: true, status: action === 'APPROVE' ? 'APPROVED' : 'REJECTED' });
        setFlash(res, 'ok', action === 'APPROVE' ? 'PO approved.' : 'PO rejected and sent back to its creator.');
        res.redirect(303, `/pos/${req.params.id}`);
      } catch (e) { next(e); }
    });
  }

  r.post('/pos/:id/delete', async (req, res, next) => {
    try {
      const { pdfPath } = await svc.deleteDraft(req.user, req.params.id);
      if (pdfPath) storage.removePdf(pdfPath).catch((e) => log.warn('PDF delete failed', { message: e.message }));
      if (wantsJson(req)) return res.json({ ok: true });
      setFlash(res, 'ok', 'Draft deleted.');
      res.redirect(303, '/');
    } catch (e) { next(e); }
  });

  // Original PDF: same view check as the PO page, then a 60-second signed link to the private bucket.
  r.get('/pos/:id/pdf', async (req, res, next) => {
    try {
      const key = await svc.getPdfPath(req.user, req.params.id);
      res.redirect(302, await storage.signedUrl(key, 60));
    } catch (e) { next(e); }
  });

  return r;
};
