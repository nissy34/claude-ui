#!/usr/bin/env node
// "Ask about this chat" (server/diagnose.js): the read-only helper chat that explains why something
// didn't work. With the fake CLI: the helper launches in claude-ui's folder with only read tools and
// the diagnose MCP, its tools see the target's state, events and the server log, it is reused for
// the same chat, and the UI opens it from the ⋯ menu (desktop) and /why (phone).
// Run: npm run build && node scripts/test-diagnose.mjs   (SHOTS=<dir> saves screenshots)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-why-'));
const port = 19000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'demo');
fs.mkdirSync(repo, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: repo });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });
const fakeLog = path.join(tmp, 'fake.log');
const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: path.join(tmp, 'data'),
  CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
  CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
  CW_BROWSER: '0',
  CW_AUTO_TITLES: '0',
  CW_PROMPT_SUGGESTIONS: '0',
  FAKE_CLAUDE_LOG: fakeLog,
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET']) delete env[k];

let failures = 0;
const check = (cond, msg, extra) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${msg}`, !cond && extra !== undefined ? String(extra).slice(0, 800) : '');
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));

let cookie = '';
async function api(p, body, method = body ? 'POST' : 'GET', headers = {}) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  return j;
}
/** Open a chat's WebSocket like the UI: its snapshot, after sending `send` if given. */
function chat(id, send) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${id}`, { headers: { cookie } });
    ws.once('message', (d) => {
      if (send) ws.send(JSON.stringify(send));
      setTimeout(() => ws.close(), send ? 300 : 0);
      resolve(JSON.parse(d));
    });
    ws.once('error', reject);
  });
}
const events = async (id) => (await chat(id)).events;
async function until(fn, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(200);
  }
}
const token = () => fs.readFileSync(path.join(tmp, 'data', 'internal-token'), 'utf8').trim();
const tool = (helper, name, args = {}) => api(`/internal/diagnose/${name}`, args, 'POST', { 'x-cw-token': token(), 'x-cw-session': helper });
const sessionMeta = async (id) => (await api('/api/sessions')).sessions.find((s) => s.id === id);

