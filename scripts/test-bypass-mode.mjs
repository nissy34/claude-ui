#!/usr/bin/env node
// Switching a running chat to bypass permissions: chats launch with --allow-dangerously-skip-permissions
// (the default mode stays as it was), so set_permission_mode can enter bypass mid-chat. A chat whose
// CLI was launched before that (FAKE_CLAUDE_NO_BYPASS) restarts it in bypass from the next message,
// same conversation. As root the CLI refuses the flag, so it is left out and the error says why.
// Run: node scripts/test-bypass-mode.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { WebSocket } = await import('ws');
let fails = 0;
const check = (c, m, x) => (c ? console.log(`  ok   ${m}`) : (fails++, console.log(`  FAIL ${m}`, JSON.stringify(x ?? '').slice(0, 500))));
const isRoot = process.getuid?.() === 0;

async function withServer(extraEnv, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bypass-'));
  const port = 21000 + Math.floor(Math.random() * 900);
  const base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(tmp, 'projects', 'demo'), { recursive: true });
  const log = path.join(tmp, 'fake.log');
  const env = { ...process.env, CW_PORT: String(port), CW_PASSWORD: 'pw', CW_DATA_DIR: path.join(tmp, 'data'), CW_PROJECTS_ROOT: path.join(tmp, 'projects'), CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'), CW_BROWSER: '0', CW_AUTO_TITLES: '0', FAKE_CLAUDE_LOG: log, CLAUDE_CONFIG_DIR: path.join(tmp, 'claude') };
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'IS_SANDBOX', 'FAKE_CLAUDE_NO_BYPASS', 'CW_DEFAULT_MODE']) delete env[k];
  Object.assign(env, extraEnv);
  const srv = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      if (await fetch(base + '/api/me').then(() => 1, () => 0)) break;
      await sleep(150);
    }
    const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
    const cookie = lr.headers.get('set-cookie').split(';')[0];
    const api = async (p, b) => (await fetch(base + p, { method: b ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie }, body: b ? JSON.stringify(b) : undefined })).json();
    const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const until = async (f, what, ms = 10_000) => {
      for (let t = 0; t < ms; t += 150) {
        const v = f();
        if (v) return v;
        await sleep(150);
      }
      check(false, `timed out: ${what}`);
      return null;
    };
    const open = async (sid) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${sid}`, { headers: { cookie, origin: base } });
      const seen = [];
      ws.on('message', (d) => seen.push(String(d)));
      await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
      return { ws, seen, send: (o) => ws.send(JSON.stringify(o)) };
    };
    await fn({ api, entries, until, open });
  } finally {
    srv.kill();
  }
}

const launches = (entries) => entries.filter((x) => x.argv && !x.env);
const turnDone = (entries, n) => entries.filter((x) => x.prompt).length >= n;

console.log('A new chat can switch to bypass mid-chat');
await withServer(isRoot ? { IS_SANDBOX: '1' } : {}, async ({ api, entries, until, open }) => {
  const s = (await api('/api/sessions', { kind: 'chat', cwd: 'demo', prompt: 'hello' })).session;
  await until(() => turnDone(entries(), 1), 'first turn');
  const [l] = launches(entries());
  check(l?.argv.includes('--allow-dangerously-skip-permissions'), 'the CLI is launched with --allow-dangerously-skip-permissions', l?.argv);
  const pm = l?.argv[l.argv.indexOf('--permission-mode') + 1];
  check(pm === 'auto' && !l.argv.includes('--dangerously-skip-permissions'), 'the starting mode is unchanged (Auto), not bypass', l?.argv);
  const c = await open(s.id);
  c.send({ t: 'mode', mode: 'bypassPermissions' });
  const set = await until(() => entries().find((x) => x.setMode === 'bypassPermissions'), 'set_permission_mode');
  check(set?.ok, 'the running CLI accepts bypass', set);
  await sleep(500);
  check(!c.seen.some((m) => /Could not change mode/.test(m)), 'no "Could not change mode" error', c.seen.filter((m) => /error/.test(m)));
  c.send({ t: 'send', text: 'next' });
  await until(() => turnDone(entries(), 2), 'second turn');
  check(launches(entries()).length === 1, 'the same process keeps going (no restart)', launches(entries()).length);
  c.ws.close();
});

console.log('A chat launched before the flag restarts in bypass from the next message');
await withServer({ FAKE_CLAUDE_NO_BYPASS: '1', ...(isRoot ? { IS_SANDBOX: '1' } : {}) }, async ({ api, entries, until, open }) => {
  const s = (await api('/api/sessions', { kind: 'chat', cwd: 'demo', prompt: 'hello' })).session;
  await until(() => turnDone(entries(), 1), 'first turn');
  const c = await open(s.id);
  c.send({ t: 'mode', mode: 'bypassPermissions' });
  await until(() => entries().find((x) => x.setMode === 'bypassPermissions'), 'set_permission_mode');
  const notice = await until(() => c.seen.find((m) => /Bypass permissions starts with your next message/.test(m)), 'restart notice');
  check(notice && !c.seen.some((m) => /Could not change mode/.test(m)), 'the chat says bypass starts with the next message, no error');
  c.send({ t: 'send', text: 'next' });
  await until(() => turnDone(entries(), 2), 'second turn');
  const ls = launches(entries());
  const last = ls[ls.length - 1];
  check(ls.length === 2 && last.argv[last.argv.indexOf('--permission-mode') + 1] === 'bypassPermissions', 'the next message runs in a new CLI launched in bypass', ls.map((x) => x.argv));
  check(last.sessionId === ls[0].sessionId, 'the conversation continues (same CLI session id)', [last.sessionId, ls[0].sessionId]);
  c.ws.close();
});

if (isRoot) {
  console.log('As root (no IS_SANDBOX) the flag is left out and the error says why');
  await withServer({}, async ({ api, entries, until, open }) => {
    const s = (await api('/api/sessions', { kind: 'chat', cwd: 'demo', prompt: 'hello' })).session;
    await until(() => turnDone(entries(), 1), 'first turn');
    const [l] = launches(entries());
    check(l && !l.argv.includes('--allow-dangerously-skip-permissions'), 'no skip-permissions flag as root, so the chat still starts', l?.argv);
    const c = await open(s.id);
    c.send({ t: 'mode', mode: 'bypassPermissions' });
    const err = await until(() => c.seen.find((m) => /refused when the server runs as root/.test(m)), 'root error');
    check(!!err, 'the error explains root and IS_SANDBOX=1');
    c.ws.close();
  });
}

process.exitCode = fails ? 1 : 0;
