// Timestamped one-line logs to stdout/stderr; Render's log viewer shows them as-is.
function fmt(level, msg, meta) {
  let line = `${new Date().toISOString()} ${level} ${msg}`;
  if (meta && Object.keys(meta).length) line += ' ' + JSON.stringify(meta);
  return line;
}

module.exports = {
  info: (msg, meta) => console.log(fmt('INFO', msg, meta)),
  warn: (msg, meta) => console.warn(fmt('WARN', msg, meta)),
  error: (msg, meta) => console.error(fmt('ERROR', msg, meta)),
};
