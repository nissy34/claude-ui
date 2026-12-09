#!/usr/bin/env node
// The New chat page's composer has a chat composer's options before the chat exists: permission
// mode, model, effort, + menu (files, skills), pictures. Picks apply from the first message: the
// CLI starts with --permission-mode/--model/--effort, pictures go inline and files are moved into
// the chat's own uploads folder. Uses the fake CLI. Needs a build (npm run build).
// Run: node scripts/test-new-chat-options.mjs   (SCREENSHOT_DIR=dir to keep screenshots)
import { spawn } from 'node:child_process';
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-ncopts-'));
const port = 21000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'app');
fs.mkdirSync(repo, { recursive: true });
const log = path.join(tmp, 'fake.log');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const pngFile = path.join(tmp, 'shot.png');
fs.writeFileSync(pngFile, PNG);
const txtFile = path.join(tmp, 'notes.txt');
fs.writeFileSync(txtFile, 'hello notes');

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
  FAKE_CLAUDE_COMMANDS: JSON.stringify([{ name: 'ship', description: 'Commit, push and open a PR', builtin: false }]),
  FAKE_CLAUDE_MODELS: JSON.stringify([
    {
      value: 'default',
      displayName: 'Default (recommended)',
      description: 'Opus 5.5 · Most capable',
      supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      value: 'sonnet',
      displayName: 'Sonnet',
      description: 'Sonnet 5.5 · Fast everyday work',
      supportedEffortLevels: ['low', 'medium', 'high'],
    },
    {
      value: 'haiku',
      displayName: 'Haiku',
      description: 'Haiku 5.5 · Fastest',
    },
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
const logLines = () =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve()
      .then(fn)
      .catch(() => null);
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
const chatArgv = () => logLines().filter((l) => l.argv && !l.argv.includes('--strict-mcp-config') && l.argv.includes('--input-format'));

let browser;
async function main() {
  await until(() => fetch(base + '/api/me').then(() => true), 15_000, 'server');
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const viewports = [
    { name: 'desktop', viewport: { width: 1280, height: 800 } },
    {
      name: 'phone',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    },
  ];
  for (const vp of viewports) {
    console.log(`New chat options on ${vp.name}`);
    const ctx = await browser.newContext({
      viewport: vp.viewport,
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
      deviceScaleFactor: shots ? 2 : 1,
      colorScheme: 'dark',
    });
    await ctx.addInitScript(([folder]) => localStorage.getItem('cw.lastServerFolder') || localStorage.setItem('cw.lastServerFolder', folder), [repo]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
    await page.goto(base + '/');
    await page.getByPlaceholder('Password').fill('pw');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.locator('.login').waitFor({ state: 'detached', timeout: 10_000 });
    const box = page.getByRole('textbox', { name: 'First message' });
    await box.waitFor();
    const bar = page.locator('.nc-compose .composer-bar');
    const click = (loc) => (vp.hasTouch ? loc.tap() : loc.click());

    // Mode chip: starts in the Settings default (Auto), Plan picked from its menu.
    const modeChip = bar.locator('button[class*="mode-"]');
    check(/Auto/.test(await modeChip.innerText()), 'the mode chip starts in Auto mode (the default for new chats)', await modeChip.innerText());
    await shot(page, `${vp.name}-page`);
    await click(modeChip);
    await shot(page, `${vp.name}-mode-menu`);
    await click(page.locator('.nc-compose .pop button', { hasText: 'Plan mode' }));
    check(/Plan/.test(await modeChip.innerText()), 'picking Plan mode shows on the chip', await modeChip.innerText());

    // Model chip.
    const modelChip = bar.locator('button[title="Model"]');
    await until(() => modelChip.count(), 5000, 'model chip');
    const effortChip = bar.locator('button[title^="Effort"]');
    if (!vp.hasTouch) {
      // Max effort on the default model, then a model without Max: effort goes back to its default.
      await effortChip.click();
      await page.locator('.nc-compose .pop button', { hasText: 'Max' }).click();
      check(/Max effort/.test(await effortChip.innerText()), 'Max effort can be picked on the default model', await effortChip.innerText());
    }
    await click(modelChip);
    await page.locator('.nc-compose .pop button', { hasText: 'Sonnet' }).first().waitFor({ timeout: 5000 });
    await shot(page, `${vp.name}-model-menu`);
    await click(page.locator('.nc-compose .pop button', { hasText: 'Sonnet' }).first());
    check(/Sonnet/.test(await modelChip.innerText()), 'picking Sonnet shows on the model chip', await modelChip.innerText());
    if (!vp.hasTouch) await until(async () => (await effortChip.innerText()).trim().startsWith('Effort'), 3000, 'effort reset').catch(() => {});
    if (!vp.hasTouch) check((await effortChip.innerText()).trim().startsWith('Effort'), "an effort Sonnet doesn't support goes back to the default", await effortChip.innerText());

    // Effort chip (only the levels the model supports).
    check(await effortChip.isVisible(), 'the effort chip is shown');
    await click(effortChip);
    const levels = await page.locator('.nc-compose .pop button').allInnerTexts();
    check(!levels.some((l) => /Max/.test(l)) && levels.some((l) => /High/.test(l)), "it lists only Sonnet's effort levels", levels.join('|'));
    await shot(page, `${vp.name}-effort-menu`);
    await click(page.locator('.nc-compose .pop button', { hasText: 'High' }).first());
    check((vp.hasTouch ? /^High\b/ : /High effort/).test(await effortChip.innerText()), 'High effort shows on the chip', await effortChip.innerText());

    // + menu: files and skills.
    await click(bar.getByRole('button', { name: 'Add files, skills and more' }));
    const plus = page.locator('.plus-pop');
    check(await plus.locator('button', { hasText: 'Upload or add files' }).isVisible(), 'the + menu offers Upload or add files');
    check(await plus.locator('button', { hasText: 'Skills and commands' }).isVisible(), 'and Skills and commands');
    await click(plus.locator('button', { hasText: 'Skills and commands' }));
    await page
      .locator('.plus-pop .pop button', { hasText: '/ship' })
      .first()
      .waitFor({ timeout: 5000 })
      .catch(() => {});
    await shot(page, `${vp.name}-plus-menu`);
    const chooser = page.waitForEvent('filechooser');
    await click(plus.locator('button', { hasText: 'Upload or add files' }));
    await (await chooser).setFiles([pngFile, txtFile]);
    await page.locator('.nc-compose .thumb img').waitFor({ timeout: 5000 });
    await until(() => page.locator('.nc-compose .attach:not(.loading)').count(), 5000, 'file uploaded');
    check((await page.locator('.nc-compose .thumb').count()) === 1, 'a picture shows as a thumbnail');
    check(/notes\.txt/.test(await page.locator('.nc-compose .attach').innerText()), 'a file shows as a chip', await page.locator('.nc-compose .attach').innerText());

    await box.fill(`look at these (${vp.name})`);
    await shot(page, `${vp.name}-ready`);
    const before = chatArgv().length;
    const prompts = logLines().filter((l) => l.prompt).length;
    await click(page.getByRole('button', { name: 'Start chat' }));
    const argv = (await until(() => chatArgv()[before], 10_000, 'chat CLI').catch(() => null))?.argv || [];
    const arg = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
    check(arg('--permission-mode') === 'plan', 'the chat starts in Plan mode', argv.join(' '));
    check(arg('--model') === 'sonnet', 'with the picked model', argv.join(' '));
    check(arg('--effort') === 'high', 'and the picked effort', argv.join(' '));
    const sent = await until(
      () =>
        logLines()
          .filter((l) => l.prompt)
          .slice(prompts)[0],
      10_000,
      'first prompt',
    ).catch(() => null);
    check(sent?.images === 1, 'the picture goes with the first message', JSON.stringify(sent));
    const m = /Attached files:\n- (.+)$/m.exec(sent?.prompt || '');
    check(sent?.prompt.startsWith(`look at these (${vp.name})`) && !!m, 'the file is listed in the first message', JSON.stringify(sent));
    check(!!m && /uploads[\\/][0-9a-f-]{36}[\\/]notes\.txt$/.test(m[1]) && fs.readFileSync(m[1], 'utf8') === 'hello notes', "the file sits in the chat's own uploads folder", m?.[1]);
    check(!fs.readdirSync(path.join(tmp, 'data', 'uploads')).some((d) => d.startsWith('draft-')), 'no draft upload folder is left behind');
    await page.locator('.composer-wrap').waitFor({ timeout: 10_000 });
    await shot(page, `${vp.name}-started`);
    const chatMode = page.locator('.composer-wrap button[class*="mode-"]');
    check(/Plan/.test(await chatMode.innerText()), "the chat's composer shows Plan mode", await chatMode.innerText());

    // Model and effort picks are kept as the defaults for the next new chat.
    const prefs = await page.evaluate(() => JSON.parse(localStorage.getItem('cw.prefs') || '{}'));
    check(prefs.newModel === 'sonnet' && prefs.newEffort === 'high', 'the picks become the defaults for new chats', JSON.stringify(prefs));
    check(errors.length === 0, 'no page errors', errors.join(' | '));
    await ctx.close();
  }
}

main()
  .catch((e) => (failures++, console.error(e)))
  .finally(async () => {
    await browser?.close().catch(() => {});
    const exited = new Promise((r) => server.once('exit', r));
    server.kill();
    await Promise.race([exited, sleep(5000)]);
    fs.rmSync(tmp, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
    console.log(`\n${passes} passed, ${failures} failed`);
    process.exit(failures ? 1 : 0);
  });
