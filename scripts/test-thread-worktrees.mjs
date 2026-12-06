#!/usr/bin/env node
// Lazy worktrees for threads that change several repos: a project with two git folders and a plain
// one. The thread starts in its own worktree of the first; its first edit in the second (a Write, or
// a Bash command that writes there) gets it a worktree there on the same branch and is refused with
// the new path; reads are left alone; another thread's worktree is off limits; Changes lists both
// repos; resolving cleans both up. Uses the fake CLI and calls the edit hook the way the CLI does.
// Run: node scripts/test-thread-worktrees.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bashTargets } from '../server/thread-worktrees.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-twt-')));
const port = 19000 + Math.floor(Math.random() * 900);
const base = `http://127.0.0.1:${port}`;
const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8' }).trim();
/** A repo cloned from its own bare origin (so new worktrees fetch and start from origin/main). */
function makeRepo(name) {
  const seed = path.join(tmp, `${name}-seed`);
  fs.mkdirSync(seed, { recursive: true });
  g(seed, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(seed, 'README.md'), `# ${name}\n`);
  g(seed, 'add', '.');
  g(seed, 'commit', '-qm', 'init');
  g(tmp, 'clone', '-q', '--bare', seed, path.join(tmp, `${name}.git`));
  const dir = path.join(tmp, 'projects', name);
  g(tmp, 'clone', '-q', path.join(tmp, `${name}.git`), dir);
  return dir;
}
const repoA = makeRepo('app');
const repoB = makeRepo('lib');
const plain = path.join(tmp, 'projects', 'notes');
fs.mkdirSync(plain, { recursive: true });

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
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  PATH: `${path.join(tmp, 'nogh')}:${process.env.PATH}`, // no gh: PR polling stays quiet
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
  if (!res.ok) throw new Error(`${p}: ${j.error || res.status}`);
  return j;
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
const settingsOf = (argv) => JSON.parse(argv[argv.indexOf('--settings') + 1] || '{}');
const hook = (sid, body) =>
  fetch(base + '/internal/cproject/edit', { method: 'POST', headers: { 'content-type': 'application/json', 'x-cw-token': fs.readFileSync(path.join(dataDir, 'internal-token'), 'utf8').trim(), 'x-cw-session': sid }, body: JSON.stringify({ hook_event_name: 'PreToolUse', ...body }) }).then((r) => r.json());
const decision = (r) => r?.hookSpecificOutput?.permissionDecision || 'none';
const reason = (r) => r?.hookSpecificOutput?.permissionDecisionReason || '';

function unit() {
  console.log('Which shell commands write where');
  const t = (cmd, want) => check(JSON.stringify(bashTargets(cmd, '/w')) === JSON.stringify(want), `${cmd} -> ${want.join(', ') || 'nothing'}`, bashTargets(cmd, '/w'));
  t('ls /r/b && cat /r/b/x && grep -r foo /r/b | head', []);
  t('cd /r/b && git status && git log -3 && git diff', []);
  t('cd /r/b && git commit -am x', ['/r/b']);
  t('git -C /r/b push origin HEAD', ['/r/b']);
  t('cp /r/b/x ./y', ['/w/y']);
  t('echo hi > /r/b/f.txt 2>&1', ['/r/b/f.txt']);
  t('sed -i s/a/b/ /r/b/z.js', ['/r/b/z.js']);
  t('npm test 2>/dev/null', []);
  t('cd /r/b; npm install', ['/r/b']);
  t('git worktree list && git stash list && git tag', []);
  t('echo "=> done" && node -e "console.log(1>0); x>y"', []);
  t('git tag v1 && git stash', ['/w']);
  t('cmd 2>&1 | tee log.txt', ['/w/log.txt']);
}

