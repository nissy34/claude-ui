// Lazy worktrees for project threads that change several repositories.
//
// A thread starts with its own worktree in the project's first folder (its working folder). The
// project's other folders are shared checkouts it can read. The first time it edits one of them
// (Edit/Write/NotebookEdit on a path there, or a Bash command that writes there), a PreToolUse hook
// gives it its own worktree in that repo, on the same branch name, and refuses the edit with the
// new path, so it redoes the edit there. These helpers are the pure part: which paths a tool call
// touches, and whether a shell command writes.
import fs from 'node:fs';
import path from 'node:path';

export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
export const HOOK_MATCHER = [...EDIT_TOOLS, 'Bash'].join('|');

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    // A file that doesn't exist yet: resolve its nearest existing parent.
    const parent = path.dirname(p);
    return parent === p ? p : path.join(real(parent), path.basename(p));
  }
};
export const realPath = real;

export const inside = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** A command line split at ; && || | & and newlines that are outside quotes. */
function segments(cmd) {
  const out = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && q === '"') (cur += ch + (cmd[i + 1] || '')), i++;
      else (cur += ch), ch === q && (q = '');
    } else if (ch === '"' || ch === "'") (q = ch), (cur += ch);
    else if (ch === ';' || ch === '\n' || ch === '|' || (ch === '&' && cmd[i - 1] !== '>' && cmd[i + 1] !== '>')) {
      out.push(cur);
      cur = '';
      if ((ch === '|' || ch === '&') && cmd[i + 1] === ch) i++;
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Shell words of one command segment (quotes kept together, removed). */
function words(seg) {
  const out = [];
  for (const m of seg.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

const RUNS_HERE = /^(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|remove|uninstall|ci|update|run\s+(?:build|format|fix|lint:fix))\b|^(?:pip3?|poetry|uv)\s+(?:install|add|sync|lock)\b|^(?:go\s+(?:mod|get|generate)|cargo\s+(?:add|update|build|fix)|make)\b|^npx\s+(?:prettier|eslint)\b.*--(?:write|fix)/;
const GIT_WRITE = /^(?:add|commit|checkout|switch|reset|restore|merge|rebase|cherry-pick|revert|am|apply|rm|mv|push|pull|clean)$/;
// Subcommands that only write with some arguments: `git stash list`, `git tag`, `git worktree list` are reads.
const gitWritesWith = (sub, rest) =>
  (sub === 'stash' && !/^(?:list|show)$/.test(rest[0] || '')) ||
  (sub === 'tag' && rest.some((a) => !a.startsWith('-')) && !rest.some((a) => /^-(?:l|-list|n\d*|-contains|-points-at)$/.test(a))) ||
  (sub === 'worktree' && /^(?:add|remove|move|prune)$/.test(rest[0] || '')) ||
  (sub === 'branch' && rest.some((a) => /^-[dDmMcC]$|^--(?:delete|move|copy)$/.test(a)));
const ALL_ARGS = new Set(['rm', 'rmdir', 'mkdir', 'touch', 'tee', 'truncate', 'chmod', 'chown', 'unlink']);
const LAST_ARG = new Set(['cp', 'mv', 'ln', 'install', 'rsync']);

/**
 * The absolute paths a shell command writes to: redirect targets, the arguments of rm/mkdir/touch/
 * tee, the destination of cp/mv, a sed -i file, and the folder a writing git or build command runs
 * in (after its cds, or `git -C`). Reads (ls, cat, grep, git log/diff/status, cp FROM a folder)
 * don't count, so looking at a shared folder never makes a worktree.
 */
export function bashTargets(cmd, cwd = '') {
  const out = new Set();
  let dir = cwd || '/';
  const abs = (p) => (p.startsWith('~') || p.startsWith('$') ? null : path.resolve(dir, p));
  const add = (p) => {
    const a = p && abs(p);
    if (a && !a.startsWith('/dev/')) out.add(a);
  };
  for (const raw of segments(String(cmd || ''))) {
    let seg = raw.trim().replace(/^[({]\s*/, '').replace(/[)}]\s*$/, '');
    if (!seg) continue;
    // Redirects into files (not 2>&1), outside quotes ("=> done", node -e "1>0" are not redirects).
    const bare = seg.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => (/^["']\s*$/.test(q) ? q : '""'));
    for (const m of bare.matchAll(/(?:^|[^<>&0-9])\d?>{1,2}\s*(?!&)("[^"]*"|'[^']*'|[^\s;&|()<>]+)/g)) add(m[1].replace(/^["']|["']$/g, ''));
    seg = seg.replace(/\d?>{1,2}\s*(?:&\d|"[^"]*"|'[^']*'|[^\s;&|()<>]+)/g, ' ').replace(/<\s*\S+/g, ' ');
    let w = words(seg);
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w.shift(); // FOO=1 cmd
    if (w[0] === 'sudo' || w[0] === 'command' || w[0] === 'env') w.shift();
    const [c, ...args] = w;
    if (!c) continue;
    const plain = args.filter((a) => !a.startsWith('-'));
    if (c === 'cd' || c === 'pushd') {
      const a = plain[0] && abs(plain[0]);
      if (a) dir = a;
    } else if (ALL_ARGS.has(c)) plain.forEach(add);
    else if (LAST_ARG.has(c)) add(plain[plain.length - 1]);
    else if (c === 'sed' && args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a))) add(plain[plain.length - 1]);
    else if (c === 'git') {
      let i = 0;
      let at = dir;
      while (i < args.length && args[i].startsWith('-')) {
        if (args[i] === '-C' && args[i + 1]) (at = path.resolve(dir, args[i + 1])), (i += 2);
        else i++;
      }
      const sub = args[i];
      if (sub && (GIT_WRITE.test(sub) || gitWritesWith(sub, args.slice(i + 1)))) out.add(at);
    } else if (RUNS_HERE.test(w.join(' '))) out.add(dir);
  }
  return [...out];
}

/** The paths a tool call would change: the file of Edit/Write/NotebookEdit, or what a Bash command writes. */
export function touchedPaths(input) {
  const name = input?.tool_name;
  const ti = input?.tool_input || {};
  if (EDIT_TOOLS.includes(name)) {
    const p = ti.file_path || ti.notebook_path || ti.path;
    return typeof p === 'string' && path.isAbsolute(p) ? [p] : [];
  }
  if (name === 'Bash' && typeof ti.command === 'string') return bashTargets(ti.command, typeof input.cwd === 'string' ? input.cwd : '');
  return [];
}

/**
 * Where a path is: inside one of the thread's own worktrees (`own`), inside another session's
 * worktree under <repo>/.claude/worktrees/ (`foreign`), or inside a shared git folder of the
 * project (`shared`, with the folder, its repo top and the path relative to that top).
 * `folders`: [{ path, top }] (top = git toplevel, or null for a plain folder); `mine`: worktree paths.
 */
export function classifyPath(p, { folders, mine }) {
  const r = real(p);
  if (mine.some((w) => inside(r, real(w)))) return { kind: 'own' };
  for (const f of folders) {
    if (!f.top) continue;
    const top = real(f.top);
    if (!inside(r, top)) continue;
    const rel = path.relative(top, r);
    if (/^\.claude[\\/]worktrees([\\/]|$)/.test(rel)) {
      const parts = rel.split(path.sep);
      return parts.length > 2 ? { kind: 'foreign', path: path.join(top, ...parts.slice(0, 3)) } : { kind: 'none' };
    }
    if (rel === '.git' || rel.startsWith('.git' + path.sep)) return { kind: 'none' };
    return { kind: 'shared', folder: f.path, top: f.top, rel };
  }
  return { kind: 'none' };
}
