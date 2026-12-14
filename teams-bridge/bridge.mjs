#!/usr/bin/env node
// Teams bridge for Claude UI: talk to your agents from a Microsoft Teams chat.
//
// It runs next to the server (same machine or container network) and only makes outbound calls:
// it polls one Teams chat through Microsoft Graph for what you write, and long-polls Claude UI's
// attention feed (/api/bridge/*) for what is waiting on you. Nothing needs to reach it from outside.
//
//   node teams-bridge/bridge.mjs          run (signs in with a device code the first time)
//   node teams-bridge/bridge.mjs chats    list your chats, to pick TEAMS_CHAT_ID
//
// Settings are environment variables; see teams-bridge/README.md.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import path from 'node:path';
import { CHANNEL_SCOPES, Graph } from './graph.mjs';
import { answeredCard, askCard, flowAnswer, flowCard, postCard } from './cards.mjs';
import { HELP, TAG, askHtml, esc, questionAnswer, stepItem, localSigninReply, md, parseCommand, permissionReply, plain, postHtml, replyParts, resolvedHtml, rootHtml, turnWord, withQuote } from './text.mjs';

const env = process.env;
const home = (p) => p.replace(/^~(?=$|\/)/, os.homedir());
const dataDir = home(env.CW_DATA_DIR || '~/.claude-web');
const cfg = {
  tenant: env.TEAMS_TENANT_ID || 'organizations',
  clientId: env.TEAMS_CLIENT_ID || '',
  chatId: env.TEAMS_CHAT_ID || '48:notes',
  // Channel mode: one thread per project or chat. "Team / Channel", or the two ids.
  channel: env.TEAMS_CHANNEL || '',
  teamId: env.TEAMS_TEAM_ID || '',
  channelId: env.TEAMS_CHANNEL_ID || '',
  ui: (env.CLAUDE_UI_URL || `http://127.0.0.1:${env.CW_PORT || 8787}`).replace(/\/$/, ''),
  token: env.CW_BRIDGE_TOKEN || '',
  tokenFile: home(env.CW_BRIDGE_TOKEN_FILE || path.join(dataDir, 'bridge-token')),
  dir: home(env.TEAMS_DATA_DIR || path.join(dataDir, 'teams-bridge')),
  pollMs: Math.max(Number(env.TEAMS_POLL_SECONDS) || 5, 2) * 1000,
  awayMs: (env.TEAMS_AWAY_MINUTES === undefined ? 5 : Number(env.TEAMS_AWAY_MINUTES) || 0) * 60_000,
  allowPermissions: env.TEAMS_ALLOW_PERMISSIONS !== '0',
  defaultProject: env.TEAMS_DEFAULT_PROJECT || '',
  assistant: env.TEAMS_ASSISTANT !== '0',
  cards: env.TEAMS_CARDS !== '0',
  uiUrl: env.TEAMS_UI_LINK || env.CW_PUBLIC_URL || '',
  pingUrl: env.TEAMS_PING_URL || '',
  flowUrl: env.TEAMS_FLOW_URL || '',
  flowChatId: env.TEAMS_FLOW_CHAT_ID || '',
  graphUrl: env.TEAMS_GRAPH_URL,
  loginUrl: env.TEAMS_LOGIN_URL,
  auth: ['auto', 'device', 'browser'].includes(env.TEAMS_AUTH) ? env.TEAMS_AUTH : 'browser',
  redirectUri: env.TEAMS_REDIRECT_URI || 'http://localhost',
};
fs.mkdirSync(cfg.dir, { recursive: true, mode: 0o700 });
if (!cfg.token) {
  try {
    cfg.token = fs.readFileSync(cfg.tokenFile, 'utf8').trim();
  } catch {}
}
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- state (survives restarts) ----------
const STATE_FILE = path.join(cfg.dir, 'state.json');
let st = { sent: {}, items: {}, codes: {}, nextCode: 1, target: null, seen: [], started: false, nonces: {}, waiting: {}, flowSeen: null, flowChat: '', topics: {}, names: {}, threads: {}, assistantRoot: null, turns: {}, roots: {}, links: [] };
try {
  st = { ...st, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
} catch {}
let saveTimer;
const save = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // Keep it small: the last 300 messages and items.
    const trim = (o) => Object.fromEntries(Object.entries(o).slice(-300));
    st.sent = trim(st.sent);
    st.items = trim(st.items);
    st.seen = st.seen.slice(-3000);
    st.threads = trim(st.threads);
    fs.writeFileSync(STATE_FILE, JSON.stringify(st), { mode: 0o600 });
  }, 200);
};