async function ui(pid, tid, branch) {
  const { chromium } = await import('playwright-core');
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const appFile = path.join((await api(`/api/cprojects/${pid}`)).project.threads.find((x) => x.id === tid).cwd, 'app.js');
  fs.writeFileSync(appFile, 'import { x } from "lib";\nconsole.log(x);\n');
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });
  try {
    for (const [label, vp, scheme] of [
      ['desktop', { width: 1400, height: 860 }, 'light'],
      ['desktop-dark', { width: 1400, height: 860 }, 'dark'],
      ['phone', { width: 390, height: 844 }, 'light'],
    ]) {
      const phone = label === 'phone';
      console.log(`UI (${label})`);
      const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
      await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: base }]);
      const page = await ctx.newPage();
      await page.goto(`${base}/#p=${pid}&t=${tid}`);
      const dock = page.locator('.pjp-dock .pjp-prbar.none');
      await dock.waitFor({ timeout: 10_000 });
      const dockText = await dock.innerText();
      check(dockText.includes(branch) && /in app, lib/.test(dockText), `${label}: the thread shows its branch and both repos`, dockText);
      if (shots) await page.screenshot({ path: path.join(shots, `${label}-thread.png`) });
      await page.locator('.pjp-head button[title^="Changes"]').click();
      const panel = page.locator('.side-panel');
      const chips = panel.locator('.changes-roots .chip');
      await chips.first().waitFor({ timeout: 10_000 });
      check((await chips.allInnerTexts()).join(',') === 'app,lib', `${label}: Changes has a chip per repo`, await chips.allInnerTexts());
      await panel.locator('.change-head .cpath', { hasText: 'app.js' }).waitFor({ timeout: 5_000 });
      await chips.nth(1).click();
      await panel.locator('.change-head .cpath', { hasText: 'lib.js' }).waitFor({ timeout: 5_000 });
      check((await panel.locator('.change-head .cpath').allInnerTexts()).join(',') === 'lib.js', `${label}: lib shows its own changes`);
      await panel.locator('.change-head', { hasText: 'lib.js' }).click();
      await panel.locator('.diff').first().waitFor({ timeout: 5_000 });
      if (shots) await page.screenshot({ path: path.join(shots, `${label}-changes.png`) });
      await panel.locator('.change-head .icon-btn[title="Open file"]').first().click();
      await panel.locator('.file-view').waitFor({ timeout: 5_000 });
      check((await panel.locator('.file-view').innerText()).includes('export const x'), `${label}: opening a file of lib shows it`);
      await ctx.close();
    }
  } finally {
    await browser.close();
    fs.rmSync(appFile, { force: true });
  }
}

