// All configuration comes from environment variables (see .env.example). Nothing secret in code.
require('dotenv').config();

const REQUIRED = ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SESSION_SECRET'];

function loadConfig() {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    // Log names only, never values. On Render this shows in the log viewer.
    console.error(`${new Date().toISOString()} ERROR missing env vars: ${missing.join(', ')}`);
    process.exit(1);
  }
  return {
    port: Number(process.env.PORT) || 3000,
    databaseUrl: process.env.DATABASE_URL,
    supabaseUrl: process.env.SUPABASE_URL,
    supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    bucket: process.env.SUPABASE_BUCKET || 'po-pdfs',
    sessionSecret: process.env.SESSION_SECRET,
    isProd: process.env.NODE_ENV === 'production',
    ocrEnabled: process.env.OCR_ENABLED !== 'false',
    ocrTimeoutMs: Number(process.env.OCR_TIMEOUT_MS) || 90000,
    commit: (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7),
  };
}

module.exports = { loadConfig };