// ---------- Claude UI ----------
async function ui(method, p, body) {
  const res = await fetch(cfg.ui + p, { method, headers: { authorization: `Bearer ${cfg.token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j.error || `HTTP ${res.status}`), { status: res.status });
  return j;
}

let authNoticeKey = '';
async function reportAuth(info) {
  log(`[auth] ${info.message}${info.url && info.state === 'signin-browser' ? `\n  ${info.url}\n  Paste the address the browser ends on in the web UI (Settings > Teams), or run: node teams-bridge/bridge.mjs login` : ''}`);
  // Show sign-in steps in the web UI too, so nobody has to read container logs.
  const key = `${info.state}:${info.code || ''}:${info.url || ''}:${info.state === 'signin-error' ? info.message : ''}`;
  if (key === authNoticeKey) return;
  authNoticeKey = key;
  await ui('POST', '/api/bridge/status', { state: info.state, message: info.message, code: info.code || null, url: info.url || null }).catch(() => {});
}

// ---------- Teams ----------
// Browser sign-in: you paste the address the browser ends on in the web UI (Teams bridge sign-in page),
// or in the terminal with `bridge.mjs login`. The bridge picks it up from Claude UI.
async function waitForReply() {
  try {
    const r = await ui('GET', '/api/bridge/signin-reply?wait=20');
    return r.url || null;
  } catch {
    await new Promise((res) => setTimeout(res, 3000));
    return null;
  }
}
const useChannel = !!(cfg.channel || (cfg.teamId && cfg.channelId));
const graph = new Graph({ scopes: useChannel ? CHANNEL_SCOPES : undefined, tenant: cfg.tenant, clientId: cfg.clientId, tokenFile: path.join(cfg.dir, 'token.json'), graphUrl: cfg.graphUrl, loginUrl: cfg.loginUrl, auth: cfg.auth, redirectUri: cfg.redirectUri, waitForReply, onAuth: reportAuth });
let me = null;

let cardsWork = cfg.cards;
let chan = null; // { team, channel } in channel mode
// What the message being handled is (its thread), so replies and notes land in that thread.
const here = new AsyncLocalStorage();
const topicKey = (t) => (t ? `${t.type}:${t.id}` : '');

/** Channel mode: the thread a message belongs in. `meta.thread` (a target) picks that topic's thread. */
function rootFor(meta, root) {
  if (!chan) return null;
  if (root !== undefined) return root;
  if (meta.thread) return st.topics[topicKey(meta.thread)] || null;
  if (meta.kind === 'assistant') return st.assistantRoot || null;
  return here.getStore()?.root || null;
}

/** A thread's name: the project's name, or the chat's title. */
const threadName = (t) => String(t.name || 'Chat').replace(/\s+/g, ' ').trim().slice(0, 120);
let renameRefused = 0; // when renaming was last refused (no ChannelMessage.ReadWrite); retried hourly

/** Keep a thread's name in step with the chat's title (chats get a proper title after their first turn). */
async function nameThread(t) {
  const key = topicKey(t);
  const id = st.topics[key];
  const name = threadName(t);
  if (!chan || !id || Date.now() - renameRefused < 3600_000 || st.names[key] === name || !t.name) return;
  st.names[key] = name;
  save();
  try {
    await graph.channelRename(chan, id, name);
  } catch (e) {
    if (e.status === 403 || e.status === 401) {
      if (!renameRefused) log('[teams] renaming threads needs ChannelMessage.ReadWrite; trying again hourly.');
      renameRefused = Date.now();
      delete st.names[key]; // try this one again later
    }
  }
}

async function post(html, meta, card, root) {
  root = rootFor(meta, root);
  // Channel mode: a chat's or project's first message opens its thread with a status card on top,
  // and the message goes in as a reply.
  if (chan && !root && meta.thread && meta.kind !== 'root') root = await ensureRoot(meta.thread);
  const subject = chan && !root && meta.thread ? threadName(meta.thread) : undefined;
  const send = (c) => (chan ? graph.channelSend(chan, root, html, c, subject, c ? null : meta.quote) : c ? graph.sendCard(cfg.chatId, c) : graph.send(cfg.chatId, html, meta.quote));
  let m;
  if (card && cardsWork) {
    try {
      m = await send(card);
    } catch (e) {
      // Some tenants refuse cards from users: fall back to formatted text for the rest of this run.
      cardsWork = false;
      log('[teams] cards refused, using text:', e.message);
    }
  }
  if (!m) {
    card = null;
    m = await send(null);
  }
  st.sent[m.id] = { ...meta, html, ...(card ? { card } : {}), ...(chan ? { root } : {}), url: m.webUrl || (chan ? undefined : `https://teams.microsoft.com/l/message/${encodeURIComponent(cfg.chatId)}/${m.id}?context=${encodeURIComponent('{"contextType":"chat"}')}`) };
  if (chan) {
    // A message posted outside any thread starts one: later messages on its topic go under it.
    const thread = root || m.id;
    if (meta.thread) {
      if (!root) {
        st.topics[topicKey(meta.thread)] = m.id;
        st.names[topicKey(meta.thread)] = subject;
      } else await nameThread(meta.thread);
      st.threads[thread] = st.threads[thread] || { target: meta.thread };
    } else if (meta.kind === 'assistant') {
      st.assistantRoot = thread;
      st.threads[thread] = st.threads[thread] || { assistant: true };
    }
  }
  st.seen.push(m.id);
  save();
  return m.id;
}

/** A link that opens a channel thread in Teams. */
const threadUrl = (root) => st.sent[root]?.url || `https://teams.microsoft.com/l/message/${encodeURIComponent(chan.channel)}/${encodeURIComponent(root)}?groupId=${encodeURIComponent(chan.team)}&parentMessageId=${encodeURIComponent(root)}`;

const opening = new Map(); // topic -> promise of its root, so two messages at once open one thread

/**
 * Channel mode: the thread of a chat or project, opened if it doesn't exist yet. Its first post is a
 * status card ("Working: Bash: npm test", "Needs you", "Done") that is edited in place as the chat
 * works. Opening a chat's thread tells Claude UI to report that chat's turns.
 */
async function ensureRoot(target, status, quiet = false) {
  const key = topicKey(target);
  if (st.topics[key]) return st.topics[key];
  if (opening.has(key)) return opening.get(key);
  const p = (async () => {
    if (target.type === 'chat') {
      try {
        // quiet: opened for periodic updates only, which must not turn on its result reports.
        const r = await ui('POST', '/api/bridge/act', { action: 'link', chat: target.id, ...(quiet ? { quiet: true } : {}) });
        status = status || r.status;
        target = { ...target, name: r.target?.name || target.name };
      } catch (e) {
        log('[teams] could not link the chat:', e.message);
      }
    }
    const html = rootHtml(target, status);
    const m = await graph.channelSend(chan, null, html, null, threadName(target));
    st.sent[m.id] = { kind: 'root', target, html, root: null, url: m.webUrl };
    st.topics[key] = m.id;
    st.names[key] = threadName(target);
    st.threads[m.id] = { target };
    st.roots[key] = { msg: m.id, state: status?.state || null, line: status?.line || '', running: status?.running || 0, name: target.name };
    st.seen.push(m.id);
    save();
    return m.id;
  })();
  opening.set(key, p);
  try {
    return await p;
  } finally {
    opening.delete(key);
  }
}

let rootEditRefused = 0; // editing posts needs ChannelMessage.ReadWrite; retried hourly once refused

/** Update the status card at the top of a chat's thread. Same words again change nothing. */
async function setRootStatus(target, status) {
  if (!chan || !status || target.type !== 'chat') return;
  const key = topicKey(target);
  const r = st.roots[key];
  if (!r) return;
  const name = target.name || r.name;
  if (r.state === status.state && r.line === (status.line || '') && r.running === (status.running || 0) && r.name === name) return;
  Object.assign(r, { state: status.state, line: status.line || '', running: status.running || 0, name });
  save();
  if (Date.now() - rootEditRefused < 3600_000) return;
  const html = rootHtml({ ...target, name }, status);
  try {
    await graph.channelEdit(chan, r.msg, null, html, null);
    if (st.sent[r.msg]) st.sent[r.msg].html = html;
  } catch (e) {
    if (e.status === 403 || e.status === 401) {
      if (!rootEditRefused) log('[teams] updating the status card at the top of a thread needs ChannelMessage.ReadWrite; trying again hourly.');
      rootEditRefused = Date.now();
    } else log('[teams] could not update a status card:', e.message);
  }
}

/** A chat was archived or deleted in Claude UI: its thread goes (or, if deleting is refused, says so). */
async function removeThread(target) {
  const key = topicKey(target);
  const root = st.topics[key];
  if (!root) return;
  delete st.topics[key];
  delete st.roots[key];
  delete st.names[key];
  delete st.threads[root];
  save();
  try {
    await graph.channelDelete(chan, root);
  } catch {
    await graph.channelSend(chan, root, `${TAG} 🗄 This chat was archived in Claude UI. Replies here no longer reach it.`).catch(() => {});
  }
}

async function ping(title, text, url) {
  if (!cfg.pingUrl) return;
  try {
    // The shape Teams Workflows' "Post to a chat when a webhook request is received" template reads:
    // a message with an Adaptive Card. Its post comes from the Workflows bot, so your phone rings.
    const card = { type: 'AdaptiveCard', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', version: '1.4', body: [{ type: 'TextBlock', text: title, weight: 'Bolder', wrap: true }, { type: 'TextBlock', text: String(text).slice(0, 500), wrap: true }], ...(url ? { actions: [{ type: 'Action.OpenUrl', title: 'Open in Teams', url }] } : {}) };
    await fetch(cfg.pingUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'message', title, text: String(text).slice(0, 500), attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }] }) });
  } catch (e) {
    log('[ping] failed:', e.message);
  }
}

// Reactions on your messages: 👀 while it's being worked on, ✅ once the answer is back (or at once
// for answers to requests). Tenants that only know the old reactions get 👍.
const SEEN = '👀';
const DONE = '✅';
async function react(messageId, emoji = DONE, whereOverride) {
  const h = here.getStore();
  const where = whereOverride || (chan ? { chan, root: h?.msgId === messageId ? h.msgRoot : null } : cfg.chatId);
  try {
    await graph.react(where, messageId, emoji);
    return true;
  } catch {
    try {
      if (emoji !== DONE) return false; // 👀 is a nicety; 👍 would read as done
      await graph.react(where, messageId, 'like');
      return true;
    } catch {
      return false;
    }
  }
}

/** Mark a message as being worked on, until `key`'s answer arrives (see done()). */
async function working(messageId, key) {
  const h = here.getStore();
  const where = chan ? { chan, root: h?.msgId === messageId ? h.msgRoot : null } : cfg.chatId;
  const ok = await react(messageId, SEEN, where);
  (st.waiting[key] = st.waiting[key] || []).push({ id: messageId, where });
  st.waiting[key] = st.waiting[key].slice(-10);
  save();
  return ok;
}

