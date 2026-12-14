#!/usr/bin/env node
// Changing a running chat's effort or model never restarts its CLI: effort goes live with
// apply_flag_settings {effortLevel} (null = the model's default), also mid-turn; a model change
// is set_model plus a live update of the commit co-author line (apply_flag_settings {attribution}).
// A CLI that refuses a live effort change (FAKE_CLAUDE_NO_LIVE_EFFORT, like older builds)
// restarts once idle and resumes the same conversation with --effort.
// Run: node scripts/test-live-options.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { WebSocket } = await import('ws');
let fails = 0;
const check = (c, m, x) => (c ? console.log(`  ok   ${m}`) : (fails++, console.log(`  FAIL ${m}`, JSON.stringify(x ?? '').slice(0, 500))));

async function withServer(extraEnv, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-live-opts-'));
  const port = 21000 + Math.floor(Math.random() * 900);
  const base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(tmp, 'projects', 'demo'), { recursive: true });
  const log = path.join(tmp, 'fake.log');
  const env = {
    ...process.env,
    CW_PORT: String(port),
    CW_PASSWORD: 'pw',
    CW_DATA_DIR: path.join(tmp, 'data'),
    CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
    CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
    CW_BROWSER: '0',
    CW_AUTO_TITLES: '0',
    FAKE_CLAUDE_LOG: log,
    CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  };
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'IS_SANDBOX', 'FAKE_CLAUDE_NO_BYPASS', 'FAKE_CLAUDE_NO_LIVE_EFFORT', 'CW_DEFAULT_MODE']) delete env[k];
  Object.assign(env, extraEnv);
  const srv = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      if (
        await fetch(base + '/api/me').then(
          () => 1,
          () => 0,
        )
      )
        break;
      await sleep(150);
    }
    const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
    const cookie = lr.headers.get('set-cookie').split(';')[0];
    const api = async (p, b) => (await fetch(base + p, { method: b ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie }, body: b ? JSON.stringify(b) : undefined })).json();
    const entries = () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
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

console.log('Effort and model change live, no restart');
await withServer({}, async ({ api, entries, until, open }) => {
  const s = (await api('/api/sessions', { kind: 'chat', cwd: 'demo', prompt: 'hello', model: 'claude-sonnet-5-5', effort: 'low' })).session;
  await until(() => turnDone(entries(), 1), 'first turn');
  const [l] = launches(entries());
  check(l?.argv[l.argv.indexOf('--effort') + 1] === 'low', 'launched with --effort low', l?.argv);
  const c = await open(s.id);
  c.send({ t: 'effort', effort: 'max' });
  const a = await until(() => entries().find((x) => x.applyFlagSettings?.effortLevel === 'max'), 'apply_flag_settings effortLevel max');
  check(a?.ok, 'the running CLI takes effort max live', a);
  c.send({ t: 'effort', effort: '' });
  const d = await until(() => entries().find((x) => x.applyFlagSettings && 'effortLevel' in x.applyFlagSettings && x.applyFlagSettings.effortLevel === null), 'apply_flag_settings effortLevel null');
  check(!!d, 'default effort is sent as null (the model default)', d);
  c.send({ t: 'model', model: 'claude-opus-5-5' });
  await until(() => entries().find((x) => x.setModel === 'claude-opus-5-5'), 'set_model');
  const at = await until(() => entries().find((x) => /Opus 5\.5/.test(x.applyFlagSettings?.attribution?.commit || '')), 'attribution update');
  check(!!at, 'the co-author line follows the new model live', at);
  c.send({ t: 'send', text: 'next' });
  await until(() => turnDone(entries(), 2), 'second turn');
  check(launches(entries()).length === 1, 'the same process keeps going (no restart)', launches(entries()).length);
  // Mid-turn: still live, nothing deferred.
  c.send({ t: 'send', text: '@@sleep 1500' });
  await sleep(300);
  c.send({ t: 'effort', effort: 'high' });
  await until(() => entries().find((x) => x.applyFlagSettings?.effortLevel === 'high'), 'mid-turn effort');
  await until(() => turnDone(entries(), 3), 'third turn');
  await sleep(800);
  check(launches(entries()).length === 1, 'a mid-turn effort change does not restart after the turn either', launches(entries()).length);
  c.ws.close();
});

console.log('An older CLI that refuses live effort restarts into the same conversation');
await withServer({ FAKE_CLAUDE_NO_LIVE_EFFORT: '1' }, async ({ api, entries, until, open }) => {
  const s = (await api('/api/sessions', { kind: 'chat', cwd: 'demo', prompt: 'hello', effort: 'low' })).session;
  await until(() => turnDone(entries(), 1), 'first turn');
  const c = await open(s.id);
  c.send({ t: 'effort', effort: 'high' });
  await until(() => entries().find((x) => x.applyFlagSettings?.effortLevel === 'high'), 'tried live');
  c.send({ t: 'send', text: 'next' });
  await until(() => turnDone(entries(), 2), 'second turn');
  const ls = launches(entries());
  const l2 = ls[1];
  check(
    ls.length === 2 && l2.argv[l2.argv.indexOf('--effort') + 1] === 'high',
    'restarted with --effort high',
    ls.map((x) => x.argv),
  );
  // The fake CLI keeps no transcript, so the server reuses the id with --session-id (a real one gets --resume).
  const sid = (x) => x?.argv[x.argv.indexOf(x.argv.includes('--resume') ? '--resume' : '--session-id') + 1];
  check(sid(l2) && sid(l2) === sid(ls[0]), 'the restart continues the same conversation id', [sid(ls[0]), sid(l2)]);
  c.ws.close();
});

console.log('A CLI that accepts effortLevel but does not apply it restarts too');
await withServer({ FAKE_CLAUDE_IGNORE_EFFORT: '1' }, async ({ api, entries, until, open }) => {
  const s = (await api('/api/sessions', { kind: 'chat', cwd: 'demo', prompt: 'hello', effort: 'low' })).session;
  await until(() => turnDone(entries(), 1), 'first turn');
  const c = await open(s.id);
  c.send({ t: 'effort', effort: 'max' });
  await until(() => entries().find((x) => x.applyFlagSettings?.effortLevel === 'max'), 'tried live');
  c.send({ t: 'send', text: 'next' });
  await until(() => turnDone(entries(), 2), 'second turn');
  const ls = launches(entries());
  check(
    ls.length === 2 && ls[1].argv[ls[1].argv.indexOf('--effort') + 1] === 'max',
    'get_settings showed the old effort, so it restarted with --effort max',
    ls.map((x) => x.argv.slice(-6)),
  );
  c.ws.close();
});

console.log(fails ? `\n${fails} check(s) failed` : '\nall checks passed');
process.exit(fails ? 1 : 0);