let browser;
async function main() {
  await until(() => fetch(base + '/api/me').then(() => true));
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = (login.headers.get('set-cookie') || '').split(';')[0];

  console.log('server');
  const { session: c0 } = await api('/api/sessions', { cwd: repo, kind: 'chat', name: 'Broken chat' });
  await chat(c0.id, { t: 'send', text: '@@fail the tool exploded' });
  await until(async () => (await events(c0.id)).some((e) => e.k === 'result'));
  // A failing API call lands in the server log.
  await api('/api/sessions/nope/fork', {}).catch(() => {});

  const { session: helper, reused } = await api(`/api/sessions/${c0.id}/diagnose`, { question: '@@say looking into it' });
  check(helper?.diagnose?.target === c0.id && !reused, 'asking about a chat opens a helper for it', JSON.stringify(helper));
  check(helper.parentId === c0.id && /^Why\? Broken chat/.test(helper.name), 'the helper sits under the chat and is named after it', helper.name);
  const said = await until(async () => (await events(helper.id))?.some((e) => e.k === 'block' && /looking into it/.test(e.block?.text || '')));
  check(said, 'the helper answers the question');

  const launch = fs
    .readFileSync(fakeLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .find((l) => l.argv && l.argv.includes('--strict-mcp-config') && l.argv.join(' ').includes('mcp-diagnose.js'));
  check(!!launch, 'the helper launches with only the diagnose MCP (strict config)');
  const a = launch?.argv || [];
  const val = (f) => a[a.indexOf(f) + 1];
  check(val('--tools') === 'Read,Grep,Glob', 'the helper has only read tools', val('--tools'));
  check((val('--allowedTools') || '').includes('mcp__diagnose__server_logs'), 'its tools never ask for permission', val('--allowedTools'));
  check(a.includes('--add-dir') && a.includes(repo), "it can read the chat's folder", a.join(' '));
  check(/claude-ui's own troubleshooter/.test(val('--append-system-prompt') || '') && (val('--append-system-prompt') || '').includes(c0.id), 'its prompt names the chat it looks into');
  check(!a.includes('--permission-mode'), 'it runs in the ask-first mode, not Auto');

  const again = await api(`/api/sessions/${c0.id}/diagnose`, { question: '' });
  check(again.reused && again.session.id === helper.id, 'asking again about the same chat reuses its helper');
  const nested = await api(`/api/sessions/${helper.id}/diagnose`, { question: 'x' }).catch((e) => e);
  check(nested instanceof Error, 'a helper cannot be asked about itself');

  console.log('diagnose tools');
  const ov = await tool(helper.id, 'overview');
  check(ov.target?.id === c0.id && ov.target.cwd === repo && ov.claudeUi?.sourceDir === root, 'overview describes the target and where the source is', JSON.stringify(ov).slice(0, 400));
  check(ov.process && 'running' in ov.process && Array.isArray(ov.waitingPermissionPrompts), 'overview has the process state and waiting prompts');
  const ev = await tool(helper.id, 'events', { limit: 20 });
  check(ev.rows?.some((r) => /user: @@fail the tool exploded/.test(r)) && ev.rows.some((r) => /the tool exploded/.test(r) && /turn ended|ERROR/.test(r)), "events show the chat's message and its failure", ev.rows?.join('\n'));
  const evg = await tool(helper.id, 'events', { grep: 'exploded', kinds: ['user'] });
  check(evg.rows?.length === 1, 'events filter by kind and text', evg.rows?.join('\n'));
  const logs = await tool(helper.id, 'server_logs', { grep: 'api.*fork' });
  check(logs.lines?.some((l) => /\/api\/sessions\/nope\/fork failed: No such session/.test(l)), 'failed API calls are in the server log', logs.lines?.join('\n'));
  check(fs.readFileSync(path.join(tmp, 'data', 'logs', 'server.log'), 'utf8').includes('claude-web listening'), 'the server log is also kept in a file');
  const tr = await tool(helper.id, 'transcript');
  check(tr.error || Array.isArray(tr.rows), 'transcript answers (rows or why not)', JSON.stringify(tr).slice(0, 300));
  const pe = await tool(helper.id, 'project_events');
  check(/not in a project/.test(pe.error || ''), 'project_events says when the chat is not in a project');
  const notHelper = await tool(c0.id, 'overview').catch((e) => e);
  check(notHelper instanceof Error, 'only helper chats can use the diagnose tools');

  console.log('project thread');
  const start = `@@call project__start_thread ${JSON.stringify({ title: 'Fix the export', brief: '@@say THREAD-DONE', new: true })}`;
  const { project } = await api('/api/cprojects', { name: 'Why demo', folders: [repo], prompt: `go\n${start}\n@@call project__post_message {"text":"on it"}` });
  const proj = await until(async () => {
    const r = await api(`/api/cprojects/${project.id}`);
    return r.project?.threads?.length ? r.project : null;
  });
  const thread = proj?.threads[0];
  check(!!thread, 'the coordinator starts a thread');
  if (thread) {
    const { session: th } = await api(`/api/sessions/${thread.id}/diagnose`, { question: '@@say ok' });
    const tov = await tool(th.id, 'overview');
    check(tov.project?.role === 'thread' && tov.thread?.title === 'Fix the export' && tov.project.name === 'Why demo', "a thread's helper sees its project and thread status", JSON.stringify(tov.project));
    const tpe = await tool(th.id, 'project_events');
    check(tpe.rows?.some((r) => /thread\.started/.test(r)) && /about the target thread/.test(tpe.filter), "project_events lists the thread's own project events", tpe.rows?.join('\n'));
    const cov = await tool((await api(`/api/sessions/${proj.coordinatorId}/diagnose`, { question: '@@say ok' })).session.id, 'overview');
    check(cov.project?.role === 'coordinator' && cov.threads?.length === 1, "the coordinator's helper sees the project's threads", JSON.stringify(cov.threads));
  }
  globalThis.demoProject = { id: project.id, thread: thread?.id };

  console.log('UI');
  const { chromium } = await import('playwright-core');
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const vp of [
    { name: 'desktop', viewport: { width: 1280, height: 800 } },
    { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  ]) {
    const ctx = await browser.newContext({ viewport: vp.viewport, isMobile: vp.isMobile, hasTouch: vp.hasTouch, deviceScaleFactor: shots ? 2 : 1 });
    const [name, value] = cookie.split('=');
    await ctx.addCookies([{ name, value, url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const { session: c } = await api('/api/sessions', { cwd: repo, kind: 'chat', name: `Stuck ${vp.name}` });
    await page.goto(`${base}/#s=${c.id}`);
    const box = page.locator('[contenteditable][data-placeholder]').first();
    await box.waitFor({ timeout: 10_000 });
    await box.click();
    await page.keyboard.type('@@fail Request timed out');
    if (vp.hasTouch) await page.locator('button.send').click();
    else await page.keyboard.press('Enter');
    await page.getByText('Request timed out').first().waitFor({ timeout: 15_000 }).catch(() => {});
    if (vp.name === 'desktop') {
      await page.locator('.topbar .tools [title="More"]').click();
      await page.getByRole('button', { name: 'Ask why something went wrong…' }).click();
    } else {
      await box.click();
      await page.keyboard.type('/why');
      const listed = await page.getByText('claude-ui:why').first().waitFor({ timeout: 3_000 }).then(() => true).catch(() => false);
      check(listed, 'phone: typing /why suggests /claude-ui:why');
      if (shots) await page.screenshot({ path: path.join(shots, 'phone-slash.png') });
      await page.keyboard.press('Escape');
      await page.locator('button.send').click();
    }
    const dlg = page.getByRole('dialog').or(page.locator('.ask-dialog')).first();
    const opened = await dlg.waitFor({ timeout: 5_000 }).then(() => true).catch(() => false);
    check(opened, `${vp.name}: ${vp.name === 'desktop' ? 'the ⋯ menu item' : '/claude-ui:why'} asks what went wrong`);
    const hint = await page.getByText("It can read claude-ui's code").first().isVisible().catch(() => false);
    check(hint, `${vp.name}: the dialog says what the helper can see and that it changes nothing`);
    await page.locator('.ask-dialog textarea').fill('@@say It failed because the CLI timed out talking to the API.');
    if (shots) await page.screenshot({ path: path.join(shots, `${vp.name}-ask.png`) });
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
    const pill = await page.locator('.topbar .pill', { hasText: 'Read-only' }).first().waitFor({ timeout: 10_000 }).then(() => true).catch(() => false);
    check(pill, `${vp.name}: it opens the helper chat, marked read-only`);
    const answered = await page.getByText('It failed because the CLI timed out').first().waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
    check(answered, `${vp.name}: the helper's answer shows`);
    if (shots) await page.screenshot({ path: path.join(shots, `${vp.name}-helper.png`) });
    check(errors.length === 0, `${vp.name}: no page errors`, errors.join(' | '));
    await ctx.close();
  }

  // A project thread's ⋯ menu opens the helper for that thread.
  const dp = globalThis.demoProject;
  if (dp?.thread) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: shots ? 2 : 1 });
    const [name, value] = cookie.split('=');
    await ctx.addCookies([{ name, value, url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${dp.id}&t=${dp.thread}`);
    await page.locator('.pjp-head [title="More"]').click();
    if (shots) await page.screenshot({ path: path.join(shots, 'thread-menu.png') });
    await page.getByRole('button', { name: 'Ask why something went wrong…' }).click();
    const titled = await page.locator('.ask-dialog').getByText('Ask about this thread').waitFor({ timeout: 5_000 }).then(() => true).catch(() => false);
    check(titled, "thread: the ⋯ menu asks what went wrong in this thread");
    await page.locator('.ask-dialog textarea').fill('@@say The thread finished; its result went to the coordinator.');
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
    const answered = await page.getByText('its result went to the coordinator').first().waitFor({ timeout: 15_000 }).then(() => true).catch(() => false);
    check(answered, "thread: it opens the thread's helper chat");
    if (shots) await page.screenshot({ path: path.join(shots, 'thread-helper.png') });
    await ctx.close();
  }
}

// With the session runner, chats run from the runner's image, which `deploy.sh` leaves on an older
// claude-ui. Run the runner from a copy without the diagnose files: the helper must still work,
// from the source the server copies into the shared data folder.
async function withOldRunner() {
  console.log('session runner from an older image');
  const old = path.join(tmp, 'old-image');
  fs.mkdirSync(old);
  for (const part of ['server', 'scripts', 'package.json']) fs.cpSync(path.join(root, part), path.join(old, part), { recursive: true });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(old, 'node_modules'));
  for (const f of ['mcp-diagnose.js', 'diagnose.js']) fs.rmSync(path.join(old, 'server', f));
  const sock = path.join(tmp, 'runner', 'runner.sock');
  const port2 = port + 1;
  const env2 = { ...env, CW_PORT: String(port2), CW_DATA_DIR: path.join(tmp, 'data2'), CW_RUNNER: sock, CW_RUNNER_SOCKET: sock, CW_CLAUDE_BIN: path.join(old, 'scripts', 'fake-claude.mjs') };
  const runner = spawn(process.execPath, [path.join(old, 'server', 'runner.js')], { env: env2, stdio: 'ignore' });
  await until(async () => fs.existsSync(sock));
  const srv2 = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { env: env2, stdio: ['ignore', 'pipe', 'pipe'] });
  srv2.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
  try {
    const base2 = `http://127.0.0.1:${port2}`;
    await until(() => fetch(base2 + '/api/me').then(() => true));
    const lg = await fetch(base2 + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
    const ck = (lg.headers.get('set-cookie') || '').split(';')[0];
    const api2 = async (p, body) => (await fetch(base2 + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie: ck }, body: JSON.stringify(body) })).json();
    const { session: c } = await api2('/api/sessions', { cwd: repo, kind: 'chat', name: 'In the runner' });
    const { session: h } = await api2(`/api/sessions/${c.id}/diagnose`, { question: '@@call diagnose__overview {}' });
    const shared = path.join(tmp, 'data2', 'claude-ui-source');
    check(h.cwd === shared && fs.existsSync(path.join(shared, 'server', 'mcp-diagnose.js')), "the helper runs in the server's source copied to the shared data folder", h.cwd);
    const snap2 = (id) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port2}/ws?id=${id}`, { headers: { cookie: ck } });
        ws.once('message', (d) => (ws.close(), resolve(JSON.parse(d))));
        ws.once('error', reject);
      });
    const result = await until(async () => (await snap2(h.id)).events.find((e) => e.k === 'tool_result'), 20_000);
    check(result && !result.isError && result.text.includes('"In the runner"'), "the diagnose tools connect even though the runner's image has no diagnose files", result?.text?.slice(0, 300));
  } finally {
    srv2.kill();
    runner.kill();
  }
}

// A helper started by a server from before the shared copy (cb16948) asked the runner for an MCP
// file the runner didn't have, and its CLI lives on across the deploy. After the deploy, its next
// message must restart it with the tools from the shared copy.
async function helperFromBeforeDeploy() {
  console.log('helper started before the deploy');
  const oldSrv = path.join(tmp, 'old-server');
  fs.mkdirSync(oldSrv);
  execFileSync('sh', ['-c', `git -C "${root}" archive cb16948 server scripts package.json | tar -x -C "${oldSrv}"`]);
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(oldSrv, 'node_modules'));
  const sock = path.join(tmp, 'runner3', 'runner.sock');
  const port3 = port + 2;
  const env3 = { ...env, CW_PORT: String(port3), CW_DATA_DIR: path.join(tmp, 'data3'), CW_RUNNER: sock, CW_RUNNER_SOCKET: sock };
  const runner = spawn(process.execPath, [path.join(oldSrv, 'server', 'runner.js')], { env: env3, stdio: 'ignore' });
  await until(async () => fs.existsSync(sock));
  const base3 = `http://127.0.0.1:${port3}`;
  let ck = '';
  const startServer = async (dir) => {
    const p = spawn(process.execPath, [path.join(dir, 'server', 'index.js')], { env: env3, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
    await until(() => fetch(base3 + '/api/me').then(() => true));
    const lg = await fetch(base3 + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
    ck = (lg.headers.get('set-cookie') || '').split(';')[0];
    return p;
  };
  const stop = (p) => new Promise((r) => (p.once('exit', r), p.kill('SIGTERM')));
  const ws3 = (id, send) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port3}/ws?id=${id}`, { headers: { cookie: ck } });
      ws.once('message', (d) => {
        if (send) ws.send(JSON.stringify(send));
        setTimeout(() => ws.close(), send ? 300 : 0);
        resolve(JSON.parse(d));
      });
      ws.once('error', reject);
    });
  let srv = await startServer(oldSrv);
  try {
    const post = async (p, body) => (await fetch(base3 + p, { method: 'POST', headers: { 'content-type': 'application/json', cookie: ck }, body: JSON.stringify(body) })).json();
    const { session: c } = await post('/api/sessions', { cwd: repo, kind: 'chat', name: 'Before the deploy' });
    // The runner's image has no such file, like /app in bamba's runner.
    fs.rmSync(path.join(oldSrv, 'server', 'mcp-diagnose.js'));
    const { session: h } = await post(`/api/sessions/${c.id}/diagnose`, { question: '@@call diagnose__overview {}' });
    const broken = await until(async () => (await ws3(h.id)).events.find((e) => e.k === 'tool_result'));
    check(/Connection closed/.test(broken?.text || ''), 'before the deploy the helper tools fail (as on bamba)', broken?.text);
    await stop(srv);
    srv = await startServer(root);
    await ws3(h.id, { t: 'send', text: '@@call diagnose__overview {}' });
    const ok = await until(async () => (await ws3(h.id)).events.filter((e) => e.k === 'tool_result')[1]);
    check(ok && !ok.isError && ok.text.includes('"Before the deploy"'), "after the deploy the same helper's next message restarts it with working tools", ok?.text?.slice(0, 300));
  } finally {
    await stop(srv);
    runner.kill();
  }
}

main()
  .then(withOldRunner)
  .then(helperFromBeforeDeploy)
  .catch((e) => {
    failures++;
    console.error(e);
  })
  .finally(async () => {
    await browser?.close().catch(() => {});
    server.kill();
    console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
    process.exit(failures ? 1 : 0);
  });
