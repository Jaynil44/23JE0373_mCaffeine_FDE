const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const { loadConfig } = require('./config');
const db = require('./db');
const storage = require('./storage');
const log = require('./logger');
const { login, logout, requireLogin } = require('./middleware/auth');
const { HttpError } = require('./errors');
const poRoutes = require('./routes/pos');

const cfg = loadConfig();
db.initDb(cfg.databaseUrl);
storage.initStorage(cfg);

const app = express();
app.set('trust proxy', 1); // Render terminates HTTPS in front of us
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  next();
});

// Request log: one timestamped line per request (no bodies, no cookies).
app.use((req, res, next) => {
  const t0 = Date.now();
  res.on('finish', () => {
    if (req.path === '/health' && res.statusCode === 200) return; // Render probes this constantly
    log.info(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - t0}ms`, req.user ? { user: req.user.username } : undefined);
  });
  next();
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use(express.urlencoded({ extended: true, limit: '200kb', parameterLimit: 5000 }));
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser(cfg.sessionSecret));

// One-shot flash message (signed cookie), shown on the next page then cleared.
app.use((req, res, next) => {
  res.locals.flash = null;
  res.locals.user = null;
  res.locals.commit = cfg.commit;
  if (req.signedCookies.flash) {
    try { res.locals.flash = JSON.parse(req.signedCookies.flash); } catch (e) { /* ignore */ }
    res.clearCookie('flash');
  }
  next();
});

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

app.get('/login', (req, res) => res.render('login', { title: 'Log in', error: null, username: '' }));

app.post('/login', async (req, res, next) => {
  try {
    const ok = await login(cfg, res, req.body.username, req.body.password);
    if (!ok) {
      log.warn('login failed', { username: String(req.body.username || '').slice(0, 50) });
      if (req.accepts(['html', 'json']) === 'json') return res.status(401).json({ error: 'Wrong username or password.' });
      return res.status(401).render('login', { title: 'Log in', error: 'Wrong username or password.', username: req.body.username || '' });
    }
    if (req.accepts(['html', 'json']) === 'json') return res.json({ ok: true });
    res.redirect(303, '/');
  } catch (e) { next(e); }
});

app.post('/logout', (req, res) => {
  logout(cfg, res);
  res.redirect(303, '/login');
});

// Everything below needs a valid login (rule 1 -> 401).
app.use(requireLogin(cfg));
app.use(poRoutes(cfg));

app.use((req, res, next) => next(new HttpError(404, 'Page not found.')));

// Friendly errors: users see a short message (and a reference id for 500s), never a stack trace.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  let status = err instanceof HttpError ? err.status : (err.status || err.statusCode || 500);
  if (err.type === 'entity.too.large') status = 413;
  let message = err instanceof HttpError ? err.message : 'Something went wrong on our side.';
  let ref = null;
  // Database unreachable (paused Supabase, wrong DATABASE_URL, pooler down): say so, as 503.
  const dbDown = ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', '57P01', '57P03', '53300', '28P01'].includes(err.code)
    || /timeout exceeded when trying to connect|Connection terminated|db ping timeout/i.test(err.message || '');
  if (status >= 500 && dbDown) status = 503;
  // Postgres data errors (22xxx: value out of range, invalid text...) mean bad input, not a server fault.
  if (status >= 500 && /^22/.test(err.code || '')) { status = 400; message = 'Some of the values entered are not valid. Please check the numbers and text, then try again.'; }
  if (status >= 500) {
    ref = crypto.randomBytes(4).toString('hex');
    message = status === 503
      ? `The database is unavailable right now, so nothing was saved. Please try again in a few minutes (reference ${ref}).`
      : `Something went wrong on our side. Please try again; if it keeps happening, quote reference ${ref}.`;
    log.error(`unhandled error ref=${ref} ${req.method} ${req.originalUrl}: ${err.message}`, { code: err.code, stack: (err.stack || '').split('\n').slice(0, 4).join(' | ') });
  } else if (status !== 401 && status !== 404) {
    log.warn(`${status} ${req.method} ${req.originalUrl}: ${message}`, req.user ? { user: req.user.username } : undefined);
  }
  if (res.headersSent) return;
  if (req.accepts(['html', 'json']) === 'json') {
    const problems = err.extra && err.extra.checks ? err.extra.checks.messages : undefined;
    return res.status(status).json({ error: message, ...(problems ? { problems } : {}), ...(ref ? { ref } : {}) });
  }
  if (status === 401) {
    return res.status(401).render('login', { title: 'Log in', error: req.cookies.session ? message : null, username: '' });
  }
  res.status(status).render('error', { title: 'Error', status, message });
});

process.on('unhandledRejection', (e) => log.error('unhandledRejection', { message: e && e.message }));

app.listen(cfg.port, () => log.info(`listening on port ${cfg.port}`, { commit: cfg.commit, ocr: cfg.ocrEnabled }));
