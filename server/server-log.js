// The server's own log, kept where "Ask about this chat" (server/diagnose.js) can read it.
//
// Everything the server writes with console.log/info/warn/error still goes to stdout/stderr (so
// `docker logs` is unchanged), and is also kept: the last few thousand lines in memory and in
// <dataDir>/logs/server.log, which rolls over to server.log.1 at a few MB so it never grows forever.
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { config } from './config.js';

const MAX_LINES = 3000;
const MAX_BYTES = Number(process.env.CW_LOG_MAX_BYTES) || 4 * 1024 * 1024;
export const LOG_DIR = path.join(config.dataDir, 'logs');
export const LOG_FILE = path.join(LOG_DIR, 'server.log');

const lines = [];
let size = 0;
let installed = false;

function write(level, args) {
  const text = util.format(...args);
  const ts = Date.now();
  for (const one of text.split('\n')) {
    lines.push({ ts, level, text: one.slice(0, 4000) });
    if (lines.length > MAX_LINES) lines.shift();
  }
  const out = `${new Date(ts).toISOString()} ${level.padEnd(5)} ${text}\n`;
  try {
    if (size + out.length > MAX_BYTES) {
      fs.renameSync(LOG_FILE, LOG_FILE + '.1');
      size = 0;
    }
    fs.appendFileSync(LOG_FILE, out);
    size += out.length;
  } catch {}
}

/** Keep console output from here on. Safe to call more than once. */
export function installServerLog() {
  if (installed) return;
  installed = true;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
    size = fs.statSync(LOG_FILE).size;
  } catch {
    size = 0;
  }
  // What the previous server run wrote last, so a restart doesn't hide what led up to it.
  try {
    const prev = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).slice(-500);
    for (const l of prev) {
      const m = /^(\S+) (\w+)\s+(.*)$/.exec(l);
      if (m) lines.push({ ts: Date.parse(m[1]) || 0, level: m[2], text: m[3] });
    }
  } catch {}
  for (const level of ['log', 'info', 'warn', 'error']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => {
      orig(...args);
      write(level === 'log' ? 'info' : level, args);
    };
  }
  write('info', [`server starting (pid ${process.pid}${process.env.CW_COMMIT ? `, commit ${process.env.CW_COMMIT}` : ''})`]);
}

/**
 * Recent server log lines, newest last. grep is a case-insensitive regular expression (or plain
 * text when it isn't a valid one); since is a time in ms.
 */
export function recentLogs({ grep = '', since = 0, limit = 200, level = '' } = {}) {
  let re = null;
  if (grep) {
    try {
      re = new RegExp(grep, 'i');
    } catch {
      const g = String(grep).toLowerCase();
      re = { test: (s) => s.toLowerCase().includes(g) };
    }
  }
  const want = level === 'warn' ? new Set(['warn', 'error']) : level === 'error' ? new Set(['error']) : null;
  const out = lines.filter((l) => l.ts >= since && (!want || want.has(l.level)) && (!re || re.test(l.text)));
  return { total: out.length, lines: out.slice(-Math.max(1, Math.min(1000, limit))), file: LOG_FILE };
}
