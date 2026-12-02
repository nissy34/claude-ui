// The pull request for a chat's branch, with its CI checks (Desktop's PR status in Changes).
// Needs the gh CLI, signed in, on the server. Works for github.com and GitHub Enterprise alike:
// gh picks the host from the folder's git remotes.
import { execFile } from 'node:child_process';

const GH = process.env.CW_GH_BIN || 'gh';
const BASIC = 'number,title,url,state,isDraft,reviewDecision,statusCheckRollup,headRefName,baseRefName,additions,deletions';
const FIELDS = BASIC + ',mergeable,mergeStateStatus,autoMergeRequest';
// Older GitHub Enterprise servers lack some fields: ask again with the basic ones.
const FIELD_ERROR = /unknown json field|doesn't exist on type|cannot query field/i;

/** `extra` is the chat environment's variables (e.g. GH_HOST, GH_ENTERPRISE_TOKEN), so gh signs in as it does in the chat. */
function gh(cwd, args, extra = {}) {
  const env = { ...process.env, ...extra, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' };
  return new Promise((resolve, reject) => {
    execFile(GH, args, { cwd, env, timeout: 20_000, maxBuffer: 5 << 20, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error((stderr || err.message).trim()), { code: err.code }));
      resolve(stdout);
    });
  });
}

function check(c) {
  // CheckRun has status/conclusion; StatusContext has state.
  const raw = (c.conclusion || c.state || c.status || '').toUpperCase();
  const state = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(raw) ? 'pass' : ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(raw) ? 'fail' : 'pending';
  return { name: c.name || c.context || 'check', state, url: c.detailsUrl || c.targetUrl || null };
}

/** `gh pr view [target]` as JSON, asking again with the basic fields if the server rejects newer ones. */
async function view(cwd, target, env) {
  const args = ['pr', 'view', ...(target ? [target] : []), '--json'];
  const out = await gh(cwd, [...args, FIELDS], env).catch((e) => {
    if (FIELD_ERROR.test(e.message)) return gh(cwd, [...args, BASIC], env);
    throw e;
  });
  return JSON.parse(out);
}

function shape(j) {
  const checks = (j.statusCheckRollup || []).map(check);
  return {
    number: j.number,
    title: j.title,
    url: j.url,
    state: j.isDraft && j.state === 'OPEN' ? 'DRAFT' : j.state,
    mergeable: j.mergeable ?? null,
    mergeState: j.mergeStateStatus ?? null,
    review: j.reviewDecision,
    head: j.headRefName,
    base: j.baseRefName,
    autoMerge: !!j.autoMergeRequest,
    additions: j.additions ?? null,
    deletions: j.deletions ?? null,
    checks,
    summary: { pass: checks.filter((c) => c.state === 'pass').length, fail: checks.filter((c) => c.state === 'fail').length, pending: checks.filter((c) => c.state === 'pending').length },
  };
}

/**
 * The PR for the chat's branch. With `refs` (prRefs: the PRs the chat owns), also `linked`: those PRs,
 * newest first, for chats that work on other branches (e.g. push to a PR's branch).
 * `env` is the chat environment's variables.
 */
export async function prStatus(cwd, { env, refs, maxLinked = MAX_LINKED } = {}) {
  let pr = null;
  try {
    pr = shape(await view(cwd, null, env));
  } catch (e) {
    if (e.code === 'ENOENT') return { available: false, reason: 'Install the GitHub CLI (gh) on the server and sign in to see pull requests here.' };
    if (/auth login|not logged/i.test(e.message)) return { available: false, reason: `Sign in to the GitHub CLI on the server to see pull requests here (gh auth login${hostFlag(await originHost(cwd))}).` };
    // Anything else but "no PR for this branch" is shown on the card rather than hidden.
    if (!/no pull requests? found|could not determine|not a git repository|no git remotes/i.test(e.message)) return { available: true, pr: null, error: e.message.split('\n')[0], linked: [] };
  }
  const linked = refs ? await linkedPrs(cwd, refs, env, pr, maxLinked) : undefined;
  return { available: true, pr, ...(linked ? { linked } : {}) };
}

const PR_URL = /https?:\/\/([\w.-]+)(?::\d+)?\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/gi;
const MAX_LINKED = 3;

/**
 * The PRs a chat owns, from its refs (see prRefs), newest first, each once: PR links that point at
 * one of this folder's remotes, `owner/repo#N` for one of them, and `#N` / `branch:<name>` (gh
 * resolves those in the folder). `origin` is the folder's origin remote ("host/owner/repo").
 */