/** The answer for `key` arrived: 👀 becomes ✅ on the messages that waited for it. */
async function done(key) {
  const list = st.waiting[key];
  if (!list?.length) return;
  delete st.waiting[key];
  save();
  for (const w of list) {
    await graph.react(w.where, w.id, SEEN, false).catch(() => {});
    await react(w.id, DONE, w.where);
  }
}

/** The project or chat a request or update is about. */
function targetOf(x) {
  // A project thread you follow in Teams has a thread of its own.
  const own = x.session?.teams || x.teams;
  if (own?.id) return { type: 'chat', id: own.id, name: own.name };
  const p = x.session?.project || x.project;
  if (p?.id) return { type: 'project', id: p.id, name: p.name };
  if (x.session?.id) return { type: 'chat', id: x.session.id, name: x.session.name };
  return null;
}

const targetName = (t) => (t ? `${t.type === 'project' ? 'project ' : ''}${t.name}` : 'nobody yet');

// ---------- what is waiting on you ----------
let lastSeen = 0; // the web UI was last used at
const held = new Map(); // item id -> item, waiting until you are away from the web UI
const away = () => !cfg.awayMs || Date.now() - lastSeen > cfg.awayMs;

async function sendAsk(item) {
  if (st.items[item.id]) return;
  const code = st.nextCode++;
  st.codes[code] = item.id;
  // Several questions: asked one at a time (Question 1 of N), answers sent together at the end.
  const steps = item.kind === 'question' && (item.questions || []).length > 1;
  st.items[item.id] = { code, kind: item.kind, open: true, msg: null, ...(item.kind === 'question' ? { item: { ...item } } : {}), ...(steps ? { step: 0, answers: {} } : {}), ...(item.local ? { local: item.local } : {}) };
  const shown = steps ? stepItem(item, 0) : item;
  const id = await post(askHtml(shown, code, cfg), { kind: 'ask', item: item.id, thread: targetOf(item), ...(steps ? { step: 0 } : {}) }, askCard(shown, code, cfg));
  st.items[item.id].msg = id;
  if (chan) st.items[item.id].thread = st.sent[id].root || id;
  save();
  const t = targetOf(item);
  if (chan && t?.type === 'chat') await setRootStatus(t, { state: 'waiting', line: item.kind === 'question' ? item.questions?.[0]?.question : item.kind === 'signin' ? `Sign in to ${item.server}` : `Wants to use ${item.tool}${item.detail ? `: ${item.detail.split('\n')[0].slice(0, 120)}` : ''}`, running: 0 });
  if (await sendFlow(steps ? { ...shown, id: item.id } : item, steps ? 0 : null)) return; // the workflow's card rings the phone
  await ping(`${item.session?.name || item.project?.name || 'An agent'} needs you`, item.question || item.questions?.[0]?.question || item.detail || item.tool || item.server || '', st.sent[id]?.url);
}

async function onAsk(item) {
  if (st.items[item.id]) return;
  if (away()) await sendAsk(item);
  else held.set(item.id, item);
}

async function onResolved(ev) {
  held.delete(ev.id);
  const it = st.items[ev.id];
  if (!it || !it.open) return;
  it.open = false;
  save();
  const sent = it.msg && st.sent[it.msg];
  if (!sent) return;
  if (chan && sent.thread?.type === 'chat' && st.roots[topicKey(sent.thread)]?.state === 'waiting') await setRootStatus(sent.thread, { state: 'working', line: `Answered: ${ev.answer}`, running: 0 });
  let edited = false;
  try {
    if (chan) await graph.channelEdit(chan, it.msg, sent.root, sent.card ? null : resolvedHtml(sent.html, ev.answer, ev.by), sent.card ? answeredCard(sent.card, ev.answer, ev.by) : null);
    else if (sent.card) await graph.editCard(cfg.chatId, it.msg, answeredCard(sent.card, ev.answer, ev.by));
    else await graph.edit(cfg.chatId, it.msg, resolvedHtml(sent.html, ev.answer, ev.by));
    edited = true;
  } catch {
    // Editing can be refused (policy, old message, no ChannelMessage.ReadWrite).
  }
  // Several questions: the earlier questions' messages are marked answered too (best effort).
  for (const mid of (it.stepMsgs || []).filter((x) => x !== it.msg)) {
    const m = st.sent[mid];
    if (!m) continue;
    try {
      if (chan) await graph.channelEdit(chan, mid, m.root, m.card ? null : resolvedHtml(m.html, ev.answer, ev.by), m.card ? answeredCard(m.card, ev.answer, ev.by) : null);
      else if (m.card) await graph.editCard(cfg.chatId, mid, answeredCard(m.card, ev.answer, ev.by));
      else await graph.edit(cfg.chatId, mid, resolvedHtml(m.html, ev.answer, ev.by));
    } catch {}
  }
  // A quote reply to the request with the answer: when you answered with a button or in the web UI
  // (in channel mode, always then), or when the request couldn't be marked. Not when you just replied
  // in Teams yourself: your reply and its ✅ already say it.
  const typed = ev.by === 'bridge' && !it.viaFlow;
  if (typed ? chan || edited : edited && !chan) return;
  const quote = { id: it.msg, preview: plain(sent.html).replace(/\s+/g, ' ').trim(), user: me ? { id: me.id, displayName: me.displayName } : null };
  const line = `${TAG} ✓ ${ev.by === 'bridge' ? '' : 'In the web UI: '}${esc(ev.answer)}`;
  const where = chan ? sent.root || it.msg : undefined;
  await post(line, { kind: 'note', quote }, null, where).catch(() => post(line, { kind: 'note' }, null, where));
}

async function onEvent(ev) {
  if (env.TEAMS_DEBUG) log('[event]', JSON.stringify(ev).slice(0, 300));
  if (ev.type === 'ask') return onAsk(ev.item);
  if (ev.type === 'resolved') return onResolved(ev);
  if (ev.type === 'thread') return onThread(ev);
  if (ev.type === 'update') return onUpdate(ev);
  if (ev.type === 'archived') return chan && removeThread({ type: 'chat', id: ev.session.id });
  if (ev.type === 'status') return chan && setRootStatus({ type: 'chat', id: ev.session.id, name: ev.session.name }, ev.status);
  // You wrote to it from Teams and wait for its answer: that answer is posted even while you use the web UI.
  const key = ev.type === 'post' ? `project:${ev.project?.id}` : ev.type === 'turn' ? `chat:${ev.session.id}` : 'assistant';
  const asked = !!st.waiting[key]?.length || !!st.expect?.[key];
  if (st.expect?.[key] && (ev.type === 'post' || (ev.type === 'turn' && (ev.isError || !ev.running)))) delete st.expect[key];
  if (ev.type === 'assistant' || ev.type === 'post' || ev.type === 'turn') await done(key);
  if (ev.type === 'assistant') return post(`${TAG} ${md(ev.text)}${takeLinks()}`, { kind: 'assistant' });
  if (chan && ev.type === 'turn') return reportChannelTurn(ev, asked);
  if (ev.type === 'notify' || ((ev.type === 'post' || ev.type === 'turn') && ((chan && asked) || (!ev.off && (away() || ev.follow))))) {
    const target = ev.type === 'post' ? { type: 'project', id: ev.project.id, name: ev.project.name } : { type: 'chat', id: ev.session.id, name: ev.session.name };
    const meta = { kind: 'target', target, thread: chan ? targetOf(ev) || target : undefined };
    if (ev.type === 'turn') return reportTurn(ev, meta);
    const id = await post(postHtml(ev), meta, postCard(ev, cfg));
    await ping(target.name, ev.text, st.sent[id]?.url);
  }
}

