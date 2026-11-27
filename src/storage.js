// Original PDFs live in a PRIVATE Supabase Storage bucket (not on Render's disk, which is wiped
// on restart). Users get a short-lived signed link, only after the same view check as the PO page.
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

let client;
let bucket;

function initStorage(cfg) {
  client = createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } });
  bucket = cfg.bucket;
}

async function uploadPdf(buffer) {
  const d = new Date();
  // Random object key: nothing guessable, nothing about the PO or user in the name.
  const key = `pos/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}.pdf`;
  const { error } = await client.storage.from(bucket).upload(key, buffer, { contentType: 'application/pdf', upsert: false });
  if (error) throw new Error(`storage upload failed: ${error.message}`);
  return key;
}

async function signedUrl(key, seconds = 60) {
  const { data, error } = await client.storage.from(bucket).createSignedUrl(key, seconds);
  if (error) throw new Error(`storage sign failed: ${error.message}`);
  return data.signedUrl;
}

async function removePdf(key) {
  const { error } = await client.storage.from(bucket).remove([key]);
  if (error) throw new Error(`storage remove failed: ${error.message}`);
}

module.exports = { initStorage, uploadPdf, signedUrl, removePdf };