async function main() {
  unit();
  fs.mkdirSync(path.join(tmp, 'nogh'));
  server = spawn(process.execPath, [path.join(here, '..', 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
  await until(() => fetch(base + '/api/me').then(() => true).catch(() => false), 15_000, 'server');
  const res = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];

  const { project } = await api('/api/cprojects', { method: 'POST', body: { name: 'Multi', folders: [repoA, repoB, plain] } });
  const pid = project.id;
  const { thread } = await api(`/api/cprojects/${pid}/threads`, { method: 'POST', body: { title: 'Cross repo change', brief: '@@say started' } });
  const tid = thread.id;
  const detail = async () => (await api(`/api/cprojects/${pid}`)).project;
  const tOf = async (id = tid) => (await detail()).threads.find((x) => x.id === id);
  const t0 = await tOf();
  const mainWt = t0.cwd;
  console.log('A new thread');
  check(mainWt.startsWith(path.join(repoA, '.claude', 'worktrees')), 'works in its own worktree of the first folder', mainWt);
  check(!fs.existsSync(path.join(repoB, '.claude', 'worktrees')), 'has no worktree in the second repo yet');
  check(!t0.repos, 'lists no other repos yet', t0.repos);
  const launch = await until(() => fakeLog().find((l) => l.argv && l.argv.includes('--add-dir') && l.argv.includes(repoB)), 10_000, 'thread launch');
  const pre = settingsOf(launch.argv).hooks?.PreToolUse || [];
  const h = pre.find((x) => /Edit/.test(x.matcher) && /Bash/.test(x.matcher));
  check(h && h.hooks[0].url.endsWith('/internal/cproject/edit') && h.hooks[0].timeout >= 60, 'launches with the edit hook (Edit, Write, NotebookEdit, Bash)', pre);
  check(launch.argv.includes(repoB) && launch.argv.includes(plain), 'the other folders are added to read', launch.argv);

  console.log('Reads in the shared repo');
  check(decision(await hook(tid, { tool_name: 'Bash', tool_input: { command: `cat ${repoB}/README.md && git -C ${repoB} log --oneline` }, cwd: mainWt })) === 'none', 'cat and git log there are left alone');
  check(decision(await hook(tid, { tool_name: 'Read', tool_input: { file_path: `${repoB}/README.md` }, cwd: mainWt })) === 'none', 'Read is left alone');
  check(!fs.existsSync(path.join(repoB, '.claude', 'worktrees')), 'and make no worktree');

  console.log('First edit in the shared repo');
  const r1 = await hook(tid, { tool_name: 'Write', tool_input: { file_path: `${repoB}/src/new.js`, content: 'x' }, cwd: mainWt });
  check(decision(r1) === 'deny', 'is refused', r1);
  const wtB = fs.existsSync(path.join(repoB, '.claude', 'worktrees')) ? path.join(repoB, '.claude', 'worktrees', fs.readdirSync(path.join(repoB, '.claude', 'worktrees'))[0]) : '';
  check(wtB && fs.existsSync(path.join(wtB, 'README.md')), 'a worktree of the second repo now exists', wtB);
  check(reason(r1).includes(path.join(wtB, 'src', 'new.js')), 'the refusal names the same file in the new worktree', reason(r1));
  check(!fs.existsSync(path.join(repoB, 'src', 'new.js')), 'nothing was written in the shared checkout');
  check(g(wtB, 'rev-parse', '--abbrev-ref', 'HEAD') === t0.branch, `same branch name as the thread (${t0.branch})`, g(wtB, 'rev-parse', '--abbrev-ref', 'HEAD'));
  const t1 = await tOf();
  check(t1.repos?.length === 2 && t1.repos[0].name === 'app' && t1.repos[1].name === 'lib', 'the thread lists both repos', t1.repos);
  check(t1.branch === t0.branch, 'its branch is unchanged');

  console.log('Later edits');
  const r2 = await hook(tid, { tool_name: 'Bash', tool_input: { command: `cd ${repoB} && git commit -am "x"` }, cwd: mainWt });
  check(decision(r2) === 'deny' && reason(r2).includes(`Your worktree of lib is ${wtB}`), 'a git commit in the shared checkout points to the existing worktree', reason(r2));
  check(fs.readdirSync(path.join(repoB, '.claude', 'worktrees')).length === 1, 'no second worktree');
  check(decision(await hook(tid, { tool_name: 'Edit', tool_input: { file_path: `${wtB}/README.md` }, cwd: mainWt })) === 'none', 'an edit in its own worktree of the second repo goes ahead');
  check(decision(await hook(tid, { tool_name: 'Bash', tool_input: { command: 'git commit -am x' }, cwd: wtB })) === 'none', 'a commit with the shell inside that worktree goes ahead');
  check(decision(await hook(tid, { tool_name: 'Write', tool_input: { file_path: `${mainWt}/a.js` }, cwd: mainWt })) === 'none', 'an edit in its main worktree goes ahead');
  check(decision(await hook(tid, { tool_name: 'Write', tool_input: { file_path: `${plain}/todo.md` }, cwd: mainWt })) === 'none', 'an edit in the plain (non-git) folder goes ahead');
  const r3 = await hook(tid, { tool_name: 'Edit', tool_input: { file_path: `${repoA}/README.md` }, cwd: mainWt });
  check(decision(r3) === 'deny' && reason(r3).includes(mainWt), "an edit in the first folder's shared checkout points to its main worktree", reason(r3));

  console.log('A cd carried over from an earlier command');
  await api(`/api/cprojects/${pid}/threads/${tid}/message`, { method: 'POST', body: { text: `@@bash cd ${repoB}` } });
  const r5 = await until(async () => {
    const r = await hook(tid, { tool_name: 'Bash', tool_input: { command: 'git add -A' } }); // no cwd from the CLI
    return decision(r) === 'deny' && r;
  }, 10_000, 'carried cd').catch(() => null);
  check(r5 && reason(r5).includes(wtB), 'a later git add with no path is refused with the worktree path', r5);
  await api(`/api/cprojects/${pid}/threads/${tid}/message`, { method: 'POST', body: { text: `@@bash cd ${mainWt}` } });
  check(decision(await hook(tid, { tool_name: 'Bash', tool_input: { command: 'git add -A' }, cwd: mainWt })) === 'none', 'the cwd the CLI sends wins over the carried cd');
  await until(async () => decision(await hook(tid, { tool_name: 'Bash', tool_input: { command: 'git add -A' } })) === 'none', 10_000, 'cd back').catch(() => check(false, 'cd back clears it'));

  console.log("Another thread's worktree");
  const { thread: other } = await api(`/api/cprojects/${pid}/threads`, { method: 'POST', body: { title: 'Other work', brief: '@@say hi' } });
  const r4 = await hook(other.id, { tool_name: 'Write', tool_input: { file_path: `${wtB}/README.md` }, cwd: other.cwd });
  check(decision(r4) === 'deny' && /another session's worktree/.test(reason(r4)), 'is refused', reason(r4));

  console.log('Changes panel');
  fs.writeFileSync(path.join(wtB, 'lib.js'), 'export const x = 1;\n');
  const c0 = await api(`/api/sessions/${tid}/changes`);
  check(c0.roots?.length === 2 && c0.roots[1].name === 'lib' && c0.roots[1].branch === t0.branch, 'lists both repos', c0.roots);
  const c1 = await api(`/api/sessions/${tid}/changes?root=lib`);
  check(c1.files.some((f) => f.path === 'lib.js'), 'root=lib shows the second repo\'s changes', c1.files.map((f) => f.path));
  const f1 = await api(`/api/file?session=${tid}&path=lib.js&root=lib`);
  const gone = await fetch(`${base}/api/file?session=${tid}&path=lib.js&root=nope`, { headers: { cookie } });
  check(!gone.ok, 'a repo it has no worktree of is an error, not another repo', gone.status);
  check(/export const x/.test(f1.content || ''), 'and opens its files', f1);

  // The UI, with a browser (CHROMIUM_PATH, as test:ui; SHOTS=<dir> saves screenshots).
  if (process.env.CHROMIUM_PATH || process.env.SHOTS) await ui(pid, tid, t0.branch);

  console.log('Next launch');
  await api(`/api/sessions/${tid}/kill`, { method: 'POST' });
  await sleep(500);
  await api(`/api/cprojects/${pid}/threads/${tid}/message`, { method: 'POST', body: { text: '@@say again' } }).catch((e) => console.log('   (message:', e.message, ')'));
  const relaunch = await until(() => fakeLog().filter((l) => l.argv && l.argv.includes(wtB)).pop(), 10_000, 'relaunch with the new worktree').catch(() => null);
  check(relaunch, 'the new worktree is one of its folders', relaunch?.argv);
  if (relaunch) {
    const sys = relaunch.argv[relaunch.argv.indexOf('--append-system-prompt') + 1] || '';
    check(sys.includes(`lib: ${wtB}`), 'and its prompt names it', sys.slice(0, 200));
  }

  console.log('Resolve');
  fs.rmSync(path.join(wtB, 'lib.js'));
  await until(async () => !(await tOf()).status?.match(/working|queued/), 10_000, 'idle');
  await api(`/api/cprojects/${pid}/threads/${tid}/resolve`, { method: 'POST' });
  await until(() => !fs.existsSync(wtB) && !fs.existsSync(mainWt), 15_000, 'worktrees removed').catch(() => {});
  check(!fs.existsSync(wtB), 'removes the clean worktree in the second repo');
  check(!fs.existsSync(mainWt), 'and the main one');
  check(!g(repoB, 'branch', '--list', t0.branch), 'the branch without commits is deleted');
  const t5 = await tOf();
  check(!t5.repos, 'the thread lists no other repos any more', t5.repos);

  console.log('Worktrees turned off');
  await api(`/api/cprojects/${pid}`, { method: 'PATCH', body: { policy: { ...project.settings.policy, worktrees: false } } });
  check(decision(await hook(other.id, { tool_name: 'Write', tool_input: { file_path: `${repoB}/x.js` }, cwd: other.cwd })) === 'none', 'edits in shared folders go ahead');
}

main()
  .catch((e) => {
    failures++;
    console.log('  FAIL', e.stack || e.message);
  })
  .finally(() => {
    server?.kill();
    console.log(`\n${passes} passed, ${failures} failed`);
    if (!process.env.KEEP) fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(failures ? 1 : 0);
  });
