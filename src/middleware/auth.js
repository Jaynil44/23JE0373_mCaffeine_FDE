// Login session = a signed JWT in an httpOnly cookie. Nothing is kept in server memory,
// so restarts/sleeps on Render don't log people out and there is no session store to run.
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { HttpError } = require('../errors');

const COOKIE = 'session';
const MAX_AGE_S = 8 * 60 * 60; // one working day
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12); // compared against for unknown usernames

function cookieOptions(cfg) {
  return {
    httpOnly: true, // not readable by page JavaScript
    sameSite: 'lax', // not sent on cross-site POSTs (basic CSRF protection)
    secure: cfg.isProd, // HTTPS only in production
    maxAge: MAX_AGE_S * 1000,
  };
}

async function login(cfg, res, username, password) {
  const { rows } = await db.query('SELECT id, password_hash FROM users WHERE username = $1', [String(username || '').trim().toLowerCase()]);
  // Always run bcrypt so response time doesn't reveal whether the username exists.
  const hash = rows[0] ? rows[0].password_hash : DUMMY_HASH;
  const ok = await bcrypt.compare(String(password || ''), hash);
  if (!rows[0] || !ok) return false;
  const token = jwt.sign({ sub: rows[0].id }, cfg.sessionSecret, { algorithm: 'HS256', expiresIn: MAX_AGE_S });
  res.cookie(COOKIE, token, cookieOptions(cfg));
  return true;
}

function logout(cfg, res) {
  res.clearCookie(COOKIE, { ...cookieOptions(cfg), maxAge: undefined });
}

// Rule 1: no valid login -> 401. The user is re-loaded from the DB on every request, so a
// role change or a deleted user takes effect immediately (the token only carries the id).
function requireLogin(cfg) {
  return async (req, res, next) => {
    try {
      const token = req.cookies[COOKIE];
      if (!token) throw new HttpError(401, 'Please log in.');
      let payload;
      try {
        payload = jwt.verify(token, cfg.sessionSecret, { algorithms: ['HS256'] });
      } catch (e) {
        throw new HttpError(401, 'Your session has expired. Please log in again.');
      }
      const { rows } = await db.query('SELECT id, username, display_name, roles FROM users WHERE id = $1', [payload.sub]);
      if (!rows[0]) throw new HttpError(401, 'Please log in.');
      req.user = rows[0];
      res.locals.user = rows[0];
      next();
    } catch (err) {
      next(err);
    }
  };
}

module.exports = { login, logout, requireLogin };
