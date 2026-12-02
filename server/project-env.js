// A project's environment for its threads: plain variables (in project.json), secrets (encrypted
// in secrets.json next to it, never sent back to the browser) and a setup script that runs in each
// new thread's folder before Claude starts there.
//
// Secrets are encrypted with AES-256-GCM under a key derived from the server's secret
// (CW_SECRET or ~/.claude-web/secret). That keeps them out of project.json, backups of the
// project folder, the API and the UI. It is not a vault: the key lives on the same machine, and a
// thread's processes see the values as ordinary environment variables.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { parseEnv } from './environments.js';
import { claudeEnv } from './gateway.js';

const SECRETS_FILE = 'secrets.json';
export const SETUP_MAX = 16_000;
const SETUP_TIMEOUT_MS = Number(process.env.CW_SETUP_TIMEOUT_MS) || 20 * 60_000;
const LOG_KEEP = 256 * 1024;

let keyCache = null;
function key() {
  if (!keyCache) keyCache = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(config.secret), Buffer.from('cw-project-secrets'), Buffer.from('v1'), 32));
  return keyCache;
}

export function seal(plain, name) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  c.setAAD(Buffer.from(name));
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64url')}:${c.getAuthTag().toString('base64url')}:${ct.toString('base64url')}`;
}

export function unseal(box, name) {
  const [v, iv, tag, ct] = String(box).split(':');
  if (v !== 'v1') throw new Error('unknown format');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
  d.setAAD(Buffer.from(name));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
}

function readBoxes(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, SECRETS_FILE), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

/** Names of the project's secrets, and whether each can still be decrypted (it can't after CW_SECRET changes). */
export function secretNames(dir) {
  return Object.entries(readBoxes(dir))
    .map(([name, box]) => {
      let readable = true;
      try {
        unseal(box, name);
      } catch {
        readable = false;
      }
      return { name, readable };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The secrets' values, for a thread's process. Ones that can't be decrypted are left out. */
export function readSecrets(dir) {
  const out = {};
  for (const [name, box] of Object.entries(readBoxes(dir))) {
    try {
      out[name] = unseal(box, name);
    } catch {}
  }
  return out;
}

/**
 * Apply a change from the UI: { NAME: 'value' } sets, { NAME: null } removes, names not listed
 * stay as they are (the browser never has the old values to send back).
 */
export function writeSecrets(dir, patch, { envNames = [] } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('secrets must be an object');
  const boxes = readBoxes(dir);
  const set = {};
  for (const [name, value] of Object.entries(patch)) {
    if (value === null) delete boxes[name.trim()];
    else set[name.trim()] = String(value);
  }
  for (const [name, value] of Object.entries(parseEnv(set))) {
    if (envNames.includes(name)) throw new Error(`${name} is already an environment variable; remove it there first`);
    if (!value) throw new Error(`Give ${name} a value`);
    boxes[name] = seal(value, name);
  }
  if (Object.keys(boxes).length > 100) throw new Error('Up to 100 secrets');
  const f = path.join(dir, SECRETS_FILE);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(boxes, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, f);
}

/** Variables from project.json, checked without throwing (a bad one is dropped on load). */
export function cleanEnv(env) {
  const out = {};
  if (!env || typeof env !== 'object' || Array.isArray(env)) return out;
  for (const [k, v] of Object.entries(env)) {
    try {
      Object.assign(out, parseEnv({ [k]: v }));
    } catch {}
  }
  return out;
}

/**
 * Runs the setup script in a thread's folder with the project's variables and secrets.
 * Resolves (never rejects) with { code, signal, ms, tail, log, timedOut }.
 */
export function runSetup({ script, cwd, env, logFile }) {
  const started = Date.now();
  const isWin = process.platform === 'win32';
  const file = path.join(path.dirname(logFile), `.setup-${process.pid}-${Date.now()}${isWin ? '.cmd' : '.sh'}`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(file, script.replace(/\r\n/g, '\n'), { mode: 0o700 });
  let out = '';
  const keep = (d) => {
    out += d;
    if (out.length > LOG_KEEP) out = out.slice(-LOG_KEEP);
  };
  return new Promise((resolve) => {
    let child;
    let timedOut = false;
    let finished = false;
    let timer = null;
    const done = (code, signal, err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        fs.unlinkSync(file);
      } catch {}
      if (err) keep(`\n${err.message}\n`);
      if (timedOut) keep(`\nStopped after ${Math.round(SETUP_TIMEOUT_MS / 60000)} minutes.\n`);
      try {
        fs.writeFileSync(logFile, out);
      } catch {}
      const lines = out.trimEnd().split('\n');
      resolve({ code: err ? -1 : code, signal: signal || null, ms: Date.now() - started, tail: lines.slice(-15).join('\n').slice(-3000), log: logFile, timedOut });
    };
    try {
      child = spawn(isWin ? 'cmd.exe' : 'bash', isWin ? ['/d', '/c', file] : [file], { cwd, env: { ...claudeEnv(env), CLAUDE_UI_SETUP: '1' }, detached: !isWin, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return done(-1, null, e);
    }
    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (isWin) child.kill();
        else process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, SETUP_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    child.on('error', (e) => done(-1, null, e));
    child.on('close', (code, signal) => done(code, signal));
  });
}

/** One line for the thread's transcript and prompt. */
export function setupSummary(r) {
  const secs = r.ms < 10_000 ? `${(r.ms / 1000).toFixed(1)}s` : `${Math.round(r.ms / 1000)}s`;
  if (r.code === 0) return `Setup script finished in ${secs}`;
  return r.timedOut ? `Setup script timed out after ${secs}` : `Setup script failed (exit ${r.code ?? r.signal}) after ${secs}`;
}

let sandboxProbe = null;
/**
 * Whether the CLI's sandbox can run on this server, which Limited and None network access need.
 * Linux needs bubblewrap and socat, and bubblewrap must be allowed to make a network namespace
 * (Docker's default seccomp profile can forbid it). Checked once, by running bwrap for real.
 */
export function sandboxSupport() {
  if (sandboxProbe) return sandboxProbe;
  const which = (bin) => {
    for (const d of String(process.env.PATH || '').split(path.delimiter)) if (d && fs.existsSync(path.join(d, bin))) return true;
    return false;
  };
  if (process.platform === 'darwin') sandboxProbe = { ok: true };
  else if (process.platform === 'win32') sandboxProbe = { ok: false, why: 'The Claude Code sandbox needs set-up on Windows (claude sandbox install); until then Limited and None stop threads from starting.' };
  else if (!which('bwrap') || !which('socat')) sandboxProbe = { ok: false, why: 'Limited and None need bubblewrap and socat on the server (apt install bubblewrap socat; the Docker image has them).' };
  else {
    sandboxProbe = { ok: true };
    const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--unshare-pid', 'true'];
    const c = spawn('bwrap', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    c.on('error', (e) => (sandboxProbe = { ok: false, why: `bubblewrap could not start: ${e.message}` }));
    c.on('close', (code) => {
      if (code !== 0) sandboxProbe = { ok: false, why: `bubblewrap can't make a sandbox here (${err.trim().slice(0, 200) || `exit ${code}`}). In Docker, run the container with security_opt seccomp=unconfined or apparmor=unconfined.` };
    });
  }
  return sandboxProbe;
}
