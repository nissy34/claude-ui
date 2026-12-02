#!/usr/bin/env node
// /teams in the web UI: typed in a chat, a project thread or the project chat it follows that chat in
// Teams (the Teams bridge then opens its thread), /teams off stops it, and the ⋯ menus do the same.
// Nothing reaches Claude. Uses the fake CLI; the bridge's side is covered by test-bridge.mjs.
// Run: npm run build && node scripts/test-teams-command.mjs   (SHOTS=<dir> saves screenshots)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (!fs.existsSync(path.join(here, '..', 'dist', 'index.html'))) {
  console.error('dist/ is missing: run `npm run build` first');
  process.exit(1);
}
const { chromium } = await import('playwright-core');
const exe = process.env.CHROMIUM_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);

let failures = 0;
const check = (cond, msg, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${msg}`, !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 400) : '');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-teamscmd-'));
const port = 24000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'app');
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo });
git('init', '-q', '-b', 'main');
fs.writeFileSync(path.join(repo, 'README.md'), '# app\n');
git('add', '.');
git('commit', '-qm', 'init');
const log = path.join(tmp, 'fake.log');
const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: path.join(tmp, 'data'),
  CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
  CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
  CW_GH_BIN: path.join(here, 'fake-gh.mjs'),
  FAKE_GH_MODE: 'none',
  FAKE_CLAUDE_LOG: log,
  CW_AUTO_TITLES: '0',
  CW_PROJECT_BATCH_QUIET_MS: '300',
  CW_PROJECT_BATCH_MAX_MS: '1500',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CW_BROWSER']) delete env[k];

let cookie = '';
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', cookie, ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p}: ${j.error || res.status}`);
  return j;
}
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const call = (tool, input) => `@@call project__${tool} ${JSON.stringify(input)}`;
const prompts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.prompt !== undefined) : []);
const bridgeEvents = async () => {
  const token = fs.readFileSync(path.join(tmp, 'data', 'bridge-token'), 'utf8').trim();
  return (await api('/api/bridge/events?after=0', { headers: { authorization: `Bearer ${token}`, cookie: '' } })).events;
};

