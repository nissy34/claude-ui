#!/usr/bin/env node
// Decision cards in the project chat: a card a thread withdrew shows its reason and can still be answered;
// Skip closes an open card without an answer, so the thread no longer needs you; the thread bar's
// "N decisions waiting" chip lists every open card and goes to the one picked.
// Needs dist/ (npm run build). SHOTS=<dir> saves screenshots.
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-deccards-'));
const port = 22000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'app');
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo });
git('init', '-q', '-b', 'main');
fs.writeFileSync(path.join(repo, 'README.md'), '# app\n');
git('add', '.');
git('commit', '-qm', 'init');

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: path.join(tmp, 'data'),
  CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
  CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
  CW_AUTO_TITLES: '0',
  CW_BROWSER: '0',
  CW_PROJECT_BATCH_QUIET_MS: '300',
  CW_PROJECT_BATCH_MAX_MS: '1500',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET']) delete env[k];

let cookie = '';
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p}: ${j.error || res.status}`);
  return j;
}
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const call = (tool, input) => `@@call project__${tool} ${JSON.stringify(input)}`;
const detail = async (id) => (await api(`/api/cprojects/${id}`)).project;

const server = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
let browser;
try {
  await until(() => fetch(base + '/api/me').then(() => true), 15_000, 'server');
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];

  const opts = [
    { label: 'Keep it in tests/', consequence: 'The harness stays next to the tests.' },
    { label: 'Move it to tools/', consequence: 'A separate folder for test tooling.' },
  ];
  const { project } = await api('/api/cprojects', { method: 'POST', body: { name: 'TC removal', folders: [repo] } });
  const T = (await api(`/api/cprojects/${project.id}/threads`, { method: 'POST', body: { title: 'Remove the TC harness', brief: [call('request_decision', { question: 'Where should the harness live?', options: opts, recommended: 0 }), call('request_decision', { question: 'Push E1 and open a PR?', options: [{ label: 'Push and open', consequence: 'Opens a draft PR.' }, { label: 'Wait', consequence: 'Keep it local.' }], recommended: 0 })].join('\n') } })).thread;
  const cards = await until(async () => {
    const d = await detail(project.id);
    return d.decisions.filter((c) => c.thread === T.id).length === 2 && d.decisions;
  }, 15_000, 'two cards');
  const push = cards.find((c) => c.question.startsWith('Push'));
  await until(async () => (await detail(project.id)).threads.find((t) => t.id === T.id)?.status === 'waiting', 10_000, 'thread waits');
  await api(`/api/cprojects/${project.id}/threads/${T.id}/message`, { method: 'POST', body: { text: call('withdraw_decision', { decision_id: push.id, reason: 'The PR is already open (#3)' }) } });
  await until(async () => (await detail(project.id)).decisions.find((c) => c.id === push.id)?.answer, 10_000, 'thread withdrew card');

  const T2 = (await api(`/api/cprojects/${project.id}/threads`, { method: 'POST', body: { title: 'Brainstorm ATP flows', brief: ['First question?', 'Second question?', 'Third question?'].map((q) => call('request_decision', { question: q, options: opts, recommended: 0 })).join('\n') } })).thread;
  await until(async () => (await detail(project.id)).decisions.filter((c) => c.thread === T2.id && !c.answer).length === 3, 15_000, 'three cards');
  browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const [name, viewport] of [['desktop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: shots ? 2 : 1 });
    await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/#p=${project.id}`);
    const card = page.locator('.pj-decision', { hasText: 'Where should the harness live?' }).first();
    await card.waitFor({ timeout: 15_000 });
    await card.scrollIntoViewIfNeeded();
    const withdrawn = page.locator('.pj-decision', { hasText: 'Push E1 and open a PR?' }).first();
    check(/Withdrawn: The PR is already open \(#3\)/.test(await withdrawn.innerText()), `${name}: a card the thread withdrew shows its reason`);
    if (name === 'desktop') {
      check(await card.getByRole('button', { name: 'Skip' }).isVisible() && !(await card.getByRole('button', { name: 'Dismiss' }).count()), 'desktop: an open card offers Skip, and no separate Dismiss');
      check(await withdrawn.getByRole('button', { name: /Wait/ }).isEnabled(), 'desktop: the withdrawn card can still be answered');
      if (shots) await page.screenshot({ path: path.join(shots, `${name}-open.png`) });
      await card.getByRole('button', { name: 'Skip' }).click();
      await until(async () => /Skipped/.test(await card.innerText()), 8000, 'skipped state');
      check(true, 'desktop: Skip closes the card');
      const d = await detail(project.id);
      check(!d.threads.find((t) => t.id === T.id).needsYou, 'desktop: with both cards closed, the thread no longer needs you');
      await sleep(300);
      if (shots) await page.screenshot({ path: path.join(shots, `${name}-closed.png`) });
    } else {
      check(/Skipped/.test(await card.innerText()), 'phone: the skipped card shows Skipped');
      if (shots) await page.screenshot({ path: path.join(shots, `${name}-closed.png`) });
    }
    // A thread with several open cards: the bar's chip lists them all, and picking one scrolls to it.
    await page.goto(`${base}/#s=${T2.id}`);
    const chip = page.locator('.pj-dec-chip');
    await chip.waitFor({ timeout: 15_000 });
    check(/3 decisions waiting/.test(await chip.innerText()), `${name}: the chip counts the thread's 3 open cards`, await chip.innerText());
    await chip.click();
    const items = page.locator('.pj-dec-pop [role=menuitem]');
    await items.first().waitFor({ timeout: 5000 });
    const listed = await items.allInnerTexts();
    check(listed.length === 3 && ['First question?', 'Second question?', 'Third question?'].every((q, i) => listed[i].includes(q)), `${name}: the chip lists every open card, oldest first`, listed);
    if (shots) await page.screenshot({ path: path.join(shots, `${name}-chip-list.png`) });
    await items.nth(2).click();
    const third = page.locator('.pj-conversation .pj-decision', { hasText: 'Third question?' });
    await until(async () => (await third.evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.top < window.innerHeight; })), 5000, 'third card on screen');
    check(await page.locator('.pj-dec-pop').count() === 0, `${name}: picking a card closes the list and scrolls to that card`);
    if (shots) await page.screenshot({ path: path.join(shots, `${name}-chip-picked.png`) });
    check(!errors.length, `${name}: no page errors`, errors);
    await ctx.close();
  }
} catch (e) {
  failures++;
  console.log('  FAIL', e.message);
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  await new Promise((r) => (server.exitCode !== null ? r() : server.once('exit', r)));
  if (!process.env.KEEP) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
