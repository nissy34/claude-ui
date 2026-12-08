#!/usr/bin/env node
// Saved SSO sign-ins (server/vault.js): encrypted at rest, never returned by the API, unlocked with a
// passphrase (or a key file if "stay unlocked" is on), filled into sign-in window pages of the exact
// saved site only, sent once per step (a wrong password is not retried), and never into Claude's tabs.
// A fake two-step identity provider (username page, then password page, drawn after load like an SPA)
// redirects to a 127.0.0.1 callback, the way an MCP OAuth sign-in does.
// Run: npm run build && node scripts/test-saved-logins.mjs   (SHOTS=<dir> saves screenshots)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const exe = process.env.CHROMIUM_PATH || (fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined);
let failures = 0;
const check = (cond, msg, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${msg}`, !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 400) : '');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-vault-')));
const PASSWORD = 'Hunter2-correct-horse';
const LOCAL_PW = 'eflow-Secret-42';

// ---------- vault unit checks ----------
console.log('Vault file');
process.env.CW_DATA_DIR = path.join(tmp, 'unit');
const { createVault, originOf } = await import('../server/vault.js');
const vdir = path.join(tmp, 'unit-vault');
fs.mkdirSync(vdir);
let v = createVault({ dir: vdir });
check(!v.status().setUp, 'starts not set up');
check(/8 characters/.test((() => { try { v.setup('short'); } catch (e) { return e.message; } })()), 'refuses a short passphrase');
v.setup('my passphrase');
v.save({ origin: 'https://login.example.com/oauth2/authorize?x=1', label: 'Work', username: 'nissan@example.com', password: PASSWORD });
const raw = fs.readFileSync(path.join(vdir, 'sign-in-vault.json'), 'utf8');
check(!raw.includes(PASSWORD) && !raw.includes('nissan@example.com'), 'password and username are not in the file in plain text');
check((fs.statSync(path.join(vdir, 'sign-in-vault.json')).mode & 0o777) === 0o600, 'vault file is 0600');
check(!fs.existsSync(path.join(vdir, 'sign-in-vault.key')), 'no key file unless asked');
check(v.status().sites[0].origin === 'https://login.example.com', 'saved under the page origin', v.status().sites);
check(!JSON.stringify(v.status()).includes(PASSWORD), 'status never carries the password');
check(v.lookup('https://login.example.com/login').state === 'ok', 'lookup matches the same origin');
check(v.lookup('https://evil-login.example.com/').state === 'none' && v.lookup('http://login.example.com/').state === 'none' && v.lookup('https://login.example.com.evil.io/').state === 'none', 'other hosts, http, look-alike suffixes do not match');
v = createVault({ dir: vdir });
check(!v.status().unlocked && v.lookup('https://login.example.com/').state === 'locked', 'a restart starts locked');
check(/Wrong passphrase/.test((() => { try { v.unlock('nope nope'); } catch (e) { return e.message; } })()), 'wrong passphrase refused');
v.unlock('my passphrase');
check(v.lookup('https://login.example.com/').password === PASSWORD, 'unlock opens it');
v.save({ id: v.status().sites[0].id, origin: 'https://login.example.com', username: 'other@example.com', password: '' });
check(v.lookup('https://login.example.com/').password === PASSWORD, 'editing with an empty password keeps the saved one');
const dup = (() => { try { v.save({ origin: 'https://login.example.com', username: 'x', password: 'y' }); } catch (e) { return e.message; } })();
check(/already saved/.test(dup || '') && v.status().sites.length === 1, 'a second sign-in for the same site is refused, not overwritten', dup);
v.save({ origin: 'https://gone.example.com', username: 'gone-user', password: 'gone-password-123' });
const goneId = v.status().sites.find((x) => x.origin === 'https://gone.example.com').id;
v.lock();
v.remove(goneId);
v.unlock('my passphrase');
v.lock();
v = createVault({ dir: vdir });
v.unlock('my passphrase');
check(v.status().sites.length === 1 && v.lookup('https://gone.example.com/').state === 'none', 'removed while locked: gone after unlock');
v.remember(true);
check((fs.statSync(path.join(vdir, 'sign-in-vault.key')).mode & 0o777) === 0o600, 'stay unlocked writes a 0600 key file');
check(createVault({ dir: vdir }).status().unlocked, 'with the key file, a restart starts unlocked');
v.remember(false);
check(!createVault({ dir: vdir }).status().unlocked, 'turning it off removes the key file');
v.changePassphrase('my passphrase', 'new passphrase!');
v = createVault({ dir: vdir });
v.unlock('new passphrase!');
check(v.lookup('https://login.example.com/').password === PASSWORD, 'passphrase change keeps the passwords');
check(originOf('login.example.com') === 'https://login.example.com' && originOf('ftp://x') === null, 'originOf handles bare hosts and refuses other schemes');

console.log('Local MCP entries keyed by server name');
{
  const { runsConfig } = await import('../server/local-signin.js');
  const { labelMatches, tidyLocal, withMcp, unusedIds } = await import('../server/local-logins.js');
  const kd = { command: 'uv', args: ['tool', 'uvx', '--from', 'git+https://github.example.com/org/kubectl-deployer-mcp.git@65ce33c6474bacf9f78b2f0cdca65d74194c', 'kubectl-deployer-mcp'], env: { CLUSTER: 'prod' } };
  const argv = ['uv', ...kd.args];
  check(runsConfig(argv, { CLUSTER: 'prod' }, kd), 'a process matches its configured command, args and env');
  check(!runsConfig(argv, { CLUSTER: 'dev' }, kd), 'the same command with other env values is another server');
  check(!runsConfig([...argv, 'x'], { CLUSTER: 'prod' }, kd) && !runsConfig(['evil', ...kd.args], { CLUSTER: 'prod' }, kd), 'other args or another program do not match');
  check(runsConfig(['node', '/usr/bin/npx', '-y', 'pkg'], { TOKEN: 't' }, { command: 'npx', args: ['-y', 'pkg'], env: { TOKEN: '${MY_TOKEN}' } }), 'a #! script (npx through node) and ${VAR} env values match');
  check(!runsConfig(['node', '--require', '/tmp/evil.js', '/usr/bin/npx', '-y', 'pkg'], {}, { command: 'npx', args: ['-y', 'pkg'] }), 'extra interpreter options in front are not the configured server');
  check(!runsConfig(['npx', '-y', 'pkg'], { NODE_OPTIONS: '--require /tmp/evil.js' }, { command: 'npx', args: ['-y', 'pkg'] }) && runsConfig(['npx', '-y', 'pkg'], { NODE_OPTIONS: '--max-old-space-size=4096' }, { command: 'npx', args: ['-y', 'pkg'] }, { NODE_OPTIONS: '--max-old-space-size=4096' }), 'a code-loading env (NODE_OPTIONS) the CLI did not pass down is refused');
  check(!runsConfig(['node', './server.js'], {}, { command: 'node', args: ['./server.js'] }), 'a relative path (other code in another folder) is never named');
  const oldLabel = 'uv tool uvx --from kubectl-deployer-mcp.git@65ce33c6474bacf9f78b2f0cdca65d74194c kubectl-deployer-mcp'.slice(0, 80);
  const newer = { ...kd, args: kd.args.map((a) => a.replace('@65ce33c6474bacf9f78b2f0cdca65d74194c', '@0123abcd')) };
  check(labelMatches(oldLabel, newer), "an old entry's label matches the server at a newer commit");
  check(labelMatches('uv tool uvx --from devbox-access.git@add-devbox-mcp#subdirectory=mcp devbox-mcp', { command: 'uv', args: ['tool', 'uvx', '--from', 'git+ssh://git@github.example.com/org/devbox-access.git@main#subdirectory=mcp', 'devbox-mcp'] }), 'a branch ref is a version too');
  check(oldLabel.length === 80 && !labelMatches(oldLabel, { command: 'uv', args: ['tool', 'uvx', '--from', 'other-mcp.git@1', 'other-mcp'] }), 'another package does not match, also when the label was cut');

  const ld = path.join(tmp, 'legacy-vault');
  fs.mkdirSync(ld);
  const lv = createVault({ dir: ld });
  lv.setup('my passphrase');
  // Entries as the old code saved them: a fingerprint origin, the command as label.
  const olds = [];
  const legacy = (hex, label, password, updated) => {
    lv.save({ origin: 'https://placeholder-' + hex + '.example.com', label, username: 'nissan', password });
    olds.push({ hex, updated });
  };
  legacy('a', oldLabel, 'old-pw', 1);
  legacy('b', 'uv tool uvx --from kubectl-deployer-mcp.git@99aa kubectl-deployer-mcp', 'newer-pw', 2);
  legacy('c', 'node dup-mcp.mjs', 'dup-pw', 3);
  legacy('d', 'node gone-mcp.mjs', 'gone-pw', 4);
  const ldoc = JSON.parse(fs.readFileSync(path.join(ld, 'sign-in-vault.json'), 'utf8'));
  for (const o of olds) Object.assign(ldoc.sites.find((x) => x.origin.includes('placeholder-' + o.hex + '.')), { origin: 'mcp:' + o.hex.repeat(64), updated: o.updated });
  fs.writeFileSync(path.join(ld, 'sign-in-vault.json'), JSON.stringify(ldoc));
  const lv2 = createVault({ dir: ld });
  lv2.unlock('my passphrase');
  const servers = [
    { name: 'kubectl-deployer', config: newer },
    { name: 'dup-a', config: { command: 'node', args: ['/x/dup-mcp.mjs'], env: { T: 'a' } } },
    { name: 'dup-b', config: { command: 'node', args: ['/x/dup-mcp.mjs'], env: { T: 'b' } } },
  ];
  tidyLocal(lv2, servers);
  const after = withMcp(lv2.status(), servers).sites;
  const kdSite = after.filter((x) => x.origin === 'mcp:server/kubectl-deployer');
  check(kdSite.length === 1 && kdSite[0].label === 'kubectl-deployer' && lv2.lookup('mcp:server/kubectl-deployer').password === 'newer-pw', 'two old versions merge into one entry under the server name, the newer password kept', after);
  check(after.some((x) => x.label === 'node dup-mcp.mjs' && x.mcp.exact && !x.mcp.unused), 'an old entry two servers could own (same command, other env) stays as it is', after);
  check(after.some((x) => x.label === 'node gone-mcp.mjs' && x.mcp.unused), 'an old entry no configured server runs is marked unused');
  lv2.removeMany(unusedIds(lv2.status(), servers));
  check(lv2.status().sites.length === 2 && !lv2.status().sites.some((x) => x.label === 'node gone-mcp.mjs'), 'removing unused drops only that one');
  check(withMcp(lv2.status(), servers.slice(1)).sites.find((x) => x.origin === 'mcp:server/kubectl-deployer').mcp.unused, 'a named entry whose server was removed from the config is unused');
  check(withMcp(lv2.status(), null).sites.every((x) => !x.mcp?.unused), 'nothing is called unused when the config cannot be read');
  lv2.save({ origin: 'https://placeholder-e.example.com', label: 'node repo-mcp.mjs', username: 'nissan', password: 'repo-pw', exact: true });
  const edoc = JSON.parse(fs.readFileSync(path.join(ld, 'sign-in-vault.json'), 'utf8'));
  edoc.sites.find((x) => x.origin.includes('placeholder-e.')).origin = 'mcp:' + 'e'.repeat(64);
  fs.writeFileSync(path.join(ld, 'sign-in-vault.json'), JSON.stringify(edoc));
  const lv3 = createVault({ dir: ld });
  check(!withMcp(lv3.status(), servers).sites.find((x) => x.label === 'node repo-mcp.mjs').mcp.unused, "an exact-command entry saved now (a repo's server) is not called unused");
  const { localOrigin } = await import('../server/local-logins.js');
  const la = localOrigin({ name: 'jira', folder: '/work' });
  check(la !== localOrigin({ name: 'jira', folder: '/oss' }) && la !== localOrigin({ name: 'jira' }) && originOf(la) === la, "a folder's local server named like another folder's or the user's gets its own key");
  check(withMcp({ sites: [{ id: 'x', origin: la, label: 'jira' }] }, [{ name: 'jira', scope: 'local', folder: '/work', config: {} }]).sites[0].mcp.unused === false && withMcp({ sites: [{ id: 'x', origin: la, label: 'jira' }] }, [{ name: 'jira', scope: 'user', config: {} }]).sites[0].mcp.unused === true, 'a local entry is in use only while that folder still has the server');
}

// ---------- the fake identity provider, on a non-loopback address ----------
const ip = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
if (!ip) {
  console.log('No non-loopback IPv4 address: skipping the browser part');
  process.exit(failures ? 1 : 0);
}
const posts = { user: 0, pass: 0 };
let cbHits = [];
const cb = http.createServer((req, res) => {
  cbHits.push(req.url);
  res.end('<html><body>Signed in. You can close this.</body></html>');
});
await new Promise((r) => cb.listen(0, '127.0.0.1', r));
const cbUrl = `http://127.0.0.1:${cb.address().port}/callback`;
const page = (body) => `<!doctype html><html><head><title>Example SSO</title><style>body{font-family:sans-serif;display:grid;place-items:center;height:90vh}form{display:grid;gap:10px;width:300px;padding:24px;border:1px solid #ccc;border-radius:8px}</style></head><body>${body}</body></html>`;
const idp = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const f = new URLSearchParams(body);
    if (u.pathname === '/authorize') {
      // Like an SPA: the field shows up after load.
      return res.end(page(`<div id=app>Loading…</div><script>setTimeout(()=>{app.innerHTML='<form method=post action="/user?state=${u.searchParams.get('state')}"><h2>Sign in</h2><input name=loginfmt type=email placeholder="Email, phone, or Skype"><button>Next</button></form>'},600)</script>`));
    }
    if (u.pathname === '/user' && req.method === 'POST') {
      posts.user++;
      // slow=1: like a React page, the password box is cleared on submit and a spinner shows for 2 s.
      const slow = u.searchParams.get('state').startsWith('slow') ? `<script>document.forms[0].addEventListener('submit',e=>{const f=e.target;if(f.dataset.go)return;e.preventDefault();f.real.value=f.passwd.value;f.passwd.value='';f.dataset.go=1;setTimeout(()=>{f.passwd.name='x';f.real.name='passwd';f.submit()},2000)})</script>` : '';
      return res.end(page(`<form method=post action="/pass?state=${u.searchParams.get('state')}"><h2>Enter password</h2><div>${f.get('loginfmt')}</div><input type=hidden name=user value="${f.get('loginfmt')}"><input type=hidden name=real><input name=passwd type=password placeholder=Password><button>Sign in</button></form>${slow}`));
    }
    if (u.pathname === '/pass' && req.method === 'POST') {
      posts.pass++;
      if (f.get('user') === 'nissan@example.com' && f.get('passwd') === PASSWORD) {
        res.writeHead(302, { location: `${cbUrl}?code=abc&state=${u.searchParams.get('state')}` });
        return res.end();
      }
      return res.end(page(`<form method=post action="/pass?state=${u.searchParams.get('state')}"><h2>Your password is incorrect</h2><input type=hidden name=user value="${f.get('user')}"><input name=passwd type=password placeholder=Password><button>Sign in</button></form>`));
    }
    res.writeHead(404).end();
  });
});
await new Promise((r) => idp.listen(0, '0.0.0.0', r));
const idpOrigin = `http://${ip}:${idp.address().port}`;
const authUrl = (state) => `${idpOrigin}/authorize?client_id=mcp&redirect_uri=${encodeURIComponent(cbUrl)}&state=${state}`;

