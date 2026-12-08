#!/usr/bin/env node
// The / menu on the New chat page, before the chat exists: the server asks a short-lived CLI in the
// picked folder for its commands and skills (GET /api/commands), the composer lists them, picking
// one fills it in, and the first message starts the chat with the command. Folder skills follow
// the folder picked. Uses the fake CLI. Needs a build (npm run build).
// Run: node scripts/test-new-chat-slash.mjs   (SCREENSHOT_DIR=dir to keep screenshots)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
  console.error('dist/ is missing: run `npm run build` first');
  process.exit(1);
}
const { chromium } = await import('playwright-core');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ncslash-'));
const port = 20000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'app');
fs.mkdirSync(path.join(repo, '.claude', 'skills', 'deploy-app'), { recursive: true });
fs.writeFileSync(path.join(repo, '.claude', 'skills', 'deploy-app', 'SKILL.md'), '---\nname: deploy-app\ndescription: Deploy the app to staging\n---\nDeploy it.\n');
fs.mkdirSync(path.join(tmp, 'projects', 'other'), { recursive: true });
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
  FAKE_CLAUDE_COMMANDS: JSON.stringify([
    { name: 'ship', description: 'Commit, push and open a PR', argumentHint: '[note]', builtin: false },
    { name: 'code-review', description: 'Review the current diff', builtin: true },
    { name: 'clear', description: 'Clear the conversation', builtin: true },
    { name: 'compact', description: 'Clear history but keep a summary', builtin: true },
    { name: 'model', description: 'Set the model', builtin: true },
  ]),
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET']) delete env[k];

