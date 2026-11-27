const express = require('express');
const { loadConfig } = require('./config');
const db = require('./db');
const log = require('./logger');

const cfg = loadConfig();
db.initDb(cfg.databaseUrl);
const app = express();

// /health: 200 only when the app is up AND the database answers; 503 otherwise.
app.get('/health', async (req, res) => {
  try {
    await db.ping();
    res.json({ status: 'ok', db: 'ok', commit: cfg.commit, uptime_s: Math.round(process.uptime()) });
  } catch (err) {
    log.error('health check failed', { message: err.message, code: err.code });
    res.status(503).json({ status: 'error', db: 'unreachable', commit: cfg.commit });
  }
});

app.get('/', (req, res) => res.send('PEP Brands PO tool: hello world'));

app.listen(cfg.port, () => log.info(`listening on port ${cfg.port}`, { commit: cfg.commit }));
