#!/usr/bin/env node
// The chat's pull request (server/pr-status.js) with a scripted gh (scripts/fake-gh.mjs):
// a GitHub Enterprise remote, older Enterprise servers, gh not signed in, unexpected errors,
// and the chat environment's variables reaching gh.
// Run: node scripts/test-pr-status.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.CW_GH_BIN = path.join(here, 'fake-gh.mjs');
fs.chmodSync(process.env.CW_GH_BIN, 0o755);
const { prStatus, prTargets, prRefs, ownsPr, repoKey } = await import('../server/pr-status.js');

let failures = 0;
const check = (cond, msg, extra) => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${msg}`, !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 400) : '');
  if (!cond) failures++;
};

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-pr-'));
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
execFileSync('git', ['remote', 'add', 'origin', 'git@github-chf01.example.com:hyperscale/hyperscale-ui-streamer.git'], { cwd: repo });
const mode = (m, opts) => {
  process.env.FAKE_GH_MODE = m;
  return prStatus(repo, opts);
};

let r = await mode('branch');
check(r.pr?.number === 1520 && /github-chf01/.test(r.pr.url) && r.pr.summary.pass === 2 && r.pr.summary.pending === 1, 'PR on an Enterprise host is found', r);
r = await mode('oldghes');
check(r.pr?.number === 1520 && r.pr.mergeable === null, 'older Enterprise server: asks again with the basic fields', r);
r = await mode('none');
check(r.available && r.pr === null && !r.error, 'no PR: nothing shown', r);
r = await mode('auth');
check(r.available === false && /gh auth login --hostname github-chf01\.example\.com/.test(r.reason), 'not signed in: says to sign in for the Enterprise host', r);
r = await mode('odd');
check(r.pr === null && /502/.test(r.error), 'unexpected error is returned, not hidden', r);
process.env.FAKE_GH_ENV_CHECK = 'github-chf01.example.com';
r = await mode('branch', { env: { GH_HOST: 'github-chf01.example.com' } });
check(r.pr?.number === 1520, "the chat environment's variables reach gh", r);
delete process.env.FAKE_GH_ENV_CHECK;

// Chats that push to another branch (e.g. an existing PR's): the repository's PRs the chat linked to.
check(repoKey('git@github-chf01.example.com:hyperscale/hyperscale-ui-streamer.git') === 'github-chf01.example.com/hyperscale/hyperscale-ui-streamer', 'scp-style Enterprise remote is parsed');
const base = 'https://github-chf01.example.com/hyperscale/hyperscale-ui-streamer/pull/';
const KEY = 'github-chf01.example.com/hyperscale/hyperscale-ui-streamer';
// prTargets for the one folder, as PR numbers (or branch:<name>).
const T = (refs) => prTargets(refs, new Map([[KEY, repo]]), new Map([[repo, KEY]]), repo).map((x) => (x.view.includes('/pull/') ? +x.view.split('/').pop() : `branch:${x.view}`));
const said = [`Watching ${base}1494`, `Merged ${base}1521, back on ${base}1494`, 'Unrelated https://github.com/other/repo/pull/9', `Opened ${base}1520`, `Old ${base}404`];
check(JSON.stringify(T(said)) === '[404,1520,9,1494,1521]', 'links: newest first, once each (another repo counts too: these are PRs the chat owns)', T(said));
check(JSON.stringify(T(['#7', 'hyperscale/hyperscale-ui-streamer#8', 'other/repo#9', 'branch:feat', '#5 @dir:/somewhere/else'])) === JSON.stringify(['branch:feat', 9, 8, 7]), 'numbers become URLs on the matching remote (another repo on the same host); folders outside are skipped', T(['#7', 'hyperscale/hyperscale-ui-streamer#8', 'other/repo#9', 'branch:feat', '#5 @dir:/somewhere/else']));
r = await mode('none', { refs: said });
check(r.pr === null && JSON.stringify(r.linked.map((p) => p.number)) === '[1520,9,1494]' && r.linked[2].head === 'multisession', 'no PR on the branch: owned PRs are listed (a link gh cannot open is skipped, three at most)', r);
r = await mode('branch', { refs: said });
check(r.pr?.number === 1520 && JSON.stringify(r.linked.map((p) => p.number)) === '[9,1494,1521]', "the branch's own PR is not listed twice", r);
r = await mode('none');
check(r.linked === undefined, 'no refs: no linked lookup (sidebar sweep stays at one gh call)', r);
r = await mode('none', { refs: ['branch:nope', 'branch:multisession', '#1494'] });
check(JSON.stringify(r.linked.map((p) => p.number)) === '[1494]', 'a pushed branch resolves to its PR; one with no PR is skipped; each PR once', r);

// Which PRs a chat owns: not every PR it read or mentioned (a PR body naming another PR, Claude explaining an old one).
console.log('Owned PRs');
let n = 0;
const use = (name, input) => ({ k: 'block', block: { type: 'tool_use', id: `u${++n}`, name, input } });
const res = (text, isError = false) => ({ k: 'tool_result', toolUseId: `u${n}`, text, isError });
const said2 = (text) => ({ k: 'block', block: { type: 'text', text } });
const events = [
  { k: 'user', text: 'do the CRs', from: { role: 'project', name: 'Coordinator', kind: 'project' } },
  { k: 'user', text: `Brief from the coordinator: see ${base}97`, from: { role: 'project', name: 'Project', kind: 'project' } },
  use('Bash', { command: 'gh pr view 42 --repo hyperscale/uiscaler' }), res(`Closes ${base}1493\nSee also #1490`),
  use('Bash', { command: `gh api repos/hyperscale/hyperscale-ui-streamer/pulls/1493` }), res(JSON.stringify({ html_url: `${base}1493` })),
  use('mcp__github__get_pull_request', { owner: 'hyperscale', repo: 'hyperscale-ui-streamer', pull_number: 1492 }), res(`${base}1492`),
  said2(`It isn't related. ${base}1493 was closed and replaced by ${base}1494.`),
  use('mcp__hearthbot__post_message', { text: `FYI ${base}1491` }), res('ok'),
  use('Bash', { command: 'gh pr create --title "Fix" --body "Replaces #1490"' }), res(`Creating pull request\n\n${base}1600\n`),
  use('Bash', { command: 'gh pr checkout 1601' }), res('Switched to branch x'),
  use('Bash', { command: 'gh pr merge 1602 --squash -R hyperscale/hyperscale-ui-streamer' }), res('Merged'),
  use('Bash', { command: 'gh api repos/hyperscale/hyperscale-ui-streamer/pulls -f title=t -f head=h -f base=main' }), res(JSON.stringify({ number: 1603, body: `See ${base}1493`, html_url: `${base}1603` })),
  use('Bash', { command: 'gh api -X PUT repos/hyperscale/hyperscale-ui-streamer/pulls/1604/merge' }), res('{}'),
  use('mcp__github__create_pull_request', { owner: 'hyperscale', repo: 'hyperscale-ui-streamer', title: 't', body: `see ${base}1493` }), res(JSON.stringify({ title: 't', body: `see ${base}1493`, html_url: `${base}1605` })),
  use('Bash', { command: 'git push origin HEAD:fix-pods' }), res('To github-chf01.example.com:hyperscale/hyperscale-ui-streamer.git\n   1234567..89abcde  HEAD -> fix-pods'),
  use('Bash', { command: 'gh pr create --fill' }), res(`${base}1606`, true),
  { k: 'user', text: `please look at ${base}1607` },
  { k: 'user', text: `and ${base}1608`, from: { role: 'project', name: 'You (project)', kind: 'project' } },
];
const refs = prRefs(events);
const owned = T(refs);
check(JSON.stringify(owned) === JSON.stringify([1608, 1607, 'branch:fix-pods', 1605, 1604, 1603, 1602, 1601, 1600]), 'owned: created, checked out, merged, pushed, typed by the user; not read, mentioned or failed', owned);
check(!owned.includes(1493) && !owned.includes(97), 'a PR named in a description, an API read or Claude\'s reply is not picked up (#1493), nor one in a coordinator brief');
check(ownsPr(refs, { number: 9, head: 'fix-pods', url: `${base}9` }) && ownsPr(refs, { number: 1601, head: 'x', url: `${base}1601` }) && !ownsPr(refs, { number: 1493, head: 'hsdev-28307', url: `${base}1493` }), 'ownsPr: by pushed branch or number, not a mentioned PR');

