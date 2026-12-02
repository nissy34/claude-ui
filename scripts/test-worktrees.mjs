#!/usr/bin/env node
// New worktrees start from the latest remote default branch: createWorktree fetches first, bases
// the branch on origin/<default> (or the local branch when it is ahead), and still works offline.
// Run: node scripts/test-worktrees.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorktree } from '../server/git.js';

let failures = 0;
let passes = 0;
const check = (cond, msg, extra) => {
  if (cond) (passes++, console.log(`  ok   ${msg}`));
  else (failures++, console.log(`  FAIL ${msg}`, extra !== undefined ? String(extra).slice(0, 400) : ''));
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-wt-'));
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
const commit = (cwd, file, text) => (fs.writeFileSync(path.join(cwd, file), text), g(cwd, 'add', '.'), g(cwd, 'commit', '-qm', file), g(cwd, 'rev-parse', 'HEAD'));

try {
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  fs.mkdirSync(seed);
  g(seed, 'init', '-q', '-b', 'main');
  commit(seed, 'a.txt', 'a');
  g(tmp, 'clone', '-q', '--bare', seed, origin);
  const mine = path.join(tmp, 'mine');
  g(tmp, 'clone', '-q', origin, mine);
  g(mine, 'checkout', '-q', '-b', 'feature'); // the user's checkout is on another branch

  // Someone else pushes to main after the user's clone.
  const other = path.join(tmp, 'other');
  g(tmp, 'clone', '-q', origin, other);
  const newer = commit(other, 'b.txt', 'b');
  g(other, 'push', '-q', 'origin', 'main');

  console.log('fetches and starts from origin/main');
  const wt = await createWorktree(mine, 'fresh one', { fresh: true });
  check(g(wt.path, 'rev-parse', 'HEAD') === newer, 'the worktree has the commit pushed after the clone');
  check(wt.from === 'origin/main', 'it says it started from origin/main', wt.from);
  check(wt.fetched === true && !wt.fetchError, 'the fetch is reported', JSON.stringify(wt));
  let tracks = '';
  try {
    tracks = g(wt.path, 'config', '--get', `branch.${wt.branch}.merge`);
  } catch {} // exits 1 when unset
  check(!tracks, 'the new branch does not track main', tracks);
} catch (e) {
  check(false, 'fresh worktree', e.message);
}

try {
  const mine = path.join(tmp, 'mine');
  console.log('local main ahead of origin');
  g(mine, 'checkout', '-q', 'main');
  g(mine, 'pull', '-q');
  const local = commit(mine, 'c.txt', 'c');
  g(mine, 'checkout', '-q', 'feature');
  const wt = await createWorktree(mine, 'ahead', { fresh: true });
  check(g(wt.path, 'rev-parse', 'HEAD') === local, 'unpushed commits on local main are kept');
  check(wt.from === 'main', 'it says it started from main', wt.from);

  console.log('diverged');
  const other = path.join(tmp, 'other');
  g(other, 'pull', '-q', '--no-rebase');
  const remoteNew = commit(other, 'd.txt', 'd');
  g(other, 'push', '-q', 'origin', 'main');
  const dv = await createWorktree(mine, 'diverged', { fresh: true });
  check(g(dv.path, 'rev-parse', 'HEAD') === remoteNew && dv.unpushed?.count === 1, 'starts from the remote and reports the unpushed local commit', JSON.stringify(dv.unpushed));

  console.log('without fresh (child chats)');
  const plain = await createWorktree(mine, 'plain');
  check(g(plain.path, 'rev-parse', 'HEAD') === g(mine, 'rev-parse', 'HEAD') && plain.fetched === undefined, 'starts from the checked-out commit, no fetch');

  console.log('offline');
  g(mine, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'));
  const off = await createWorktree(mine, 'offline', { fresh: true });
  check(fs.existsSync(off.path), 'the worktree is still made');
  check(off.fetched === false && !!off.fetchError, 'the failed fetch is reported', JSON.stringify(off));

  console.log('no remote');
  const solo = path.join(tmp, 'solo');
  fs.mkdirSync(solo);
  g(solo, 'init', '-q', '-b', 'main');
  const head = commit(solo, 'a.txt', 'a');
  const s = await createWorktree(solo, 'solo', { fresh: true });
  check(g(s.path, 'rev-parse', 'HEAD') === head && s.fetched === undefined, 'a repo with no remote starts from HEAD, no fetch');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
