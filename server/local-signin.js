// Which MCP server serves a sign-in page on this machine (http://127.0.0.1:<port>/…)?
// Some MCP servers (eflow, for one) show their own username/password page on a random local port, so
// the page's address can't identify it the way a company SSO domain does: any local process can
// listen on 127.0.0.1. Instead we look at the process that is listening on that port (Linux /proc):
// walk up its parents to the one started directly by a Claude CLI this server runs, and fingerprint
// that process by its program and arguments. A saved sign-in for a local page is tied to that
// fingerprint, so it is filled only into a page served by the same MCP server command, started by
// one of our chats or MCP helpers. Not available off Linux (no /proc): local pages can't be saved there.
//
// The fingerprint changes with every new version of the server (a new commit hash or ref in its
// command), so a saved password would stop matching. When the process is one of the MCP servers in the
// user's own config (user scope, or the folder's local scope in ~/.claude.json), we also find its
// configured name, by matching its command, arguments and env against that config: the password is then
// saved for the name, which stays the same across versions. A server only a repo's .mcp.json declares
// keeps the exact fingerprint, so a repo can't claim a name and get the password of yours.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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

function pidsOfInodes(inodes) {
  const out = [];
  if (!inodes.size) return out;
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return out;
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
      if (m && inodes.has(m[1])) {
        out.push(Number(pid));
        break;
      }
    }
  }
  return out;
}

function ppidOf(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || null;
  } catch {
    return null;
  }
}

// Variables that make the same program run other code: part of the fingerprint, so starting the
// MCP server's command with, say, NODE_OPTIONS=--require evil.js gives another key.
const CODE_ENV = ['NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB', 'JAVA_TOOL_OPTIONS', 'BUN_OPTIONS', 'DENO_OPTIONS'];

function environOf(pid) {
  try {
    return Object.fromEntries(
      fs
        .readFileSync(`/proc/${pid}/environ`, 'utf8')
        .split('\0')
        .filter((kv) => kv.includes('='))
        .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])
    );
  } catch {
    return {};
  }
}
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

/** The MCP servers a Claude CLI loaded from the user's own config: [{ name, scope, config }]. */
export function userMcpServers(homeConfig, cwd) {
  const home = readJson(homeConfig) || {};
  const out = [];
  for (const [name, config] of Object.entries(home.mcpServers || {})) out.push({ name, scope: 'user', config });
  for (const [name, config] of Object.entries((cwd && home.projects?.[cwd]?.mcpServers) || {})) out.push({ name, scope: 'local', config });
  return out;
}
/** Where a CLI keeps ~/.claude.json, from its own environment (as the CLI works it out). */
export const homeConfigOf = (env) => (env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(env.HOME || os.homedir(), '.claude.json'));