export function prTargets(refs, repos, origin) {
  const out = [];
  for (const t of refs) {
    if (typeof t !== 'string') continue;
    let m;
    if ((m = t.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/))) {
      const key = [...repos].find((k) => k.endsWith(`/${m[1]}/${m[2]}`.toLowerCase()));
      if (key) out.push(`https://${key.split('/')[0]}/${m[1]}/${m[2]}/pull/${m[3]}`);
    } else if ((m = t.match(/^#(\d+)$/))) out.push(origin ? `https://${origin.split('/')[0]}/${origin.split('/').slice(1).join('/')}/pull/${m[1]}` : m[1]);
    else if (t.startsWith('branch:')) out.push(t);
    else for (const u of t.matchAll(PR_URL)) if (repos.has(`${u[1]}/${u[2]}/${u[3]}`.toLowerCase())) out.push(`https://${u[1]}/${u[2]}/${u[3]}/pull/${u[4]}`);
  }
  const seen = new Map();
  for (const u of out.reverse()) if (!seen.has(u.toLowerCase())) seen.set(u.toLowerCase(), u);
  return [...seen.values()];
}

async function linkedPrs(cwd, refs, env, branchPr, max = MAX_LINKED) {
  const keys = (await remoteUrls(cwd)).map(repoKey);
  const repos = new Set(keys.filter(Boolean));
  const origin = repoKey(await git(cwd, ['remote', 'get-url', 'origin'])) || keys.find(Boolean);
  const same = (pr) => branchPr && String(pr.url).toLowerCase() === String(branchPr.url).toLowerCase();
  const out = [];
  // A pushed branch may have no PR: look a few further than `max`.
  for (const t of prTargets(refs, repos, origin).slice(0, max + 3)) {
    if (out.length >= max) break;
    const pr = await view(cwd, t.startsWith('branch:') ? t.slice(7) : t, env).then(shape, () => null);
    if (pr && !same(pr) && !out.some((x) => x.url === pr.url)) out.push(pr);
  }
  return out;
}

// gh commands that make or take over a PR: its number, URL or branch is the chat's.
const GH_PR = /\bgh\s+pr\s+(create|checkout|co|edit|ready|merge|reopen)\b([^\n;&|]*)/g;
// gh api calls that open, update or merge a PR (not reads, not comments).
const GH_API_PR = /\bgh\s+api\b([^\n;&|]*?)\b(?:repos\/)?([\w.-]+)\/([\w.-]+)\/pulls(?:\/(\d+)(\/merge|\/ccr\/(?:ready_for_review|auto_merge))?)?(?=[\s'"?]|$)([^\n;&|]*)/g;
const MCP_PR = /(create|update|merge)_pull_request|create_pr\b/i;

/** The PR URL a "create" result names: html_url in JSON, else a line that is only a PR URL (gh pr create). */
function createdUrls(text) {
  if (typeof text !== 'string') return [];
  try {
    const j = JSON.parse(text);
    const u = j?.html_url || j?.url;
    if (typeof u === 'string' && /\/pull\/\d+/.test(u)) return [u];
  } catch {}
  return text.split('\n').map((l) => l.trim()).filter((l) => /^https?:\/\/\S+\/pull\/\d+\/?$/.test(l));
}

/** Branches a `git push` result says it updated ("abc..def  HEAD -> name", "* [new branch]  a -> name"). */
function pushedBranches(text) {
  if (typeof text !== 'string' || !/^To /m.test(text)) return [];
  return [...text.matchAll(/^\s*[ +*=!-]?\s*(?:\[new branch\]|[0-9a-f]{6,}(?:\.\.\.?)[0-9a-f]{6,}|\S+)\s+\S+\s+->\s+(\S+)/gm)]
    .map((m) => m[1].replace(/^refs\/heads\//, ''))
    .filter((b) => !b.startsWith('refs/') && !b.includes('*'));
}

/** `-R owner/repo` / `--repo owner/repo` in gh args. */
const repoFlag = (args) => args.match(/(?:-R|--repo)[\s=]+(?:[\w.-]+\/)?([\w.-]+\/[\w.-]+)/)?.[1];

/**
 * The PRs a chat owns, newest last, for prTargets: ones it opened, checked out, pushed to, edited
 * or merged, and links the user typed. Not every PR number or link it happened to read or mention
 * (a PR description that names another PR, a search result, Claude explaining an old PR).
 */
export function prRefs(events = []) {
  const out = [];
  const uses = new Map();
  for (const e of events.slice(-3000)) {
    if (e.k === 'user') {
      // Typed by the user: a chat message, a Teams reply, or the user's own message in a project thread.
      if (!e.from || e.from.kind === 'reply' || e.from.name === 'You (project)') out.push(e.text);
    } else if (e.k === 'block' && e.block?.type === 'tool_use') {
      const b = e.block;
      uses.set(b.id, b);
      const cmd = typeof b.input?.command === 'string' ? b.input.command : '';
      for (const m of cmd.matchAll(GH_PR)) {
        const target = m[2].trim().split(/\s+/).find((a, i, all) => a && !a.startsWith('-') && !/^(-R|--repo|-t|--title|-b|--body|-B|--base|-H|--head|-F|--body-file|-l|--label|-a|--assignee|-r|--reviewer|-m|--milestone|-p|--project)$/.test(all[i - 1] || ''));
        if (!target) continue;
        if (/^https?:\/\//.test(target)) out.push(target);
        else if (/^#?\d+$/.test(target)) {
          const repo = repoFlag(m[2]);
          out.push(repo ? `${repo}#${target.replace('#', '')}` : `#${target.replace('#', '')}`);
        } else if (m[1] === 'checkout' || m[1] === 'co') out.push(`branch:${target.replace(/^["']|["']$/g, '')}`);
      }
      for (const m of cmd.matchAll(GH_API_PR)) {
        const write = /-X\s*(POST|PATCH|PUT)|--method[\s=]+(POST|PATCH|PUT)|\s-[fF]\s|--field|--raw-field|--input/i.test(m[1] + m[6]);
        if (write && m[4]) out.push(`${m[2]}/${m[3]}#${m[4]}`);
      }
      if (MCP_PR.test(b.name || '')) {
        const n = b.input?.pull_number ?? b.input?.pullNumber ?? b.input?.number;
        if (n && b.input?.owner && b.input?.repo) out.push(`${b.input.owner}/${b.input.repo}#${n}`);
      }
    } else if (e.k === 'tool_result' && !e.isError) {
      const b = uses.get(e.toolUseId);
      if (!b) continue;
      const cmd = typeof b.input?.command === 'string' ? b.input.command : '';
      if (/\bgh\s+pr\s+create\b/.test(cmd) || /\bgh\s+api\b[^\n]*\/pulls(?=[\s'"?]|$)/.test(cmd) || MCP_PR.test(b.name || '')) out.push(...createdUrls(e.text));
      if (/\bgit\b[^\n]*\bpush\b/.test(cmd)) out.push(...pushedBranches(e.text).map((x) => `branch:${x}`));
    }
  }
  return out;
}

const git = (cwd, args) => new Promise((r) => execFile('git', args, { cwd, windowsHide: true }, (err, out) => r(err ? '' : out.trim())));

async function remoteUrls(cwd) {
  const names = (await git(cwd, ['remote'])).split('\n').filter(Boolean);
  return Promise.all(names.map((n) => git(cwd, ['remote', 'get-url', n])));
}

/** "host/owner/repo" (lower case) of a git remote URL: https, ssh:// or scp-style. */
export function repoKey(url) {
  const m = url.match(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i) || url.match(/^(?:[^@/]+@)?([^/:]+):(?!\/)(.+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2].replace(/^\/+/, '')}`.toLowerCase() : null;
}

const originHost = async (cwd) => (repoKey(await git(cwd, ['remote', 'get-url', 'origin'])) || '').split('/')[0];
const hostFlag = (host) => (host && host !== 'github.com' ? ` --hostname ${host}` : '');

/** GitHub auto-merge (squash), like Desktop's "Merge when ready". */
export async function mergeWhenReady(cwd, number, opts = {}) {
  await gh(cwd, ['pr', 'merge', String(number), '--auto', '--squash'], opts.env);
  return prStatus(cwd, opts);
}

/** Whether `refs` (prRefs) name `pr`: its URL, number or branch. */
export function ownsPr(refs, pr) {
  if (!pr) return false;
  const url = String(pr.url || '').toLowerCase();
  return refs.some((t) => {
    if (typeof t !== 'string') return false;
    if (t === `branch:${pr.head}` || t === `#${pr.number}`) return true;
    const m = t.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
    if (m) return +m[2] === pr.number && url.includes(`/${m[1].toLowerCase()}/pull/`);
    return [...t.matchAll(PR_URL)].some((u) => u[0].toLowerCase() === url);
  });
}