let failures = 0;
let passes = 0;
const check = (cond, msg, extra) => {
  if (cond) passes++;
  else failures++;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${msg}`, !cond && extra !== undefined ? String(extra).slice(0, 600) : '');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));

const shots = process.env.SCREENSHOT_DIR;
if (shots) fs.mkdirSync(shots, { recursive: true });
const shot = (page, name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });

let browser;
async function main() {
  await until(() => fetch(base + '/api/me').then(() => true), 15_000, 'server');
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const api = (p, body) => fetch(base + p, { method: body ? 'POST' : 'GET', headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());

  console.log('GET /api/commands');
  const inRepo = await api(`/api/commands?cwd=${encodeURIComponent(repo)}`);
  const names = (r) => (r.commands || []).map((c) => c.name);
  check(names(inRepo).includes('ship') && names(inRepo).includes('deploy-app'), "a folder lists the CLI's commands and that folder's skills", JSON.stringify(inRepo));
  check(inRepo.commands.find((c) => c.name === 'ship')?.argumentHint === '[note]', 'with descriptions and argument hints');
  const probe = logLines().find((l) => l.argv?.includes('--strict-mcp-config'));
  check(!!probe && probe.argv.includes('-p'), 'the list comes from a short-lived CLI started without MCP servers', JSON.stringify(logLines().map((l) => l.argv).filter(Boolean)));
  const noFolder = await api('/api/commands');
  check(names(noFolder).includes('ship') && !names(noFolder).includes('deploy-app'), "No folder lists the CLI's commands without the app's skills", JSON.stringify(noFolder));
  const probes = logLines().filter((l) => l.argv?.includes('--strict-mcp-config')).length;
  await api(`/api/commands?cwd=${encodeURIComponent(repo)}`);
  check(logLines().filter((l) => l.argv?.includes('--strict-mcp-config')).length === probes, 'asking again within a minute uses the cached list');
  check(probe.argv.includes('--settings') && JSON.parse(probe.argv[probe.argv.indexOf('--settings') + 1]).disableAllHooks === true, "the probe runs none of the folder's hooks", JSON.stringify(probe.argv));
  const envr = await api('/api/environments', { name: 'two', folders: [{ path: path.join(tmp, 'projects', 'other') }, { path: repo }] });
  const inEnv = await api(`/api/commands?envId=${envr.environment?.id || envr.id}`);
  check(names(inEnv).includes('deploy-app'), "an environment lists its other folders' skills too", JSON.stringify(inEnv).slice(0, 300) + JSON.stringify(envr).slice(0, 200));
  const bad = await api(`/api/commands?cwd=${encodeURIComponent('/etc')}`);
  check(!!bad.error, 'a folder outside the projects root is refused', JSON.stringify(bad));

  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const viewports = [
    { name: 'desktop', viewport: { width: 1280, height: 800 } },
    { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  ];
  for (const vp of viewports) {
    console.log(`New chat / menu on ${vp.name}`);
    const ctx = await browser.newContext({ viewport: vp.viewport, isMobile: vp.isMobile, hasTouch: vp.hasTouch, deviceScaleFactor: shots ? 2 : 1, colorScheme: 'dark' });
    await ctx.addInitScript(([folder]) => localStorage.setItem('cw.lastServerFolder', folder), [repo]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
    const loaded = page.waitForResponse((r) => r.url().includes('/api/commands') && r.url().includes('cwd='), { timeout: 15_000 }).catch(() => null);
    await page.goto(base + '/');
    await page.getByPlaceholder('Password').fill('pw');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.locator('.login').waitFor({ state: 'detached', timeout: 10_000 });
    await loaded;
    const box = page.getByRole('textbox', { name: 'First message' });
    await box.waitFor();
    await until(async () => (await box.getAttribute('placeholder')).includes('/ for commands'), 5_000, 'placeholder');
    const menu = page.locator('.slash-menu');
    const items = () => menu.locator('.cm-label').allTextContents();

    if (vp.hasTouch) {
      await box.fill('fix the bug');
      await page.getByRole('button', { name: 'Commands and skills' }).tap();
      await menu.waitFor({ timeout: 3_000 }).catch(() => {});
      await menu.locator('button', { hasText: 'ship' }).first().tap();
      check((await box.inputValue()) === '/ship fix the bug', 'the / button keeps a draft that was already typed', await box.inputValue());
      await box.fill('');
      await page.getByRole('button', { name: 'Commands and skills' }).tap();
    } else {
      await box.click();
      await box.pressSequentially('/');
    }
    check(await menu.waitFor({ timeout: 3_000 }).then(() => true, () => false), vp.hasTouch ? 'the / button opens the menu' : 'typing / opens the menu before the first message');
    const list = await items();
    check(list.includes('ship') && list.includes('deploy-app') && list.includes('model'), "it lists the CLI's commands and the folder's skills", list.join(','));
    check(!list.includes('clear') && !list.includes('compact'), 'commands that need an existing conversation are left out', list.join(','));
    await shot(page, `${vp.name}-menu`);

    await box.pressSequentially('dep');
    check((await items()).join(',') === 'deploy-app', 'typing filters it', (await items()).join(','));
    if (vp.hasTouch) await menu.locator('button', { hasText: 'deploy-app' }).tap();
    else await box.press('Enter');
    check((await box.inputValue()) === '/deploy-app ', 'picking fills in the command', await box.inputValue());
    check((await menu.count()) === 0, 'and closes the menu');
    await box.pressSequentially('now');
    await shot(page, `${vp.name}-filled`);

    const before = logLines().filter((l) => l.prompt).length;
    await page.getByRole('button', { name: 'Start chat' }).click();
    const sent = await until(() => logLines().filter((l) => l.prompt).slice(before)[0], 10_000, 'first prompt').catch(() => null);
    check(sent?.prompt === '/deploy-app now', 'the chat starts with the command as its first message', JSON.stringify(sent));
    await shot(page, `${vp.name}-started`);

    check(errors.length === 0, 'no page errors', errors.join(' | '));
    await ctx.close();
  }

  console.log('another folder');
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(([folder]) => localStorage.setItem('cw.lastServerFolder', folder), [path.join(tmp, 'projects', 'other')]);
  const page = await ctx.newPage();
  const loaded = page.waitForResponse((r) => r.url().includes('/api/commands') && r.url().includes('other'), { timeout: 15_000 }).catch(() => null);
  await page.goto(base + '/');
  await page.getByPlaceholder('Password').fill('pw');
  await page.getByRole('button', { name: 'Sign in' }).click();
  check(!!(await loaded), 'the New chat page asks for the picked folder');
  const box = page.getByRole('textbox', { name: 'First message' });
  await box.click();
  await box.pressSequentially('/');
  const menu = page.locator('.slash-menu');
  await menu.waitFor({ timeout: 3_000 }).catch(() => {});
  const l2 = await menu.locator('.cm-label').allTextContents();
  check(l2.includes('ship') && !l2.includes('deploy-app'), "another folder doesn't list the app's skill", l2.join(','));
  await box.press('Escape');
  check((await menu.count()) === 0, 'Escape closes the menu');
  await ctx.close();
}

main()
  .catch((e) => (failures++, console.error(e)))
  .finally(async () => {
    await browser?.close().catch(() => {});
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\n${passes} passed, ${failures} failed`);
    process.exit(failures ? 1 : 0);
  });
