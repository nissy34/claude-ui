import './server-log-install.js';
import { mountToolImages } from './tool-images.js';
import { startCleanup } from './cleanup.js';
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { listEnvironments, createEnvironment, updateEnvironment, deleteEnvironment, getEnvironment, sessionExtras, listFavorites, setFavorite } from './environments.js';
import { prepareWorkspace, worktreesOf, cleanupWorktrees } from './workspace.js';
import { checkClone, cloneRepo } from './clone.js';
import { config, rootCaseWarning } from './config.js';
import {
  isAuthed,
  checkPassword,
  setAuthCookie,
  clearAuthCookie,
  loginAllowed,
  loginFailed,
  loginSucceeded,
} from './auth.js';
import { store, claudeProjectDir } from './sessions.js';
import { connectRunner, runner, isRunnerProc } from './proc.js';
import { mountHealth, mountServerRoutes } from './server-admin.js';
import { mountUpdateRoutes } from './self-update.js';
import { getChanges, searchFiles, readFileSafe, createWorktree, listBranches } from './git.js';
import * as browser from './browser.js';
import { browserAvailable } from './browser.js';
import { libraryHandler, listArtifacts, markArtifactsSeen, publishArtifact, rawHandler, rawUrl, writtenPaths } from './artifacts.js';
import * as admin from './claude-admin.js';
import { McpAdmin, onSignedIn, stopAllAdmins } from './mcp-admin.js';
import { tokenKeeper } from './token-keeper.js';
import { vault, originOf } from './vault.js';
import { identifyLocalPage, isLocalPage } from './local-signin.js';
import { adopt, localOrigin, tidyLocal, unusedIds, withMcp } from './local-logins.js';
import { gatewayStatus, setGateway, gatewayModels, fixSettingsConflicts, importFromSettings, onGatewayChange, endFailover, startFailoverTimer, tokenStatus, setToken } from './gateway.js';
import { getModels } from './models.js';
import { folderCommands, forgetFolderCommands } from './chat.js';
import { applyGitIdentity, gitIdentityStatus, setGitIdentity, onCoauthorChange } from './git-identity.js';
import { sideChat } from './side-chat.js';
import { openDiagnosis, diagnoseTool } from './diagnose.js';
import { prStatus, mergeWhenReady } from './pr-status.js';
import { rememberPr, startPrSweep, prOpts } from './pr-cache.js';
import { setAutofix, startAutofixSweep } from './pr-autofix.js';
import { chatPrefs, setChatPrefs } from './chat-prefs.js';
import { mountChatFiles } from './chat-files.js';
import * as schedules from './schedules.js';
import * as notes from './notes.js';
import { controlSession } from './session-control.js';
import { transcriptTitle } from './chat-title.js';
import { createAttention, getBridgeToken } from './attention.js';
import { createDesktopMcp, getToken as getMcpToken, rotateToken as rotateMcpToken } from './desktop-mcp.js';
import { ProjectEngine } from './cprojects.js';
import { mountProjectRoutes } from './cproject-routes.js';
import { runSetup, setupSummary, sandboxSupport } from './project-env.js';
import { authStatus, mcpList, pluginList, cliVersion, permissionRules, removePermissionRule } from './claude-admin.js';

if (!config.password && !config.passwordHash) {
  console.error('Refusing to start: set CW_PASSWORD or CW_PASSWORD_HASH (see README).');
  process.exit(1);
}

// Point git at our gitconfig before anything spawns, so commits always have a name and email.
try {
  applyGitIdentity();
} catch (e) {
  console.warn('git identity:', e.message);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '..', 'dist');

