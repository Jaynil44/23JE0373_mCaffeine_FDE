// Postgres (Supabase) connection pool.
const { Pool, types } = require('pg');
const log = require('./logger');

// Return DATE columns as plain 'YYYY-MM-DD' strings. The default turns them into JS Dates at
// local midnight, which can shift the day depending on the server's timezone.
types.setTypeParser(1082, (v) => v);
// BIGINT (paise) -> JS number. Safe: amounts stay far below 2^53 paise.
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

let pool;

function initDb(databaseUrl) {
  pool = new Pool({
    connectionString: databaseUrl,
    // Supabase requires TLS. The pooler's certificate chain isn't in Node's default store,
    // so we encrypt without CA pinning (noted as a limitation in the README).
    ssl: { rejectUnauthorized: false },
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });
  pool.on('error', (err) => log.error('pg pool error', { message: err.message, code: err.code }));
  return pool;
}

const query = (text, params) => pool.query(text, params);

// Run fn(client) inside BEGIN/COMMIT; ROLLBACK on any error.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Health probe: one round trip with a short timeout.
async function ping(timeoutMs = 3000) {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('db ping timeout')), timeoutMs); });
  try {
    await Promise.race([pool.query('SELECT 1'), t]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { initDb, query, tx, ping, getPool: () => pool };
