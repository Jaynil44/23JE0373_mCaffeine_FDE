-- PO approval tool schema. Idempotent: safe to run more than once (npm run db:setup).
-- Money is BIGINT paise (never float). Dates are DATE (ISO). Times are timestamptz (server clock).

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,                       -- bcrypt
  roles         TEXT[] NOT NULL,                     -- a set: {CREATOR}, {APPROVER} or both
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT roles_valid CHECK (roles <@ ARRAY['CREATOR','APPROVER']::TEXT[] AND cardinality(roles) > 0)
);

CREATE TABLE IF NOT EXISTS pos (
  id                 SERIAL PRIMARY KEY,
  -- UNIQUE in the database itself: duplicates are stopped even if two uploads race.
  -- NULL allowed (a draft whose number is still unknown); Postgres lets many NULLs coexist.
  po_number          TEXT UNIQUE,
  po_date            DATE,
  vendor_name        TEXT,
  total_paise        BIGINT,
  status             TEXT NOT NULL DEFAULT 'DRAFT',
  creator_id         INTEGER NOT NULL REFERENCES users(id),
  pdf_path           TEXT,                           -- object key in the private Storage bucket
  original_filename  TEXT,
  extraction_method  TEXT NOT NULL DEFAULT 'manual',
  extraction_message TEXT,                           -- what the reader found / couldn't read
  rejection_reason   TEXT,                           -- latest rejection reason (full log in action_history)
  decided_by         INTEGER REFERENCES users(id),
  decided_at         TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT status_valid CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','REJECTED')),
  CONSTRAINT method_valid CHECK (extraction_method IN ('text_layer','ocr','manual')),
  -- Normalised so 'po-2026-001 ' can't sneak past the unique constraint.
  CONSTRAINT po_number_normalised CHECK (po_number IS NULL OR po_number = upper(btrim(po_number)))
);
CREATE INDEX IF NOT EXISTS pos_creator_idx ON pos(creator_id);
CREATE INDEX IF NOT EXISTS pos_status_idx ON pos(status);

CREATE TABLE IF NOT EXISTS line_items (
  id               SERIAL PRIMARY KEY,
  po_id            INTEGER NOT NULL REFERENCES pos(id) ON DELETE CASCADE,
  line_no          INTEGER NOT NULL,
  sku              TEXT,
  description      TEXT,
  quantity         INTEGER,
  unit_price_paise BIGINT,
  line_total_paise BIGINT
);
CREATE INDEX IF NOT EXISTS line_items_po_idx ON line_items(po_id);

CREATE TABLE IF NOT EXISTS action_history (
  id         BIGSERIAL PRIMARY KEY,
  po_id      INTEGER NOT NULL REFERENCES pos(id) ON DELETE RESTRICT,
  actor_id   INTEGER NOT NULL REFERENCES users(id),
  action     TEXT NOT NULL,
  remark     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),     -- server time, never from the browser
  CONSTRAINT action_valid CHECK (action IN ('SUBMIT','RESUBMIT','APPROVE','REJECT'))
);
CREATE INDEX IF NOT EXISTS action_history_po_idx ON action_history(po_id);

-- Append-only, enforced by the database too: no UPDATE or DELETE on history, from any client.
CREATE OR REPLACE FUNCTION action_history_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'action_history is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS action_history_no_change ON action_history;
CREATE TRIGGER action_history_no_change
  BEFORE UPDATE OR DELETE ON action_history
  FOR EACH ROW EXECUTE FUNCTION action_history_append_only();

-- The app talks to Postgres only from the server. Supabase exposes tables in the public schema
-- through its REST API, so turn on RLS with no policies: the anon/authenticated API roles get nothing.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE pos ENABLE ROW LEVEL SECURITY;
ALTER TABLE line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE action_history ENABLE ROW LEVEL SECURITY;