const app = express();
if (config.trustProxy) app.set('trust proxy', 'loopback, linklocal, uniquelocal');
app.disable('x-powered-by');
// Library uploads (base64 in JSON), a new chat's first pictures and the edit hook (a Write's whole file) may be bigger than everything else.
const jsonSmall = express.json({ limit: '1mb' });
const jsonBig = express.json({ limit: '40mb' });
// The project hook (after every tool call of a thread) needs no body, which can be a large tool result.
app.use((req, res, next) => (req.path === '/internal/cproject/hook' || req.path === '/internal/chat/hook' ? next() : (req.method === 'POST' && (/^\/api\/cprojects\/[^/]+\/library$/.test(req.path) || req.path === '/internal/cproject/edit' || req.path === '/api/sessions')) || (req.method === 'PUT' && req.path === '/api/file') ? jsonBig(req, res, next) : jsonSmall(req, res, next)));
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// ---------- auth ----------
app.post('/api/login', (req, res) => {
  const ip = req.ip;
  if (!loginAllowed(ip)) return res.status(429).json({ error: 'Too many attempts, try again later.' });
  if (!checkPassword(req.body?.password)) {
    loginFailed(ip);
    return res.status(401).json({ error: 'Wrong password' });
  }
  loginSucceeded(ip);
  setAuthCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

// ---------- internal API for the sessions MCP server (child sessions) ----------
function isLoopback(req) {
  const a = req.socket.remoteAddress || '';
  // Loopback, or this machine calling its own listen address (e.g. a Tailscale IP).
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1' || a === req.socket.localAddress;
}
app.use('/internal', (req, res, next) => {
  const t = req.headers['x-cw-token'];
  if (!isLoopback(req) || typeof t !== 'string' || t.length !== config.internalToken.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(config.internalToken))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
});

// Find a session the way a model names one: the full id, a unique id prefix (chats often quote
// the first 8 characters), or a unique chat name. Throws a helpful error when it is ambiguous.
function findSession(ref) {
  const id = String(ref ?? '').trim();
  if (!id) return null;
  const exact = store.get(id);
  if (exact) return exact;
  const all = [...store.sessions.values()];
  const lower = id.toLowerCase();
  let hits = lower.length >= 4 ? all.filter((s) => s.id.toLowerCase().startsWith(lower)) : [];
  if (!hits.length) hits = all.filter((s) => String(s.meta.name || '').trim().toLowerCase() === lower);
  if (hits.length > 1) throw new Error(`"${id}" matches ${hits.length} sessions: ${hits.slice(0, 5).map((s) => `${s.id} "${s.meta.name}"`).join(', ')}. Use the full session id.`);
  return hits[0] || null;
}

// A background task (shell, subagent, monitor, workflow) of any chat, by its task id. Models often
// pass these to the sessions tools because they look like session ids.
function findTask(ref) {
  const id = String(ref ?? '').trim();
  if (!id) return null;
  for (const s of store.sessions.values()) {
    const t = typeof s.taskMap === 'function' ? s.taskMap().get(id) : null;
    if (t) return { owner: s, task: s.tasksSummary().find((x) => x.id === id) || { id, kind: t.kind, status: t.status, description: t.description } };
  }
  return null;
}

// The error for an id that is not a chat, written so the model can act on it without another call:
// what the id looks like it is, and the chats it most likely meant.
function missingSessionError(ref, callerId, { extra = '' } = {}) {
  const id = String(ref ?? '').trim();
  const hit = findTask(id);
  if (hit) {
    const mine = hit.owner.id === callerId;
    const what = hit.task.kind === 'agent' ? 'background subagent' : `background ${hit.task.kind || 'task'}`;
    const how = mine
      ? hit.task.kind === 'agent'
        ? 'Its result arrives in this chat by itself when it finishes, so there is no need to poll it.'
        : 'Read its output with your own background task tools, not the sessions tools.'
      : `To ask about it, message the chat that owns it: send_to_session with id "${hit.owner.id}".`;
    return new Error(`"${id}" is not a chat: it is a ${what} of ${mine ? 'this chat' : `chat "${hit.owner.meta.name}" (session id ${hit.owner.id})`}${hit.task.description ? ` ("${hit.task.description}")` : ''}, status ${hit.task.status}. ${how}`);
  }
  // Claude Code agent ids are "a" + 16 hex characters; this one may have finished and been dropped.
  const agentLike = /^a[0-9a-f]{16}$/i.test(id);
  const chats = [...store.sessions.values()]
    .filter((s) => s.meta.kind === 'chat' && s.id !== callerId)
    .sort((a, b) => (b.meta.lastActivity || 0) - (a.meta.lastActivity || 0))
    .slice(0, 8)
    .map((s) => `- ${s.id} "${s.meta.name}" (${s.state || 'idle'})`);
  return new Error(
    `No chat session with id "${id}" on this server.${agentLike ? ' It looks like a background subagent id from your own Agent tool, not a chat: its result comes back to you by itself when it finishes.' : ''}${extra}` +
      (chats.length ? ` Chats on this server, most recently active first:\n${chats.join('\n')}` : ' There are no other chats on this server.') +
      '\nA chat on another machine cannot be reached.'
  );
}

function sessionSummary(s) {
  const j = s.toJSON();
  return { id: j.id, name: j.name, cwd: j.cwd, kind: j.kind, state: j.state || j.status, parentId: j.parentId || null, worktree: j.worktree || null, model: j.model || 'default', effort: j.effort || 'default', permissionMode: j.permissionMode || 'default' };
}

app.post(
  '/internal/sessions',
  wrap(async (req, res) => {
    const { parentId, prompt, name, cwd, worktree, permissionMode, model, effort } = req.body || {};
    if (!prompt || typeof prompt !== 'string') throw new Error('prompt is required');
    const parent = store.get(parentId);
    let dir = cwd ? resolveDir(cwd) : parent?.meta.project || parent?.meta.cwd;
    if (!dir) throw new Error('cwd is required');
    let wt = null;
    if (worktree) {
      wt = await createWorktree(dir, name || prompt.slice(0, 30));
    }
    const s = store.create({
      cwd: wt ? wt.path : dir,
      kind: 'chat',
      name: name ? String(name).slice(0, 80) : undefined,
      permissionMode: permissionMode || (parent ? parent.meta.permissionMode || 'default' : undefined),
      model: model && model !== 'default' ? model : model === 'default' ? undefined : parent?.meta.model,
      effort: effort || parent?.meta.effort,
    });
    s.meta.parentId = parent ? parent.id : null;
    s.meta.project = dir;
    if (wt) s.meta.worktree = wt;
    if (name) s.meta.customName = true;
    s.send({ text: prompt });
    store.save();
    res.json({ session: sessionSummary(s), note: 'Started. It runs on its own and sends you updates, questions and its result as messages; no need to poll.' });
  })
);

// One messaging tool for every direction. The sender is the calling session (x-cw-session), so
// the other side sees who wrote and can reply the same way. "parent" names the caller's parent.
app.post(
  '/internal/sessions/:id/send',
  wrap(async (req, res) => {
    const sender = store.get(req.headers['x-cw-session']);
    let id = String(req.params.id).trim();
    const parentId = sender?.meta.parentId;
    if (/^parent$/i.test(id) || (parentId && id === store.get(parentId)?.meta.name)) {
      id = parentId;
      if (!id) throw new Error('This session has no parent chat. Ask the user in your reply instead.');
    }
    const s = findSession(id);
    if (!s || s.meta.kind !== 'chat') {
      throw missingSessionError(id, sender?.id, { extra: parentId ? ' To reach the chat that started this one, use id "parent".' : '' });
    }
    if (s === sender) throw new Error('That is this session. To reach the chat that started this one, use id "parent".');
    const text = String(req.body?.message || '');
    if (!text.trim()) throw new Error('message is required');
    const wait = !!req.body?.wait_for_reply;
    if (await s.runLocalCommand(text)) return res.json({ ok: true, ranCommand: true, session: sessionSummary(s) });
    if (!sender) {
      s.submit({ text });
      return res.json({ ok: true, session: sessionSummary(s) });
    }
    // How the recipient sees the sender.
    const role = sender.meta.parentId === s.id ? 'child' : s.meta.parentId === sender.id ? 'parent' : 'other';
    const from = { id: sender.id, name: sender.meta.name, role };

    // The recipient is blocked waiting for this sender: this message is its answer, and its
    // tool call returns it right away (no new turn, no queue).
    const replied = s.takeReply(sender.id, text, wait);
    if (replied) {
      s.record({ k: 'user', text, images: 0, from: { ...from, kind: 'reply' } });
      // Answered before the question reached this chat's turn (e.g. it saw it via read_session): drop it from the queue.
      if (sender.inbox.some((b) => b.from?.id === s.id && b.from?.kind === 'question')) {
        sender.meta.inbox = sender.inbox.filter((b) => !(b.from?.id === s.id && b.from?.kind === 'question'));
        sender.store.save();
        sender.broadcastState();
      }
      if (!wait) return res.json({ ok: true, note: `Delivered to "${s.meta.name}" as the reply it was waiting for; it carries on now.`, session: sessionSummary(s) });
    }

    const r = replied ? { queued: 0 } : s.deliver({ text, from: { ...from, kind: wait ? 'question' : undefined }, steer: !!req.body?.steer });
    const where = r.interrupted
      ? `Sent now: "${s.meta.name}" stopped its current turn and got your message.`
      : r.held
      ? `Held for "${s.meta.name}" (it can't take messages right now); delivered when it can.`
      : r.queued
        ? `Queued for "${s.meta.name}": it is busy, ${r.queued} message(s) waiting, delivered in order when its current turn ends.`
        : `Delivered to "${s.meta.name}".`;
    if (!wait) return res.json({ ok: true, queued: r.queued, note: `${where} Keep working.`, session: sessionSummary(s) });

    const minutes = Math.min(Math.max(Number(req.body?.timeout_minutes) || 60, 1), 24 * 60);
    let done = false;
    res.on('close', () => {
      if (!done) sender.cancelWait('the tool call was cancelled');
    });
    const out = await sender.waitForReply(s.id, minutes * 60_000);
    done = true;
    if (res.destroyed) return;
    if (out.answered) return res.json({ answered: true, from: s.meta.name, session_id: s.id, reply: out.reply, ...(out.expectsReply ? { note: 'They are now blocked waiting for your reply: answer with send_to_session.' } : {}) });
    res.json({
      answered: false,
      note:
        out.reason === 'timeout'
          ? `No reply from "${s.meta.name}" after ${minutes} minutes. Carry on with your best judgment or ask again; a reply that comes later arrives as a new message.`
          : `Stopped waiting (${out.reason}). A reply that comes later arrives as a new message.`,
    });
  })
);

app.post(
  '/internal/sessions/:id/options',
  wrap(async (req, res) => {
    const s = findSession(req.params.id);
    if (!s || s.meta.kind !== 'chat') throw missingSessionError(req.params.id, req.headers['x-cw-session']);
    const { model, effort, permissionMode } = req.body || {};
    if (model == null && effort == null && permissionMode == null) throw new Error('Give model, effort or permission_mode');
    const done = await s.setOptions({ model, effort, permissionMode });
    s.record({ k: 'notice', text: `Set ${done.join(', ')} (by the parent chat)` });
    res.json({ ok: true, changed: done, session: sessionSummary(s) });
  })
);

app.post(
  '/internal/sessions/:id/control/:action',
  wrap(async (req, res) => {
    const s = findSession(req.params.id);
    if (!s) throw missingSessionError(req.params.id, req.headers['x-cw-session']);
    const caller = store.get(req.headers['x-cw-session']);
    if (s === caller && req.params.action === 'stop') throw new Error('That is this session.');
    res.json({ ...(await controlSession(store, s, req.params.action, req.body || {}, caller ? `chat "${caller.meta.name}"` : 'another chat')), session: sessionSummary(s) });
  })
);

app.get(
  '/internal/sessions/:id',
  wrap(async (req, res) => {
    const s = findSession(req.params.id);
    if (!s || s.meta.kind !== 'chat') {
      // A background task id (a subagent or shell of some chat): answer with its status instead of failing.
      const hit = !s && findTask(req.params.id);
      if (hit) {
        const mine = hit.owner.id === req.headers['x-cw-session'];
        const out = hit.task.canOutput ? await hit.owner.taskOutput(hit.task.id).catch(() => null) : null;
        return res.json({
          note: `This id is not a chat: it is a background ${hit.task.kind || 'task'} of ${mine ? 'this chat' : `chat "${hit.owner.meta.name}" (session id ${hit.owner.id})`}.${mine && hit.task.kind === 'agent' ? ' Its result arrives in this chat by itself when it finishes, so there is no need to poll it.' : ''}`,
          task: hit.task,
          ...(out?.output ? { outputTail: out.output.slice(-4000) } : {}),
        });
      }
      throw missingSessionError(req.params.id, req.headers['x-cw-session']);
    }
    if (req.query.wait === '1') {
      const until = Date.now() + Math.min(Number(req.query.timeout) || 300, 1800) * 1000;
      // Stop early when the session is blocked on a question to the caller: nobody else will answer it.
      const caller = req.headers['x-cw-session'];
      while (s.state !== 'idle' && Date.now() < until && store.get(s.id) && !(s.waiting && s.waiting.to === caller)) await new Promise((r) => setTimeout(r, 1000));
    }
    const w = s.waitingSummary();
    res.json({
      session: sessionSummary(s),
      waitingForPermission: s.pending.size > 0,
      waitingForReplyFrom: w ? { session_id: w.id, name: w.name, ...(w.id === req.headers['x-cw-session'] ? { note: 'It is blocked on a question to you (in your messages). Answer with send_to_session.' } : {}) } : null,
      queuedMessages: s.inbox.length,
      lastReply: s.lastReply(),
    });
  })
);

// Sign-in pages: the URL opener (opener.js) and Sign in buttons open them in the sign-in browser on
// this machine, so their redirect to http://127.0.0.1:<port> reaches the waiting process. When the
// saved browser sign-in finishes it by itself, nothing pops up; otherwise every open UI pops up the
// sign-in window and notifies.
const SIGNIN_QUIET_MS = 3000;
const signinRepeats = new Map(); // `${sid} ${host}` -> recent sign-in times
function openSigninPage(url, { sid, server } = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('Only http(s) pages can be opened');
  if (!browserAvailable()) throw new Error('The built-in browser is not available on this server');
  const from = sid ? store.get(sid) : null;
  let host = '';
  try {
    host = new URL(url).host;
  } catch {}
  const notice = (text) => from?.meta.kind === 'chat' && from.record({ k: 'notice', text });
  // One line per sign-in page in the server log (docker logs), to tell a re-sign-in loop apart.
  const log = (what) => console.log(`[sign-in] ${new Date().toISOString()} ${what} ${host}${(() => { try { return new URL(url).pathname; } catch { return ''; } })()}${from ? ` from "${from.meta.name}"` : ''}`);
  browser
    .openSignin(url)
    .then(async (id) => {
      let finished = await browser.signinSettled(id, SIGNIN_QUIET_MS);
      // A saved password is being filled in: give the site time to finish before popping up.
      for (let i = 0; !finished && i < 3 && browser.signinList().find((p) => p.id === id)?.fill?.state === 'filled'; i++) finished = await browser.signinSettled(id, 5000);
      log(finished ? 'finished by itself' : 'waiting for you');
      if (finished) {
        // A server that signs in again on every call isn't keeping its login: say so once in a while.
        const key = `${sid || ''} ${host}`;
        const now = Date.now();
        const times = (signinRepeats.get(key) || []).filter((t) => now - t < 5 * 60_000).concat(now);
        signinRepeats.set(key, times);
        if (times.length === 3 || times.length % 10 === 0)
          return notice(`${host} has signed in ${times.length} times in a few minutes. The MCP server that opens it isn't keeping its login, so each call signs in again.`);
        return times.length < 3 && notice(`Signed in to ${host} with the saved browser sign-in`);
      }
      notice(`Sign-in page opened in the sign-in window: ${host}`);
      emitUi({ t: 'signin-page', id, url, host, server: server || null, from: from ? { id: from.id, name: from.meta.name } : null });
    })
    .catch((e) => emitUi({ t: 'error', error: `Could not open the sign-in page: ${e.message}` }));
}
browser.onSigninChange((pages) => emitUi({ t: 'signin-pages', pages }));

app.post('/internal/open-url', (req, res) => {
  try {
    openSigninPage(req.body?.url, { sid: req.body?.sid });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Built-in browser, driven by Claude through mcp-browser.js.
app.get(
  '/internal/browser/:sid/screenshot',
  wrap(async (req, res) => {
    if (!store.get(req.params.sid)) throw new Error('No such session'); // never a sign-in tab
    const buf = await browser.screenshot(req.params.sid, { type: 'jpeg', quality: 75, fullPage: req.query.full === '1' });
    res.type('image/jpeg').send(buf);
  })
);
app.post(
  '/internal/browser/:sid/:op',
  wrap(async (req, res) => {
    if (!store.get(req.params.sid)) throw new Error('No such session');
    res.json(await browser.run(req.params.sid, req.params.op, req.body || {}));
  })
);

// Scheduled tasks, created by Claude through mcp-schedule.js.
app.get('/internal/schedules', (req, res) => res.json({ tasks: schedules.listTasks().map(scheduleSummary) }));
app.post(
  '/internal/schedules',
  wrap(async (req, res) => {
    const b = req.body || {};
    const from = store.get(b.sessionId);
    const cwd = resolveDir(b.cwd || from?.meta.project || from?.meta.cwd);
    const t = schedules.createTask({ ...b, cwd, permissionMode: b.permissionMode || from?.meta.permissionMode || 'default' });
    res.json({ task: scheduleSummary(t), note: 'Created. It shows on the Scheduled page, where the user can edit, pause or delete it.' });
  })
);
app.post(
  '/internal/schedules/:id/:action',
  wrap(async (req, res) => {
    const { id, action } = req.params;
    if (action === 'delete') schedules.deleteTask(id);
    else if (action === 'run') return res.json(await schedules.runTask(id));
    else if (action === 'update') return res.json({ task: scheduleSummary(schedules.updateTask(id, req.body || {})) });
    else throw new Error('Unknown action');
    res.json({ ok: true });
  })
);
function scheduleSummary(t) {
  return { id: t.id, name: t.name, preset: t.preset, cron: t.cronExpr, enabled: t.enabled, cwd: t.cwd, nextRun: t.nextRun ? new Date(t.nextRun).toString() : null, lastRun: t.lastRun ? new Date(t.lastRun).toString() : null };
}

// Shared notes, used by chats through mcp-notes.js (and by Claude Desktop through /mcp).
app.post(
  '/internal/notes/:op',
  wrap(async (req, res) => {
    const b = req.body || {};
    const from = store.get(req.headers['x-cw-session']);
    // Project notes default to the calling chat's project.
    const projectDir = b.project ? resolveDir(String(b.project)) : from?.meta.project || from?.meta.cwd;
    res.json(notes.notesOp(req.params.op, b, { projectDir, source: from ? `chat "${from.meta.name}"` : 'chat' }));
  })
);

// publish_artifact from the built-in ui MCP: show a report in the chat's side panel and the
// Artifacts gallery.
// The Assistant chat's tools (server/mcp-assistant.js).
app.post(
  '/internal/assistant/:tool',
  wrap(async (req, res) => res.json(await attention.assistantTool(store.get(req.headers['x-cw-session']), req.params.tool, req.body || {})))
);

// "Ask about this chat" helpers' read-only tools (server/mcp-diagnose.js).
app.post(
  '/internal/diagnose/:tool',
  wrap(async (req, res) => res.json(diagnoseTool(store, engine, store.get(req.headers['x-cw-session']), req.params.tool, req.body || {})))
);

// notify_user from the built-in ui MCP: a short non-blocking update for the user's phone (Teams bridge).
app.post('/internal/notify', (req, res) => {
  const s = store.get(req.headers['x-cw-session']);
  if (!s) return res.status(404).json({ error: 'No such session' });
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text is required' });
  attention.notify(s, text);
  s.record({ k: 'notice', text: `Notified you: ${text.slice(0, 300)}` });
  res.json({ ok: true, note: config.bridgeApi ? 'Sent to the user. It reaches their phone if the Teams bridge is running.' : 'Recorded in this chat; no bridge is enabled on this server.' });
});

// follow_in_teams from the built-in ui MCP: the chat asked (in plain words) to keep you posted in Teams.
app.post(
  '/internal/teams-follow',
  wrap(async (req, res) => {
    const s = store.get(req.headers['x-cw-session']);
    if (!s) throw new Error('No such session');
    const r = attention.follow(s, req.body?.on !== false, 'the chat');
    s.record({ k: 'notice', text: r.text });
    res.json({ ok: true, following: r.following, connected: r.connected, note: r.following ? `Done: ${r.text} Tell the user in one line.` : `Done: ${r.text}` });
  })
);

app.post(
  '/internal/artifacts/publish',
  wrap(async (req, res) => {
    const s = store.get(req.headers['x-cw-session']);
    if (!s) throw new Error('No such session');
    const out = publishArtifact(s, req.body || {});
    store.save();
    // Only a browser can open the panel, and only one showing this chat (or, for a project, the
    // project page) does. So say what really happens rather than claiming it is open.
    const p = engine.projectOf(s);
    const where = p ? p.artifactPublished(s, out) : null;
    const note =
      where === 'chat'
        ? "Published and listed in the project's Context > Artifacts. A card for it appears in the project chat; the user opens it from there. Don't say it is already open; say it is published and they can open it from the card."
        : where === 'thread'
          ? "Published and listed in the project's Context > Artifacts. A card for it appears in this thread on the project page; it opens in the side panel if the user is looking at this thread now, otherwise when they next open it or click the card. Don't say it is already open; say it is published and they can open it from the card."
          : s.clients?.size
            ? "Published and listed under Artifacts. This chat is open in a browser, so it should open in the side panel there. Say it is published; don't paste a link."
            : "Published and listed under Artifacts. The user doesn't have this chat open right now: it opens in the side panel when they next open the chat. Don't say it is already open; say it is published and will open when they open this chat (or from the Artifacts page).";
    res.json({ published: true, path: out.path, title: out.title, note });
  })
);

// ---------- Projects (coordinator + threads) ----------
const engine = new ProjectEngine(store);
// The session runner: pick up the chats and terminals it kept running while the server was down.
// After the engine exists (replayed output reaches projects) and before anything starts processes.
store.ready = config.runnerSocket
  ? connectRunner(config.runnerSocket, { onReconnect: (c) => store.reattach(c) }).then((c) => c && store.reattach(c))
  : Promise.resolve();

app.get('/internal/sessions', (req, res) => {
  const all = [...store.sessions.values()];
  if (req.query.parentId) {
    const kids = all.filter((s) => s.meta.parentId === req.query.parentId);
    // The caller chooses the scope with all=true. An empty list alone reads as "there are no other
    // chats", so say how to see them.
    return res.json({ sessions: kids.map(sessionSummary), note: kids.length ? 'Only this session\'s children. Call with all=true for every chat.' : `This session has no child sessions. ${all.length - 1} other chat(s) exist on this server: call list_sessions with all=true to see them.` });
  }
  res.json({ sessions: all.map(sessionSummary) });
});

// ---------- scheduled tasks ----------
app.get('/api/schedules', (req, res) => res.json({ tasks: schedules.listTasks(), now: Date.now(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone }));
app.post(
  '/api/schedules',
  wrap(async (req, res) => res.json({ task: schedules.createTask({ ...req.body, cwd: resolveDir(req.body?.cwd) }) }))
);
app.patch(
  '/api/schedules/:id',
  wrap(async (req, res) => res.json({ task: schedules.updateTask(req.params.id, req.body?.cwd ? { ...req.body, cwd: resolveDir(req.body.cwd) } : req.body || {}) }))
);
app.delete(
  '/api/schedules/:id',
  wrap(async (req, res) => {
    schedules.deleteTask(req.params.id);
    res.json({ ok: true });
  })
);
app.post(
  '/api/schedules/:id/run',
  wrap(async (req, res) => res.json({ run: await schedules.runTask(req.params.id) }))
);

app.get('/api/me', (req, res) => res.json({ authed: isAuthed(req) }));
mountHealth(app);

// Handoff MCP for Claude Desktop (bearer token, not the login cookie).
const desktopMcp = createDesktopMcp({ store, resolveDir, createWorktree, getChanges, listProjects, engine });
if (config.desktopMcp) desktopMcp.mount(app);

// Attention feed for companion services such as the Teams bridge (bearer token, not the login cookie).
const attention = createAttention({
  store,
  engine,
  resolveDir,
  listProjects,
  desktopRun: desktopMcp.run,
  // Sign-in codes and expiry from the Teams bridge pop up in every open UI.
  onStatus: (b) => {
    if (b.state === 'signin') emitUi({ t: 'error', error: `Teams bridge: sign in to Microsoft. Open ${b.url || 'https://microsoft.com/devicelogin'} and enter the code ${b.code}.` });
    else if (b.state === 'signin-browser') emitUi({ t: 'error', error: 'Teams bridge: sign in to Microsoft in Settings > Teams.' });
    else if (b.state === 'expired') emitUi({ t: 'error', error: `Teams bridge: ${b.message} It will ask for a new sign-in code.` });
  },
});
app.get('/api/bridge-status', (req, res) => (isAuthed(req) ? res.json({ status: attention.status(), enabled: !!config.bridgeApi, token: config.bridgeApi ? getBridgeToken() : null }) : res.status(401).json({ error: 'Not logged in' })));
// Browser sign-in for the Teams bridge (Settings > Teams): the address the browser ended on, for the bridge.
app.post('/api/bridge-signin', (req, res) => {
  if (!isAuthed(req)) return res.status(401).json({ error: 'Not logged in' });
  if (!originOk(req)) return res.status(403).json({ error: 'Bad origin' });
  const url = String(req.body?.url || '').trim();
  if (!/^https?:\/\/\S*[?&](code|error)=/.test(url)) return res.status(400).json({ error: 'Paste the whole address the browser ended on, with ?code= in it (http://localhost/?code=…)' });
  attention.signinReply(url);
  res.json({ ok: true });
});
if (config.bridgeApi) attention.mount(app);
// The Assistant chat is always there (pinned in the sidebar), not only after the first Teams message.
if (config.assistant) attention.assistant();

// Artifact files, authorised by a per-session signature in the path (no cookie: sandboxed
// HTML artifacts load their own CSS/JS from here with an opaque origin).
// Live project data for Custom view pages (sandboxed, opaque origin): signed per project, read-only.
app.get('/view-data/:pid/:file', (req, res) => {
  const sig = String(req.params.file).replace(/\.json$/, '');
  const p = engine.projects.get(req.params.pid);
  if (!p || !p.viewDataOk(sig)) return res.status(404).json({ error: 'not found' });
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.json(p.viewData());
});
app.get('/raw/:sid/:sig/*', (req, res, next) => {
  try {
    rawHandler(store)(req, res);
  } catch (e) {
    next(e);
  }
});

app.get('/lib/:pid/:sig/*', (req, res, next) => {
  try {
    libraryHandler((id) => engine.projects.get(id))(req, res);
  } catch (e) {
    next(e);
  }
});

app.use('/api', (req, res, next) => {
  if (!isAuthed(req)) return res.status(401).json({ error: 'Not logged in' });
  next();
});

// Pictures from tool results (MCP screenshots and the like), shown inline in chats.
mountToolImages(app);

// Server status and draining (Settings > Server, server/ctl.js), and self-update.
mountServerRoutes(app, { store });
mountUpdateRoutes(app, { store });

// Projects API (behind the login check above; the internal tool route checks its own token).
mountProjectRoutes(app, { engine, store, resolveDir: (d) => resolveDir(d), wrap });

// PostToolUse hook of a regular chat: hands Claude the user's messages typed while it works (steering).
// The body (the tool's input and result) can be large and only agent_id matters, so read a little of it.
app.post('/internal/chat/hook', (req, res) => {
  const parts = [];
  let size = 0;
  req.on('data', (d) => {
    size += d.length;
    if (size <= 32 * 1024 * 1024) parts.push(d);
  });
  req.on('end', () => {
    let out = {};
    try {
      const s = store.get(req.headers['x-cw-session']);
      // Inside a subagent the context would go to the subagent: wait for the main conversation.
      // A body too big to read counts as a subagent's (the message waits, it is never lost).
      let inSubagent = true;
      if (size <= 32 * 1024 * 1024) {
        try {
          inSubagent = !!JSON.parse(Buffer.concat(parts).toString('utf8'))?.agent_id;
        } catch {}
      }
      out = s && typeof s.takeSteer === 'function' && !inSubagent ? s.takeSteer() : {};
    } catch (e) {
      console.warn('chat hook:', e.message);
    }
    res.json(out);
  });
});

// ---------- helpers ----------
function resolveDir(input) {
  if (typeof input !== 'string' || !input) throw new Error('cwd is required');
  const abs = path.resolve(config.projectsRoot, input.replace(/^~(?=$|[\\/])/, os.homedir()));
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new Error(`Directory does not exist: ${abs}`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`Not a directory: ${real}`);
  if (!config.allowAnyDir && !isScratch(real)) {
    const root = fs.realpathSync(config.projectsRoot);
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error(`Directory must be inside ${root} (set CW_ALLOW_ANY_DIR=1 to lift this)`);
    }
  }
  return real;
}

function isScratch(dir) {
  let root;
  try {
    root = fs.realpathSync(config.scratchDir);
  } catch {
    return false;
  }
  return dir === root || dir.startsWith(root + path.sep);
}

function parseCallbackUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    throw new Error('Paste the whole address from the browser bar, starting with http://localhost');
  }
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) throw new Error('That address is not a localhost callback (it should start with http://localhost or http://127.0.0.1)');
  if (!url.searchParams.get('code') && !url.searchParams.get('error')) throw new Error('That address has no ?code=… in it. Copy it after you approve access, from the page that failed to load.');
  return url;
}
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// GET the callback on this machine, as the browser would have. Only loopback, only http.
function replayLoopback(url) {
  const hosts = url.hostname === '127.0.0.1' ? ['127.0.0.1'] : url.hostname === '[::1]' ? ['::1'] : ['127.0.0.1', '::1'];
  const port = Number(url.port || 80);
  let firstErr;
  const tryHost = (i) =>
    new Promise((resolve, reject) => {
      const rq = http.get({ host: hosts[i], port, path: url.pathname + url.search, headers: { host: url.host }, timeout: 15_000 }, (r) => {
        let body = '';
        r.setEncoding('utf8');
        r.on('data', (d) => body.length < 4000 && (body += d));
        r.on('end', () => resolve({ status: r.statusCode, body: body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) }));
      });
      rq.on('timeout', () => rq.destroy(new Error('timed out')));
      rq.on('error', (e) => {
        firstErr ||= e;
        if (i + 1 < hosts.length && e.message !== 'timed out') tryHost(i + 1).then(resolve, reject);
        else reject(firstErr);
      });
    });
  return tryHost(0).catch((e) => {
    throw new Error(e.code === 'ECONNREFUSED' ? `Nothing is waiting on port ${port} any more. The sign-in may have timed out or the app that started it stopped. Start the sign-in again.` : `Could not deliver it: ${e.message}`);
  });
}

function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      // Kept in the server log too, where "Ask about this chat" can find it (server/server-log.js).
      console.warn(`[api] ${req.method} ${req.originalUrl.split('?')[0]} failed: ${e.message}`);
      res.status(400).json({ error: e.message });
    }
  };
}

