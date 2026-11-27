// Creates the schema and the four test users. Idempotent.
// Usage: npm run db:setup   (reads DATABASE_URL from .env)
//
// The shared test password is intentionally public (it is listed in the README for reviewers).
// It is a demo login, not a secret. Override with SEED_PASSWORD if you want a different one.
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { loadConfig } = require('../src/config');
const { initDb } = require('../src/db');

const PASSWORD = process.env.SEED_PASSWORD || 'PepTest@2026';
const USERS = [
  { username: 'creator1', display_name: 'Creator One', roles: ['CREATOR'] },
  { username: 'creator2', display_name: 'Creator Two', roles: ['CREATOR'] },
  { username: 'approver1', display_name: 'Approver One (Finance)', roles: ['APPROVER'] },
  { username: 'lead1', display_name: 'Lead One (Creator + Approver)', roles: ['CREATOR', 'APPROVER'] },
];

(async () => {
  const cfg = loadConfig();
  const pool = initDb(cfg.databaseUrl);
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8'));
    console.log('Schema applied.');
    const hash = await bcrypt.hash(PASSWORD, 12);
    for (const u of USERS) {
      await pool.query(
        `INSERT INTO users (username, display_name, password_hash, roles) VALUES ($1, $2, $3, $4)
         ON CONFLICT (username) DO UPDATE SET display_name = EXCLUDED.display_name,
           password_hash = EXCLUDED.password_hash, roles = EXCLUDED.roles`,
        [u.username, u.display_name, hash, u.roles],
      );
      console.log(`User ${u.username} (${u.roles.join('+')}) ready.`);
    }
  } finally {
    await pool.end();
  }
})().catch((e) => {
  console.error('Seed failed:', e.message);
  process.exit(1);
});
