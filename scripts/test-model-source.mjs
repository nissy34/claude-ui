#!/usr/bin/env node
// The model shown is the model used, and costs add up per turn.
// - A chat on "Default" is always launched with --model default: a resumed conversation started
//   without --model goes on with the model it last ran on (real CLI 2.1.346), which is how a
//   coordinator on Default kept asking a gateway for Fable after Fable was refused.
// - A gateway refusing one model ("403 Model 'x' is not allowed for virtual key") is explained
//   (which model, and why the chat asked for it) and does not pause a project as "signed out".
// - total_cost_usd is the CLI process's running total: a turn adds only what it grew by.
// Run: node scripts/test-model-source.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { WebSocket } = await import('ws');
let fails = 0;
const check = (c, m, x) => (c ? console.log(`  ok   ${m}`) : (fails++, console.log(`  FAIL ${m}`, JSON.stringify(x ?? '').slice(0, 600))));
const REFUSAL = "Failed to authenticate. API Error: 403 Model 'claude-fable-5-2' is not allowed for virtual key 'USER: test'";

async function withServer(extraEnv, fn) {
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-model-src-'));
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
  FAKE_CLAUDE_NO_LIVE_EFFORT: '1', // an effort change restarts the CLI: a resume, as after a gateway switch
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  ...extraEnv,
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'IS_SANDBOX', 'CW_DEFAULT_MODE', 'CW_CLAUDE_ARGS']) delete env[k];
const srv = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: 'ignore' });
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(base + '/api/me').then(() => 1, () => 0)) break;
    await sleep(150);
  }
  const lr = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const cookie = lr.headers.get('set-cookie').split(';')[0];
  const api = async (p, b, method) => (await fetch(base + p, { method: method || (b ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', cookie }, body: b ? JSON.stringify(b) : undefined })).json();
  const entries = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const until = async (f, what, ms = 10_000) => {
    for (let t = 0; t < ms; t += 150) {
      const v = await f();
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
  const mine = (sid) => entries().filter((x) => x.sessionId === sid);
  const prompts = (sid) => mine(sid).filter((x) => x.prompt).length;
  const meta = async (sid) => (await api('/api/sessions')).sessions.find((s) => s.id === sid);

  await fn({ api, entries, until, open, mine, prompts, meta });
} finally {
  srv.kill();
}
}

await withServer({}, async ({ api, entries, until, open, mine, prompts, meta }) => {
  console.log('A chat switched to Default runs the default after a restart, not its old model');
  const s = (await api('/api/sessions', { kind: 'chat', cwd: 'demo', prompt: 'hello', model: 'fable' })).session;
  const claudeId = () => entries().find((x) => x.argv && x.argv.includes('--session-id'))?.argv;
  await until(() => entries().some((x) => x.prompt), 'first turn');
  const sid = entries().find((x) => x.prompt).sessionId;
  check(mine(sid).find((x) => x.model)?.model === 'fable', 'first launch runs fable', mine(sid).filter((x) => x.model));
  const c = await open(s.id);
  c.send({ t: 'model', model: '' });
  await until(() => mine(sid).find((x) => x.setModel === 'default'), 'set_model default');
  c.send({ t: 'effort', effort: 'high' }); // restarts this CLI (FAKE_CLAUDE_NO_LIVE_EFFORT)
  await sleep(600);
  c.send({ t: 'send', text: 'next' });
  await until(() => prompts(sid) >= 2, 'second turn');
  const launches = mine(sid).filter((x) => x.argv && !x.env);
  const l2 = launches[launches.length - 1];
  check(launches.length >= 2 && l2.argv[l2.argv.indexOf('--model') + 1] === 'default', 'relaunched with --model default', launches.map((x) => x.argv.slice(-8)));
  check(mine(sid).filter((x) => x.model).pop()?.model === 'fake-model', 'the relaunched CLI runs the default, not fable', mine(sid).filter((x) => x.model));

  console.log('Costs: a turn adds what the running total grew by');
  c.send({ t: 'send', text: 'third' });
  await until(() => prompts(sid) >= 3, 'third turn');
  await sleep(400);
  const m = await meta(s.id);
  // 3 turns at 0.001 each (two processes): the old sum of running totals gave 0.004.
  check(Math.abs((m.totalCost || 0) - 0.003) < 1e-9, 'totalCost is 0.003 for three $0.001 turns', m.totalCost);

  console.log('A gateway refusing a model is explained, not shown as signed out');
  c.send({ t: 'send', text: `@@fail ${REFUSAL}` });
  const res = await until(() => c.seen.map((x) => JSON.parse(x)).flatMap((x) => (x.ev ? [x.ev] : x.events || [])).find((e) => e.k === 'result' && e.isError), 'failed result');
  check(/claude-fable-5-2/.test(res?.modelNote || '') && res?.refusedModel === 'claude-fable-5-2', 'the result names the refused model', res);
  check(res?.modelSource === 'advisor' && /advisor/.test(res?.modelNote), 'refused before the chat model replied: named as the advisor model', res);
  c.ws.close();

  console.log('In a project: the coordinator on Default, a refusal does not pause the project');
  const { project } = await api('/api/cprojects', { name: 'Models', folders: [], models: { coordinator: { model: '' } } });
  await api(`/api/cprojects/${project.id}/messages`, { text: `@@fail ${REFUSAL}` });
  const failed = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.feed.find((e) => e.type === 'turn.failed'), 'turn.failed', 15_000);
  check(/does not allow claude-fable-5-2/.test(failed?.body.text || ''), 'the project chat explains the refused model', failed?.body);
  const pj = (await api(`/api/cprojects/${project.id}`)).project;
  check(!pj.feed.some((e) => e.type === 'project.paused'), 'the project is not paused as signed out', pj.feed.map((e) => e.type));
  const coordLaunch = entries().filter((x) => x.argv && x.argv.includes('dontAsk')).pop();
  check(coordLaunch && coordLaunch.argv[coordLaunch.argv.indexOf('--model') + 1] === 'default', 'the coordinator on Default is launched with --model default', coordLaunch?.argv.slice(-10));
  await api(`/api/cprojects/${project.id}/messages`, { text: 'hello again' });
  await until(async () => (await api(`/api/cprojects/${project.id}`)).project.usage.total >= 0.002 - 1e-9, 'second coordinator turn');
  await sleep(300);
  const total = (await api(`/api/cprojects/${project.id}`)).project.usage.total;
  check(Math.abs(total - 0.002) < 1e-9, 'project cost is the sum of turn costs (0.002), not of running totals', total);
});

console.log('The gateway refusing the advisor model turns the advisor off there and runs the turn again');
await withServer({ FAKE_CLAUDE_ADVISOR: 'claude-fable-5-2', FAKE_GATEWAY_DENY: 'claude-fable-5-2' }, async ({ api, entries, until }) => {
  await api('/api/gateway', { enabled: true, baseUrl: 'http://127.0.0.1:9/anthropic', token: 'k' }, 'PUT');
  const { project } = await api('/api/cprojects', { name: 'Advisor', folders: [] });
  await api(`/api/cprojects/${project.id}/messages`, { text: 'hello there' });
  await until(() => entries().some((x) => x.advisorRefused), 'the first turn is refused');
  const ok = await until(() => entries().some((x) => x.prompt && /hello there/.test(x.prompt)) && entries().filter((x) => x.prompt && /hello there/.test(x.prompt)).length >= 2, 'the same message runs again', 15_000);
  check(!!ok, 'the refused wake is delivered again');
  const gw = await api('/api/gateway');
  check(gw.advisorOff === 'claude-fable-5-2', 'the advisor is off on the gateway, naming the refused model', gw);
  check(entries().filter((x) => x.advisorRefused).length === 1, 'only the first turn was refused', entries().filter((x) => x.advisorRefused));
  const pj = (await api(`/api/cprojects/${project.id}`)).project;
  check(!pj.feed.some((e) => e.type === 'turn.failed' || e.type === 'project.paused'), 'no failure or pause in the project chat', pj.feed.map((e) => [e.type, e.body?.text]));
  check(pj.feed.some((e) => e.type === 'notice' && /advisor/.test(e.body.text)), 'a notice explains the advisor was turned off', pj.feed.filter((e) => e.type === 'notice'));
  await api('/api/gateway', { advisorOff: '' }, 'PUT');
  check((await api('/api/gateway')).advisorOff === '', 'Settings can turn it back on');
});

console.log(fails ? `\n${fails} check(s) failed` : '\nall checks passed');
process.exit(fails ? 1 : 0);
