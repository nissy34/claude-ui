#!/usr/bin/env node
// Project settings > Environment, end to end with the fake CLI (scripts/fake-claude.mjs):
// variables, the setup script in a new thread's worktree,
// and network access (sandbox settings, the WebFetch hook, Always allow adding a domain).
// Run: node scripts/test-project-env.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-penv-'));
const port = 19000 + Math.floor(Math.random() * 900);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, 'projects', 'demo');
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: repo });
git('init', '-q', '-b', 'main');
fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
git('add', '.');
git('commit', '-qm', 'init');

const dataDir = path.join(tmp, 'data');
const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: dataDir,
  CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
  CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
  CW_BROWSER: '0',
  CW_AUTO_TITLES: '0',
  CW_PROJECT_BATCH_QUIET_MS: '300',
  CW_PROJECT_BATCH_MAX_MS: '1500',
  FAKE_CLAUDE_LOG: path.join(tmp, 'fake.log'),
  FAKE_CLAUDE_LOG_ENV: 'PROJ_VAR,PROJ_TOKEN',
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET']) delete env[k];

let server;
let cookie = '';
let failures = 0;
let passes = 0;
const check = (cond, msg, extra) => {
  if (cond) passes++, console.log(`  ok   ${msg}`);
  else failures++, console.log(`  FAIL ${msg}`, extra !== undefined ? JSON.stringify(extra).slice(0, 800) : '');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok && !opts.allowError) throw new Error(`${p}: ${j.error || res.status}`);
  return opts.allowError ? { ...j, status: res.status } : j;
}
async function until(fn, ms = 10_000, label = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const fakeLog = () => (fs.existsSync(env.FAKE_CLAUDE_LOG) ? fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const chat = (id, send) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${id}`, { headers: { cookie } });
    ws.once('message', (d) => {
      if (send) ws.send(JSON.stringify(send));
      setTimeout(() => ws.close(), send ? 300 : 0);
      resolve(JSON.parse(d));
    });
    ws.once('error', reject);
  });
const settingsOf = (argv) => JSON.parse(argv[argv.indexOf('--settings') + 1] || '{}');
const internal = (p, sid, body) =>
  fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cw-token': fs.readFileSync(path.join(dataDir, 'internal-token'), 'utf8').trim(), 'x-cw-session': sid }, body: JSON.stringify(body) }).then((r) => r.json());

async function main() {
  server = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
  await until(() => fetch(base + '/api/me').then(() => true).catch(() => false), 15_000, 'server');
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];

  console.log('Defaults');
  let { project } = await api('/api/cprojects', { method: 'POST', body: { name: 'Env', folders: [repo] } });
  const id = project.id;
  const pdir = path.join(dataDir, 'cprojects', id);
  check(project.settings.network.access === 'full' && Object.keys(project.settings.env).length === 0 && project.settings.setupScript === '', 'new project: full network, no variables, no setup script', project.settings);

  console.log('Variables, setup script');
  const bad = await api(`/api/cprojects/${id}`, { method: 'PATCH', body: { env: 'not a pair' }, allowError: true });
  check(bad.status >= 400 && /KEY=value/.test(bad.error), 'a line that is not KEY=value is refused', bad);
  const reserved = await api(`/api/cprojects/${id}`, { method: 'PATCH', body: { env: 'CW_INTERNAL_TOKEN=x' }, allowError: true });
  check(reserved.status >= 400, 'a variable Claude UI sets itself is refused', reserved);
  const script = 'echo "setup saw $PROJ_VAR and token $PROJ_TOKEN" > setup-out.txt\necho done-setup';
  project = (await api(`/api/cprojects/${id}`, { method: 'PATCH', body: { env: 'PROJ_VAR=hello world\nPROJ_TOKEN=abc123', setupScript: script } })).project;
  check(project.settings.env.PROJ_VAR === 'hello world', 'variable saved');
  check(project.secrets === undefined && !fs.existsSync(path.join(pdir, 'secrets.json')), 'no secrets store');

  console.log('A thread: setup runs in each worktree it gets, with the variables');
  const t = (await api(`/api/cprojects/${id}/threads`, { method: 'POST', body: { title: 'Env thread', brief: `Check the env\n@@write ${repo}/notes.txt hi\n@@say wrote` } })).thread;
  const sess = await until(async () => (await api('/api/sessions')).sessions.find((s) => s.id === t.id), 5000, 'thread session');
  check(!fs.existsSync(path.join(sess.cwd, 'setup-out.txt')), 'nothing runs in its home folder');
  const denied = await until(() => fakeLog().find((l) => l.hookDenied && /setup script/.test(l.reason)), 15_000, 'first edit');
  const wt = path.join(repo, '.claude', 'worktrees', fs.readdirSync(path.join(repo, '.claude', 'worktrees'))[0]);
  const out = path.join(wt, 'setup-out.txt');
  check(fs.existsSync(out) && fs.readFileSync(out, 'utf8').trim() === 'setup saw hello world and token abc123', 'setup script ran in the new worktree with the variables', fs.existsSync(out) && fs.readFileSync(out, 'utf8'));
  check(/setup script ran there: finished/.test(denied.reason), 'the refusal tells Claude the setup script finished there', denied.reason);
  await until(() => fs.existsSync(path.join(wt, 'notes.txt')), 5000, 'redo in the worktree').catch(() => {});
  check(fs.existsSync(path.join(wt, 'notes.txt')) && !fs.existsSync(path.join(repo, 'notes.txt')), 'the edit is redone in the worktree, not the shared checkout');
  const launch = await until(() => fakeLog().find((l) => l.env && l.argv.join(' ').includes('Env thread')), 10_000, 'thread launch');
  check(launch.env.PROJ_VAR === 'hello world' && launch.env.PROJ_TOKEN === 'abc123', "the thread's CLI gets the variables", launch.env);
  const st = settingsOf(launch.argv);
  check(st.permissions?.allow?.includes('WebFetch') && !st.sandbox, 'Full network: WebFetch allowed for any domain, no sandbox', st);
  await api(`/api/cprojects/${id}/messages`, { method: 'POST', body: { text: 'hello' } });
  const coordLaunch = await until(() => fakeLog().find((l) => l.env && l.argv.join(' ').includes('mcp-project.js","coordinator')), 10_000, 'coordinator launch');
  check(coordLaunch && coordLaunch.env.PROJ_VAR == null, 'the coordinator does not get the variables', coordLaunch?.env);

  console.log('A failing setup script is reported and Claude still goes on');
  await api(`/api/cprojects/${id}`, { method: 'PATCH', body: { setupScript: 'echo about to fail\nexit 3' } });
  await api(`/api/cprojects/${id}/threads`, { method: 'POST', body: { title: 'Broken setup', brief: `go\n@@write ${repo}/b.txt x\n@@say done` } });
  const d2 = await until(() => fakeLog().find((l) => l.hookDenied && /failed there/.test(l.reason)), 15_000, 'second thread edit');
  check(/failed \(exit 3\)/.test(d2.reason) && d2.reason.includes('about to fail'), 'the refusal carries the failure and the last lines', d2.reason.slice(0, 400));

  console.log('Network: Limited');
  project = (await api(`/api/cprojects/${id}`, { method: 'PATCH', body: { network: { access: 'limited', allowedDomains: 'github.com\n*.npmjs.org\nhttps://docs.example.com/path\nnot a domain' } } })).project;
  check(JSON.stringify(project.settings.network.allowedDomains) === JSON.stringify(['github.com', '*.npmjs.org', 'docs.example.com']), 'domains cleaned (URL to host, junk dropped)', project.settings.network);
  // The thread restarts with the new settings at its next turn.
  await api(`/api/cprojects/${id}/threads/${t.id}/message`, { method: 'POST', body: { text: 'again' } });
  const l3 = await until(() => fakeLog().filter((l) => l.argv && !l.env && l.argv.join(' ').includes('Env thread') && settingsOf(l.argv).sandbox).pop(), 10_000, 'relaunch with sandbox');
  const s3 = settingsOf(l3.argv);
  check(s3.sandbox.enabled && s3.sandbox.failIfUnavailable && s3.sandbox.allowUnsandboxedCommands === false && s3.sandbox.filesystem?.disabled === true, 'sandbox on, network layer only, no unsandboxed escape', s3.sandbox);
  check(JSON.stringify(s3.sandbox.network.allowedDomains) === JSON.stringify(project.settings.network.allowedDomains), 'sandbox allowlist = project domains', s3.sandbox.network);
  check(s3.permissions.allow.includes('WebFetch(domain:github.com)') && !s3.permissions.allow.includes('WebFetch'), 'WebFetch allowed only for listed domains', s3.permissions);
  check(s3.hooks?.PreToolUse?.[0]?.matcher === 'WebFetch' && s3.hooks.PostToolUse, 'WebFetch hook added next to the notes hook', Object.keys(s3.hooks || {}));
  check(s3.permissions.ask?.length > 0, 'the "Always ask before" rules are kept', s3.permissions);
  const dec = async (url) => (await internal('/internal/cproject/webfetch', t.id, { tool_name: 'WebFetch', tool_input: { url } })).hookSpecificOutput?.permissionDecision;
  check((await dec('https://github.com/a/b')) === 'allow' && (await dec('https://registry.npmjs.org/x')) === 'allow', 'hook allows listed domains and wildcard subdomains');
  check((await dec('https://docs.cloud.google.com/x')) === 'ask', 'hook asks for a domain off the list');

  console.log('Always allow on a network prompt adds the domain to the project');
  await api(`/api/cprojects/${id}/threads/${t.id}/message`, { method: 'POST', body: { text: '@@ask SandboxNetworkAccess {"host":"docs.cloud.google.com"}' } });
  const snap = await until(async () => {
    const sn = await chat(t.id);
    return sn.pending?.some((p) => p.tool === 'SandboxNetworkAccess') && sn;
  }, 10_000, 'network prompt');
  await chat(t.id, { t: 'perm', reqId: snap.pending.find((p) => p.tool === 'SandboxNetworkAccess').reqId, behavior: 'allow', always: true });
  project = await until(async () => {
    const d = (await api(`/api/cprojects/${id}`)).project;
    return d.settings.network.allowedDomains.includes('docs.cloud.google.com') && d;
  }, 5000, 'domain added').catch(() => null);
  check(project, 'Always allow added the domain to the project list');
  check((await dec('https://docs.cloud.google.com/x')) === 'allow', 'and the hook allows it now');

  console.log('Network: None');
  await api(`/api/cprojects/${id}`, { method: 'PATCH', body: { network: { access: 'none', allowedDomains: [] } } });
  check((await dec('https://github.com')) === 'deny', 'hook denies everything');
  await api(`/api/cprojects/${id}/threads/${t.id}/message`, { method: 'POST', body: { text: 'once more' } });
  const l4 = await until(() => fakeLog().filter((l) => l.argv && !l.env && l.argv.join(' ').includes('Env thread') && settingsOf(l.argv).sandbox?.network?.deniedDomains).pop(), 10_000, 'relaunch with none');
  const s4 = settingsOf(l4.argv);
  check(s4.sandbox.network.deniedDomains[0] === '*' && s4.permissions.deny.includes('WebFetch') && s4.permissions.deny.includes('WebSearch'), 'None: sandbox denies every domain, WebFetch and WebSearch denied', s4);

  // Wait for the server to exit before removing its folder: it writes state on the way out, and
  // removing the folder under it fails with ENOTEMPTY.
  const exited = server.exitCode === null && server.signalCode === null ? new Promise((r) => server.once('exit', r)) : null;
  server.kill('SIGTERM');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  console.log(`\n${passes} passed, ${failures} failed`);
  if (!failures) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  else console.log(`kept ${tmp}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  server?.kill('SIGTERM');
  console.log(`kept ${tmp}`);
  process.exit(1);
});
