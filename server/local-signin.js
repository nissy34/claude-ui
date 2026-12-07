// Which MCP server serves a sign-in page on this machine (http://127.0.0.1:<port>/…)?
// Some MCP servers (eflow, for one) show their own username/password page on a random local port, so
// the page's address can't identify it the way a company SSO domain does: any local process can
// listen on 127.0.0.1. Instead we look at the process that is listening on that port (Linux /proc):
// walk up its parents to the one started directly by a Claude CLI this server runs, and fingerprint
// that process by its program and arguments. A saved sign-in for a local page is tied to that
// fingerprint, so it is filled only into a page served by the same MCP server command, started by
// one of our chats or MCP helpers. Not available off Linux (no /proc): local pages can't be saved there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?\//i;
export const isLocalPage = (u) => LOOPBACK.test(String(u || ''));

function readTcpListeners(port) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 10 || c[3] !== '0A') continue; // LISTEN
      const [addr, p] = c[1].split(':');
      if (p !== hex) continue;
      // 127.0.0.1, 0.0.0.0, ::1, :: (and ::ffff:127.0.0.1)
      if (!/^(0100007F|00000000|0{24}01000000|0{32}|0{16}FFFF00000100007F|0{16}0000FFFF0100007F)$/i.test(addr)) continue;
      inodes.add(c[9]);
    }
  }
  return inodes;
}

function pidOfInodes(inodes) {
  if (!inodes.size) return null;
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return null;
  }
  for (const pid of pids) {
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let l;
      try {
        l = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const m = /^socket:\[(\d+)\]$/.exec(l);
      if (m && inodes.has(m[1])) return Number(pid);
    }
  }
  return null;
}

function ppidOf(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || null;
  } catch {
    return null;
  }
}

function fingerprint(pid) {
  try {
    const exe = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((x, i, a) => x !== '' || i < a.length - 1);
    const key = crypto.createHash('sha256').update(JSON.stringify([exe, argv])).digest('hex');
    const shown = [path.basename(argv[0] || exe), ...argv.slice(1).map((a) => (a.includes('/') ? path.basename(a) : a))].join(' ');
    return { key, command: shown.slice(0, 80) };
  } catch {
    return null;
  }
}

/**
 * The MCP server behind a local sign-in page, or null.
 * cliPids: the process ids of the Claude CLIs this server runs (chats, MCP helpers).
 */
export function identifyLocalPage(url, cliPids) {
  if (process.platform !== 'linux') return null;
  const m = LOOPBACK.exec(String(url || ''));
  if (!m) return null;
  const port = Number(m[2] || 80);
  const pid = pidOfInodes(readTcpListeners(port));
  if (!pid) return null;
  const clis = new Set(cliPids.filter(Boolean).map(Number));
  let cur = pid;
  for (let i = 0; i < 40 && cur && cur > 1; i++) {
    const parent = ppidOf(cur);
    if (parent && clis.has(parent)) {
      const fp = fingerprint(cur);
      return fp && { ...fp, pid };
    }
    cur = parent;
  }
  return null;
}