/**
 * The Assistant pointed you to a chat's or project's thread (or passed your words to it): the thread
 * opens if needed, and its link goes under the Assistant's reply.
 */
async function onThread(ev) {
  if (ev.follow) return onFollow(ev);
  if (!chan) return;
  const root = await ensureRoot(ev.target, ev.status, !!ev.quiet);
  if (ev.status) await setRootStatus(ev.target, ev.status);
  // Your words were passed on: its answer is for you, so it is posted in its thread even while you use the web UI.
  if (ev.sent) {
    (st.expect ||= {})[topicKey(ev.target)] = true;
    save();
  }
  if (ev.via === 'assistant' && !st.links.some((l) => l.root === root)) {
    st.links.push({ root, name: ev.target.name, type: ev.target.type });
    save();
  }
}

/**
 * You followed a chat in Teams (/teams in Claude UI, or asked the Assistant or the chat to keep you
 * posted), or stopped. Following opens its thread with a note that says so; its results then go
 * there even while you use the web UI. Stopping says so in the thread, which stays.
 */
async function onFollow(ev) {
  const t = ev.target;
  if (ev.follow === 'off') {
    if (chan && !st.topics[topicKey(t)]) return;
    return post(`${TAG} 🔕 Stopped following <b>${esc(t.name)}</b>${ev.by === 'the Assistant' ? ' (through the Assistant)' : ''}. Replies here still reach it, and requests that need you still come here while you're away.`, { kind: 'note', thread: chan ? t : undefined });
  }
  if (chan) {
    await ensureRoot(t, ev.status);
    if (ev.status) await setRootStatus(t, ev.status);
  }
  const what = t.type === 'project' ? "The coordinator's posts" : 'Its results';
  const id = await post(`${TAG} 🔔 Following <b>${esc(t.name)}</b>${ev.by === 'the Assistant' ? ' (through the Assistant)' : ''}. ${what} come here, even while you use the web UI. Reply here to write to it. Say "stop updating me" here, or /teams off in Claude UI, to stop.`, { kind: 'target', target: t, thread: chan ? t : undefined });
  const url = chan ? threadUrl(st.topics[topicKey(t)]) : st.sent[id]?.url;
  if (url) await ui('POST', '/api/bridge/act', { action: 'teams_url', ...(t.type === 'project' ? { project: t.id } : { chat: t.id }), url }).catch(() => {});
}

/**
 * A periodic status update (/teams update every 15m): what the chat (or project) is running and what
 * not, posted in its thread. It never rings the phone, and opening its thread for it doesn't turn on
 * the chat's result reports.
 */
async function onUpdate(ev) {
  const t = ev.target;
  if (chan) {
    await ensureRoot(t, ev.status, true);
    if (ev.status) await setRootStatus(t, ev.status);
  }
  const every = ev.every >= 60 && ev.every % 60 === 0 ? `${ev.every / 60} h` : `${ev.every} min`;
  const lines = String(ev.text || '').split('\n').map((l) => esc(l)).join('<br>');
  await post(`${TAG} ⏱ <b>${esc(ev.name || t.name)}</b> · update (every ${every}):<br>${lines}`, { kind: 'target', target: t, thread: chan ? t : undefined });
}

/** The thread links waiting to go under the Assistant's next reply. */
function takeLinks() {
  if (!chan || !st.links?.length) return '';
  const out = st.links.map((l) => `→ <a href="${esc(threadUrl(l.root))}">${esc(l.name)}</a> (${l.type === 'project' ? "the project's" : "the chat's"} thread)`);
  st.links = [];
  save();
  return `<br><br>${out.join('<br>')}`;
}

/**
 * Channel mode: a chat's turn. The status card at the top of its thread always follows it. A reply in
 * the thread only when it is meant for you: its answer to what you wrote there, or its final result
 * (while you are away from the web UI). Steps in between stay on the card.
 */
async function reportChannelTurn(ev, asked) {
  const target = { type: 'chat', id: ev.session.id, name: ev.session.name };
  const finished = ev.isError || !ev.running;
  const status = ev.status || { state: ev.isError ? 'error' : finished ? 'done' : 'working', line: ev.text?.split('\n')[0] || '', running: ev.running || 0 };
  const text = (ev.text || '').trim();
  st.turns ||= {};
  const last = st.turns[target.id];
  // Followed: its results come even while you use the web UI (a project thread's every post is one).
  // Stopped (/teams off): only answers to what you wrote here; the card still follows it.
  const shouldPost = (asked || (!ev.off && finished && (away() || ev.follow))) && !(ev.followUp && !text && !finished) && !(last && last.text === text && text && !asked);
  if (shouldPost) {
    await post(postHtml(ev), { kind: 'target', target, thread: target }, postCard(ev, cfg));
    st.turns[target.id] = { text };
    save();
  } else if (!st.topics[topicKey(target)]) return;
  // A project thread's post can come mid-turn: its own status says whether it is still working.
  await setRootStatus(target, finished && !ev.projectThread ? { ...status, state: ev.isError ? 'error' : 'done', running: 0 } : status);
}

/**
 * A chat's turn report. A chat stops a turn each time a background agent or monitor wakes it, so
 * while background tasks run there is one live message per chat, edited in place (edits don't
 * notify). A new message, which notifies, comes when the chat has finished (nothing left running)
 * or failed. The same words again never post twice.
 */
async function reportTurn(ev, meta, root = undefined) {
  st.turns ||= {};
  const sid = ev.session.id;
  const last = st.turns[sid];
  const lastSent = last && st.sent[last.msg];
  // A follow-up turn that wrote nothing: only the heading of what's posted may change.
  const quiet = ev.followUp && !ev.isError && !(ev.text || '').trim();
  const text = quiet ? last?.text || '' : ev.text || '';
  const now = { ...ev, text };
  const finished = ev.isError || !ev.running;
  const remember = (msg, live) => {
    st.turns[sid] = { msg, text, name: ev.session.name, isError: !!ev.isError, running: ev.running || 0, live };
    save();
  };
  const newMsg = async (live) => remember(await post(postHtml(now), meta, postCard(now, cfg), root), live);

  if (last?.live && lastSent) {
    if (!finished) {
      // Still working: the live message shows the latest words.
      if (text !== last.text || ev.session.name !== last.name || (ev.running || 0) !== last.running) {
        await editTurn(last, now);
        remember(last.msg, true);
      }
      return;
    }
    if (text === last.text && !!ev.isError === last.isError) {
      // Finished with nothing new: mark the live message finished, and say so in a short reply to it (that notifies).
      await editTurn(last, now);
      remember(last.msg, false);
      const quote = { id: last.msg, preview: plain(postHtml(now)).replace(/\s+/g, ' ').trim(), user: me ? { id: me.id, displayName: me.displayName } : null };
      const line = `${TAG} <b>${esc(ev.session.name)}</b> ${turnWord(now)}.`;
      await post(line, { ...meta, quote }, null, root).catch(() => post(line, meta, null, root));
      return;
    }
    // Finished with new words: the live message becomes an earlier update, and the result comes as a new message.
    await editTurn(last, { ...ev, text: last.text, isError: last.isError, running: 0, earlier: true });
    return newMsg(false);
  }
  if (quiet && !lastSent) return;
  if (lastSent && text === last.text && !!ev.isError === last.isError) {
    // The same words again: update the heading of what's posted (a new title, say), never post it again.
    if (ev.session.name !== last.name || (ev.running || 0) !== last.running) await editTurn(last, now);
    remember(last.msg, !finished);
    return;
  }
  return newMsg(!finished);
}