// "${VAR}" and "${VAR:-default}" in a config value are expanded by the CLI: match any text there.
const valueRe = (v) => new RegExp('^' + String(v).split(/\$\{[^}]*\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^]*') + '$');
const same = (actual, configured) => actual === String(configured) || (String(configured).includes('${') && valueRe(configured).test(actual));
const bare = (c) => path.basename(String(c)).replace(/\.(exe|cmd|bat|js|mjs|cjs)$/i, '');

// Interpreters a #! line may run a configured command through (npx -> node /usr/bin/npx …).
const SHEBANG = /^(node|nodejs|bun|deno|python[\d.]*|pypy[\d.]*|bash|sh|dash|zsh|perl|ruby)$/;
// A relative path in the command or its args means other code in another folder: never named.
const relative = (a) => /^\.\.?(\/|$)/.test(a) || (a.includes('/') && !/^[/@~]/.test(a) && !a.includes(':') && /\.(js|mjs|cjs|ts|py|sh|rb|pl|jar)$/i.test(a));

/** Does a running process (argv, env) run this configured stdio MCP server? cliEnv: the env the CLI
 *  passed down, so a code-loading variable (NODE_OPTIONS…) that neither it nor the config sets refuses. */
export function runsConfig(argv, env, cfg, cliEnv = {}) {
  if (!cfg || typeof cfg !== 'object' || (cfg.type && cfg.type !== 'stdio') || !cfg.command) return false;
  const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
  const cfgEnv = cfg.env && typeof cfg.env === 'object' ? cfg.env : {};
  if (relative(String(cfg.command)) || args.some(relative)) return false;
  // The whole argv: the command itself, or one interpreter and the script the #! line named.
  let at;
  if (argv.length === args.length + 1 && same(argv[0], cfg.command)) at = 0;
  else if (argv.length === args.length + 2 && SHEBANG.test(path.basename(argv[0])) && path.isAbsolute(argv[1]) && bare(argv[1]) === bare(cfg.command)) at = 1;
  else return false;
  if (!args.every((a, i) => same(argv[at + 1 + i], a))) return false;
  for (const [k, v] of Object.entries(cfgEnv)) if (!same(env[k] ?? '', v)) return false;
  for (const k of CODE_ENV) if (k in env && !(k in cfgEnv) && env[k] !== cliEnv[k]) return false;
  return true;
}

// Names that fit a saved entry's key ("mcp:server/<name>"); others keep the exact fingerprint.
const NAME_OK = /^[\w.:-]{1,80}$/;

/** The configured MCP server a CLI (cliPid) runs as process pid: { name, folder? } or null.
 *  folder is set for a folder's local-scope server, whose name only means something in that folder. */
function configuredName(pid, cliPid, argv) {
  const cliEnv = environOf(cliPid);
  let cwd = null;
  try {
    cwd = fs.readlinkSync(`/proc/${cliPid}/cwd`);
  } catch {}
  const env = environOf(pid);
  const hits = userMcpServers(homeConfigOf(cliEnv), cwd).filter((s) => NAME_OK.test(s.name) && runsConfig(argv, env, s.config, cliEnv));
  const ids = new Set(hits.map((s) => `${s.scope}:${s.name}`));
  // Two names for the very same command and env: can't tell which one it is.
  if (ids.size !== 1) return null;
  return hits[0].scope === 'local' ? { name: hits[0].name, folder: cwd } : { name: hits[0].name };
}

function fingerprint(pid) {
  try {
    const exe = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
    const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    if (argv[argv.length - 1] === '') argv.pop();
    const env = Object.fromEntries(
      fs
        .readFileSync(`/proc/${pid}/environ`, 'utf8')
        .split('\0')
        .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])
        .filter(([k]) => CODE_ENV.includes(k))
        .sort()
    );
    const key = crypto.createHash('sha256').update(JSON.stringify([exe, argv, cwd, env])).digest('hex');
    const shown = [path.basename(argv[0] || exe), ...argv.slice(1).map((a) => (a.includes('/') ? path.basename(a) : a))].join(' ');
    return { key, command: shown.slice(0, 80), argv };
  } catch {
    return null;
  }
}

// The listening socket doesn't change while a sign-in page is open: keep its answer for a while,
// so the /proc scan runs once per page instead of on every autofill step.
const cache = new Map(); // inode -> { at, who }
const CACHE_MS = 60_000;

/**
 * The MCP server behind a local sign-in page, or null.
 * cliPids: the process ids of the Claude CLIs (chats, MCP helpers), as seen from this process.
 */
export function identifyLocalPage(url, cliPids) {
  if (process.platform !== 'linux') return null;
  const m = LOOPBACK.exec(String(url || ''));
  if (!m) return null;
  const inodes = readTcpListeners(Number(m[2] || 80));
  if (inodes.size !== 1) return null; // nobody, or more than one socket: don't guess
  const [inode] = inodes;
  const hit = cache.get(inode);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.who;
  const clis = new Set(cliPids.filter(Boolean).map(Number));
  let who = null;
  // A socket can be shared (a forking server and its workers): take the holder whose chain reaches a CLI.
  for (const pid of pidsOfInodes(inodes)) {
    let cur = pid;
    for (let i = 0; i < 40 && cur && cur > 1 && !who; i++) {
      const parent = ppidOf(cur);
      if (parent && clis.has(parent)) {
        const fp = fingerprint(cur);
        if (fp) {
          const { argv, ...rest } = fp;
          const c = configuredName(cur, parent, argv);
          who = { ...rest, pid, name: c?.name || null, folder: c?.folder || null };
        }
      }
      cur = parent;
    }
    if (who) break;
  }
  for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_MS) cache.delete(k);
  cache.set(inode, { at: Date.now(), who });
  return who;
}
