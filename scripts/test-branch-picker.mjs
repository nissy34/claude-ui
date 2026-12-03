#!/usr/bin/env node
// The New chat page's worktree branch picker can be searched: a repository with many branches,
// type to filter, arrows + Enter or a tap to pick, on a desktop and a phone viewport. Also the
// branch picker in the New environment dialog. Needs a build (npm run build).
// Run: node scripts/test-branch-picker.mjs   (SCREENSHOT_DIR=dir to keep screenshots)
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

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  console.error('playwright-core is not installed (it is an optional dependency)');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bp-'));
const port = 19000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'demo');
fs.mkdirSync(repo, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: repo });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });
// Branch names like the ones in a busy repository.
const names = [];
for (let i = 1; i <= 6; i++) names.push(`hsdev-28304-pass-1image-${i}`, `hsdev-28304-dev-4-slots-${i}`, `soak${i}-ms-pairs4`, `density-${i}-pairs`, `ms/remote-va-gfx-${i}`);
names.push('hsdev-28301-gpu-failures', 'hsdev-28303-scaling-rollout', 'multisession-fixes-soak');
for (const n of names) execFileSync('git', ['branch', n], { cwd: repo });

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: path.join(tmp, 'data'),
  CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
  CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
  CW_BROWSER: '0',
  CW_AUTO_TITLES: '0',
  FAKE_CLAUDE_LOG: path.join(tmp, 'fake.log'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET']) delete env[k];

let failures = 0;
let passes = 0;
const check = (cond, msg, extra) => {
  if (cond) {
    passes++;
    console.log(`  ok   ${msg}`);
  } else {
    failures++;
    console.log(`  FAIL ${msg}`, extra !== undefined ? String(extra).slice(0, 600) : '');
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));


const shots = process.env.SCREENSHOT_DIR;
if (shots) fs.mkdirSync(shots, { recursive: true });
const shot = (page, name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });

let browser;
async function main() {
  const end = Date.now() + 15_000;
  while (!(await fetch(base + '/api/me').then(() => true).catch(() => false))) {
    if (Date.now() > end) throw new Error('server did not start');
    await sleep(150);
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const viewports = [
    { name: 'desktop', viewport: { width: 1280, height: 800 } },
    { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  ];
  for (const vp of viewports) {
    console.log(`branch picker on ${vp.name}`);
    const ctx = await browser.newContext({ viewport: vp.viewport, isMobile: vp.isMobile, hasTouch: vp.hasTouch, deviceScaleFactor: shots ? 2 : 1, colorScheme: 'dark' });
    await ctx.addInitScript(([folder]) => {
      localStorage.setItem('cw.lastServerFolder', folder);
      localStorage.setItem('cw.worktree', '1');
    }, [repo]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));

    const loaded = page.waitForResponse((r) => r.url().includes('/api/git/branches'), { timeout: 15_000 }).catch(() => null);
    await page.goto(base + '/');
    await page.getByPlaceholder('Password').fill('pw');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.locator('.login').waitFor({ state: 'detached', timeout: 10_000 });

    const chip = page.getByRole('button', { name: 'Branch the worktree starts from' });
    check(await chip.waitFor({ timeout: 10_000 }).then(() => true, () => false), 'the branch chip shows with Worktree on');
    await loaded;
    await sleep(100);
    await chip.click();
    const search = page.getByRole('textbox', { name: 'Search branches' }).or(page.getByRole('searchbox', { name: 'Search branches' }));
    check(await search.waitFor({ timeout: 3_000 }).then(() => true, () => false), 'opening it shows a search box');
    const rows = page.locator('.bp-row');
    // Every branch plus the default entry (main itself is also listed: the repo has no remote).
    check((await rows.count()) >= names.length + 1, `it lists every branch (${names.length}) plus the default`, await rows.count());
    const pop = await page.locator('.bp-pop').boundingBox();
    const vw = vp.viewport.width;
    check(pop && pop.x >= 0 && pop.x + pop.width <= vw && pop.y >= 0 && pop.y + pop.height <= vp.viewport.height, 'the popover fits on screen', JSON.stringify(pop));
    await shot(page, `${vp.name}-open`);

    if (vp.hasTouch) await search.tap();
    else check(await search.evaluate((el) => el === document.activeElement), 'the search box has focus on desktop');
    await search.fill('28304 slots');
    check((await rows.count()) === 6, 'typing "28304 slots" leaves the 6 matching branches', await rows.count());
    await shot(page, `${vp.name}-filtered`);
    if (vp.hasTouch) {
      await page.locator('.bp-row', { hasText: 'hsdev-28304-dev-4-slots-3' }).tap();
    } else {
      await search.press('ArrowDown');
      await search.press('ArrowDown');
      await search.press('Enter');
    }
    check(await page.locator('.bp-pop').count() === 0, 'picking closes the popover');
    const label = await page.locator('.nc-branch').textContent();
    check(label.includes('from hsdev-28304-dev-4-slots-3'), 'the chip shows the picked branch', label);

    await chip.click();
    await search.fill('zzz-nothing');
    check(await page.getByText('No branch matches').isVisible(), 'no match says so');
    await search.press('Escape');
    check(await page.locator('.bp-pop').count() === 0, 'Escape closes it');

    await chip.click();
    await search.fill('main');
    await page.locator('.bp-row').first().click();
    check((await page.locator('.nc-branch').textContent()).includes('from main'), 'the default branch can be picked again');

    if (!vp.isMobile) {
      // The New environment dialog's per-folder branch picker, inside a scrolling dialog body.
      await page.locator('button[title="Folder Claude works in"]').click();
      const settingsBtn = page.getByRole('button', { name: 'Settings for demo' });
      if (await settingsBtn.count()) {
        await settingsBtn.click();
        const efChip = page.getByRole('button', { name: 'Branch for demo' });
        check(await efChip.waitFor({ timeout: 5_000 }).then(() => true, () => false), 'the environment dialog has the branch picker');
        await efChip.click();
        await search.fill('gpu');
        check((await rows.count()) === 1, 'it filters too');
        await shot(page, `${vp.name}-env-dialog`);
        await search.press('Escape');
        check(await page.locator('.env-dialog').count() === 1, 'Escape in the search closes only the picker, not the dialog');
        await search.waitFor({ state: 'detached' }).catch(() => {});
        await efChip.click();
        await search.fill('gpu');
        await search.press('Enter');
        check((await efChip.textContent()).includes('hsdev-28301-gpu-failures'), 'picking sets the folder branch');
      } else check(false, 'found the folder settings button');
    }

    check(errors.length === 0, 'no page errors', errors.join(' | '));
    await ctx.close();
  }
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
