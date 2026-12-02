// A project's environment for its threads: variables (in project.json), a setup script that runs
// in each new thread's folder before Claude starts there, and whether the CLI sandbox (which
// enforces Limited and None network access) can run on this server.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseEnv } from './environments.js';
import { claudeEnv } from './gateway.js';

export const SETUP_MAX = 16_000;
const SETUP_TIMEOUT_MS = Number(process.env.CW_SETUP_TIMEOUT_MS) || 20 * 60_000;
const LOG_KEEP = 256 * 1024;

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
 * Runs the setup script in a thread's folder with the project's variables.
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

// ---------------------------------------------------------------------------------------------
// Network access, shared by Projects (their threads) and environments (their chats).
// ---------------------------------------------------------------------------------------------
export const NETWORK_ACCESS = ['full', 'limited', 'none'];
const DOMAIN_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;

/** A domain the user typed or a URL/host a tool asked for, as an allowlist entry ('' if it isn't one). */
export function cleanDomain(d) {
  let x = String(d || '').trim().toLowerCase();
  if (/^[a-z]+:\/\//.test(x)) {
    try {
      x = new URL(x).host;
    } catch {
      return '';
    }
  }
  x = x.replace(/\/.*$/, '').replace(/\.$/, '');
  return DOMAIN_RE.test(x) ? x : '';
}

export function cleanNetwork(n) {
  const access = NETWORK_ACCESS.includes(n?.access) ? n.access : 'full';
  const list = Array.isArray(n?.allowedDomains) ? n.allowedDomains : String(n?.allowedDomains || '').split(/[\r\n,]+/);
  const allowedDomains = [...new Set(list.map(cleanDomain).filter(Boolean))].slice(0, 300);
  return { access, allowedDomains };
}

/** Whether a host is on an allowlist (exact, or *.example.com for its subdomains). */
export function domainAllowed(host, list) {
  host = String(host || '').toLowerCase().replace(/:\d+$/, '');
  return list.some((d) => {
    const bare = d.replace(/:\d+$/, '');
    return bare.startsWith('*.') ? host.endsWith(bare.slice(1)) : host === bare;
  });
}

/**
 * The --settings part that enforces network access (a project's threads, or chats in an environment). The CLI's sandbox
 * (bubblewrap on Linux, Seatbelt on macOS) keeps commands Claude runs to the allowed domains; a
 * host off the list asks the user (a SandboxNetworkAccess permission card). Only the network
 * layer is used: the filesystem stays as it is today. WebFetch runs in the CLI itself, outside
 * the sandbox, so a PreToolUse hook checks its URL against the same list.
 */
export function networkSettings(net, hookUrl) {
  if (!net || net.access === 'full') return { permissions: { allow: ['WebFetch'] } };
  const none = net.access === 'none';
  const out = {
    sandbox: {
      enabled: true,
      failIfUnavailable: true, // never quietly run unsandboxed when the user asked for a limit
      allowUnsandboxedCommands: false,
      ...(fs.existsSync('/.dockerenv') ? { enableWeakerNestedSandbox: true } : {}),
      filesystem: { disabled: true },
      network: none ? { allowedDomains: [], deniedDomains: ['*'] } : { allowedDomains: net.allowedDomains },
    },
    permissions: none ? { deny: ['WebFetch', 'WebSearch'] } : { allow: net.allowedDomains.map((d) => `WebFetch(domain:${d.replace(/:\d+$/, '')})`) },
  };
  if (!none && hookUrl) {
    out.hooks = {
      PreToolUse: [{ matcher: 'WebFetch', hooks: [{ type: 'http', url: hookUrl, headers: { 'x-cw-token': '$CW_INTERNAL_TOKEN', 'x-cw-session': '$CW_SESSION_ID' }, allowedEnvVars: ['CW_INTERNAL_TOKEN', 'CW_SESSION_ID'], timeout: 5 }] }],
    };
  }
  return out;
}

