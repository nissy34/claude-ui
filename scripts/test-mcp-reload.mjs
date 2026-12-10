#!/usr/bin/env node
// MCP servers reload in a running chat without restarting it (the conversation stays): a server
// added, changed, removed or turned off in Settings > MCP servers reaches open chats at once, the
// Reload buttons and /reload-mcp do the same on demand. Uses the REAL Claude CLI (what the CLI does
// with reload_plugins / mcp_reconnect / mcp_toggle is the point), but only its control requests, so
// no sign-in or model call is needed. Skips when `claude` isn't installed.
// Also: plugins installed in Settings or a terminal, and new skill folders, reach the / menu.
// Run: npm run build && node scripts/test-mcp-reload.mjs   (SHOTS=<dir> saves screenshots)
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
const bin = process.env.CW_CLAUDE_BIN || 'claude';
try {
  execFileSync(bin, ['--version'], { stdio: 'ignore' });
} catch {
  console.log('skipped: the Claude CLI is not installed');
  process.exit(0);
}
const { chromium } = await import('playwright-core');
const exe = process.env.CHROMIUM_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);

let failures = 0;
const check = (cond, msg, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${msg}`, !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 500) : '');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-mcpreload-'));
const port = 25000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'app');
fs.mkdirSync(repo, { recursive: true });
// A tiny stdio MCP server that notes each start (with its label) in a log.
const starts = path.join(tmp, 'starts.log');
const echo = path.join(tmp, 'echo-mcp.mjs');
fs.writeFileSync(
  echo,
  `import fs from 'node:fs'; import readline from 'node:readline';
const label = process.argv[2]; fs.appendFileSync(${JSON.stringify(starts)}, label + '\\n');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: label, version: '1' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'hello', description: 'hi', inputSchema: { type: 'object' } }] } });
  else if (m.id != null) send({ jsonrpc: '2.0', id: m.id, result: {} }); });
`
);
const stdio = (label) => ({ type: 'stdio', command: process.execPath, args: [echo, label] });
const startsOf = (label) => (fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').split('\n').filter((l) => l === label).length : 0);

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: path.join(tmp, 'data'),
  CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
  CW_GH_BIN: path.join(here, 'fake-gh.mjs'),
  FAKE_GH_MODE: 'none',
  CW_AUTO_TITLES: '0',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_COWORK_MEMORY_PATH_OVERRIDE', 'CLAUDE_MEMORY_STORES', 'CW_BROWSER']) delete env[k];

let cookie = '';
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p}: ${j.error || res.status}`);
  return j;
}
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await Promise.resolve().then(fn).catch(() => null);
    if (last) return last;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const server = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