/** Edit a posted turn report in place. Failures leave the old one (better than posting it again). */
async function editTurn(last, ev) {
  const sent = st.sent[last.msg];
  if (!sent) return;
  const html = postHtml(ev);
  const card = sent.card ? postCard(ev, cfg) : null;
  try {
    if (chan) await graph.channelEdit(chan, last.msg, sent.root, card ? null : html, card);
    else if (card) await graph.editCard(cfg.chatId, last.msg, card);
    else await graph.edit(cfg.chatId, last.msg, html);
    Object.assign(sent, { html, ...(card ? { card } : {}) });
  } catch (e) {
    log('[teams] could not update a turn message:', e.message);
  }
}

async function uiLoop() {
  let seq = null;
  for (;;) {
    try {
      if (seq === null) {
        const a = await ui('GET', '/api/bridge/attention');
        lastSeen = a.lastSeen || 0;
        const open = new Set(a.items.map((i) => i.id));
        // Anything we showed as open that was answered while we were down.
        for (const [id, it] of Object.entries(st.items)) if (it.open && !open.has(id)) await onResolved({ id, answer: 'answered', by: 'ui' });
        for (const item of a.items) await onAsk(item);
        seq = a.seq || 0;
      }
      const r = await ui('GET', `/api/bridge/events?after=${seq}&wait=25`);
      lastSeen = r.lastSeen || lastSeen;
      if (r.seq < seq) {
        seq = null; // the server restarted: start over from the open list
        continue;
      }
      for (const ev of r.events) {
        try {
          await onEvent(ev);
        } catch (e) {
          log('[event] failed:', ev.type, e.message);
        }
      }
      seq = r.seq;
    } catch (e) {
      log('[ui]', e.message);
      if (e.status === 401) log('[ui] wrong bridge token: set CW_BRIDGE_TOKEN or CW_BRIDGE_TOKEN_FILE');
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

// Held requests go out once you have been away from the web UI for TEAMS_AWAY_MINUTES.
async function flushHeld() {
  if (!held.size || !away()) return;
  for (const [id, item] of [...held]) {
    held.delete(id);
    await sendAsk(item).catch((e) => log('[ask] failed:', e.message));
  }
}

// ---------- what you write ----------
async function answer(itemId, text, msgId, forStep = null) {
  const it = st.items[itemId];
  if (!it) return post(`${TAG} I don't know that request.`, { kind: 'note' });
  if (!it.open) return post(`${TAG} That one was already answered.`, { kind: 'note' });
  if (it.kind === 'question' && it.answers && !/^(skip|\/skip|no answer)$/i.test(text.trim())) return answerStep(itemId, text, msgId, forStep);
  const body = { id: itemId, text };
  if (it.kind === 'permission' || it.kind === 'plan' || it.kind === 'signin') {
    if (!cfg.allowPermissions && it.kind !== 'signin') return post(`${TAG} Approving from Teams is turned off. Answer it in the web UI.`, { kind: 'note' });
    const r = permissionReply(text);
    if (!r && cfg.assistant) return toAssistant(text, msgId, `[Context] Replying in Teams to request #${it.code} (id ${itemId}).`);
    if (!r) return post(`${TAG} Reply <b>yes</b>${it.kind === 'permission' ? ', <b>always</b>' : ''} or <b>no</b>.`, { kind: 'note' });
    if (it.kind === 'signin' && r.behavior !== 'deny' && (it.local === 'sso' || it.local === 'form')) return post(`${TAG} ${it.local === 'sso' ? 'Reply with the address the sign-in page ended on (it starts with http://localhost).' : 'Reply with the code from the encrypt page.'}`, { kind: 'note' });
    if (it.kind === 'signin') body.behavior = r.behavior === 'deny' ? 'decline' : 'accept';
    else Object.assign(body, r);
  } else if (/^(skip|\/skip|no answer)$/i.test(text.trim()) && it.kind === 'question') {
    body.behavior = 'deny';
  }
  try {
    const r = await ui('POST', '/api/bridge/answer', body);
    if (r.already) {
      it.open = false;
      save();
      return post(`${TAG} That one was already answered.`, { kind: 'note' });
    }
    if (msgId) await react(msgId);
  } catch (e) {
    await post(`${TAG} Couldn't answer that: ${esc(e.message)}`, { kind: 'note' });
  }
}

/** Post question k of a several-question request (its own message, so a reply to it answers it). */
async function postStep(itemId) {
  const it = st.items[itemId];
  const shown = stepItem(it.item, it.step);
  const id = await post(askHtml(shown, it.code, cfg), { kind: 'ask', item: itemId, thread: targetOf(it.item), step: it.step }, askCard(shown, it.code, cfg), chan ? it.thread : undefined);
  it.stepMsgs = [...(it.stepMsgs || [it.msg].filter(Boolean)), id];
  it.msg = id; // the one marked answered at the end (earlier steps are marked too)
  save();
  await sendFlow({ ...shown, id: itemId }, it.step);
}

/**
 * One answer to a several-question request, like Claude Code's "Question 2 of 4": keep it, ask the
 * next one, and send them all together once the last is answered. "back" asks the previous one again;
 * a reply to an earlier question's message changes that answer. Several lines answering every
 * question at once (the old way) still work on the first one.
 */
async function answerStep(itemId, text, msgId, forStep) {
  const it = st.items[itemId];
  const qs = it.item?.questions || [];
  const t = String(text || '').trim();
  const where = chan ? it.thread : undefined;
  // Sent already: Claude has the answers; the request closes when Claude UI says so.
  if (it.submitted || it.step >= qs.length) return post(`${TAG} Your answers were sent; Claude has them.`, { kind: 'note' }, null, where);
  if (/^(back|\/back|previous|prev)$/i.test(t)) {
    if (it.step > 0) it.step--;
    if (msgId) await react(msgId);
    return postStep(itemId);
  }
  // A reply to another question's message (earlier, or later after "back") answers that question.
  if (forStep != null && forStep !== it.step && qs[forStep]) {
    const v = questionAnswer(qs[forStep], t);
    if (!v) return post(`${TAG} Reply with a number or your own words.`, { kind: 'note' }, null, where);
    it.answers[qs[forStep].question] = v;
    save();
    if (msgId) await react(msgId);
    return post(`${TAG} Question ${forStep + 1}: <b>${esc(v)}</b>. Still on question ${it.step + 1} of ${qs.length}.`, { kind: 'note' }, null, where);
  }
  // The old way, every answer at once on its own line: only when each line is a number or an
  // option's label, so a few lines of your own words stay one answer to this question.
  const lines = t.split(/\n/).map((x) => x.trim()).filter(Boolean);
  const picks = (q, l) => /^\d+(\s*,\s*\d+)*$/.test(l) || (q.options || []).some((o) => o.label.toLowerCase() === l.toLowerCase());
  if (it.step === 0 && lines.length === qs.length && qs.every((q, i) => picks(q, lines[i]))) {
    qs.forEach((q, i) => (it.answers[q.question] = questionAnswer(q, lines[i])));
    it.step = qs.length;
  } else {
    const v = questionAnswer(qs[it.step], t);
    if (!v) return post(`${TAG} Reply with a number or your own words.`, { kind: 'note' }, null, where);
    it.answers[qs[it.step].question] = v;
    it.step++;
  }
  save();
  if (it.step < qs.length) {
    if (msgId) await react(msgId);
    return postStep(itemId);
  }
  try {
    const r = await ui('POST', '/api/bridge/answer', { id: itemId, answers: Object.fromEntries(qs.map((q) => [q.question, it.answers[q.question] || ''])) });
    if (r.already) {
      it.open = false;
      save();
      return post(`${TAG} That one was already answered.`, { kind: 'note' });
    }
    it.submitted = true;
    save();
    if (msgId) await react(msgId);
  } catch (e) {
    it.step = qs.length - 1; // let the last answer be given again
    save();
    await post(`${TAG} Couldn't answer that: ${esc(e.message)}`, { kind: 'note' });
  }
}

/**
 * Finish a sign-in whose link only opens on the server: the localhost address the phone ended on, or
 * the code from the encrypt page. Never passed to the Assistant or a chat.
 */
async function finishLocal(itemId, reply, msgId) {
  try {
    const r = await ui('POST', '/api/bridge/answer', { ...(itemId ? { id: itemId } : {}), ...reply });
    if (r.ok) {
      if (msgId) await react(msgId);
      return;
    }
    await post(`${TAG} ${esc(r.note || "That didn't finish the sign-in.")}${r.sealUrl ? `<br><a href="${esc(r.sealUrl)}">Open the new link</a>` : ''}`, { kind: 'note' });
  } catch (e) {
    await post(`${TAG} Couldn't finish the sign-in: ${esc(e.message)}`, { kind: 'note' });
  }
}

async function sendTo(target, text, msgId) {
  try {
    const r = target.type === 'project' ? await ui('POST', '/api/bridge/act', { action: 'project_send', project: target.id, text }) : await ui('POST', '/api/bridge/act', { action: 'send', chat: target.id, text });
    st.target = r.target || target;
    save();
    const reacted = msgId && (await working(msgId, topicKey(st.target)));
    if (chan && r.target?.type === 'chat' && r.status) {
      await setRootStatus(r.target, r.status);
      // Busy: it reads your message when its current step ends. Say what it is doing meanwhile.
      if (r.busy) return post(`${TAG} ⏳ <b>${esc(r.target.name)}</b> is busy${r.status.line ? `: ${esc(r.status.line)}` : ''}. Your message is queued, and it answers here when this step ends.`, { kind: 'note' });
    }
    if (!reacted) await post(`${TAG} Sent to ${esc(targetName(st.target))}.`, { kind: 'note' });
  } catch (e) {
    await post(`${TAG} Couldn't send to ${esc(targetName(target))}: ${esc(e.message)}`, { kind: 'note' });
  }
}

/** Plain words go to the Assistant (a Haiku chat in Claude UI), which works out what you mean. */
async function toAssistant(text, msgId, context) {
  if (chan) {
    const root = here.getStore()?.root;
    if (root) {
      st.assistantRoot = root;
      st.threads[root] = { ...(st.threads[root] || {}), assistant: true };
    }
  }
  try {
    await ui('POST', '/api/bridge/act', { action: 'assistant', text, ...(context ? { context } : {}) });
    if (msgId) await working(msgId, 'assistant');
  } catch (e) {
    await post(`${TAG} Couldn't reach the Assistant: ${esc(e.message)}`, { kind: 'note' });
  }
}

const openAsks = () => Object.entries(st.items).filter(([, it]) => it.open);

async function defaultTarget() {
  if (st.target) return st.target;
  const s = await ui('POST', '/api/bridge/act', { action: 'status' });
  const projects = (s.projects || []).filter((p) => !p.archived);
  const pick = cfg.defaultProject ? projects.find((p) => p.name.toLowerCase() === cfg.defaultProject.toLowerCase() || p.id === cfg.defaultProject) : projects.length === 1 ? projects[0] : null;
  return pick ? { type: 'project', id: pick.id, name: pick.name } : null;
}

async function handle(msg) {
  const ref = (msg.attachments || []).find((a) => a.contentType === 'messageReference');
  // A quote reply: the quoted message travels with your words (as a blockquote on top), so whoever
  // reads it knows what you replied to. Commands and answers to requests use your words alone.
  const { quote, text } = replyParts(msg, st.sent);
  if (!text) return;
  const full = withQuote(quote, text);
  // A localhost sign-in's address or encrypted code goes straight to the server, never to an agent.
  const asked = ref && st.sent[ref.id]?.kind === 'ask' ? st.sent[ref.id].item : null;
  const local = localSigninReply(text, openAsks().some(([, it]) => it.local === 'sso'));
  if (local) return finishLocal(asked && st.items[asked]?.local ? asked : null, local, msg.id);
  // A reply to one of our messages answers it, or continues that conversation.
  if (ref && st.sent[ref.id]) {
    const s = st.sent[ref.id];
    if (s.kind === 'ask') return answer(s.item, text, msg.id, s.step ?? null);
    if (s.kind === 'target') return sendTo(s.target, full, msg.id);
    if (s.kind === 'assistant') return toAssistant(full, msg.id);
  }
  // Partway through several questions: a plain reply answers the next one (after the first, you know
  // what is being asked). Chat mode; in channel mode the thread routing below does the same.
  // Only when it is the one open request and the words are not a command (/… or #N …).
  if (!chan && !/^[/#]/.test(text.trim())) {
    const open = openAsks();
    if (open.length === 1 && open[0][1].answers && open[0][1].step > 0 && !open[0][1].submitted) return answer(open[0][0], text, msg.id);
  }
  if (chan && msg.root && !text.startsWith('/')) {
    // A reply in a thread: it belongs to that thread's project or chat (or the Assistant).
    const th = st.threads[msg.root];
    if (th?.target) {
      const open = openAsks().filter(([, it]) => it.thread === msg.root);
      const short = /^\S+$/.test(text.trim());
      if (open.length === 1 && short && (permissionReply(text) || /^\d+$/.test(text.trim()))) return answer(open[0][0], text, msg.id);
      if (open.length === 1 && open[0][1].kind === 'question') return answer(open[0][0], text, msg.id);
      return sendTo(th.target, full, msg.id);
    }
    if (cfg.assistant) return toAssistant(full, msg.id);
  }
  const c = parseCommand(text);
  switch (c.cmd) {
    case 'answer': {
      const id = st.codes[c.code];
      if (!id) return post(`${TAG} There's no #${c.code}.`, { kind: 'note' });
      return answer(id, c.text, msg.id);
    }
    case 'help':
    case 'unknown':
      return post(HELP, { kind: 'note' });
    case 'new': {
      if (!c.folder || !c.text) return post(`${TAG} Write it as <b>/new folder: what to do</b>.`, { kind: 'note' });
      try {
        const r = await ui('POST', '/api/bridge/act', { action: 'new_chat', folder: c.folder, text: c.text });
        st.target = r.target;
        const root = chan && here.getStore()?.root;
        if (root) {
          // This thread is now that chat's: its questions and result come here, and replies go to it.
          // Set before anything else is awaited, so a question the chat asks at once lands here too.
          st.topics[topicKey(r.target)] = root;
          st.threads[root] = { target: r.target };
        }
        await working(msg.id, topicKey(r.target));
        save();
        return post(`${TAG} Started <b>${esc(r.target.name)}</b>. I'll tell you when it finishes; plain text now goes there.`, { kind: 'target', target: r.target });
      } catch (e) {
        return post(`${TAG} Couldn't start it: ${esc(e.message)}`, { kind: 'note' });
      }
    }
    case 'project': {
      if (!c.project) return post(`${TAG} Write it as <b>/project name: message</b>.`, { kind: 'note' });
      if (!c.text) return switchTo(c.project, 'project');
      return sendTo({ type: 'project', id: c.project, name: c.project }, c.text, msg.id);
    }
    case 'to':
      return switchTo(c.name);
    case 'status': {
      const s = await ui('POST', '/api/bridge/act', { action: 'status' });
      const lines = [`${TAG} <b>Status</b> · plain text goes to ${esc(targetName(st.target))}`];
      for (const p of (s.projects || []).filter((x) => !x.archived)) lines.push(`• <b>${esc(p.name)}</b>: ${p.coordinatorWorking ? 'coordinator working, ' : ''}${Object.entries(p.byStatus || {}).map(([k, v]) => `${v} ${k}`).join(', ') || 'no threads'}${p.needsUser ? `, <b>${p.needsUser} need you</b>` : ''}`);
      for (const ch of s.busyChats || []) lines.push(`• Chat <b>${esc(ch.name)}</b>: working`);
      lines.push(`${s.waiting} request(s) waiting on you${s.waiting ? ' (/waiting)' : ''}.`);
      return post(lines.join('<br>'), { kind: 'note' });
    }
    case 'waiting': {
      const a = await ui('GET', '/api/bridge/attention');
      if (!a.items.length) return post(`${TAG} Nothing is waiting on you.`, { kind: 'note' });
      for (const item of a.items) {
        const it = st.items[item.id];
        if (!it) await sendAsk(item);
        else if (it.answers) await postStep(item.id);
        else await post(askHtml(item, it.code, cfg), { kind: 'ask', item: item.id, thread: targetOf(item) }, askCard(item, it.code, cfg));
      }
      return;
    }
    case 'folders': {
      const f = await ui('POST', '/api/bridge/act', { action: 'folders' });
      return post(`${TAG} Folders:<br>${(f.projects || []).slice(0, 30).map((x) => `• ${esc(x.name)}`).join('<br>')}`, { kind: 'note' });
    }
    case 'stop': {
      const name = c.name || (st.target?.type === 'chat' ? st.target.id : '');
      if (!name) return post(`${TAG} Which chat? <b>/stop name</b>`, { kind: 'note' });
      try {
        const r = await ui('POST', '/api/bridge/act', { action: 'stop', chat: name });
        return post(`${TAG} ${esc(r.target?.name || name)}: ${esc(r.note || 'stopped')}`, { kind: 'note' });
      } catch (e) {
        return post(`${TAG} ${esc(e.message)}`, { kind: 'note' });
      }
    }
    default: {
      // A bare "yes" / "2" with exactly one open request answers it.
      const open = openAsks();
      // With the Assistant on, only a one-word reply takes this shortcut; anything longer goes to the Assistant.
      const short = !cfg.assistant || /^\S+$/.test(c.text.trim());
      if (open.length === 1 && short && (permissionReply(c.text) || /^\d+$/.test(c.text.trim()))) return answer(open[0][0], c.text, msg.id);
      if (cfg.assistant) return toAssistant(withQuote(quote, c.text), msg.id);
      const t = await defaultTarget().catch(() => null);
      if (!t) return post(`${TAG} Who should get this? Use <b>/project name: …</b>, <b>/new folder: …</b> or <b>/to name</b>.`, { kind: 'note' });
      return sendTo(t, withQuote(quote, c.text), msg.id);
    }
  }
}

async function switchTo(name, only) {
  if (!name) return post(`${TAG} Plain text goes to ${esc(targetName(st.target))}.`, { kind: 'note' });
  const s = await ui('POST', '/api/bridge/act', { action: 'status' });
  const lower = name.toLowerCase();
  const p = (s.projects || []).find((x) => x.id === name || x.name.toLowerCase() === lower) || (s.projects || []).filter((x) => x.name.toLowerCase().includes(lower))[0];
  if (p) st.target = { type: 'project', id: p.id, name: p.name };
  else if (only !== 'project') st.target = { type: 'chat', id: name, name };
  else return post(`${TAG} No project "${esc(name)}".`, { kind: 'note' });
  save();
  return post(`${TAG} Plain text now goes to ${esc(targetName(st.target))}.`, { kind: 'target', target: st.target });
}

/** The newest messages: the chat's, or in channel mode the channel's threads and their replies (with .root). */
async function readMessages() {
  if (!chan) return (await graph.recent(cfg.chatId, 20)).value || [];
  const out = [];
  const old = Date.now() - 2 * 86400_000; // threads quiet for two days are left alone
  for (const m of (await graph.channelRecent(chan, 20)).value || []) {
    out.push({ ...m, root: null });
    for (const x of m.replies || []) if (Date.parse(x.createdDateTime) > old) out.push({ ...x, root: m.id });
  }
  return out;
}

/** Channel mode: find the team and channel from TEAMS_CHANNEL ("Team / Channel") or the ids. */
async function findChannel() {
  if (cfg.teamId && cfg.channelId) return { team: cfg.teamId, channel: cfg.channelId };
  const [tn, cn] = cfg.channel.split('/').map((x) => x.trim().toLowerCase());
  const teams = (await graph.teams()).value || [];
  const team = teams.find((t) => t.id === tn || t.displayName.toLowerCase() === tn);
  if (!team) throw new Error(`No team "${tn}" among yours: ${teams.map((t) => t.displayName).join(', ')}`);
  const chs = (await graph.channels(team.id)).value || [];
  const ch = chs.find((c) => c.id === cn || c.displayName.toLowerCase() === (cn || 'general'));
  if (!ch) throw new Error(`No channel "${cn}" in ${team.displayName}: ${chs.map((c) => c.displayName).join(', ')}`);
  return { team: team.id, channel: ch.id, name: `${team.displayName} / ${ch.displayName}` };
}

async function teamsLoop() {
  for (;;) {
    try {
      const msgs = (await readMessages()).filter((m) => m.messageType === 'message' && !m.deletedDateTime).sort((a, b) => Date.parse(a.createdDateTime) - Date.parse(b.createdDateTime));
      const seen = new Set(st.seen);
      if (!st.started) {
        // First run: everything already in the chat is history.
        st.seen.push(...msgs.map((m) => m.id));
        st.started = true;
        save();
        await post(`${TAG} Connected. ${chan ? 'Each project and chat gets its own thread here. Start a new post to talk to the Assistant: it answers in short and links the thread of the chat you asked about, where that chat answers you itself.' : "I'll post here when something needs you."}<br>${HELP.split('<br>').slice(1).join('<br>')}`, { kind: 'note' });
      } else {
        for (const m of msgs) {
          if (seen.has(m.id) || st.sent[m.id]) continue;
          st.seen.push(m.id);
          save();
          // In channel mode the workflow may answer as a reply in the request's thread.
          if (chan && !m.from?.user && cfg.flowUrl && (await flowReply(m))) continue;
          if (!m.from?.user || (me && m.from.user.id !== me.id)) continue; // only you
          try {
            await here.run({ root: chan ? m.root || m.id : null, msgId: m.id, msgRoot: m.root || null }, () => handle(m));
          } catch (e) {
            log('[teams] handling failed:', e.message);
            await post(`${TAG} Something went wrong: ${esc(e.message)}`, { kind: 'note' }).catch(() => {});
          }
        }
      }
      await flushHeld();
    } catch (e) {
      log('[teams]', e.message);
      if (e.status === 404 || e.status === 403) log(`[teams] can't read chat ${cfg.chatId}. Run "node teams-bridge/bridge.mjs chats" and set TEAMS_CHAT_ID.`);
    }
    await new Promise((r) => setTimeout(r, cfg.pollMs));
  }
}

// ---------- buttons through a Teams workflow ----------
// Graph posts as you, so its cards can't have working buttons. A Teams workflow can: the bridge posts
// the card to the workflow's webhook (outbound), the workflow shows it in your chat with the Workflows
// bot and waits, and then posts what you tapped back into that chat as "cw:{…}", which the bridge reads.
async function sendFlow(item, step = null) {
  if (!cfg.flowUrl) return false;
  const nonce = crypto.randomBytes(12).toString('base64url');
  const it = st.items[item.id];
  const sent = it?.msg && st.sent[it.msg];
  const graphBase = 'https://graph.microsoft.com/v1.0';
  const reply = sent
    ? {
        msgId: it.msg,
        preview: plain(sent.html).replace(/\s+/g, ' ').trim(),
        user: me ? { id: me.id, displayName: me.displayName, userIdentityType: 'aadUser' } : null,
        url: chan ? `${graphBase}/teams/${chan.team}/channels/${chan.channel}/messages/${it.thread || it.msg}/replies` : `${graphBase}/chats/${encodeURIComponent(cfg.chatId)}/messages`,
      }
    : null;
  const card = flowCard(item, nonce, cfg, reply);
  if (!card) return false;
  try {
    const res = await fetch(cfg.flowUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        type: 'message',
        attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }],
        // Where the workflow can post the answer: as a reply in the request's channel thread.
        ...(chan ? { reply: { team: chan.team, channel: chan.channel, message: st.items[item.id]?.thread || null } } : {}),
      }) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    st.nonces[nonce] = { id: item.id, at: Date.now(), ...(step != null ? { step } : {}) };
    save();
    return true;
  } catch (e) {
    log('[flow] posting the card failed:', e.message);
    return false;
  }
}

/** Find the chat with the Workflows bot: TEAMS_FLOW_CHAT_ID, or the 1:1 chat whose last message came from it. */
async function flowChat() {
  if (cfg.flowChatId) return cfg.flowChatId;
  if (st.flowChat) return st.flowChat;
  const r = await graph.chats();
  const c = (r.value || []).find((x) => /workflows|power automate|flow/i.test(x.lastMessagePreview?.from?.application?.displayName || ''));
  if (c) {
    st.flowChat = c.id;
    save();
    log(`[flow] reading answers from chat ${c.id}`);
  }
  return st.flowChat;
}

function parseFlow(text) {
  // The workflow's "✅ Yes" card carries what you tapped as base64 in a hidden line.
  const b64 = /cw64:([A-Za-z0-9+/=_-]{8,})/.exec(text);
  if (b64) {
    try {
      return JSON.parse(Buffer.from(b64[1], 'base64').toString('utf8'));
    } catch {
      return null;
    }
  }
  const i = text.indexOf('cw:');
  if (i < 0) return null;
  const a = text.indexOf('{', i);
  const b = text.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try {
    return JSON.parse(text.slice(a, b + 1));
  } catch {
    return null;
  }
}

/** A "cw:{…}" line the workflow posted with what you tapped. True when it was one. */
async function flowReply(m) {
  const d = parseFlow(`${plain(m.body?.content)} ${(m.attachments || []).map((a) => (typeof a.content === 'string' ? a.content : JSON.stringify(a.content || ''))).join(' ')}`);
  if (!d) return false;
  // Only answers that carry the secret of a card the bridge posted count.
  const n = st.nonces[d.cw];
  if (!n) return true;
  delete st.nonces[d.cw];
  save();
  const it = st.items[n.id];
  if (it) it.viaFlow = true;
  const text = it ? flowAnswer(n.step != null ? stepItem(it.item || {}, n.step) : it.item || {}, d) : null;
  if (text) await here.run({ root: it.thread || null, msgId: null, msgRoot: null }, () => answer(n.id, text, null, n.step ?? null));
  return true;
}

async function flowLoop() {
  // Only for older workflows that post "cw:" lines or "✅" cards in the Workflows chat. Workflows that
  // send the button's quote reply (Send a Microsoft Graph HTTP request) need no extra reading.
  if (!cfg.flowUrl || !cfg.flowChatId) return;
  for (;;) {
    try {
      const id = await flowChat();
      if (id) {
        const r = await graph.recent(id, 20);
        const msgs = (r.value || []).filter((m) => m.messageType === 'message' && !m.deletedDateTime).sort((a, b) => Date.parse(a.createdDateTime) - Date.parse(b.createdDateTime));
        if (!st.flowSeen) st.flowSeen = msgs.map((m) => m.id); // history
        const seen = new Set(st.flowSeen);
        for (const m of msgs) {
          if (seen.has(m.id)) continue;
          st.flowSeen.push(m.id);
          save();
          await flowReply(m);
        }
        st.flowSeen = st.flowSeen.slice(-200);
      }
      // Forget secrets of cards nobody tapped within a week.
      for (const [k, v] of Object.entries(st.nonces)) if (Date.now() - v.at > 7 * 86400_000) delete st.nonces[k];
    } catch (e) {
      log('[flow]', e.message);
    }
    await new Promise((r) => setTimeout(r, cfg.pollMs));
  }
}

// ---------- main ----------
async function main() {
  if (!cfg.clientId) {
    console.error('Set TEAMS_CLIENT_ID (and TEAMS_TENANT_ID) to your Entra app registration. See teams-bridge/README.md.');
    process.exit(1);
  }
  if (process.argv[2] === 'login') {
    // Sign in from a terminal: open the link anywhere, paste back the address the browser ends on.
    const rl = (await import('node:readline')).createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q) => new Promise((r) => rl.question(q, r));
    for (;;) {
      console.log(`\nOpen this link in a browser where you can sign in with your work account:\n\n${graph.browserStart()}\n`);
      console.log(`After signing in, the browser tries to open ${cfg.redirectUri}/?code=… and shows an error page. That's expected.`);
      const reply = await ask('Paste that whole address here: ');
      try {
        await graph.browserFinish(reply);
        const who = await graph.me();
        console.log(`Signed in as ${who.displayName}. A running bridge picks this up within a few seconds.`);
        break;
      } catch (e) {
        console.log(`\n${e.message}`);
      }
    }
    rl.close();
    return;
  }
  if (process.argv[2] === 'channels') {
    for (const t of (await graph.teams()).value || []) for (const c of (await graph.channels(t.id)).value || []) console.log(`${t.displayName} / ${c.displayName}`);
    console.log('\nSet TEAMS_CHANNEL to one of these ("Team / Channel").');
    return;
  }
  if (process.argv[2] === 'chats') {
    const r = await graph.chats();
    for (const c of r.value || []) {
      const who = (c.members || []).map((m) => m.displayName).filter(Boolean).join(', ');
      console.log(`${c.id}\t${c.chatType}\t${c.topic || who || '(no name)'}`);
    }
    console.log('\nYour own "chat with yourself" is 48:notes (the default).');
    return;
  }
  // Claude UI writes the token on its first start, which may be just after ours: wait for it.
  for (let i = 0; !cfg.token; i++) {
    try {
      cfg.token = fs.readFileSync(cfg.tokenFile, 'utf8').trim();
    } catch {}
    if (cfg.token) break;
    if (i % 30 === 0) log(`Waiting for Claude UI's bridge token at ${cfg.tokenFile} (or set CW_BRIDGE_TOKEN)…`);
    await new Promise((res) => setTimeout(res, 2000));
  }
  me = await graph.me();
  if (useChannel) chan = await findChannel();
  // Saved state belongs to one chat or channel: moving to another starts fresh there (history,
  // "Connected", threads). Requests still open are posted again in the new place.
  const where = chan ? `channel:${chan.team}/${chan.channel}` : `chat:${cfg.chatId}`;
  if ((st.where || (st.started ? `chat:${st.chat || '48:notes'}` : where)) !== where) {
    Object.assign(st, { started: false, topics: {}, names: {}, threads: {}, roots: {}, links: [], assistantRoot: null, seen: [], sent: {}, waiting: {} });
    for (const it of Object.values(st.items)) it.open = false;
    st.items = {};
  }
  st.where = where;
  save();
  log(`signed in as ${me.displayName}; ${chan ? `channel ${chan.name || chan.channel}` : `chat ${cfg.chatId}`}; Claude UI ${cfg.ui}`);
  await reportAuth({ state: 'ok', message: `Teams bridge connected as ${me.displayName}.` });
  graph.keepAlive();
  await Promise.all([uiLoop(), teamsLoop(), flowLoop()]);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