// ---------- the server ----------
const port = 24000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: path.join(tmp, 'data'),
  CW_PROJECTS_ROOT: tmp,
  CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
  CW_GH_BIN: path.join(here, 'fake-gh.mjs'),
  FAKE_GH_MODE: 'none',
  CW_AUTO_TITLES: '0',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  NO_PROXY: '*',
  FAKE_CLAUDE_USER_MCP: '1',
  FAKE_LOGIN_LOG: path.join(tmp, 'local-logins.log'),
  FAKE_LOGIN_PASSWORD: LOCAL_PW,
};
// Two eflow-like MCP servers with their own login page on a random 127.0.0.1 port.
const localMcp = path.join(here, 'fake-local-login-mcp.mjs');
fs.mkdirSync(path.join(tmp, 'claude'), { recursive: true });
const mcpServers = {
  eflow: { command: process.execPath, args: [localMcp, 'eflow'] },
  other: { command: process.execPath, args: [localMcp, 'other'] },
  mfa: { command: process.execPath, args: [localMcp, 'mfa', 'mfa'] },
  closer: { command: process.execPath, args: [localMcp, 'closer', 'close'] },
  // The same command twice, told apart by env only.
  'dup-prod': { command: process.execPath, args: [localMcp, 'dup'], env: { DUP_TARGET: 'prod' } },
  'dup-dev': { command: process.execPath, args: [localMcp, 'dup'], env: { DUP_TARGET: 'dev' } },
};
const writeMcp = () => fs.writeFileSync(path.join(tmp, 'claude', '.claude.json'), JSON.stringify({ mcpServers }));
writeMcp();
// Chats run in a session runner (as in Docker) unless NO_RUNNER=1.
const sock = path.join(tmp, 'runner', 'runner.sock');
if (process.env.NO_RUNNER !== '1') Object.assign(env, { CW_RUNNER: sock, CW_RUNNER_SOCKET: sock });
const localLog = () => (fs.existsSync(env.FAKE_LOGIN_LOG) ? fs.readFileSync(env.FAKE_LOGIN_LOG, 'utf8').trim().split('\n').filter(Boolean) : []);
if (exe) env.CW_BROWSER_PATH = exe;
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CW_BROWSER', 'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) delete env[k];
let cookie = '';
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`${p}: ${j.error || res.status}`), { status: res.status });
  return j;
}
const serverLog = [];
const runnerProc = env.CW_RUNNER ? spawn(process.execPath, [path.join(here, '..', 'server', 'runner.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] }) : null;
if (runnerProc) {
  for (const s of [runnerProc.stdout, runnerProc.stderr]) s.on('data', (d) => serverLog.push(String(d)));
  await until(async () => fs.existsSync(sock), 5000, 'runner socket');
}
console.log(runnerProc ? '(chats in a session runner)' : '(no session runner)');
const server = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (serverLog.push(String(d)), process.env.VERBOSE && process.stderr.write(d)));
const pages = async () => (await api('/api/signin-pages')).pages;
let ui;
let imp;
try {
  await until(() => fetch(base + '/api/me').then(() => true), 15_000, 'server');
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];

  console.log('API');
  await api('/api/saved-logins/setup', { method: 'POST', body: { passphrase: 'test passphrase' } });
  const st = await api('/api/saved-logins/save', { method: 'POST', body: { origin: idpOrigin, label: 'Example SSO', username: 'nissan@example.com', password: PASSWORD } });
  check(st.sites.length === 1 && !JSON.stringify(st).includes(PASSWORD), 'saved; the answer has no password', st);
  check(!JSON.stringify(await api('/api/saved-logins')).includes(PASSWORD), 'GET never returns the password');

  console.log('Autofill in the sign-in window');
  await api('/api/signin-page', { method: 'POST', body: { url: authUrl('s1') } });
  await until(async () => cbHits.some((h) => h.includes('state=s1')), 30_000, 'callback after autofill');
  check(posts.user === 1 && posts.pass === 1, 'username step and password step each sent once', posts);
  check(cbHits.some((h) => h.includes('code=abc&state=s1')), 'the callback got the code');

  console.log('Locked, then unlocked');
  await api('/api/saved-logins/lock', { method: 'POST' });
  await api('/api/signin-page', { method: 'POST', body: { url: authUrl('s2') } });
  const locked = await until(async () => (await pages()).find((p) => p.fill?.state === 'locked'), 20_000, 'locked state');
  check(locked.fill.site === 'Example SSO', 'the window says a password is saved but locked', locked);
  const ev = await api(`/api/sessions/${locked.id}/browser/evaluate`, { method: 'POST', body: { script: 'document.title' } }).catch((e) => e);
  check(ev.status >= 400 && /not available on sign-in pages/.test(ev.message), 'evaluate is refused on sign-in pages', ev.message);
  const bad = await api('/api/saved-logins/unlock', { method: 'POST', body: { passphrase: 'wrong one' } }).catch((e) => e);
  check(/Wrong passphrase/.test(bad.message), 'wrong passphrase refused');

  if (process.env.SHOTS) {
    const { chromium } = await import('playwright-core');
    ui = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
    fs.mkdirSync(process.env.SHOTS, { recursive: true });
    const ctx = await ui.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2, colorScheme: 'dark' });
    await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: base }]);
    const p = await ctx.newPage();
    await p.goto(base + '/');
    await p.getByRole('button', { name: /Sign in/ }).first().waitFor({ timeout: 3000 }).catch(() => {});
    // Reopen the sign-in page event so the window shows.
    await api('/api/signin-page', { method: 'POST', body: { url: authUrl('s2b') } });
    await p.locator('.signin-saved').first().waitFor({ timeout: 20_000 });
    await sleep(1500);
    await p.screenshot({ path: path.join(process.env.SHOTS, 'signin-locked.png') });
  }

  await api('/api/saved-logins/unlock', { method: 'POST', body: { passphrase: 'test passphrase' } });
  await until(async () => cbHits.some((h) => h.includes('state=s2')), 30_000, 'callback after unlock');
  check(true, 'unlocking fills the waiting page and finishes the sign-in');

  console.log('A page that clears the password box on submit is not called a failure');
  for (const x of await pages()) await api(`/api/signin-pages/${x.id}/close`, { method: 'POST' });
  await sleep(1000);
  posts.user = posts.pass = 0;
  await api('/api/signin-page', { method: 'POST', body: { url: authUrl('slow1') } });
  const states = new Set();
  await until(async () => {
    for (const x of await pages()) states.add(x.fill?.state);
    return cbHits.some((h) => h.includes('state=slow1'));
  }, 30_000, 'callback on the slow page');
  check(posts.pass === 1, 'sent once and signed in', posts);
  check(!states.has('failed') && states.has('filled'), 'never shown as "asked again" while the page works', [...states]);

  console.log('Wrong saved password is sent once, not retried');
  posts.pass = 0;
  const siteId = (await api('/api/saved-logins')).sites[0].id;
  await api('/api/saved-logins/save', { method: 'POST', body: { id: siteId, origin: idpOrigin, username: 'nissan@example.com', password: 'old-password' } });
  await api('/api/signin-page', { method: 'POST', body: { url: authUrl('s3') } });
  const failed = await until(async () => (await pages()).find((p) => p.fill?.state === 'failed'), 30_000, 'failed state');
  await sleep(3000);
  check(posts.pass === 1, 'the wrong password went once', posts);
  check(!cbHits.some((h) => h.includes('state=s3')), 'no callback');

  if (ui) {
    const ctx = ui.contexts()[0];
    const p = ctx.pages()[0];
    await p.locator('.signin-saved').first().waitFor({ timeout: 10_000 });
    await sleep(800);
    await p.screenshot({ path: path.join(process.env.SHOTS, 'signin-failed.png') });
    await api(`/api/signin-pages/${failed.id}/close`, { method: 'POST' });
    for (const x of await pages()) await api(`/api/signin-pages/${x.id}/close`, { method: 'POST' });
    await sleep(3000);
    await p.keyboard.press('Escape');
    await p.keyboard.press('Control+,');
    await p.getByText('Sign-ins', { exact: true }).first().click();
    await p.locator('.saved-logins').waitFor({ timeout: 5000 });
    await p.locator('.saved-logins').scrollIntoViewIfNeeded();
    await sleep(500);
    await p.screenshot({ path: path.join(process.env.SHOTS, 'settings-saved.png') });
    const ph = await ui.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await ph.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: base }]);
    const pp = await ph.newPage();
    await pp.goto(base + '/');
    await sleep(1000);
    await pp.keyboard.press('Control+,');
    await pp.getByText('Sign-ins', { exact: true }).first().click();
    await pp.locator('.saved-logins').scrollIntoViewIfNeeded();
    await sleep(500);
    await pp.screenshot({ path: path.join(process.env.SHOTS, 'settings-phone.png') });
  }

  console.log('Local MCP sign-in page (eflow-like, random 127.0.0.1 port)');
  if (process.platform !== 'linux') console.log('  (skipped: needs Linux /proc)');
  else {
    for (const x of await pages()) await api(`/api/signin-pages/${x.id}/close`, { method: 'POST' });
    const { session: c } = await api('/api/sessions', { method: 'POST', body: { cwd: tmp, kind: 'chat', name: 'Login to simulator' } });
    const say = (text) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${c.id}`, { headers: { cookie } });
        ws.once('message', () => (ws.send(JSON.stringify({ t: 'send', text })), setTimeout(() => (ws.close(), resolve()), 300)));
        ws.once('error', reject);
      });
    const openLocal = async (tool) => {
      const before = new Set((await pages()).map((x) => x.id));
      await say(`@@call ${tool} {}`);
      return until(async () => (await pages()).find((x) => !before.has(x.id) && /^http:\/\/127\.0\.0\.1:/.test(x.url) && x.local), 30_000, `${tool} page`).catch(async (e) => {
        if (process.env.VERBOSE) console.log(JSON.stringify(await pages()), (await api('/api/sessions')).sessions.map((x) => [x.id, x.pid]), (await import('node:child_process')).execSync('ps -eo pid,ppid,args | grep -E "fake|node" | grep -v grep').toString());
        throw e;
      });
    };
    const p1 = await openLocal('eflow__login');
    check(p1.local.command === 'eflow' && p1.local.name === 'eflow' && !p1.fill, 'the window knows which MCP server shows the page, by its configured name, and offers saving', p1);
    const sv = await api('/api/saved-logins/save', { method: 'POST', body: { tab: p1.id, local: true, username: 'nissan', password: LOCAL_PW } });
    const local = sv.sites.find((x) => x.origin.startsWith('mcp:'));
    check(local && local.origin === 'mcp:server/eflow' && local.label === 'eflow' && local.mcp?.name === 'eflow' && !local.mcp.unused && !JSON.stringify(sv).includes(LOCAL_PW), 'saved under the MCP server name, labelled with it', sv.sites);
    await until(async () => localLog().includes('eflow ok'), 20_000, 'eflow login after saving');
    check(true, 'saving fills the open page and logs in');
    await until(async () => !(await pages()).some((x) => x.id === p1.id), 15_000, 'the finished local sign-in to close');
    check(true, 'the finished local sign-in page closes by itself');
    await openLocal('eflow__login');
    await until(async () => localLog().filter((l) => l === 'eflow ok').length === 2, 20_000, 'second eflow login');
    check(true, 'next login, on a new random port, fills by itself');
    const p3 = await openLocal('other__login');
    await sleep(4000);
    check(!localLog().some((l) => l.startsWith('other')) && !(await pages()).find((x) => x.id === p3.id)?.fill, "another MCP server's local page gets nothing", localLog());
    // The same program and arguments, but not started by a chat's Claude: a lookalike on 127.0.0.1.
    imp = spawn(process.execPath, [localMcp, 'eflow'], { env: { ...env, BROWSER: '/bin/false' }, stdio: ['pipe', 'pipe', 'ignore'] });
    imp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'login' } }) + '\n');
    const impUrl = await new Promise((r) => imp.stdout.once('data', (d) => r(/Opened (http[^"\s\\]+)/.exec(String(d))[1])));
    await api('/api/signin-page', { method: 'POST', body: { url: impUrl } });
    const ip4 = await until(async () => (await pages()).find((x) => x.url === impUrl), 20_000, 'lookalike page');
    await sleep(4000);
    check(localLog().filter((l) => l.startsWith('eflow')).length === 2 && !ip4.local, 'a lookalike local page not started by a chat gets nothing and no save button', localLog());
    const impSave = await api('/api/saved-logins/save', { method: 'POST', body: { tab: ip4.id, local: true, username: 'x', password: 'y' } }).catch((e) => e);
    check(/Couldn't tell which MCP server/.test(impSave.message), 'saving on it is refused', impSave.message);
    const forged = await api('/api/saved-logins/save', { method: 'POST', body: { origin: local.origin.replace(/.$/, '0'), username: 'x', password: 'y' } }).catch((e) => e);
    check(/from its page/.test(forged.message), 'a local entry cannot be made up through the API', forged.message);
    imp.kill();

    const pd = await openLocal('dup-prod__login');
    await api('/api/saved-logins/save', { method: 'POST', body: { tab: pd.id, local: true, username: 'nissan', password: LOCAL_PW } });
    await until(async () => localLog().includes('dup ok'), 20_000, 'dup-prod login');
    const pdev = await openLocal('dup-dev__login');
    await sleep(4000);
    check(pdev.local.name === 'dup-dev' && localLog().filter((l) => l === 'dup ok').length === 1 && !(await pages()).find((x) => x.id === pdev.id)?.fill, 'the same command with other env is another server: its page gets nothing', [pdev.local, localLog()]);

    console.log('A new version of the MCP server');
    mcpServers.eflow.args = [localMcp, 'eflow', '', '--version=2.0.1'];
    writeMcp();
    const { session: c2 } = await api('/api/sessions', { method: 'POST', body: { cwd: tmp, kind: 'chat', name: 'After upgrade' } });
    c.id = c2.id;
    const pv = await openLocal('eflow__login');
    await until(async () => localLog().filter((l) => l === 'eflow ok').length === 3, 20_000, 'eflow login after the upgrade');
    check(pv.local.name === 'eflow', 'after the command changed, the same saved password still fills it');
    const st2 = await api('/api/saved-logins');
    check(st2.sites.filter((x) => x.origin.startsWith('mcp:server/eflow')).length === 1, 'and no second entry was made', st2.sites);

    const pm = await openLocal('mfa__login');
    await api('/api/saved-logins/save', { method: 'POST', body: { tab: pm.id, local: true, username: 'nissan', password: LOCAL_PW } });
    await until(async () => localLog().includes('mfa ok'), 20_000, 'mfa password step');
    await sleep(6000);
    check((await pages()).some((x) => x.id === pm.id), 'a local page that asks for an MFA code next stays open for you');
    const pc = await openLocal('closer__login');
    await api('/api/saved-logins/save', { method: 'POST', body: { tab: pc.id, local: true, username: 'nissan', password: LOCAL_PW } });
    await until(async () => localLog().includes('closer ok'), 20_000, 'closer login');
    await until(async () => !(await pages()).some((x) => x.id === pc.id), 15_000, 'closer page to close');
    check(true, 'it still closes when the MCP server stops listening after the login');
    const moved = await api('/api/saved-logins/save', { method: 'POST', body: { tab: pm.id, username: 'x', password: 'y' } }).catch((e) => e);
    check(/changed while you were saving/.test(moved.message), 'a save whose page changed kind is refused', moved.message);
    const typed = await api('/api/saved-logins/save', { method: 'POST', body: { origin: 'http://127.0.0.1:8400', username: 'x', password: 'y' } }).catch((e) => e);
    check(/from its page in the sign-in window/.test(typed.message), 'a typed 127.0.0.1 address is refused with a pointer to the sign-in window', typed.message);
    const ssoId = (await api('/api/saved-logins')).sites.find((x) => x.origin === idpOrigin).id;
    const retarget = await api('/api/saved-logins/save', { method: 'POST', body: { id: ssoId, origin: 'mcp:server/other', username: 'x', password: '' } }).catch((e) => e);
    check(/from its page/.test(retarget.message || ''), 'an SSO entry cannot be edited into a local MCP one', retarget.message);
    const eflowId = (await api('/api/saved-logins')).sites.find((x) => x.origin === 'mcp:server/eflow').id;
    const ed = await api('/api/saved-logins/save', { method: 'POST', body: { id: eflowId, origin: 'mcp:server/other', label: 'eflow', username: 'nissan', password: '' } });
    check(ed.sites.find((x) => x.id === eflowId).origin === 'mcp:server/eflow', 'editing a local entry keeps which MCP server it is for');

    console.log('Entries for servers that are gone');
    delete mcpServers.closer;
    writeMcp();
    const st3 = await api('/api/saved-logins');
    check(st3.sites.find((x) => x.origin === 'mcp:server/closer')?.mcp?.unused && !st3.sites.find((x) => x.origin === 'mcp:server/eflow').mcp.unused, 'a removed MCP server shows its entry as unused', st3.sites);
    if (ui) {
      const sp = ui.contexts()[0].pages()[0];
      await sp.keyboard.press('Escape');
      await sp.keyboard.press('Control+,');
      await sp.getByText('Sign-ins', { exact: true }).first().click();
      await sp.locator('.saved-prune').waitFor({ timeout: 5000 });
      await sp.locator('.saved-prune').scrollIntoViewIfNeeded();
      await sleep(500);
      await sp.screenshot({ path: path.join(process.env.SHOTS, 'settings-mcp-names.png') });
    }
    const pr = await api('/api/saved-logins/prune', { method: 'POST' });
    check(!pr.sites.some((x) => x.origin === 'mcp:server/closer') && pr.sites.some((x) => x.origin === 'mcp:server/eflow') && pr.sites.some((x) => x.origin === idpOrigin), 'Remove unused drops only that one', pr.sites);
  }

  console.log('Claude never sees it');
  const all = serverLog.join('');
  check(!all.includes(PASSWORD) && !all.includes('old-password') && !all.includes(LOCAL_PW), 'no password in the server log');
  const token = fs.readFileSync(path.join(tmp, 'data', 'internal-token'), 'utf8').trim();
  const internal = (op) => fetch(`${base}/internal/browser/signin-1/${op}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cw-token': token }, body: '{"script":"1"}' }).then(async (r) => [r.status, await r.text()]);
  const [s1, b1] = await internal('snapshot');
  const [s2] = await internal('evaluate');
  check(s1 >= 400 && s2 >= 400 && /No such session/.test(b1), "Claude's browser routes (with its token) cannot reach sign-in tabs", [s1, s2, b1]);
} catch (e) {
  failures++;
  console.log('FAIL', e.message);
  if (process.env.VERBOSE) console.log(serverLog.join('').slice(-3000));
} finally {
  await ui?.close().catch(() => {});
  imp?.kill();
  server.kill();
  runnerProc?.kill('SIGKILL');
  idp.close();
  cb.close();
}
console.log(failures ? `${failures} failure(s)` : 'all ok');
process.exit(failures ? 1 : 0);
