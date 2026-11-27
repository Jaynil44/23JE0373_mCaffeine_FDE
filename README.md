# PEP Brands PO Desk: FDE Technical Assignment

**Jaynil Gundecha · Admission No. 23JE0373**

A small internal tool that replaces the inbox-and-spreadsheet PO process. Creators upload a PO PDF; the tool reads it, checks the maths and duplicates, and the creator fixes anything flagged. A Finance approver (never the PO's own creator) then approves or rejects it with a reason. The server enforces every rule, and every decision is recorded.

## Live app and test logins

**URL:** https://po-approvals-23je0373.onrender.com (free tier: the first request after idling can take 30–60 s)
**Health:** https://po-approvals-23je0373.onrender.com/health

| Username | Role | Password |
|---|---|---|
| `creator1` | Creator | `PepTest@2026` |
| `creator2` | Creator | `PepTest@2026` |
| `approver1` | Approver | `PepTest@2026` |
| `lead1` | Creator + Approver | `PepTest@2026` |

The shared password is a public demo login, set by `scripts/seed.js` (override with `SEED_PASSWORD`). POs named `TEST-<number>-…` were created by `scripts/verify.sh` runs; they are left in place as examples of approved, rejected and resubmitted history. The sample-PDF drafts that the script uploads are deleted at the end, so samples 1–4 can be uploaded fresh.

## Part 1 levels

| Level | Status |
|---|---|
| **L1:** digital PDF → PO number, date, vendor, total, all checks, editable form, extraction method saved and shown | ✅ Works (samples 1–3) |
| **L2:** line items (SKU, description, qty, unit price, line total) in an editable table, wrapped descriptions merged | ✅ Works (sample 1 gives all 5 lines, with MC-027's 2-line description merged) |
| **Optional OCR** (sample 4) | ✅ Works: PO-2026-005, 4 lines, Rs. 1,91,400.00, all checks pass. About 25 s on Render's free CPU. |

Sample behaviour, checked on the live URL by `scripts/verify.sh`:
- **Sample 1:** every field and all 5 lines filled; *Totals match*.
- **Sample 2:** *"Line items add up to ₹1,24,500.00, but the PO total is ₹1,42,500.00"*; submit is blocked.
- **Sample 3 after sample 1:** *"PO number PO-2026-001 already exists"*; the draft is kept without a number and can't be submitted.
- **Sample 4:** read with OCR. If OCR fails, the app shows *"can't be read automatically"* with an empty form.

## Run locally

```bash
git clone https://github.com/Jaynil44/23JE0373_mCaffeine_FDE && cd 23JE0373_mCaffeine_FDE
npm ci
cp .env.example .env        # fill in: Supabase Session-pooler DATABASE_URL, SUPABASE_URL,
                            # SUPABASE_SERVICE_ROLE_KEY, SESSION_SECRET (any long random string)
npm run db:setup            # creates tables + the 4 users (idempotent)
npm start                   # http://localhost:3000
npm test                    # 30 unit tests (node --test), no DB needed
bash scripts/verify.sh http://localhost:3000   # 99 end-to-end checks (or no argument = live URL)
```
Supabase setup: create a **private** Storage bucket named `po-pdfs`. Render: web service on Node 22, build `npm ci --omit=dev`, start `node src/server.js`, health check path `/health`, and the env vars from `.env.example` plus `NODE_ENV=production`.

## Architecture and request journey

```mermaid
flowchart LR
  B[Browser<br/>EJS pages] -- HTTPS form posts + JWT cookie --> R[Render web service<br/>Node 22 + Express]
  R -- "pdf-parse (text layer)<br/>tesseract.js (OCR fallback)" --> R
  R -- "upload / 60 s signed link<br/>(service key, server only)" --> S[(Supabase Storage<br/>private bucket po-pdfs)]
  R -- "SQL over TLS<br/>(Session pooler)" --> D[(Supabase Postgres<br/>users · pos · line_items · action_history)]
  R -- timestamped stdout logs --> L[Render log viewer]
```

**What happens when a creator clicks "Upload"** (`src/routes/pos.js`, `POST /pos/upload`):
1. **Browser:** sends `multipart/form-data` with the PDF and the httpOnly `session` cookie.
2. **Backend, auth:** `requireLogin` verifies the JWT signature and expiry, then reloads the user from Postgres (401 if anything is wrong). `authorize('create')` requires the Creator role (403), and runs *before* the 5 MB body is read.
3. **Backend, file:** multer keeps the file in memory (5 MB limit → 413). The first bytes must be `%PDF-` (400).
4. **Backend, reading:** `extractPo` reads the text layer, scores it (see below) and parses it. If the text is unreadable it tries OCR (with a timeout). If that fails, the form stays empty for manual entry.
5. **Storage:** the original PDF is uploaded to the **private** bucket under a random key (`pos/2026/11/<uuid>.pdf`).
6. **Database:** one transaction inserts the `pos` row (DRAFT, `extraction_method`, message) and its `line_items`. If the unique constraint on `po_number` fires (Postgres `23505`), the draft is saved without a number and the user sees "already exists". If the DB write fails, the stored PDF is deleted again so no orphan is left.
7. **Response:** `303` redirect to `/pos/:id`, the review form. The checks run there on the stored data, and failing fields are highlighted. API clients sending `Accept: application/json` get `201` + JSON instead.

## Telling a readable PDF from an unreadable one, and OCR

The decision is about **whether the text makes sense, not how long it is**: sample 4 has hundreds of characters of text-layer garbage. `assessReadability` (`src/lib/parsePo.js`) calls a text layer readable only if all three hold:
- ≥ 90 % of the characters are normal letters, digits or punctuation (sample 4 scores **0.11**; samples 1–3 score **1.00**);
- ≥ 50 % of the tokens look like real words or numbers;
- ≥ 3 PO labels are found (purchase order, PO number, vendor/supplier, total, qty, date…).

**How OCR works:** a scanned PO is normally one image per page. `findEmbeddedJpegs` pulls that JPEG out of the PDF bytes, decoding the filter chain (sample 4 uses `[/ASCII85Decode /DCTDecode]`). tesseract.js then reads the image directly. That avoids rasterising the PDF, which needs canvas or poppler and a lot of RAM on Render's 512 MB.
- Settings: PSM 4 (single column of mixed-size text) and preserved spaces. With the default mode, two quantities in sample 4 were dropped or misread as "EE".
- The OCR text goes through the **same parser and the same checks**, and the page warns the user to compare every number with the PDF.
- One OCR runs at a time, with a 90 s timeout. Any failure (no single image, timeout, unreadable result) falls back to manual entry.

**Where OCR fails, and how the checks catch it:**
- **Misread digits** (8↔B, 0↔O, a dropped `1` in `1,200`): this breaks qty × price = line total, or the sum of lines = PO total, so submit is blocked.
- **Unreadable quantity cell:** the row is kept with qty empty and the warning *"quantity could not be read"*, so submit is blocked until it is filled.
- **Not supported:** multi-page scans with several images, PNG/JBIG2/CCITT images, heavy skew, handwriting, and photographed pages.

## 401 / 403 / 404 / 409, and where each check lives

All authorization decisions sit in one pure function, `authorize(action, user, po)` in **`src/lib/permissions.js`**, which is unit-tested. Every state change in `src/services/poService.js` re-reads the PO inside a transaction and calls it before writing anything.

| Rule | Code | Where |
|---|---|---|
| No / invalid / expired login | **401** | `src/middleware/auth.js:38-50` (`requireLogin`), mounted for every route after `/health` and `/login` at `src/server.js:87` |
| Approve/reject by a non-approver | **403** | `src/services/poService.js:159` and `permissions.js:52` |
| Approve/reject your own PO (even lead1) | **403** | `permissions.js:54`, repeated in SQL as `creator_id <> $2` at `poService.js:170` |
| Someone else's PO by ID (open, edit, submit, PDF link) | **404** | `permissions.js:21-33,38` (`canView`) |
| Approver tries to edit PO contents | **403** | `permissions.js:39` |
| Edit/submit while SUBMITTED or APPROVED | **409** | `permissions.js:45`, plus `WHERE status IN ('DRAFT','REJECTED')` at `poService.js:116,146` |
| Approve/reject a PO that isn't SUBMITTED, or a second approve | **409** | `permissions.js:55`, plus the atomic `UPDATE … WHERE id=$1 AND status='SUBMITTED'` at `poService.js:170` (0 rows → 409) |
| Reject without a reason | **400** | `poService.js:164` |
| Submit with failing checks | **400** | `poService.js:140` (checks re-run on DB data) |
| Lists: creators see only their own; approvers see SUBMITTED from everyone | none | `poService.js:91,97` |

**Why 404 and not 403 for someone else's PO:** a 403 would confirm that PO #42 exists and belongs to someone else, which lets anyone enumerate IDs. A 404 reveals nothing. Approvers *can* see submitted and decided POs, so when an approver tries to edit one they get an honest 403. Drafts stay private to their creator, so an approver opening someone's draft gets 404. Duplicate-number messages likewise never say whose PO it is.

**Action history** is append-only twice over: there are no update or delete routes, and a Postgres trigger rejects `UPDATE`/`DELETE` on `action_history` from any client (`db/schema.sql:65-74`). Each row records who, the action (SUBMIT / RESUBMIT / APPROVE / REJECT), the server time (`now()`) and the remark.

## Key decisions and libraries

- **Express + server-rendered EJS:** no frontend framework, so every rule lives on the server and the UI only shows or hides buttons. No starter template was used.
- **Signed JWT in an httpOnly, SameSite=Lax cookie (8 h):** no in-memory session store, so Render restarts don't log anyone out. The user and roles are re-read from the DB on every request, so a role change takes effect immediately.
- **Money as integer paise (BIGINT), dates as `DATE`:** never floats. The parser turns `₹1,24,500.00`, `Rs. 124500`, `INR 1,24,500` and `124,500` into 12450000. Dates are always day-month-year (`15-11-2026`, `15/11/2026`, `15.11.2026`, `15 Nov 2026`), stored ISO and shown as DD-MM-YYYY.
- **Duplicates are stopped by the database:** `po_number TEXT UNIQUE`, plus a CHECK that the number is trimmed and uppercased, so `po-2026-001 ` can't slip past.
- **Column-aware text extraction:** default pdf-parse output glues cells together (`50ml200₹180.00`). A custom page renderer uses each text item's x-position to put the column gaps back.
- **Libraries:**
  - express 4.21.2, ejs 3.1.10
  - bcryptjs 2.4.3 (bcrypt, cost 12; pure JS, so no native build)
  - jsonwebtoken 9.0.2, cookie-parser 1.4.7
  - pg 8.13.1, @supabase/supabase-js 2.47.10 (Storage only)
  - multer 2.0.2 (memory storage, 5 MB)
  - pdf-parse 1.1.1 (pinned)
  - tesseract.js 5.1.1 (lazy-loaded, OCR only)
  - dotenv 16.4.7
  - Tests use the built-in `node --test`.
- **Secrets** come only from env vars (`.env` is git-ignored; `.env.example` lists names). RLS is enabled with no policies, so Supabase's public REST API can't read the tables; only the server's direct Postgres connection can.

**Assumptions I made:**
- Quantities are whole numbers.
- "Within ₹1" means a difference of ≤ 100 paise.
- POs with no line items can be submitted, but are shown as "Line items not checked".
- A creator may delete their own never-submitted draft (e.g. an accidental duplicate upload); anything with history can never be deleted.
- Approvers can view decided POs read-only.

## Known limitations and next steps

- **Parser:** rule-based and tuned to the label variants and table shapes seen (2 templates). Unknown layouts may need manual entry. Next: a template registry, or an LLM extractor whose output still goes through the same checks.
- **OCR:** single-image JPEG pages only, about 25 s on the free CPU, one at a time, and synchronous within the request. Next: a background job queue, rasterising other image types, and deskew.
- **Security:** no login rate-limiting or account lockout; logout clears the cookie but a copied JWT stays valid until it expires (8 h) — next: a `token_version` column checked on each request; CSRF protection relies on SameSite=Lax cookies (no tokens). Postgres TLS is encrypted but not CA-pinned (`rejectUnauthorized:false`); next step is to pin Supabase's CA certificate.
- **Product:** no user admin, password reset, email notifications, multi-level approval or approval limits by amount.
- **Deploys:** the Render service was created through the API from the public repo, so deploys are triggered from the dashboard ("Manual Deploy") or the API rather than on push.

## Free-tier notes

- **Render** sleeps after ~15 min idle; the first request takes 30–60 s. Its disk is wiped on restart, which is fine because PDFs live in Supabase Storage and data in Postgres. RAM is 512 MB; an OCR run measured about 150 MB total process memory locally, and the live sample-4 OCR completes on the free instance.
- **Supabase** pauses free projects after about a week without activity. `/health` then returns **503** with `"db":"unreachable"`. To resume: Supabase dashboard → project `po-approvals` → **Restore project**, wait 1–2 minutes, and `/health` returns 200 again. No data is lost.

## AI usage

Built with Claude Code (Claude Opus) in a single session; the unedited export is in [`ai-session/`](ai-session/). One subagent was used for an independent code review; its report and the fixes are in the transcript. No inline autocomplete was used. Latest test runs: [`docs/verify-live-output.txt`](docs/verify-live-output.txt) (99/99 against the live URL) and [`docs/unit-test-output.txt`](docs/unit-test-output.txt) (30/30).