// ---------- info ----------
app.get('/api/config', (req, res) => {
  res.json({ projectsRoot: config.projectsRoot, scratchDir: config.scratchDir, allowAnyDir: config.allowAnyDir, hostname: process.env.HOSTNAME || '', browser: browserAvailable() });
});

// ---------- Claude Desktop handoff MCP + shared notes ----------
app.get('/api/desktop-mcp', (req, res) => {
  if (!config.desktopMcp) return res.json({ enabled: false });
  res.json({ enabled: true, token: getMcpToken(), fromEnv: !!process.env.CW_MCP_TOKEN, host: config.host, port: config.port, hostname: config.inDocker ? '' : os.hostname(), publicUrl: config.publicUrl, inDocker: config.inDocker });
});
app.post(
  '/api/desktop-mcp/token',
  wrap(async (req, res) => res.json({ token: rotateMcpToken() }))
);
const notesProject = (p) => (p && p !== 'global' ? resolveDir(String(p)) : null);
app.get(
  '/api/notes',
  wrap(async (req, res) => res.json(notes.notesOp('list', { query: req.query.q, limit: 200, scope: req.query.project ? undefined : 'global' }, { projectDir: notesProject(req.query.project) })))
);
app.get(
  '/api/notes/:id',
  wrap(async (req, res) => res.json(notes.notesOp('read', { id: req.params.id, scope: req.query.project ? 'project' : 'global' }, { projectDir: notesProject(req.query.project) })))
);
app.post(
  '/api/notes',
  wrap(async (req, res) => res.json(notes.notesOp('write', { ...req.body, append: false, scope: req.body?.project ? 'project' : 'global' }, { projectDir: notesProject(req.body?.project), source: 'you (Settings)' })))
);
app.delete(
  '/api/notes/:id',
  wrap(async (req, res) => res.json(notes.notesOp('delete', { id: req.params.id, scope: req.query.project ? 'project' : 'global' }, { projectDir: notesProject(req.query.project) })))
);