// A thread that changes two repos (a project's second folder): PRs in both count, each looked up in its own repo.
console.log('Two repos');
const repo2 = repo + '-scaler';
fs.mkdirSync(repo2);
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo2 });
execFileSync('git', ['remote', 'add', 'origin', 'https://github-chf01.example.com/hyperscale/uiscaler.git'], { cwd: repo2 });
const sbase = 'https://github-chf01.example.com/hyperscale/uiscaler/pull/';
n = 100;
const two = [
  use('Bash', { command: `cd ../${path.basename(repo2)} && gh pr create --fill` }), res(`${sbase}42`),
  use('Bash', { command: 'gh pr merge 43 --squash' }), res('Merged'), // the Bash tool stays in the folder it cd'd to
  use('Bash', { command: 'git push -u origin fix-hpa' }), res('To https://github-chf01.example.com/hyperscale/uiscaler.git\n * [new branch]      fix-hpa -> fix-hpa'),
  use('Bash', { command: `cd ${repo} && gh pr checkout 1494` }), res('ok'),
  use('Bash', { command: 'gh pr merge 1495' }), res('Merged'),
  use('Bash', { command: 'cd /tmp && gh pr merge 7' }), res('Merged'),
];
const refs2 = prRefs(two);
const { folderRepos, nestedRepos } = await import('../server/pr-status.js');
const fr = await folderRepos([repo, repo2]);
const t2 = prTargets(refs2, fr.repoDirs, fr.originOf, repo).map((x) => `${x.view.includes('/pull/') ? x.view.replace(/^.*hyperscale\//, '') : 'branch:' + x.view} in ${x.dir === repo2 ? 'scaler' : 'streamer'}`);
check(JSON.stringify(t2) === JSON.stringify(['hyperscale-ui-streamer/pull/1495 in streamer', 'hyperscale-ui-streamer/pull/1494 in streamer', 'branch:fix-hpa in scaler', 'uiscaler/pull/43 in scaler', 'uiscaler/pull/42 in scaler']), 'PRs in the second repo count, numbers and pushes resolve in the folder they ran in; a folder outside the project is skipped', t2);
r = await mode('none', { refs: refs2, dirs: [repo2] });
check(JSON.stringify(r.linked.map((p) => p.url.replace(/^.*hyperscale\//, ''))) === JSON.stringify(['hyperscale-ui-streamer/pull/1495', 'hyperscale-ui-streamer/pull/1494', 'uiscaler/pull/43']), 'prStatus lists PRs from both repos', r.linked);
r = await mode('none', { refs: refs2, maxLinked: 6 });
check(r.linked.some((p) => p.url.endsWith('/uiscaler/pull/42')) && !r.linked.some((p) => p.url.endsWith('/uiscaler/pull/43')), "without the second folder: the PR it created there still counts; a bare number run outside the folders doesn't", r.linked);
check(!ownsPr(refs2, { number: 43, head: 'x', url: `${base}43` }, repo, [repo2]) && ownsPr(refs2, { number: 43, head: 'x', url: `${sbase}43` }, repo2, [repo]), "ownsPr: #43 merged in the second repo doesn't claim the first repo's #43");
check(!ownsPr(refs2, { number: 9, head: 'fix-hpa', url: `${base}9` }, repo, [repo2]), "ownsPr: a branch pushed to the second repo doesn't claim a same-named branch's PR in the first");
// Where the Bash tool really is: subshells, failed and background commands don't move it; a cd out of the folders is undone by the CLI.
n = 200;
const moves = [
  use('Bash', { command: '(cd ../elsewhere && make)' }), res('ok'),
  use('Bash', { command: 'gh pr merge 11' }), res('ok'),
  use('Bash', { command: 'cd ../nope' }), res('no such dir', true),
  use('Bash', { command: 'gh pr merge 12' }), res('ok'),
  use('Bash', { command: `cd ../${path.basename(repo2)} && npm run watch`, run_in_background: true }), res('started'),
  use('Bash', { command: 'gh pr merge 13' }), res('ok'),
  use('Bash', { command: 'cd /tmp' }), res('ok'),
  use('Bash', { command: 'gh pr merge 14' }), res('ok'),
  use('Bash', { command: 'git push' }), res('To git@alias:hyperscale/uiscaler.git\n   1234567..89abcde  HEAD -> other'),
];
const t3 = prTargets(prRefs(moves), fr.repoDirs, fr.originOf, repo).map((x) => `${x.view.split('/').pop()} in ${x.dir === repo2 ? 'scaler' : x.dir === repo ? 'streamer' : x.dir}`);
check(JSON.stringify(t3) === JSON.stringify(['14 in streamer', '13 in streamer', '12 in streamer', '11 in streamer']), "subshell, failed, background and out-of-folder cds don't move later refs; a push to a host gh doesn't know is skipped", t3);
execFileSync('git', ['remote', 'set-url', '--push', 'origin', 'git@alias:hyperscale/uiscaler.git'], { cwd: repo2 });
const fr2 = await folderRepos([repo, repo2]);
check(fr2.repoDirs.get('alias/hyperscale/uiscaler') === repo2, "a remote's separate push URL maps to its folder");
fs.rmSync(repo2, { recursive: true, force: true });

// A repo cloned inside the thread's folder (.claude/uiscaler) with gh pr create -R: tracked, numbers resolved in the clone.
console.log('Clone inside the folder');
const nested = path.join(repo, '.claude', 'uiscaler');
fs.mkdirSync(nested, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: nested });
execFileSync('git', ['remote', 'add', 'origin', 'https://github-chf01.example.com/hyperscale/uiscaler.git'], { cwd: nested });
n = 300;
const inClone = [
  use('Bash', { command: 'git clone https://github-chf01.example.com/hyperscale/uiscaler.git .claude/uiscaler' }), res('Cloning'),
  use('Bash', { command: 'cd .claude/uiscaler && gh pr create -R hyperscale/uiscaler --title t --body b' }), res(`${sbase}44`),
  use('Bash', { command: 'gh pr merge 45' }), res('Merged'),
  use('Bash', { command: 'gh pr edit 46 -R hyperscale/uiscaler --add-label x' }), res('ok'),
];
const refs4 = prRefs(inClone);
check(JSON.stringify(await nestedRepos(refs4, repo)) === JSON.stringify([nested]), 'the clone is found from the folder the commands ran in');
r = await mode('none', { refs: refs4 });
check(JSON.stringify(r.linked.map((p) => p.url.replace(/^.*hyperscale\//, ''))) === JSON.stringify(['uiscaler/pull/46', 'uiscaler/pull/45', 'uiscaler/pull/44']) && r.folders.includes(nested), 'created, -R and bare-number PRs in the clone are all tracked in uiscaler, not streamer', r.linked);
check(!ownsPr(refs4, { number: 45, head: 'x', url: `${base}45` }, repo, r.folders), "ownsPr: #45 merged in the clone doesn't claim the folder's own #45");
r = await mode('none', { refs: ['branch:feat @repo:github-chf01.example.com/hyperscale/elsewhere', 'branch:multisession @repo:github-chf01.example.com/hyperscale/elsewhere'] });
check(r.linked.length === 1, "a branch pushed to a repo no folder has is looked up in that repo (gh -R)", r.linked);
check(JSON.stringify(T(['typed:see https://github.com/facebook/react/pull/123', `typed:mine ${base}5`])) === '[5]', "a link the user typed to some other project's PR doesn't count; one to the folder's repo does");
check(JSON.stringify(prTargets(prRefs([use('mcp__github__merge_pull_request', { owner: 'acme', repo: 'tool', pull_number: 12 })]), new Map([[KEY, repo]]), new Map([[repo, KEY]]), repo).map((x) => x.view)) === JSON.stringify(['https://github.com/acme/tool/pull/12']), 'a GitHub MCP PR is looked up on github.com, not the folder\'s Enterprise host');
check(JSON.stringify(prTargets(['branch:feat @repo:gitlab.com/x/y'], new Map([[KEY, repo]]), new Map([[repo, KEY]]), repo)) === '[]', 'a push to GitLab is not asked of gh');
// A folder that is a package inside a monorepo: the monorepo root above it is not a "nested" repo.
const mono = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-mono-'));
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: mono });
fs.mkdirSync(path.join(mono, 'pkg', 'src'), { recursive: true });
check(JSON.stringify(await nestedRepos(['#5 @dir:src', '#6 @dir:.'], path.join(mono, 'pkg'))) === '[]', 'nestedRepos: a monorepo root above the folder, or the folder itself, is not added');
fs.rmSync(mono, { recursive: true, force: true });

// A thread with several PRs (server/cprojects.js prChanges): wakes for any, resolves when none is open.
console.log('Several PRs in one thread');
const { prChanges, primaryPr, threadPrs } = await import('../server/cprojects.js');
const P = (n, o = {}) => ({ number: n, url: `${base}${n}`, title: `PR ${n}`, state: 'OPEN', review: null, autoMerge: false, head: `b${n}`, additions: 1, deletions: 1, summary: { pass: 1, fail: 0, pending: 0 }, failing: [], ...o });
let d = prChanges([], [P(1), P(2)]);
check(d && /#1 is open/.test(d.summary) && /#2 is open/.test(d.summary) && !d.wake, 'two new PRs: both announced, no wake', d);
check(prChanges([P(1), P(2)], [P(1), P(2)]) === null, 'nothing changed: no event');
d = prChanges([P(1), P(2)], [P(1), P(2, { additions: 9, head: 'x' })]);
check(d.quiet && !d.summary, 'a push to the second PR: quiet', d);
d = prChanges([P(1), P(2)], [P(1), P(2, { summary: { pass: 0, fail: 1, pending: 0 }, failing: ['e2e'] })]);
check(d.wake && /CI is failing on PR #2: e2e/.test(d.summary), 'CI failing on the second PR wakes the thread', d);
d = prChanges([P(1), P(2)], [P(1, { state: 'MERGED' }), P(2)]);
check(!d.allMerged && /#1 was merged/.test(d.summary) && /Still open: #2/.test(d.summary), 'one of two merged: not resolved, says what is still open', d);
d = prChanges([P(1, { state: 'MERGED' }), P(2)], [P(1, { state: 'MERGED' }), P(2, { state: 'MERGED' })]);
check(d.allMerged, 'the last one merged: resolve', d);
d = prChanges([P(1), P(1493, { linked: true })], [P(1)]);
check(d.quiet && !d.summary, 'a PR picked up the old way drops off quietly', d);
d = prChanges([], [P(12, { url: 'https://github.com/upstream/app/pull/12' }), P(12, { url: 'https://github.com/fork/app/pull/12' })]);
check(/PR upstream\/app#12 is open/.test(d.summary) && /PR fork\/app#12 is open/.test(d.summary), 'a fork and its upstream are told apart by owner/repo', d);
check(primaryPr([P(1, { state: 'MERGED' }), P(2)]).number === 2 && threadPrs({ pr: P(5) }).length === 1, 'primary PR is the first open one; older threads with only t.pr still work');

fs.rmSync(repo, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