const shots = process.env.SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const shot = (page, name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });
try {
  await until(() => fetch(base + '/api/me').then(() => true), 15_000, 'server');
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  const post = (action, body) => api(`/api/claude/mcp-servers/${action}`, { method: 'POST', body: { cwd: repo, ...body } });

  console.log('A chat with one MCP server');
  await post('add', { name: 'alpha', scope: 'user', server: stdio('alpha-1') });
  const { session: c } = await api('/api/sessions', { method: 'POST', body: { cwd: repo, kind: 'chat', name: 'Research' } });
  const status = async () => (await api(`/api/sessions/${c.id}/mcp/status`, { method: 'POST', body: {} })).servers.filter((s) => s.scope !== 'dynamic');
  await api(`/api/sessions/${c.id}/mcp/status`, { method: 'POST', body: { start: true } });
  const first = await until(async () => ((await status()).find((s) => s.name === 'alpha')?.status === 'connected' ? status() : null), 30_000, 'alpha connected').catch(() => status());
  check(first.find((s) => s.name === 'alpha')?.status === 'connected', 'the chat started with alpha connected', first);
  const pid = (await api('/api/sessions')).sessions.find((x) => x.id === c.id);

  console.log('Saved in Settings: open chats pick it up');
  let r = await post('add', { name: 'beta', scope: 'user', server: stdio('beta-1') });
  check(r.applied?.chats === 1, 'adding a server applies it to the one open chat', r.applied);
  let list = await status();
  check(list.find((s) => s.name === 'beta')?.status === 'connected', 'beta is connected in the running chat', list);
  r = await post('update', { name: 'alpha', scope: 'user', server: stdio('alpha-2') });
  check(r.applied?.chats === 1, 'editing a server applies it too', r.applied);
  await until(() => startsOf('alpha-2') >= 1, 10_000, 'alpha restarted with its new settings').catch(() => null);
  check(startsOf('alpha-2') >= 1, 'alpha now runs with its new settings (alpha-2)', fs.readFileSync(starts, 'utf8'));
  r = await post('toggle', { name: 'beta', enabled: false });
  list = await status();
  check(r.applied?.chats === 1 && list.find((s) => s.name === 'beta')?.status === 'disabled', 'turning beta off for this folder turns it off in the chat', { applied: r.applied, list });
  await post('toggle', { name: 'beta', enabled: true });
  list = await status();
  check(list.find((s) => s.name === 'beta')?.status === 'connected', 'and back on', list);
  r = await post('remove', { name: 'beta', scope: 'user' });
  list = await status();
  check(r.applied?.chats === 1 && !list.some((s) => s.name === 'beta'), 'removing beta drops it from the chat', { applied: r.applied, list });
  const same = (await api('/api/sessions')).sessions.find((x) => x.id === c.id);
  check(same.claudeSessionId === pid.claudeSessionId, 'all the while the same Claude session (no restart)', { before: pid.claudeSessionId, after: same.claudeSessionId });

  console.log('Reload buttons in Settings');
  const a2 = startsOf('alpha-2');
  r = await post('reload', { name: 'alpha' });
  check(r.chats === 1, 'Reload on alpha reloads it in the open chat', r);
  check(startsOf('alpha-2') > a2, 'alpha was started again', startsOf('alpha-2'));
  const all0 = startsOf('alpha-2');
  r = await post('reload', {});
  check(r.chats === 1 && startsOf('alpha-2') > all0, 'Reload all does too', r);

  browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const newPage = async (vp = { width: 1400, height: 900 }) => {
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: 'light' });
    await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: base }]);
    return ctx.newPage();
  };
  const page = await newPage();
  await page.goto(`${base}/#s=${c.id}`);
  await page.locator('.composer .mention-input').waitFor({ timeout: 15_000 });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('cw-open-settings', { detail: 'mcp' })));
  const row = page.locator('.item-list .item.card', { hasText: 'alpha' }).first();
  await row.waitFor({ timeout: 30_000 });
  await row.getByRole('button', { name: 'Reload alpha' }).click();
  const note = page.getByTestId('mcp-applied');
  await note.waitFor({ timeout: 30_000 });
  check(/Reloaded in 1 open chat/.test(await note.innerText()), 'the ↻ button says it reloaded in 1 open chat', await note.innerText());
  await shot(page, 'settings-reload');
  await page.getByRole('button', { name: /Reload all/ }).click();
  await sleep(1500);
  await page.keyboard.press('Escape');

  console.log('/reload-mcp in the chat');
  // A server added outside the UI (claude mcp add in a terminal) shows up with /reload-mcp.
  execFileSync(bin, ['mcp', 'add-json', 'gamma', JSON.stringify(stdio('gamma-1')), '-s', 'user'], { env, cwd: repo });
  const box = page.locator('.composer .mention-input');
  await box.click();
  await page.keyboard.type('/reload');
  const menu = page.locator('.composer .cmd-menu');
  await menu.waitFor({ timeout: 5_000 });
  check((await menu.locator('.cm-label').allInnerTexts()).includes('reload-mcp'), 'typing /reload offers /reload-mcp');
  await shot(page, 'chat-slash');
  await page.keyboard.press('Escape');
  await page.keyboard.type('-mcp');
  await page.keyboard.press('Enter');
  const n = page.locator('.notice', { hasText: /Reloaded plugins, skills and \d+ MCP servers.*added gamma/ });
  await n.waitFor({ timeout: 30_000 });
  check(true, '/reload-mcp reloads and says gamma was added: ' + (await n.innerText()));
  list = await status();
  check(list.find((s) => s.name === 'gamma')?.status === 'connected', 'gamma is connected in the running chat', list);
  await box.click();
  await page.keyboard.type('/reload-mcp nope');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await page.locator('.notice', { hasText: "MCP server nope isn't set up for this chat" }).waitFor({ timeout: 30_000 });
  check(true, '/reload-mcp <unknown> says there is nothing to reload');
  await shot(page, 'chat-notices');
  const end = (await api('/api/sessions')).sessions.find((x) => x.id === c.id);
  check(end.claudeSessionId === pid.claudeSessionId, 'still the same Claude session', end.claudeSessionId);

  console.log('Plugins and skills reach the open chat without a restart');
  // A local marketplace with one plugin that has a skill and a command.
  const mkt = path.join(tmp, 'mkt');
  const plug = path.join(mkt, 'plugins', 'hello');
  fs.mkdirSync(path.join(mkt, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(plug, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(plug, 'skills', 'hello-skill'), { recursive: true });
  fs.mkdirSync(path.join(plug, 'commands'), { recursive: true });
  fs.writeFileSync(path.join(mkt, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'testmkt', owner: { name: 't' }, plugins: [{ name: 'hello', source: './plugins/hello', description: 'test' }, { name: 'bye', source: './plugins/bye', description: 'test' }] }));
  fs.writeFileSync(path.join(plug, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'hello', version: '1.0.0', description: 'test plugin' }));
  fs.writeFileSync(path.join(plug, 'skills', 'hello-skill', 'SKILL.md'), '---\nname: hello-skill\ndescription: Says hello for tests\n---\nSay hello.\n');
  fs.writeFileSync(path.join(plug, 'commands', 'hi.md'), '---\ndescription: hi command\n---\nSay hi.\n');
  const bye = path.join(mkt, 'plugins', 'bye');
  fs.mkdirSync(path.join(bye, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(bye, 'skills', 'bye-skill'), { recursive: true });
  fs.writeFileSync(path.join(bye, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'bye', version: '1.0.0', description: 'test plugin' }));
  fs.writeFileSync(path.join(bye, 'skills', 'bye-skill', 'SKILL.md'), '---\nname: bye-skill\ndescription: Says bye for tests\n---\nSay bye.\n');
  await api('/api/claude/marketplaces/action', { method: 'POST', body: { action: 'add', source: mkt } });
  const menuNames = async (typed) => {
    await box.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.type(typed);
    await menu.waitFor({ timeout: 5_000 }).catch(() => null);
    const names = await menu.locator('.cm-label').allInnerTexts().catch(() => []);
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    return names;
  };
  check(!(await menuNames('/hello')).includes('hello:hello-skill'), 'before: no hello skill in the / menu');
  r = await api('/api/claude/plugins/action', { method: 'POST', body: { action: 'install', id: 'hello@testmkt', scope: 'user' } });
  check(!!r.out, 'installing a plugin in Settings answers at once (open chats reload in the background)', r);
  await page.locator('.notice', { hasText: /Plugins updated from Settings\. New in the \/ menu: .*\/hello:hello-skill/ }).waitFor({ timeout: 15_000 });
  check(true, 'the chat says which skills and commands are new');
  const after = await menuNames('/hello');
  check(after.includes('hello:hello-skill') && after.includes('hello:hi'), 'the plugin skill and command are in the / menu', after);
  await shot(page, 'plugin-skill-menu');

  // Installed in a terminal: /reload-mcp picks it up (the CLI reports the new list).
  execFileSync(bin, ['plugin', 'install', 'bye@testmkt'], { env, cwd: repo });
  await box.click();
  await page.keyboard.type('/reload-mcp');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await page.locator('.notice', { hasText: /New in the \/ menu: \/bye:bye-skill/ }).waitFor({ timeout: 30_000 });
  check((await menuNames('/bye')).includes('bye:bye-skill'), '/reload-mcp after a terminal install: bye:bye-skill is in the / menu');

  // A skill folder added by hand: the CLI watches skill folders, the menu follows on its own.
  fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR, 'skills', 'mine-skill'), { recursive: true });
  fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'skills', 'mine-skill', 'SKILL.md'), '---\nname: mine-skill\ndescription: mine\n---\nhi\n');
  const mine = await until(async () => ((await menuNames('/mine')).includes('mine-skill') ? true : null), 20_000, 'mine-skill in the menu').catch(() => false);
  check(mine, 'a new skill folder shows in the / menu without a reload');

  // A skill made in Settings > Skills: open chats reload and list it.
  r = await api('/api/claude/skills/save', { method: 'POST', body: { cwd: repo, scope: 'user', id: 'settings-skill', create: true, content: '---\nname: settings-skill\ndescription: made in Settings\n---\nhi\n' } });
  const made = await until(async () => ((await menuNames('/settings')).includes('settings-skill') ? true : null), 15_000, 'settings-skill in the menu').catch(() => false);
  check(made, 'a skill saved in Settings shows in the / menu');

  r = await api('/api/claude/plugins/action', { method: 'POST', body: { action: 'uninstall', id: 'hello@testmkt', scope: 'user' } });
  const gone = await until(async () => (!(await menuNames('/hello')).includes('hello:hello-skill') ? true : null), 10_000, 'hello gone').catch(() => false);
  check(gone, 'uninstalling it in Settings takes it out of the / menu');
  const fresh = await api(`/api/commands?cwd=${encodeURIComponent(repo)}`).catch(() => null);
  check(!fresh || !(fresh.commands || []).some((x) => x.name === 'hello:hello-skill'), 'the New chat page list forgets it too', fresh?.commands?.map((x) => x.name));
  const still = (await api('/api/sessions')).sessions.find((x) => x.id === c.id);
  check(still.claudeSessionId === pid.claudeSessionId, 'still the same Claude session', still.claudeSessionId);

  console.log('A chat that is not running');
  await api(`/api/sessions/${c.id}/kill`, { method: 'POST', body: {} }).catch(() => null);
  await until(async () => !(await api('/api/sessions')).sessions.find((x) => x.id === c.id)?.running, 15_000, 'stopped').catch(() => null);
  r = await api(`/api/sessions/${c.id}/mcp/reload`, { method: 'POST', body: {} });
  check(r.running === false, 'reload in a stopped chat says it loads the servers when it starts', r);
} catch (e) {
  failures++;
  console.log('  FAIL', e.message);
} finally {
  await browser?.close().catch(() => {});
  server.kill();
  await sleep(300);
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