// ---------- projects ----------
// The folder a chat counts for in folder lists: a worktree chat counts for its repo (project threads
// keep their worktree under <repo>/.claude/worktrees/<id>), and Claude UI's own folders (project
// coordinators under the data dir) are not the user's folders at all.
let coordDirs;
function folderOfSession(s) {
  const p = s.project || s.cwd;
  if (!p) return null;
  if (!coordDirs) {
    const d = path.join(config.dataDir, 'cprojects');
    let real = d;
    try {
      real = fs.realpathSync(d);
    } catch {}
    coordDirs = [...new Set([d, real])];
  }
  if (coordDirs.some((d) => p === d || p.startsWith(d + path.sep))) return null;
  const m = p.match(/^(.*?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/);
  return m ? m[1] : p;
}

async function listProjects() {
  const root = config.projectsRoot;
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  // Sessions and last use per folder. Worktree chats count for the folder they came from.
  const counts = {};
  const lastUsed = {};
  for (const s of store.list()) {
    const p = folderOfSession(s);
    if (!p || isScratch(p)) continue;
    counts[p] = (counts[p] || 0) + 1;
    lastUsed[p] = Math.max(lastUsed[p] || 0, s.lastActivity || s.createdAt || 0);
  }
  const projects = [];
  const seen = new Set();
  const rootReal = fs.realpathSync(root);
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(rootReal, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isDir = fs.statSync(p).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    seen.add(p);
    projects.push({ name: e.name, path: p, git: fs.existsSync(path.join(p, '.git')), sessions: counts[p] || 0, lastUsed: lastUsed[p] || 0 });
  }
  // Directories used by sessions that aren't direct children of the root.
  for (const cwd of Object.keys(counts)) {
    if (!seen.has(cwd) && fs.existsSync(cwd)) {
      projects.push({ name: path.relative(rootReal, cwd) || path.basename(cwd), path: cwd, git: fs.existsSync(path.join(cwd, '.git')), sessions: counts[cwd], lastUsed: lastUsed[cwd] || 0 });
    }
  }
  // Most recently used first, then the rest by name.
  projects.sort((a, b) => b.lastUsed - a.lastUsed || a.name.localeCompare(b.name));
  return { root: rootReal, scratch: config.scratchDir, rootCaseHint: rootCaseWarning(), projects };
}

app.get(
  '/api/projects',
  wrap(async (req, res) => res.json(await listProjects()))
);

app.post(
  '/api/projects',
  wrap(async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) throw new Error('Use letters, numbers, dot, dash or underscore');
    const p = path.join(config.projectsRoot, name);
    if (fs.existsSync(p)) throw new Error('Already exists');
    fs.mkdirSync(p);
    res.json({ path: fs.realpathSync(p) });
  })
);

// Folder picker (project settings > Folders): the subfolders of one folder, the projects root by
// default. Any folder the server's user can read can be browsed, as a full path can be typed anyway.
app.get(
  '/api/folders/browse',
  wrap(async (req, res) => {
    const root = fs.realpathSync(config.projectsRoot);
    const asked = String(req.query.path || '').trim();
    const want = asked ? path.resolve(root, asked.replace(/^~(?=$|[\\/])/, os.homedir())) : root;
    let dir;
    try {
      dir = fs.realpathSync(want);
      if (!fs.statSync(dir).isDirectory()) throw new Error('not a folder');
    } catch {
      return res.status(404).json({ error: `No folder at ${want}` });
    }
    // Same rule as the folders a project or chat may use (resolveDir): inside the root unless
    // CW_ALLOW_ANY_DIR=1.
    const inRoot = (p) => p === root || p.startsWith(root + path.sep);
    if (!config.allowAnyDir && !inRoot(dir)) return res.status(403).json({ error: `Folders must be inside ${root} (set CW_ALLOW_ANY_DIR=1 to lift this)` });
    const hidden = req.query.hidden === '1';
    let entries = [];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      return res.status(403).json({ error: `Can't open ${dir}: ${e.code || e.message}` });
    }
    const exists = (p) => fs.promises.access(p).then(() => true, () => false);
    const cands = entries.filter((e) => (hidden || !e.name.startsWith('.')) && (e.isDirectory() || e.isSymbolicLink()));
    cands.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    const dirs = [];
    // Checked in batches, off the event loop, and only up to what's shown.
    for (let i = 0; i < cands.length && dirs.length < 2000; i += 64) {
      const batch = await Promise.all(
        cands.slice(i, i + 64).map(async (e) => {
          const p = path.join(dir, e.name);
          if (e.isSymbolicLink() && !(await fs.promises.stat(p).then((st) => st.isDirectory(), () => false))) return null;
          return { name: e.name, path: p, git: await exists(path.join(p, '.git')) };
        })
      );
      dirs.push(...batch.filter(Boolean));
    }
    const parent = path.dirname(dir);
    const up = parent !== dir && (config.allowAnyDir || inRoot(parent)) ? parent : null;
    res.json({ path: dir, parent: up, root, home: config.allowAnyDir ? os.homedir() : null, anyDir: config.allowAnyDir, git: await exists(path.join(dir, '.git')), dirs: dirs.slice(0, 2000), more: Math.max(0, cands.length - 2000) });
  })
);