const server = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
let browser;
const shots = process.env.SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const shot = (page, name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });
try {
  await until(() => fetch(base + '/api/me').then(() => true), 15_000, 'server');
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const newPage = async (vp = { width: 1400, height: 860 }, scheme = 'light') => {
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme });
    await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: base }]);
    return ctx.newPage();
  };

  console.log('a chat');
  const { session: c } = await api('/api/sessions', { method: 'POST', body: { cwd: repo, kind: 'chat', name: 'Release notes', prompt: '@@say Drafted the release notes.' } });
  await until(async () => (await api('/api/sessions')).sessions.find((x) => x.id === c.id)?.state === 'idle', 15_000, 'chat idle');
  const page = await newPage();
  await page.goto(`${base}/#s=${c.id}`);
  const box = page.locator('.composer .mention-input');
  await box.waitFor({ timeout: 15_000 });
  await box.click();
  await page.keyboard.type('/tea');
  const menu = page.locator('.composer .cmd-menu');
  await menu.waitFor({ timeout: 5_000 });
  check((await menu.locator('.cm-label').allInnerTexts()).includes('teams'), 'typing /tea offers /teams');
  await shot(page, 'chat-slash');
  const before = prompts().length;
  await page.keyboard.press('Escape');
  await page.keyboard.type('ms');
  await page.keyboard.press('Enter');
  await page.locator('.notice', { hasText: 'Following this chat in Teams' }).waitFor({ timeout: 10_000 });
  check(true, '/teams follows the chat and says so in the chat');
  const s1 = (await api('/api/sessions')).sessions.find((x) => x.id === c.id);
  check(s1.teamsFollow && s1.teamsThread && !s1.teamsOff, 'the chat is followed (its turns go to Teams)', s1);
  await sleep(500);
  check(prompts().length === before, 'nothing was sent to Claude');
  const ev = (await bridgeEvents()).find((e) => e.type === 'thread' && e.follow === 'on' && e.target.id === c.id);
  check(ev && ev.target.type === 'chat' && ev.target.name === 'Release notes', 'the bridge is told to open its thread', ev);
  await page.locator('.topbar button[title="More"]').click();
  const stop = page.locator('button', { hasText: 'Stop following in Teams' });
  await stop.waitFor({ timeout: 5_000 });
  check(true, 'the ⋯ menu now says "Stop following in Teams"');
  await shot(page, 'chat-menu');
  await stop.click();
  await page.locator('.notice', { hasText: 'Stopped following this chat in Teams' }).waitFor({ timeout: 10_000 });
  const s2 = (await api('/api/sessions')).sessions.find((x) => x.id === c.id);
  check(!s2.teamsFollow && !s2.teamsThread && s2.teamsOff, 'and stops it', s2);
  await box.click();
  await page.keyboard.type('/teams');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await until(async () => (await api('/api/sessions')).sessions.find((x) => x.id === c.id)?.teamsFollow, 10_000, 'followed again');
  await box.click();
  await page.keyboard.type('/teams off');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await until(async () => (await api('/api/sessions')).sessions.find((x) => x.id === c.id)?.teamsOff, 10_000, 'off again');
  check(true, '/teams and /teams off typed in full work too');
  await box.click();
  await page.keyboard.type('/teams update every 30m');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await page.locator('.notice', { hasText: 'Teams updates for this chat every 30 minutes' }).waitFor({ timeout: 10_000 });
  const s3 = (await api('/api/sessions')).sessions.find((x) => x.id === c.id);
  check(s3.teamsEvery === 30 && s3.teamsOff, '/teams update every 30m turns on periodic updates, leaving result updates off', s3);
  const uev = await until(async () => (await bridgeEvents()).find((e) => e.type === 'update' && e.session?.id === c.id), 5_000, 'first update').catch(() => null);
  check(uev && /Idle since/.test(uev.text), 'the first update goes to the bridge at once', uev);
  await page.locator('.topbar button[title="More"]').click();
  const ustop = page.locator('button', { hasText: 'Stop Teams updates (every 30 min)' });
  await ustop.waitFor({ timeout: 5_000 });
  await shot(page, 'chat-menu-updates');
  await ustop.click();
  await until(async () => !(await api('/api/sessions')).sessions.find((x) => x.id === c.id)?.teamsEvery, 10_000, 'updates off');
  check(true, 'the ⋯ menu shows them and stops them');
  await page.context().close();

  console.log('a project thread and the project chat');
  const { project } = await api('/api/cprojects', { method: 'POST', body: { name: 'Docs', folders: [repo], prompt: `fix the docs\n${call('start_thread', { title: 'Fix the docs', brief: 'Fix them.', new: true })}\n${call('post_message', { text: 'On it.' })}` } });
  const pid = project.id;
  const t = await until(async () => (await api(`/api/cprojects/${pid}`)).project.threads[0], 30_000, 'thread');
  await until(() => prompts().some((x) => x.prompt.includes('Fix them.')), 30_000, "thread's first turn");
  const p2 = await newPage();
  await p2.goto(`${base}/#p=${pid}&t=${t.id}`);
  const ta = p2.locator('.pjp-composer textarea');
  await ta.waitFor({ timeout: 15_000 });
  await ta.click();
  await ta.pressSequentially('/tea');
  const tmenu = p2.locator('.pjp-composer .slash-menu');
  await tmenu.waitFor({ timeout: 5_000 });
  check((await tmenu.locator('.cm-label').allInnerTexts()).includes('teams'), "a thread's / menu offers /teams");
  await shot(p2, 'thread-slash');
  const before2 = prompts().length;
  await ta.fill('/teams');
  await ta.press('Escape');
  await ta.press('Enter');
  await p2.locator('.pj-notice', { hasText: 'Following "Fix the docs" in Teams' }).first().waitFor({ timeout: 10_000 });
  check(true, '/teams in a thread follows it and shows a notice in the thread');
  await sleep(500);
  check(!prompts().slice(before2).some((x) => /\/teams/.test(x.prompt)), 'nothing was sent to the thread');
  const tev = (await bridgeEvents()).find((e) => e.type === 'thread' && e.follow === 'on' && e.target.id === t.id);
  check(tev && tev.target.type === 'chat' && tev.target.name === 'Docs · Fix the docs', 'the thread gets a Teams thread of its own, named "Project · thread"', tev);
  await until(async () => (await api(`/api/cprojects/${pid}`)).project.threads[0].teams, 10_000, 'thread followed');
  await p2.locator('.pjp-head button[title="More"]').last().click();
  const tstop = p2.locator('button', { hasText: 'Stop following in Teams' });
  await tstop.waitFor({ timeout: 5_000 });
  check(true, "the thread's ⋯ menu says Stop following in Teams");
  await shot(p2, 'thread-menu');
  await tstop.click();
  await until(async () => !(await api(`/api/cprojects/${pid}`)).project.threads[0].teams, 10_000, 'thread unfollowed');
  check(true, 'and stops it');
  await p2.context().close();

  const p3 = await newPage();
  await p3.goto(`${base}/#p=${pid}`);
  const pbox = p3.locator('.pj-composer-box textarea');
  await pbox.waitFor({ timeout: 15_000 });
  await pbox.click();
  await pbox.pressSequentially('/tea');
  const pmenu = p3.locator('.pj-composer-box .slash-menu');
  await pmenu.waitFor({ timeout: 5_000 });
  check((await pmenu.locator('.cm-label').allInnerTexts()).includes('teams'), 'the project chat offers /teams');
  await shot(p3, 'project-slash');
  await pbox.fill('/teams');
  await pbox.press('Escape');
  await pbox.press('Enter');
  await p3.locator('.pj-notice', { hasText: 'Following the project chat in Teams' }).first().waitFor({ timeout: 10_000 });
  check(true, '/teams in the project chat follows the project and says so');
  await pbox.fill('/teams update every 1h');
  await pbox.press('Escape');
  await pbox.press('Enter');
  await p3.locator('.pj-notice', { hasText: 'Teams updates for the project every 1 hour' }).first().waitFor({ timeout: 10_000 });
  check((await api('/api/cprojects')).projects.find((x) => x.id === pid).teamsEvery === 60, '/teams update every 1h in the project chat sets the project\'s updates');
  const pev = (await bridgeEvents()).find((e) => e.type === 'thread' && e.follow === 'on' && e.target.type === 'project');
  check(pev?.target.id === pid, "the bridge is told to use the project's thread", pev);
  const row = p3.locator('.session-row', { hasText: 'Docs' }).first();
  await row.hover();
  await row.locator('button[title="More"]').click();
  const pstop = p3.locator('button', { hasText: 'Stop following in Teams' });
  await pstop.waitFor({ timeout: 5_000 });
  check(true, "the project's ⋯ menu in the sidebar says Stop following in Teams");
  await shot(p3, 'project-menu');
  await pstop.click();
  await until(async () => !(await api('/api/cprojects')).projects.find((x) => x.id === pid).teams, 10_000, 'project unfollowed');
  check(true, 'and stops it');
  await p3.context().close();
} catch (e) {
  failures++;
  console.log('  FAIL', e.message);
} finally {
  await browser?.close();
  // Wait for the server to exit before removing its folder (it writes state on the way out).
  const exited = server.exitCode === null && server.signalCode === null ? new Promise((r) => server.once('exit', r)) : null;
  server.kill();
  await Promise.race([exited, sleep(5000)]);
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
if (!failures) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failures ? 1 : 0);
