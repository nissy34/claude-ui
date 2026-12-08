// Auto-fix for a chat's pull request (Desktop's PR ⋮ > Auto-fix): while it is on, a slow sweep
// asks gh about the PR, and new failing CI checks and new comments or reviews from other people
// are sent to the chat as a message, so Claude fixes and pushes. Also auto-archive (Settings >
// Chats): a chat whose PR merged or closed is archived once it is idle.
// State lives in meta.autofix = { url, number, on, seenFail: [check names], seenComments: [ids], since }.
import { gh } from './pr-status.js';
import { prOpts } from './pr-cache.js';
import { chatPrefs } from './chat-prefs.js';

const SWEEP_MS = Number(process.env.CW_AUTOFIX_MS) || 2 * 60_000;
const viewers = new Map(); // host -> the gh user's login there: their own comments never wake the chat

async function me(cwd, env, host) {
  if (viewers.has(host)) return viewers.get(host);
  const h = host && host !== 'github.com' ? ['--hostname', host] : [];
  const login = (await gh(cwd, ['api', ...h, 'user', '--jq', '.login'], env).catch(() => '')).trim() || null;
  if (login) viewers.set(host, login);
  return login;
}

const FAIL = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

/** What changed on the PR since the last look: { state, failing: [names], comments: [{id, author, body, path?, line?}] }. */
async function look(s, a) {
  const { env } = prOpts(s);
  const cwd = s.meta.cwd;
  const j = JSON.parse(await gh(cwd, ['pr', 'view', a.url, '--json', 'number,state,url,statusCheckRollup,comments,reviews'], env));
  const failing = (j.statusCheckRollup || []).filter((c) => FAIL.has(String(c.conclusion || c.state || '').toUpperCase())).map((c) => c.name || c.context || 'check');
  const login = await me(cwd, env, String(a.url).match(/^https?:\/\/([^/]+)/)?.[1] || 'github.com');
  const comments = [];
  const add = (id, author, body, extra = {}) => {
    if (!id || !body?.trim() || (login && author === login)) return;
    comments.push({ id: String(id), author: author || 'someone', body: body.trim().slice(0, 4000), ...extra });
  };
  for (const c of j.comments || []) add(c.id || c.url, c.author?.login, c.body);
  for (const r of j.reviews || []) add(r.id, r.author?.login, r.body, { review: r.state });
  // Line comments on the diff are only in the REST API.
  const m = String(a.url).match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (m) {
    const host = m[1] === 'github.com' ? [] : ['--hostname', m[1]];
    const raw = await gh(cwd, ['api', ...host, '--paginate', `repos/${m[2]}/${m[3]}/pulls/${m[4]}/comments?per_page=100`, '--jq', '.[]'], env).catch(() => '[]');
    try {
      // --jq '.[]' prints one comment per line, across every page.
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        const c = JSON.parse(line);
        add(c.id, c.user?.login, c.body, { path: c.path, line: c.line || c.original_line });
      }
    } catch {}
  }
  return { state: j.state, number: j.number, failing, comments };
}

function message(a, fails, comments) {
  const parts = [`[Auto-fix: activity on pull request #${a.number} (${a.url}). Auto-fix is on for it, so act on it now.]`];
  if (fails.length) parts.push(`New failing CI checks: ${fails.join(', ')}. Look at the failure (gh run view --log-failed, or the check's details), fix the cause, commit and push.`);
  for (const c of comments) parts.push(`${c.review ? `Review (${c.review.toLowerCase()})` : 'Comment'} from @${c.author}${c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ''}` : ''}:\n${c.body}`);
  parts.push('If a fix is clear and fits what the user asked, make it and push, then say what you did. If a comment is ambiguous or asks for something big, ask the user instead of guessing. If nothing needs doing, say so in one line.');
  return parts.join('\n\n');
}

/** One look at one chat's PR. Returns what it did (for tests). */
export async function checkAutofix(s, store) {
  const a = s.meta.autofix;
  if (!a?.on || !a.url || s.meta.kind !== 'chat') return null;
  let r;
  try {
    r = await look(s, a);
  } catch (e) {
    a.error = e.message.split('\n')[0].slice(0, 200);
    store.save();
    return { error: a.error };
  }
  delete a.error;
  if (r.state === 'MERGED' || r.state === 'CLOSED') {
    a.on = false;
    s.record({ k: 'notice', text: `Auto-fix turned off: PR #${r.number} is ${r.state === 'MERGED' ? 'merged' : 'closed'}` });
    store.save();
    s.broadcastState();
    return { stopped: r.state };
  }
  // The first good look (turning on can fail on a gh hiccup) only notes what is already there.
  if (!a.primed) {
    a.primed = true;
    a.seenFail = a.seenFail || [];
    a.seenComments = r.comments.map((c) => c.id);
  }
  const seenFail = new Set(a.seenFail || []);
  const seen = new Set(a.seenComments || []);
  const fails = r.failing.filter((n) => !seenFail.has(n));
  const fresh = r.comments.filter((c) => !seen.has(c.id));
  // A check that passes again may fail again later: remember only the ones failing now.
  a.seenFail = r.failing;
  a.seenComments = [...seen, ...fresh.map((c) => c.id)].slice(-20000);
  store.save();
  if (!fails.length && !fresh.length) return { quiet: true };
  s.deliver({ text: message(a, fails, fresh), from: { role: 'github', name: `PR #${a.number} auto-fix`, id: 'github', kind: 'message' } });
  return { delivered: { fails, comments: fresh.length } };
}

/** Turn auto-fix on or off for a PR of this chat. On: today's failures and comments count as seen. */
export async function setAutofix(s, store, { url, number, on }) {
  if (!on) {
    if (s.meta.autofix) s.meta.autofix.on = false;
    store.save();
    s.broadcastState();
    return { on: false };
  }
  if (!/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+$/.test(String(url || ''))) throw new Error('Pick a pull request first');
  const a = { url, number: Number(number) || Number(String(url).split('/').pop()), on: true, since: Date.now() };
  s.meta.autofix = a;
  try {
    const r = await look(s, a);
    a.seenFail = [];
    a.seenComments = r.comments.map((c) => c.id);
    a.primed = true;
  } catch (e) {
    a.error = e.message.split('\n')[0].slice(0, 200);
  }
  store.save();
  s.record({ k: 'notice', text: `Auto-fix on for PR #${a.number}: Claude will fix failing checks and answer review comments from others` });
  s.broadcastState();
  // A check already failing is worth a fix now.
  return { on: true, ...(await checkAutofix(s, store)) };
}

/** Auto-archive: a chat whose PR merged or closed, idle, not pinned. Called after the PR cache updates. */
export function maybeAutoArchive(s, store) {
  const st = s.meta.pr?.state;
  if (!chatPrefs().autoArchive || s.meta.kind !== 'chat' || s.meta.cproject || s.meta.archived || s.meta.pinned || (st !== 'MERGED' && st !== 'CLOSED')) return false;
  if (s.state !== 'idle' || s.inbox?.length) return false;
  if (s.meta.prArchivedFor === s.meta.pr.url) return false; // unarchived by hand after this PR: leave it
  s.meta.archived = true;
  s.meta.prArchivedFor = s.meta.pr.url;
  store.save();
  store.changed?.();
  return true;
}

export function startAutofixSweep(store) {
  const sweep = async () => {
    for (const s of store.sessions.values()) {
      if (s.meta.autofix?.on) await checkAutofix(s, store).catch(() => {});
    }
  };
  setInterval(sweep, SWEEP_MS).unref?.();
}