// Clone a git repository into the projects root. Streams NDJSON lines: {progress}, then {path} or {error}.
// Closing the request (Cancel in the dialog) stops git and removes the half-cloned folder.
app.post('/api/projects/clone', (req, res) => {
  let job;
  try {
    job = checkClone(req.body?.url, req.body?.name);
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (o) => res.writableEnded || res.write(JSON.stringify(o) + '\n');
  send({ progress: { line: `Cloning into ${job.dest}` } });
  let last = 0;
  const { promise, cancel } = cloneRepo(job, (p) => {
    const now = Date.now();
    if (p.percent === 100 || now - last > 150) {
      last = now;
      send({ progress: p });
    }
  });
  res.on('close', () => !res.writableFinished && cancel());
  promise.then(
    (p) => (send({ path: p }), res.end()),
    (e) => (send({ error: e.message }), res.end())
  );
});

// ---------- environments ----------
app.get('/api/environments', (req, res) => res.json({ environments: listEnvironments(), favorites: listFavorites(), sandbox: sandboxSupport(), serverName: config.serverName }));
app.put(
  '/api/environments-favorites',
  wrap(async (req, res) => res.json({ favorites: setFavorite(req.body?.key, !!req.body?.on) }))
);
// Branches of a folder, for the branch picker in Edit environment.
app.get(
  '/api/git/branches',
  wrap(async (req, res) => res.json(await listBranches(resolveDir(String(req.query.path || '')))))
);
app.post(
  '/api/environments',
  wrap(async (req, res) => res.json({ environment: createEnvironment(req.body, resolveDir) }))
);
app.put(
  '/api/environments/:id',
  wrap(async (req, res) => res.json({ environment: updateEnvironment(req.params.id, req.body, resolveDir) }))
);
app.delete(
  '/api/environments/:id',
  wrap(async (req, res) => (deleteEnvironment(req.params.id), res.json({ ok: true })))
);

// Past Claude Code conversations for a directory (read from Claude's own transcript files).
async function summarize(file) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let title = '';
  let summary = '';
  let n = 0;
  try {
    for await (const line of rl) {
      if (++n > 400) break;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj.type === 'summary' && obj.summary) summary = obj.summary;
      if (!title && obj.type === 'user' && obj.message && !obj.isMeta) {
        const c = obj.message.content;
        let text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((x) => x.type === 'text')?.text || '' : '';
        text = text.trim();
        if (text && !text.startsWith('<')) title = text.slice(0, 140);
      }
      if (title && summary) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return summary || title;
}

app.get(
  '/api/history',
  wrap(async (req, res) => {
    const cwd = resolveDir(req.query.cwd);
    const dir = claudeProjectDir(cwd);
    let files = [];
    try {
      files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      return res.json({ conversations: [] });
    }
    const stats = await Promise.all(
      files.map(async (f) => {
        const st = await fs.promises.stat(path.join(dir, f));
        return { id: f.slice(0, -6), file: path.join(dir, f), mtime: st.mtimeMs, size: st.size };
      })
    );
    stats.sort((a, b) => b.mtime - a.mtime);
    const top = stats.slice(0, 30);
    const conversations = [];
    for (const s of top) {
      const stored = await transcriptTitle(s.file).catch(() => null);
      const title = stored?.title || (await summarize(s.file).catch(() => ''));
      if (!title && s.size < 2000) continue;
      conversations.push({ id: s.id, title: title || '(untitled)', mtime: s.mtime, size: s.size });
    }
    res.json({ conversations });
  })
);

// ---------- sessions ----------
app.get('/api/sessions', (req, res) => res.json({ sessions: store.list() }));

app.post(
  '/api/sessions',
  wrap(async (req, res) => {
    const { kind, name, resume, model, permissionMode, effort, worktree, parentId, envId, prompt } = req.body || {};
    let { cwd, noFolder } = req.body || {};
    if (resume && resume !== 'continue' && !/^[0-9a-f-]{36}$/i.test(resume)) throw new Error('Bad resume id');
    // An environment's first folder is the working folder; with no folders it runs like "No folder".
    // Each folder can pin a branch and ask for its own worktree; "worktree" here (the checkbox
    // under the composer) puts the first folder in a worktree too.
    const environment = envId ? getEnvironment(envId) : null;
    if (envId && !environment) throw new Error('That environment no longer exists');
    let folders;
    if (environment) {
      // The branch picked next to the Worktree checkbox is where the main folder's worktree starts.
      const pickedBranch = typeof req.body?.branch === 'string' && req.body.branch ? req.body.branch : undefined;
      folders = environment.folders.map((f, i) => {
        const wt = f.worktree || (i === 0 && !!worktree);
        return { ...f, worktree: wt, ...(i === 0 && wt && pickedBranch ? { branch: pickedBranch } : {}) };
      });
      noFolder = !folders.length;
    } else if (!noFolder) {
      // A terminal for a project thread may start in the thread's own folder (its home folder is in the data dir).
      const parentDir = parentId && store.get(parentId)?.meta.cwd;
      const same = (a, b) => {
        try {
          return fs.realpathSync(a) === fs.realpathSync(b);
        } catch {
          return false;
        }
      };
      const dir = parentDir && typeof cwd === 'string' && path.isAbsolute(cwd) && same(cwd, parentDir) ? fs.realpathSync(cwd) : resolveDir(cwd);
      folders = [{ path: dir, worktree: !!worktree, branch: typeof req.body?.branch === 'string' && req.body.branch ? req.body.branch : undefined }];
    }
    const label = name || (typeof prompt === 'string' && prompt.trim() ? prompt.trim().slice(0, 40) : 'chat');
    const ws = noFolder ? null : await prepareWorkspace(folders, label);
    const project = noFolder ? fs.realpathSync(config.scratchDir) : ws.project;
    const dir = noFolder ? project : ws.cwd;
    const wt = ws?.worktree || null;
    const s = store.create({ cwd: dir, kind, name: name ? String(name).slice(0, 80) : isScratch(project) ? 'New chat' : undefined, resume, model, permissionMode, effort, initialInput: req.body?.login && kind === 'claude' ? '/login\r' : undefined });
    // A resumed conversation starts with its Past conversations title, which may be just its first
    // message, so it can still get a short title (or the one Claude Code stored) after a reply.
    if (name && resume) s.meta.namedFromPrompt = true;
    else if (name) s.meta.customName = true;
    s.meta.project = project;
    if (isScratch(project)) s.meta.noFolder = true;
    if (wt) s.meta.worktree = wt;
    if (ws?.worktrees.length) s.meta.worktrees = ws.worktrees;
    // Say where each new worktree started, and if the fetch before it failed (offline, signed out).
    if (s.meta.kind === 'chat') for (const w of ws?.worktrees || []) s.record({ k: w.fetchError || w.unpushed ? 'error' : 'notice', text: worktreeNote(w) });
    if (environment) {
      s.meta.envId = environment.id;
      s.meta.envName = environment.name;
      s.meta.addDirs = ws?.addDirs || [];
    }
    if (parentId && store.get(parentId)) s.meta.parentId = parentId;
    // An environment's setup script runs in the chat's folder first; messages wait in the queue.
    if (environment?.setupScript?.trim() && s.meta.kind === 'chat' && !resume && !noFolder) runEnvSetup(s, environment);
    // The first message, typed in the New chat composer, with its pictures and files.
    if (s.meta.kind === 'chat') {
      const images = (Array.isArray(req.body?.images) ? req.body.images : [])
        .filter((im) => im && /^image\/(png|jpeg|gif|webp)$/.test(im.media_type) && typeof im.data === 'string')
        .slice(0, 10)
        .map(({ media_type, data }) => ({ media_type, data }));
      const files = takeDraftUploads(req.body?.uploadDraft, req.body?.uploadNames, s.id);
      const typed = typeof prompt === 'string' ? prompt.trim() : '';
      const text = typed + (files.length ? `${typed ? '\n\n' : ''}Attached files:\n${files.map((f) => `- ${f}`).join('\n')}` : '');
      if (text || images.length) s.submit({ text, images });
    }
    store.save();
    res.json({ session: s.toJSON() });
  })
);

function worktreeNote(w) {
  const where = `Worktree ${w.branch} in ${path.basename(w.repo)}, from ${w.from || 'the current commit'}`;
  if (w.fetchError) return `${where}. Couldn't fetch the latest from the remote first, so it may be behind: ${w.fetchError}`;
  const note = w.fetched ? `${where} (fetched just now)` : where;
  return w.unpushed ? `${note}. Your local ${w.unpushed.branch} has ${w.unpushed.count} commit${w.unpushed.count > 1 ? 's' : ''} that aren't on the remote, so they aren't in this worktree.` : note;
}

/** Runs an environment's setup script for a new chat; the chat holds its messages until it ends. */
function runEnvSetup(s, environment) {
  s.settingUp = true;
  s.meta.setupPending = true; // a restart mid-script tells the chat (sessions.js)
  s.record({ k: 'notice', text: `Running the setup script of ${environment.name}…` });
  const logFile = path.join(config.dataDir, 'setup-logs', `${s.id}.log`);
  Promise.resolve()
    .then(() => runSetup({ script: environment.setupScript, cwd: s.meta.cwd, env: { ...environment.env }, logFile }))
    .then((r) => {
      s.meta.setup = { code: r.code, ms: r.ms, tail: r.tail, log: r.log, timedOut: r.timedOut, at: Date.now() };
      if (r.code === 0) s.record({ k: 'notice', text: setupSummary(r) });
      else s.record({ k: 'error', text: `${setupSummary(r)}. Claude starts anyway and is told. Last lines:\n${r.tail}` });
    })
    .catch((e) => {
      s.meta.setup = { code: -1, ms: 0, tail: e.message, log: logFile, at: Date.now() };
      s.record({ k: 'error', text: `The setup script could not start: ${e.message}` });
    })
    .finally(() => {
      s.settingUp = false;
      delete s.meta.setupPending;
      store.save();
      s.flushInbox();
      s.broadcastState();
    });
}

function getSessionById(id) {
  const s = store.get(id);
  if (!s) throw new Error('No such session');
  return s;
}

function getSession(req) {
  const s = store.get(req.params.id);
  if (!s) throw new Error('No such session');
  return s;
}

app.patch(
  '/api/sessions/:id',
  wrap(async (req, res) => {
    const s = getSession(req);
    if (typeof req.body?.name === 'string' && req.body.name.trim()) {
      s.meta.name = req.body.name.trim().slice(0, 80);
      s.meta.customName = true;
    }
    if (typeof req.body?.archived === 'boolean') {
      if (req.body.archived && !s.meta.archived) attention.archived(s);
      s.meta.archived = req.body.archived;
    }
    if (typeof req.body?.pinned === 'boolean') s.meta.pinned = req.body.pinned;
    if (req.body?.unread === true) s.meta.attention = true;
    store.save();
    store.changed?.();
    res.json({ session: s.toJSON() });
  })
);

// "Ask about this chat": open (or reuse) the read-only helper chat for this chat, thread or
// coordinator, and ask it the question (server/diagnose.js).
app.post(
  '/api/sessions/:id/diagnose',
  wrap(async (req, res) => {
    const target = getSession(req);
    if (target.meta.kind !== 'chat') throw new Error('Only chats can be asked about');
    if (target.meta.diagnose) throw new Error('This is already a helper chat: ask it here.');
    const question = typeof req.body?.question === 'string' ? req.body.question.slice(0, 20_000) : '';
    const { session, reused } = openDiagnosis(store, target, question);
    store.changed?.();
    res.json({ session: session.toJSON(), reused });
  })
);

// /teams, /teams off and the ⋯ menu's "Follow in Teams": follow a chat (a project thread, or the
// project chat through its coordinator) in its Teams thread.
app.post(
  '/api/sessions/:id/teams',
  wrap(async (req, res) => {
    const s = getSession(req);
    const r = attention.follow(s, req.body?.on !== false);
    s.record({ k: 'notice', text: r.text });
    res.json(r);
  })
);
// /teams update every 15m, /teams update off: periodic status updates in the chat's Teams thread.
app.post(
  '/api/sessions/:id/teams-updates',
  wrap(async (req, res) => {
    const s = getSession(req);
    const r = attention.updateEvery(s, req.body?.every ?? 15);
    s.record({ k: 'notice', text: r.text });
    s.broadcastState?.();
    res.json(r);
  })
);
app.post(
  '/api/cprojects/:id/teams-updates',
  wrap(async (req, res) => {
    const p = engine.projects.get(req.params.id);
    if (!p) throw new Error('No such project');
    res.json(attention.updateEvery(store.get(p.coordinatorId), req.body?.every ?? 15));
  })
);
// teams_updates from the built-in ui MCP: "update me every 30 minutes in Teams".
app.post(
  '/internal/teams-updates',
  wrap(async (req, res) => {
    const s = store.get(req.headers['x-cw-session']);
    if (!s) throw new Error('No such session');
    const r = attention.updateEvery(s, req.body?.every_minutes ?? 15, 'the chat');
    s.record({ k: 'notice', text: r.text });
    s.broadcastState?.();
    res.json({ ok: true, every: r.every, note: `Done: ${r.text} Tell the user in one line.` });
  })
);
// The project chat followed in Teams (the sidebar's ⋯ menu): its coordinator's posts go to the project's Teams thread.
app.post(
  '/api/cprojects/:id/teams',
  wrap(async (req, res) => {
    const p = engine.projects.get(req.params.id);
    if (!p) throw new Error('No such project');
    res.json(attention.follow(store.get(p.coordinatorId), req.body?.on !== false));
  })
);

app.post(
  '/api/sessions/:id/fork',
  wrap(async (req, res) => {
    const src = getSession(req);
    if (src.meta.kind !== 'chat') throw new Error('Only chats can be forked');
    const m = src.meta;
    const t = store.create({ cwd: m.cwd, kind: 'chat', name: `${m.name} (fork)`.slice(0, 80), model: m.model, permissionMode: m.permissionMode || 'default', effort: m.effort });
    t.meta.project = m.project || m.cwd;
    if (m.worktree) t.meta.worktree = m.worktree;
    if (m.worktrees) t.meta.worktrees = m.worktrees;
    if (m.addDirs) t.meta.addDirs = m.addDirs;
    if (m.envId) Object.assign(t.meta, { envId: m.envId, envName: m.envName });
    if (m.noFolder) t.meta.noFolder = true;
    t.meta.customName = true;
    src.forkInto(t, Number.isInteger(req.body?.index) ? req.body.index : undefined);
    store.save();
    res.json({ session: t.toJSON() });
  })
);

app.post(
  '/api/sessions/:id/restart',
  wrap(async (req, res) => {
    const s = getSession(req);
    if (!s.running) s.start();
    res.json({ session: s.toJSON() });
  })
);

// ---------- MCP sign-in (OAuth) ----------
// The provider redirects to localhost on this machine. Sign-in pages open in the server's own browser
// (the sign-in window), so that redirect lands by itself. Without a server browser the page opens on
// the user's device and the UI posts the failed localhost address back to /api/oauth/callback.
function chatOf(req) {
  const s = getSession(req);
  if (s.meta.kind !== 'chat') throw new Error('MCP sign-in from here works in chats; in a terminal session run /mcp');
  return s;
}
// Background tasks (run_in_background shells, Monitor, background agents) of a chat.
function chatSession(req) {
  const s = getSession(req);
  if (s.meta.kind !== 'chat') throw new Error('Background tasks are shown for chats');
  return s;
}
// A browser showed this chat's published artifact(s) (side panel or project page): they no longer
// open by themselves when the chat is opened again.
app.post(
  '/api/sessions/:id/artifacts/seen',
  wrap(async (req, res) => {
    const s = getSession(req);
    const paths = Array.isArray(req.body?.paths) ? req.body.paths.map(String) : req.body?.path ? [String(req.body.path)] : [null];
    if (paths.map((x) => markArtifactsSeen(s, x)).some(Boolean)) store.save();
    res.json({ ok: true });
  })
);
// The context window by category (Desktop's Context card, the CLI's /context).
app.get(
  '/api/sessions/:id/context',
  wrap(async (req, res) => {
    const s = chatSession(req);
    if (!s.proc) return res.json({ idle: true });
    res.json(await s.control({ subtype: 'get_context_usage', detail: 'summary' }, 10_000));
  })
);
app.get('/api/sessions/:id/tasks', wrap(async (req, res) => res.json({ tasks: chatSession(req).tasksSummary() })));
app.get('/api/sessions/:id/tasks/:task/output', wrap(async (req, res) => res.json(await chatSession(req).taskOutput(req.params.task))));
app.post('/api/sessions/:id/tasks/:task/stop', wrap(async (req, res) => (await chatSession(req).stopTask(req.params.task), res.json({ ok: true }))));
app.delete('/api/sessions/:id/tasks/:task', wrap(async (req, res) => (chatSession(req).dismissTask(req.params.task), res.json({ ok: true }))));
app.post('/api/sessions/:id/mcp/status', wrap(async (req, res) => res.json({ servers: await chatOf(req).mcpStatus({ start: !!req.body?.start }) })));
// /reload-mcp [server] in a chat or thread: reload without restarting Claude (the conversation stays).
app.post(
  '/api/sessions/:id/mcp/reload',
  wrap(async (req, res) => {
    const s = chatOf(req);
    const name = req.body?.name ? String(req.body.name).slice(0, 200) : null;
    if (s.meta.diagnose || s.meta.assistant) throw new Error('This chat has only its own built-in tools');
    const r = await s.reloadMcp(name);
    if (!r.running) s.mcpNotice('Claude isn’t running here right now. It loads the current MCP servers when it starts again.');
    else if (r.deferred) s.mcpNotice('MCP servers will reload when this turn ends.');
    res.json({ running: !!r.running, deferred: !!r.deferred, servers: s.mcpServerList() });
  })
);
app.post(
  '/api/signin-page',
  wrap(async (req, res) => {
    openSigninPage(req.body?.url, { server: req.body?.server ? String(req.body.server).slice(0, 80) : null });
    res.json({ ok: true });
  })
);
app.post(
  '/api/sessions/:id/mcp/auth',
  wrap(async (req, res) => {
    const s = chatOf(req);
    res.json(signinInBrowser(await s.mcpAuthenticate(req.body?.name), req.body?.name, s.id));
  })
);
// Open a Sign in in the built-in browser when there is one: its redirect to localhost then lands
// on this machine and the sign-in finishes by itself. Without it, the UI opens it on the device.
function signinInBrowser(r, server, sid) {
  if (!r?.authUrl || !browserAvailable()) return r;
  openSigninPage(r.authUrl, { sid, server });
  return { ...r, inBrowser: true, server };
}
app.post(
  '/api/oauth/callback',
  wrap(async (req, res) => {
    const url = parseCallbackUrl(req.body?.url);
    // A sign-in Claude started in one of our chats: hand it the URL so it checks the state and finishes.
    const prefer = req.body?.sessionId ? store.get(req.body.sessionId) : null;
    const chats = [prefer, ...store.sessions.values()].filter((s) => s && s.meta.kind === 'chat' && s.oauth?.size);
    for (const s of [...chats, ...McpAdmin.all()]) {
      const name = s.oauthFlowFor(url);
      if (name) return res.json({ ...(await s.mcpCallback(name, url.toString())), server: name, sessionId: s.meta ? s.id : undefined });
    }
    // Anything else listening on this machine (a terminal's /mcp, an MCP server's own login): replay it.
    const r = await replayLoopback(url);
    res.json({ ok: r.status < 400, replayed: true, status: r.status, body: r.body });
  })
);

// Settings → MCP logins: a background claude process per folder (McpAdmin) does the sign-ins.
const adminFor = (cwd) => McpAdmin.for(cwd ? resolveDir(cwd) : config.projectsRoot);
app.get(
  '/api/mcp-logins',
  wrap(async (req, res) => {
    const a = adminFor(req.query.cwd);
    await a.mcpStatus({ start: true });
    res.json(a.snapshot());
  })
);
app.post(
  '/api/mcp-logins/:action',
  wrap(async (req, res) => {
    const a = adminFor(req.body?.cwd);
    const name = String(req.body?.name || '');
    const act = req.params.action;
    let out = {};
    if (act === 'signin') out = signinInBrowser(await a.mcpAuthenticate(name), name);
    else if (act === 'signout') out = await a.mcpSignOut(name);
    else if (act === 'reconnect') {
      a.ensureProcess();
      await a.mcpReconnect(name);
    } else if (act === 'cancel') a.cancelSignIn(name);
    else if (act === 'elicit') a.answerElicit(req.body || {});
    else throw new Error('Unknown action');
    res.json({ ...out, ...a.snapshot() });
  })
);
// Settings → Sign-ins: keep MCP logins refreshed before they expire (server/token-keeper.js).
app.get('/api/sign-ins', wrap(async (req, res) => res.json(tokenKeeper.status())));
app.post(
  '/api/sign-ins/:action',
  wrap(async (req, res) => {
    const act = req.params.action;
    if (act === 'enable') tokenKeeper.setEnabled(!!req.body?.enabled);
    else if (act === 'refresh') await tokenKeeper.refresh(String(req.body?.id || ''), { manual: true });
    else throw new Error('Unknown action');
    res.json(tokenKeeper.status());
  })
);
// Settings → Sign-ins → Saved passwords: SSO usernames/passwords filled into sign-in pages (server/vault.js).
// No route ever returns a password. Wrong passphrases are slowed down.
// Local sign-in pages (an MCP server's own page on 127.0.0.1) are matched by the MCP server
// process serving them, not by their address (server/local-signin.js).
// Chats run their CLI in the session runner when there is one (in Docker, its own container, whose
// processes this server can't see), so the runner is asked; CLIs started here (MCP helpers, chats
// without a runner) are checked here. Terminals never count: only chat CLIs and MCP helpers.
const localCliPids = () => [...[...store.sessions.values()].filter((s) => s.meta?.kind === 'chat' && s.proc && !isRunnerProc(s.proc)).map((s) => s.proc.pid), ...McpAdmin.all().map((a) => a.proc?.pid)];
const loopHost = (o) => {
  try {
    return new URL(originOf(o)).hostname;
  } catch {
    return '';
  }
};
async function localIdentity(url) {
  if (!isLocalPage(url)) return null;
  if (runner.up) {
    const r = await runner.client.request('identifyLocal', { url }).catch(() => null);
    if (r?.who) return r.who;
  }
  return identifyLocalPage(url, localCliPids());
}
browser.setAutofill(async (url) => {
  if (!isLocalPage(url)) return vault().lookup(url);
  const who = await localIdentity(url);
  if (!who) return { state: 'none' };
  // Saved before entries were keyed by name: the same command still runs, so it's this server's.
  if (who.name && vault().hasSite(`mcp:${who.key}`)) {
    const old = vault().status().sites.find((x) => x.origin === `mcp:${who.key}`);
    adopt(vault(), old.origin, localOrigin(who), old.label === who.command ? who.name : undefined); // a label you chose stays
  }
  return vault().lookup(localOrigin(who));
}, localIdentity);
vault().onChange(() => {
  emitUi({ t: 'saved-logins' });
  browser.refillSignins();
});
const unlockFails = { n: 0, until: 0 };
// Local MCP entries: old ones move to their server's name, and each says if its server still exists.
const savedStatus = () => {
  tidyLocal(vault());
  return withMcp(vault().status());
};
tidyLocal(vault());
app.get('/api/saved-logins', (req, res) => res.json(savedStatus()));
app.post(
  '/api/saved-logins/:action',
  wrap(async (req, res) => {
    const b = req.body || {};
    const v = vault();
    const act = req.params.action;
    if (act === 'unlock' || act === 'passphrase') {
      if (Date.now() < unlockFails.until) throw new Error(`Too many wrong passphrases. Try again in ${Math.ceil((unlockFails.until - Date.now()) / 1000)} s.`);
      try {
        (act === 'unlock' ? v.unlock(b.passphrase) : v.changePassphrase(b.passphrase, b.newPassphrase));
        res.json(savedStatus());
        unlockFails.n = 0;
      } catch (e) {
        if (/Wrong passphrase/.test(e.message) && ++unlockFails.n >= 5) unlockFails.until = Date.now() + 30_000 * 2 ** Math.min(unlockFails.n - 5, 6);
        throw e;
      }
      return;
    }
    if (act === 'setup') return res.json((v.setup(b.passphrase, { remember: !!b.remember }), savedStatus()));
    if (act === 'lock') return res.json((v.lock(), savedStatus()));
    if (act === 'remember') return res.json((v.remember(!!b.remember), savedStatus()));
    if (act === 'save') {
      let origin = b.origin;
      // From the sign-in window on a local page: the server works out which MCP server it is.
      if (b.tab) {
        const url = browser.signinUrl(String(b.tab));
        if (!url) throw new Error('That sign-in page was closed');
        if (!!b.local !== isLocalPage(url)) throw new Error('The sign-in page changed while you were saving. Try again on the page you want to save.');
        if (isLocalPage(url)) {
          const who = await localIdentity(url);
          if (!who) throw new Error("Couldn't tell which MCP server shows this page, so its password can't be saved. Only pages served by an MCP server that a chat started can be.");
          origin = localOrigin(who);
          b.label ||= who.name || who.command;
          b.exact = !who.name;
        } else origin = url;
      } else if (b.id && v.status().sites.find((x) => x.id === String(b.id))?.origin.startsWith('mcp:')) origin = v.status().sites.find((x) => x.id === String(b.id)).origin; // editing keeps which MCP server it is for
      else if (/^mcp:/.test(String(origin || '')) || /^(127\.0\.0\.1|localhost|\[::1\])$/.test(loopHost(origin))) throw new Error("Save a local sign-in (127.0.0.1) from its page in the sign-in window: it is matched by the MCP server that shows it, not its address");
      v.save({ id: b.id ? String(b.id) : undefined, origin, label: b.label, username: b.username, password: b.password, exact: !!b.exact && !!b.tab });
      return res.json(savedStatus());
    }
    if (act === 'remove') return res.json((v.remove(String(b.id || '')), savedStatus()));
    // Entries for MCP servers that are no longer in any config, and old ones tied to a command no server runs.
    if (act === 'prune') return res.json((v.removeMany(unusedIds(v.status())), savedStatus()));
    if (act === 'reset') {
      if (b.confirm !== 'forget') throw new Error('Confirm with "forget"');
      return res.json((v.reset(), savedStatus()));
    }
    throw new Error('Unknown action');
  })
);

// After a sign-in anywhere, running chats (and other folders' helpers) pick the server up again.
onSignedIn((name, from) => {
  tokenKeeper.signedIn(name);
  const hosts = [...[...store.sessions.values()].filter((s) => s.meta.kind === 'chat' && s.running), ...McpAdmin.all().filter((a) => a.proc)];
  for (const h of hosts) {
    if (h === from) continue;
    const s = h.mcpServerList().find((x) => x.name === name);
    if (s && s.status !== 'connected') setTimeout(() => h.mcpReconnect(name), 1500);
  }
});

/** The folders whose changes a chat shows: its own, then its other worktrees (other repos). */
function workRoots(s) {
  // A project thread in a home folder: only the worktrees it got (the home folder itself has no repo).
  const out = s.meta.home ? [] : [{ path: s.meta.cwd, name: path.basename(s.meta.worktree?.repo || s.meta.project || s.meta.cwd), branch: s.meta.worktree?.branch }];
  for (const w of worktreesOf(s.meta)) {
    if (!w.path || w.path === s.meta.cwd || (w === s.meta.worktree && s.meta.worktreeRemoved) || !fs.existsSync(w.path)) continue;
    out.push({ path: w.path, name: path.basename(w.repo || w.path), branch: w.branch });
  }
  return out.length ? out : [{ path: s.meta.cwd, name: 'home', home: true }];
}

/** ?root=<repo name> (from `roots`); none is the chat's own folder. A repo that is gone is an error, not another repo. */
function pickRoot(roots, name) {
  if (!name) return roots[0];
  const r = roots.find((x) => x.name === String(name));
  if (!r) throw new Error(`No worktree of ${String(name).slice(0, 80)} in this chat any more`);
  return r;
}

app.get(
  '/api/sessions/:id/changes',
  wrap(async (req, res) => {
    const s = getSession(req);
    // A chat with worktrees in several repos (a project thread that changed other folders, an
    // environment with several worktree folders): ?root=N picks one; `roots` lists them.
    const roots = workRoots(s);
    const root = pickRoot(roots, req.query.root);
    const data = await getChanges(root.path, { base: typeof req.query.base === 'string' ? req.query.base : undefined, ignoreWs: req.query.ws === '0' });
    // Files Claude wrote in this chat, relative to the folder, for "Claude's edits only".
    if (data.git) data.claude = writtenPaths(s, root.path);
    if (root.home) data.home = true; // a thread that hasn't changed any repo yet
    if (roots.length > 1) data.roots = roots.map((r) => ({ name: r.name, branch: r.branch || null }));
    res.json(data);
  })
);

app.get(
  '/api/sessions/:id/pr',
  wrap(async (req, res) => {
    const s = getSession(req);
    const { folders, ...st } = await prStatus(s.meta.cwd, prOpts(s, { linked: true })); // folders: server paths, server-side only
    rememberPr(s, st, store);
    const a = s.meta.autofix;
    res.json({ ...st, autofix: a?.on ? { url: a.url, on: true, error: a.error || null } : null });
  })
);
app.post(
  '/api/sessions/:id/pr/merge-when-ready',
  wrap(async (req, res) => {
    const s = getSession(req);
    const st = await mergeWhenReady(s.meta.cwd, parseInt(req.body?.number, 10), prOpts(s, { linked: true }));
    rememberPr(s, st, store);
    res.json(st);
  })
);

app.post(
  '/api/sessions/:id/pr/autofix',
  wrap(async (req, res) => {
    const s = getSession(req);
    res.json(await setAutofix(s, store, { url: req.body?.url, number: req.body?.number, on: !!req.body?.on }));
  })
);

app.get('/api/chat-prefs', (req, res) => res.json(chatPrefs()));
app.put(
  '/api/chat-prefs',
  wrap(async (req, res) => res.json(setChatPrefs(req.body || {})))
);

// Side chat: streams the answer as NDJSON lines ({d: text} … then {done} or {error}).
app.post('/api/sessions/:id/btw', (req, res) => {
  let s;
  try {
    s = getSession(req);
    if (s.meta.kind !== 'chat') throw new Error('Side chat works in chats only');
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  const q = String(req.body?.question || '').trim();
  if (!q) return res.status(400).json({ error: 'Ask something' });
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders?.();
  const write = (o) => res.write(JSON.stringify(o) + '\n');
  const stop = sideChat(s, q, req.body?.history, {
    onDelta: (d) => write({ d }),
    onDone: (r) => {
      write(r.error ? { error: r.error } : { done: true });
      res.end();
    },
  });
  res.on('close', () => !res.writableEnded && stop());
});

app.get(
  '/api/files',
  wrap(async (req, res) => {
    const s = getSessionById(req.query.session);
    const q = String(req.query.q || '');
    if (!s.meta.home) return res.json({ files: await searchFiles(s.meta.cwd, q) });
    // A project thread in a home folder: its worktrees, else the project's folders, as absolute paths.
    const roots = [...worktreesOf(s.meta).map((w) => w.path), ...(store.projectDirs?.(s) || [])].filter((d, i, all) => d && fs.existsSync(d) && all.indexOf(d) === i && !all.slice(0, i).some((x) => d.startsWith(x + path.sep)));
    const files = [];
    for (const r of roots.slice(0, 6)) for (const f of await searchFiles(r, q).catch(() => [])) files.push(path.join(r, f));
    res.json({ files: files.slice(0, 30) });
  })
);

app.get(
  '/api/file',
  wrap(async (req, res) => {
    const s = getSessionById(req.query.session);
    const root = pickRoot(workRoots(s), req.query.root);
    res.json(readFileSafe(root.path, String(req.query.path || '')));
  })
);

mountChatFiles(app, { wrap, getSessionById, workRoots, pickRoot });

// Add (or take away) a folder in a running chat, like Desktop's "Add folder": Claude gets it with
// --add-dir. The CLI only reads that at launch, so the process restarts when its turn ends.
app.post(
  '/api/sessions/:id/folders',
  wrap(async (req, res) => {
    const s = getSession(req);
    if (s.meta.kind !== 'chat' || s.meta.cproject) throw new Error('Folders can be added to chats only');
    const cur = Array.isArray(s.meta.addDirs) ? s.meta.addDirs : sessionExtras({ ...s.meta, addDirs: undefined }).addDirs;
    let dirs = [...cur];
    if (req.body?.add) {
      const d = resolveDir(String(req.body.add));
      if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Error(`No folder at ${d}`);
      if (d !== s.meta.cwd && !dirs.includes(d)) dirs.push(d);
    }
    if (req.body?.remove) dirs = dirs.filter((d) => d !== req.body.remove);
    s.meta.addDirs = dirs;
    store.save();
    s.restartForEnv();
    s.record({ k: 'notice', text: req.body?.add ? `Added folder ${dirs[dirs.length - 1]}. Claude can use it from the next message.` : `Removed folder ${req.body.remove}.` });
    s.broadcastState();
    res.json({ folders: dirs });
  })
);

// ---------- built-in browser (the user's view of Claude's tab) ----------
const browserTabOf = (req) => (browser.isSigninId(req.params.id) ? req.params.id : getSession(req).id);
app.get('/api/signin-pages', (req, res) => res.json({ pages: browser.signinList() }));
app.post('/api/signin-pages/:id/close', wrap(async (req, res) => res.json({ ok: !!(await browser.closeSignin(req.params.id), true) })));
app.get(
  '/api/sessions/:id/browser',
  wrap(async (req, res) => {
    browserTabOf(req);
    res.json(await browser.state(req.params.id));
  })
);
app.get(
  '/api/sessions/:id/browser/frame',
  wrap(async (req, res) => {
    browserTabOf(req);
    const buf = await browser.screenshot(req.params.id, { type: 'jpeg', quality: 60 });
    res.setHeader('Cache-Control', 'no-store');
    res.type('image/jpeg').send(buf);
  })
);
app.post(
  '/api/sessions/:id/browser/:op',
  wrap(async (req, res) => {
    browserTabOf(req);
    const out = await browser.run(req.params.id, req.params.op, { ...(req.body || {}), quiet: true });
    res.json({ ...(out.url && !out.element ? { url: out.url, title: out.title } : out), state: await browser.state(req.params.id) });
  })
);

// ---------- search palette ----------
// Words people wrote and Claude's replies, across all chats (events are already in memory).
app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (q.length < 2) return res.json({ messages: [], artifacts: [], schedules: [] });
  const snip = (text, i) => {
    const start = Math.max(0, i - 50);
    return (start ? '…' : '') + text.slice(start, i + q.length + 90).replace(/\s+/g, ' ').trim() + (i + q.length + 90 < text.length ? '…' : '');
  };
  const messages = [];
  const chats = [...store.sessions.values()].filter((s) => s.meta.kind === 'chat' && Array.isArray(s.events)).sort((a, b) => b.meta.lastActivity - a.meta.lastActivity);
  outer: for (const s of chats) {
    let hits = 0;
    for (let i = s.events.length - 1; i >= 0; i--) {
      const e = s.events[i];
      const text = e.k === 'user' ? e.text : e.k === 'block' && e.block?.type === 'text' && !e.parent ? e.block.text : null;
      if (typeof text !== 'string') continue;
      const at = text.toLowerCase().indexOf(q);
      if (at < 0) continue;
      messages.push({ sessionId: s.meta.id, name: s.meta.name, who: e.k === 'user' ? 'you' : 'claude', snippet: snip(text, at), ts: e.ts || null, archived: !!s.meta.archived, cproject: s.meta.cproject || null });
      if (++hits >= 3) break;
      if (messages.length >= 40) break outer;
    }
  }
  const all = store.list().map((j) => store.get(j.id)).filter(Boolean);
  const artifacts = listArtifacts(all)
    .filter((a) => `${a.title || ''} ${a.path}`.toLowerCase().includes(q))
    .slice(0, 12);
  const tasks = schedules.listTasks()
    .filter((t) => `${t.name || ''} ${t.prompt || ''}`.toLowerCase().includes(q))
    .slice(0, 8)
    .map((t) => ({ id: t.id, name: t.name, prompt: (t.prompt || '').slice(0, 120), lastSessionId: t.lastSessionId || null }));
  res.json({ messages, artifacts, schedules: tasks });
});

// ---------- artifacts ----------
app.get('/api/artifacts', (req, res) => {
  const all = store.list().map((j) => store.get(j.id)).filter(Boolean);
  const pick = req.query.session ? (s) => s.meta.id === req.query.session : req.query.cproject ? (s) => s.meta.cproject === req.query.cproject : () => true;
  let list = listArtifacts(all.filter(pick));
  if (req.query.published) list = list.filter((a) => a.published);
  res.json({ artifacts: list });
});
app.get(
  '/api/artifact-url',
  wrap(async (req, res) => {
    const s = getSessionById(req.query.session);
    res.json({ url: rawUrl(s.meta.id, path.resolve(s.meta.cwd, String(req.query.path || ''))) });
  })
);

// ---------- settings ----------
// Company AI gateway (server/gateway.js). The key is write-only: no route ever returns it.
app.get('/api/gateway', wrap(async (req, res) => res.json(gatewayStatus())));
app.put(
  '/api/gateway',
  wrap(async (req, res) => {
    const b = req.body || {};
    const pick = (k) => (b[k] === undefined ? undefined : b[k]);
    res.json(setGateway({ enabled: pick('enabled'), baseUrl: pick('baseUrl'), token: pick('token'), discovery: pick('discovery'), failover: pick('failover'), advisorOff: pick('advisorOff') }));
  })
);
app.post(
  '/api/gateway/test',
  wrap(async (req, res) => {
    const b = req.body || {};
    try {
      const models = await gatewayModels({ baseUrl: b.baseUrl || undefined, token: b.token || undefined });
      res.json({ ok: true, models: models.map((m) => m.id) });
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  })
);
app.post('/api/gateway/end-failover', wrap(async (req, res) => res.json(endFailover())));
app.post('/api/gateway/import', wrap(async (req, res) => res.json(importFromSettings())));
// Switching the gateway restarts every chat's claude process (now if idle, else after its turn)
// so running chats move to the new sign-in with their next message; --resume keeps the chat.
onGatewayChange(() => {
  for (const s of store.sessions.values()) if (s.meta.kind === 'chat' && s.running) s.restartForEnv?.();
  for (const a of McpAdmin.all()) if (a.proc && !a.oauthWaiting() && !a.elicits?.size) a.stop();
});
// Claude OAuth token from `claude setup-token` (server/gateway.js). Write-only like the gateway key;
// a change restarts chats through the same onGatewayChange listeners.
app.get('/api/claude-token', wrap(async (req, res) => res.json(tokenStatus())));
app.put(
  '/api/claude-token',
  wrap(async (req, res) => {
    const b = req.body || {};
    res.json(setToken({ use: b.use === undefined ? undefined : b.use, token: b.token === undefined ? undefined : b.token }));
  })
);
app.post(
  '/api/claude-token/test',
  wrap(async (req, res) => {
    try {
      res.json(await admin.testOAuthToken(req.body?.token || undefined));
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  })
);
// Git name/email for commits made in chats (server/git-identity.js). Applies at once, no restart.
app.get('/api/git-identity', wrap(async (req, res) => res.json(gitIdentityStatus())));
app.put('/api/git-identity', wrap(async (req, res) => res.json(setGitIdentity(req.body || {}))));
// The co-author switch is passed at launch (--settings attribution): restart chats like a sign-in change.
onCoauthorChange(() => {
  for (const s of store.sessions.values()) if (s.meta.kind === 'chat' && s.running) s.restartForEnv?.();
});
app.post('/api/gateway/fix-settings', wrap(async (req, res) => res.json({ ...fixSettingsConflicts(), status: gatewayStatus() })));
app.get('/api/claude/status', wrap(async (req, res) => res.json({ auth: await authStatus(), gateway: gatewayStatus(), version: await cliVersion(), dataDir: config.dataDir, projectsRoot: config.projectsRoot, node: process.version, platform: process.platform })));
app.get('/api/claude/mcp', wrap(async (req, res) => res.json(await mcpList(req.query.cwd ? resolveDir(req.query.cwd) : config.projectsRoot))));
app.get('/api/claude/plugins', wrap(async (req, res) => res.json(await pluginList())));
app.get('/api/claude/permissions', wrap(async (req, res) => res.json({ rules: permissionRules(req.query.cwd ? resolveDir(req.query.cwd) : null) })));
app.post(
  '/api/claude/permissions/remove',
  wrap(async (req, res) => {
    removePermissionRule(req.body?.cwd ? resolveDir(req.body.cwd) : null, req.body || {});
    res.json({ ok: true });
  })
);

// Structured management of MCP servers, plugins and skills.
const optCwd = (v) => (v ? resolveDir(v) : null);
app.get('/api/claude/models', wrap(async (req, res) => res.json({ models: await getModels() })));
// The / menu on the New chat page, before a chat (and its CLI) exists: the commands and skills
// for the folder it will start in (an environment's first folder; the scratch folder for "No folder").
app.get(
  '/api/commands',
  wrap(async (req, res) => {
    let dir;
    let addDirs = [];
    if (req.query.envId) {
      // Like POST /api/sessions: an environment's folders aren't held to the projects root, and its
      // other folders are --add-dir (their skills count too). A folder that isn't there yet: no list.
      const env = getEnvironment(String(req.query.envId));
      if (!env) throw new Error('That environment no longer exists');
      const real = (p) => (p && fs.existsSync(p) ? fs.realpathSync(p) : null);
      if (!env.folders.length) dir = fs.realpathSync(config.scratchDir);
      else {
        dir = real(env.folders[0].path);
        if (!dir) return res.json({ cwd: null, commands: [] });
        addDirs = env.folders.slice(1).map((f) => real(f.path)).filter(Boolean);
      }
    } else dir = req.query.cwd ? resolveDir(String(req.query.cwd)) : fs.realpathSync(config.scratchDir);
    res.json({ cwd: dir, commands: await folderCommands(dir, addDirs) });
  })
);
app.get('/api/claude/mcp-servers', wrap(async (req, res) => res.json(await admin.mcpServers(optCwd(req.query.cwd)))));
app.post(
  '/api/claude/mcp-servers/:action',
  wrap(async (req, res) => {
    const b = req.body || {};
    const cwd = optCwd(b.cwd);
    const act = req.params.action;
    // Reload: one server (name) or all, in every open chat and thread, without restarting them.
    if (act === 'reload') return res.json(await applyMcpChange({ action: 'reload', name: b.name ? String(b.name) : null }));
    const fn = { add: admin.mcpAdd, update: admin.mcpUpdate, remove: admin.mcpRemove, toggle: admin.mcpToggle }[act];
    if (!fn) throw new Error('Unknown action');
    const out = await fn(cwd || config.projectsRoot, b);
    // Saved: open chats and threads pick the change up now (their conversations go on).
    const applied = await applyMcpChange({ action: act, name: b.name, enabled: b.enabled, cwd: cwd || config.projectsRoot }).catch(() => null);
    res.json({ ...out, applied });
  })
);

/**
 * Apply an MCP config change to every running Claude (chats, threads, coordinators and the
 * Settings helpers) without restarting it. See mcpReload in mcp-admin.js for what the CLI does.
 *  add/remove: reload (new servers connect, removed ones close; nothing else is touched)
 *  update: reconnect that server, which reads its new config (or loads it where it's new)
 *  toggle: on/off for the chats in that folder
 *  reload: the Reload buttons: one server, or reload + reconnect all
 * Returns { chats, deferred }: how many chats took it, and how many wait for their turn to end.
 */
/** Plugins or skills changed in Settings: every running chat reloads its plugins and skills (reload_plugins, no reconnects). */
/** applyPluginChange in the background (Settings answers at once; each chat notes the result). */
function applyPluginChangeSoon(why, reconnect = false) {
  applyPluginChange(why, reconnect).catch((e) => console.error('plugin reload failed:', e.message));
}

async function applyPluginChange(why = 'plugins', reconnect = false) {
  const chats = [...store.sessions.values()].filter((s) => s.meta.kind === 'chat' && s.proc && !s.meta.diagnose && !s.meta.assistant);
  const out = { chats: 0, deferred: 0, failed: 0 };
  await Promise.all(
    chats.map(async (s) => {
      try {
        const r = await s.reloadMcp(null, { reconnect, why });
        if (r?.running) r.deferred ? out.deferred++ : out.chats++;
      } catch (e) {
        out.failed++;
        s.mcpNotice(`Could not reload plugins: ${e.message}`, 'error');
      }
    })
  );
  // The Settings page's background Claude lists plugin MCP servers too.
  await Promise.all(McpAdmin.all().filter((a) => a.proc).map((a) => a.mcpReload(null, { reconnect }).catch(() => {})));
  return out;
}

async function applyMcpChange({ action, name, enabled, cwd }) {
  const chats = [...store.sessions.values()].filter((s) => s.meta.kind === 'chat' && s.proc && !s.meta.diagnose && !s.meta.assistant);
  const hosts = [...chats, ...McpAdmin.all().filter((a) => a.proc)];
  const out = { chats: 0, deferred: 0, failed: 0 };
  await Promise.all(
    hosts.map(async (h) => {
      const isChat = chats.includes(h);
      try {
        let r;
        if (action === 'toggle') {
          if ((h.meta?.cwd ?? h.cwd) !== cwd) return;
          r = await h.mcpSetEnabled(name, enabled);
          if (isChat) h.mcpNotice(`MCP server ${name} turned ${enabled ? 'on' : 'off'} from Settings.`);
        } else {
          const one = action === 'update' || (action === 'reload' && name) ? name : null;
          const opts = { reconnect: action === 'reload' };
          r = isChat ? await h.reloadMcp(one, { ...opts, why: 'settings' }) : await h.mcpReload(one, opts);
        }
        if (isChat && r?.running) r.deferred ? out.deferred++ : out.chats++;
      } catch (e) {
        if (isChat) {
          out.failed++;
          h.mcpNotice(`Could not reload MCP servers: ${e.message}`, 'error');
        }
      }
    })
  );
  return out;
}
app.get('/api/claude/plugins-full', wrap(async (req, res) => res.json(await admin.plugins())));
app.post('/api/claude/plugins/config', wrap(async (req, res) => res.json(await admin.pluginConfigGet(req.body || {}))));
app.post(
  '/api/claude/plugins/config/save',
  wrap(async (req, res) => {
    const r = await admin.pluginConfigSet(req.body || {});
    // Plugin options feed its MCP servers (${user_config.KEY}): open chats reconnect plugin servers.
    applyPluginChangeSoon('plugins', 'plugins');
    res.json(r);
  })
);
app.post(
  '/api/claude/plugins/action',
  wrap(async (req, res) => {
    const b = req.body || {};
    const r = await admin.pluginAction(b);
    // Installing, removing, turning on/off or updating a plugin changes skills, commands and maybe
    // MCP servers: open chats and threads reload their plugins now (the conversation goes on), so
    // the plugin's skills show in their / menu without a new chat. An update or re-enable also
    // reconnects plugin servers they already had, so new files apply. Runs after the answer: a
    // busy or slow chat must not hold up Settings.
    forgetFolderCommands();
    applyPluginChangeSoon('plugins', ['update', 'enable'].includes(b.action) ? 'plugins' : false);
    res.json(r);
  })
);
app.post('/api/claude/marketplaces/action', wrap(async (req, res) => res.json(await admin.marketplaceAction(req.body || {}))));
app.get('/api/claude/skills', wrap(async (req, res) => res.json({ skills: admin.skills(optCwd(req.query.cwd)) })));
app.post(
  '/api/claude/skills/:action',
  wrap(async (req, res) => {
    const b = req.body || {};
    const fn = { get: admin.skillGet, save: admin.skillSave, toggle: admin.skillToggle, delete: admin.skillDelete }[req.params.action];
    if (!fn) throw new Error('Unknown action');
    const r = fn(optCwd(b.cwd), b);
    if (req.params.action === 'get') return res.json(r);
    // The CLI doesn't notice every skill change by itself (a skills folder made after it started):
    // open chats reload so the / menu and Claude's skill list match Settings.
    forgetFolderCommands();
    applyPluginChangeSoon('skills');
    res.json(r);
  })
);

// Files added on the New chat page before the chat exists wait in uploads/draft-<id>/; creating
// the chat moves the ones still attached into its own uploads folder.
const draftDir = (id) => (typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? path.join(config.dataDir, 'uploads', `draft-${id}`) : null);
app.post(
  '/api/uploads/draft/:id',
  express.raw({ type: () => true, limit: '50mb' }),
  wrap(async (req, res) => {
    const dir = draftDir(req.params.id);
    if (!dir) throw new Error('Bad draft id');
    res.json(saveUpload(dir, req.headers['x-filename'], req.body));
  })
);
function takeDraftUploads(id, names, sid) {
  const dir = draftDir(id);
  if (!dir || !Array.isArray(names) || !fs.existsSync(dir)) return [];
  const dest = path.join(config.dataDir, 'uploads', sid);
  fs.mkdirSync(dest, { recursive: true });
  const out = [];
  for (const n of names) {
    const name = typeof n === 'string' ? path.basename(n) : '';
    const from = name && path.join(dir, name);
    if (!from || !fs.existsSync(from)) continue;
    let to = path.join(dest, name);
    for (let i = 1; fs.existsSync(to); i++) to = path.join(dest, `${i}-${name}`);
    try {
      fs.renameSync(from, to);
    } catch {
      try {
        fs.copyFileSync(from, to); // another device or a held file: copy it instead
      } catch {
        continue;
      }
    }
    out.push(to);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}
function saveUpload(dir, rawName, body) {
  let raw = String(rawName || 'file');
  try {
    raw = decodeURIComponent(raw);
  } catch {}
  const name = path.basename(raw).replace(/[^\w.\- ]/g, '_').slice(0, 120) || 'file';
  fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, name);
  for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${i}-${name}`);
  fs.writeFileSync(target, body);
  return { path: target, name: path.basename(target), size: body.length };
}

// Attachments: stored outside the project and exposed to Claude with --add-dir.
app.post(
  '/api/sessions/:id/upload',
  express.raw({ type: () => true, limit: '50mb' }),
  wrap(async (req, res) => {
    const s = getSession(req);
    res.json(saveUpload(path.join(config.dataDir, 'uploads', s.id), req.headers['x-filename'], req.body));
  })
);

// Open a chat's conversation in Claude's own terminal UI (resumed with the same session id),
// and come back to the chat afterwards.
app.post(
  '/api/sessions/:id/terminal',
  wrap(async (req, res) => {
    const s = getSession(req);
    if (s.meta.kind !== 'chat') throw new Error('Not a chat');
    const existing = s.meta.tuiId && store.get(s.meta.tuiId);
    if (existing && existing.running) return res.json({ session: existing.toJSON() });
    if (s.turns > 0) throw new Error('Wait for Claude to finish (or stop it) first');
    await s.stopAndWait();
    const t = store.create({ cwd: s.meta.cwd, kind: 'claude', name: `${s.meta.name} · terminal`, resume: s.meta.claudeSessionId && fs.existsSync(path.join(claudeProjectDir(s.meta.cwd), `${s.meta.claudeSessionId}.jsonl`)) ? s.meta.claudeSessionId : undefined });
    t.meta.customName = true;
    t.meta.parentId = s.id;
    t.meta.tuiFor = s.id;
    t.meta.project = s.meta.project;
    s.meta.tuiId = t.id;
    store.save();
    res.json({ session: t.toJSON() });
  })
);
app.post(
  '/api/sessions/:id/back-to-chat',
  wrap(async (req, res) => {
    const t = getSession(req);
    const chat = t.meta.tuiFor && store.get(t.meta.tuiFor);
    if (!chat) throw new Error('This terminal is not linked to a chat');
    if (!chat.meta.claudeSessionId && t.meta.claudeSessionId) chat.meta.claudeSessionId = t.meta.claudeSessionId;
    store.remove(t.id);
    chat.meta.tuiId = null;
    await new Promise((r) => setTimeout(r, 300));
    chat.resync();
    store.save();
    res.json({ session: chat.toJSON() });
  })
);

app.post(
  '/api/sessions/:id/kill',
  wrap(async (req, res) => {
    getSession(req).kill();
    res.json({ ok: true });
  })
);

app.delete(
  '/api/sessions/:id',
  wrap(async (req, res) => {
    const s = getSession(req);
    const meta = { ...s.meta };
    attention.archived(s);
    store.remove(req.params.id);
    browser.closeTab(req.params.id);
    // Its worktrees go too, unless another chat uses them or they hold uncommitted work.
    const worktrees = worktreesOf(meta).length && req.query.keepWorktrees !== '1' ? await cleanupWorktrees(meta, store.list()) : [];
    res.json({ ok: true, worktrees });
  })
);

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ---------- static UI ----------
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: false, maxAge: '1h' }));
  app.get('*', (req, res) => res.sendFile(path.join(distDir, 'index.html')));
} else {
  app.get('/', (req, res) => res.send('UI not built. Run <code>npm run build</code>.'));
}

// ---------- websocket ----------
const server = http.createServer(app);
// Compress big messages only (the history sent when a chat opens can be megabytes of JSON, which
// shrinks ~10x); streaming deltas stay uncompressed. Level 1 keeps CPU low on small hosts.
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 32 << 20, // room for pasted images
  perMessageDeflate: { threshold: 16 * 1024, zlibDeflateOptions: { level: 1 }, serverNoContextTakeover: true, clientNoContextTakeover: true },
});

function originOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (!['/ws', '/ws/events'].includes(url.pathname) || !isAuthed(req) || !originOk(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (url.pathname === '/ws/events') return handleEvents(ws);
    handleTerminal(ws, url.searchParams.get('id'), +url.searchParams.get('cols'), +url.searchParams.get('rows'));
  });
});

// Pushes the session list whenever it changes, so every open UI stays in sync.
// One-off notices for every open UI (e.g. "a sign-in page opened"), next to the session list.
const uiEvents = new Set();
function emitUi(msg) {
  const data = JSON.stringify(msg);
  for (const ws of uiEvents) if (ws.readyState === 1) ws.send(data);
}

function handleEvents(ws) {
  uiEvents.add(ws);
  ws.on('close', () => uiEvents.delete(ws));
  let timer = null;
  const push = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'sessions', sessions: store.list() }));
    }, 150);
  };
  store.listeners.add(push);
  push();
  // Projects: the list with badges, and which projects changed (open project views refetch).
  const onProject = (msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
  engine.listeners.add(onProject);
  ws.send(JSON.stringify({ t: 'cprojects', projects: engine.list(), changed: [] }));
  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg?.t === 'presence') {
        attention.seen();
        // Projects: the presence line of wakes (here or away, which project or thread is open, local time).
        engine.seen({ tz: msg.tz, hash: msg.hash });
      }
    } catch {}
  });
  const ping = setInterval(() => ws.readyState === 1 && ws.ping(), 25_000);
  ws.on('close', () => {
    store.listeners.delete(push);
    engine.listeners.delete(onProject);
    clearInterval(ping);
    clearTimeout(timer);
  });
}

function handleTerminal(ws, id, cols, rows) {
  const s = store.get(id);
  if (!s) return ws.close(4004, 'no such session');
  if (s.meta.kind === 'chat') return handleChat(ws, s);
  // The newly attached device takes over the size, so the snapshot fits its screen.
  if (cols > 0 && rows > 0) s.resize(cols, rows);
  s.clients.add(ws);
  store.changed();
  ws.send(JSON.stringify({ t: 'snapshot', d: s.snapshot(), cols: s.cols, rows: s.rows, session: s.toJSON() }));

  const ping = setInterval(() => ws.readyState === 1 && ws.ping(), 25_000);
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t === 'i' && typeof msg.d === 'string') {
      s.write(msg.d);
    } else if (msg.t === 'resize') {
      // Most recently active client decides the pty size.
      s.resize(msg.cols, msg.rows);
    }
  });
  ws.on('close', () => {
    clearInterval(ping);
    s.clients.delete(ws);
    store.changed();
  });
}

function handleChat(ws, s) {
  s.clients.add(ws);
  if (s.meta.attention) {
    s.meta.attention = false;
  }
  store.changed();
  ws.send(JSON.stringify(s.snapshot()));
  const ping = setInterval(() => ws.readyState === 1 && ws.ping(), 25_000);
  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    try {
      if (msg.t === 'send') {
        if (!msg.images?.length && /^!\s*\S/.test(msg.text || '')) return s.runShell(msg.text.replace(/^!\s*/, ''));
        if (!(msg.images?.length) && (await s.runLocalCommand(msg.text))) return;
        s.submit(msg);
      }
      else if (msg.t === 'queue_now') await s.sendQueuedNow(msg.id);
      else if (msg.t === 'queue_remove') s.removeQueued(msg.id);
      else if (msg.t === 'perm') s.answerPermission(msg);
      else if (msg.t === 'allow_denied') await s.allowDenied(msg);
      else if (msg.t === 'elicit') s.answerElicit(msg);
      else if (msg.t === 'interrupt') await s.interrupt();
      else if (msg.t === 'mode') await s.setMode(msg.mode);
      else if (msg.t === 'model') await s.setModel(msg.model);
      else if (msg.t === 'stop') s.stop();
      else if (msg.t === 'resume') await s.resume();
      else if (msg.t === 'effort') await s.setEffort(msg.effort);
      else if (msg.t === 'edit') await s.editMessage(msg);
      else if (msg.t === 'retry') await s.retry(msg);
    } catch (e) {
      ws.send(JSON.stringify({ t: 'error', error: e.message }));
    }
  });
  ws.on('close', () => {
    clearInterval(ping);
    s.clients.delete(ws);
    store.changed();
  });
}

// ---------- lifecycle ----------
// Each run is a new chat in the task's folder (optionally its own worktree), named after the task.
if (config.schedules) schedules.startScheduler(async (t) => {
  const project = resolveDir(t.cwd);
  const wt = t.worktree ? await createWorktree(project, t.name) : null;
  const when = new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const s = store.create({ cwd: wt ? wt.path : project, kind: 'chat', name: `${t.name} · ${when}`.slice(0, 80), model: t.model || undefined, permissionMode: t.permissionMode, effort: t.effort || undefined });
  s.meta.customName = true;
  s.meta.project = project;
  s.meta.scheduleId = t.id;
  if (wt) s.meta.worktree = wt;
  s.submit({ text: t.prompt });
  store.save();
  return s.id;
});

await store.ready;
server.listen(config.port, config.host, () => {
  startPrSweep(store);
  startAutofixSweep(store);
  tokenKeeper.start();
  startCleanup();
  startFailoverTimer();
  const h = ['0.0.0.0', '::', ''].includes(config.host) ? '127.0.0.1' : config.host.includes(':') ? `[${config.host}]` : config.host;
  config.internalUrl = `http://${h}:${config.port}`;
  console.log(`claude-web listening on http://${config.host}:${config.port}`);
  console.log(`projects root: ${config.projectsRoot}`);
  if (rootCaseWarning()) console.warn(`warning: CW_PROJECTS_ROOT differs in letter case from your home folder. Use ${rootCaseWarning()} so Claude here and Claude on the host file sessions under the same folder.`);
  console.log(`data dir:      ${config.dataDir}`);
  // Give recent chats that only have their first message as a name a short title, one at a time.
  if (config.autoTitles)
    setTimeout(() => {
      for (const j of store.list().filter((x) => !x.archived).slice(0, 40)) store.get(j.id)?.autoTitle?.();
    }, 5000).unref();
});

let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${sig}: saving sessions and shutting down`);
  store.shutdown();
  tokenKeeper.stop();
  stopAllAdmins();
  browser.shutdown();
  server.close();
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
