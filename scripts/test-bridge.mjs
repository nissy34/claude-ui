#!/usr/bin/env node
// End-to-end checks for the Teams bridge (teams-bridge/) against the scripted fake CLI and a fake
// Microsoft Graph + sign-in server. Starts Claude UI and the bridge in a temp folder, then plays
// the person in the Teams chat. Run: node scripts/test-bridge.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Graph } from '../teams-bridge/graph.mjs';
import { sealFor } from '../server/loopback-signin.js';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bridge-'));
const port = 19000 + Math.floor(Math.random() * 500);
const gport = port + 600;
const base = `http://127.0.0.1:${port}`;
const ssoPort = port + 1200; // a stand-in MCP sign-in page on localhost that redirects to SSO
const formPort = port + 1300; // a stand-in localhost username/password page
const sealPort = port + 1400; // serves docs/seal.html, as GitHub Pages would
const repo = path.join(tmp, 'projects', 'demo');
fs.mkdirSync(repo, { recursive: true });
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'], { cwd: repo });
execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: 'pw',
  CW_DATA_DIR: path.join(tmp, 'data'),
  CW_PROJECTS_ROOT: path.join(tmp, 'projects'),
  CW_CLAUDE_BIN: path.join(here, 'fake-claude.mjs'),
  CW_BROWSER: '0',
  CW_AUTO_TITLES: '0',
  CW_PROJECT_BATCH_QUIET_MS: '300',
  CW_PROJECT_BATCH_MAX_MS: '1500',
  CW_BRIDGE_STATUS_MS: '300',
  CW_TEAMS_UPDATE_MINUTE_MS: '1000', // "every 5 minutes" = every 5 seconds here
  CW_TEAMS_UPDATE_TICK_MS: '300',
  FAKE_CLAUDE_LOG: path.join(tmp, 'fake.log'),
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  CW_SEAL_URL: `http://127.0.0.1:${sealPort}/seal.html`,
};
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET']) delete env[k];

let failures = 0;
let passes = 0;
const check = (cond, msg, extra) => {
  if (cond) {
    passes++;
    console.log(`  ok   ${msg}`);
  } else {
    failures++;
    console.log(`  FAIL ${msg}`, extra !== undefined ? JSON.stringify(extra).slice(0, 800) : '');
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15_000, label = 'condition') {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ---------- fake Graph + login ----------
const ME = { id: 'user-me', displayName: 'Test Person' };
const chat = []; // messages, oldest first
const flowMsgs = []; // the chat with the Workflows bot
const chan = []; // channel threads: { ...message, replies: [] }
const flowCards = []; // cards posted to the workflow's webhook
const pings = []; // phone pings
const flowRaw = []; // whole workflow webhook payloads
const reactions = [];
const edits = [];
let tokenCalls = 0;
let challenge = '';
let refuseCards = false; // a tenant that doesn't let users post cards // PKCE challenge from the sign-in link the bridge made
let refreshes = 0;
let n = 0;
const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const graph = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    // Device code sign-in is blocked, as in many company tenants: the bridge falls back to the browser.
    if (p === '/ping') {
      pings.push(JSON.parse(data).attachments[0].content);
      return json(res, 202, {});
    }
    if (p === '/flow') {
      flowRaw.push(JSON.parse(data));
      flowCards.push(JSON.parse(data).attachments[0].content);
      return json(res, 202, {});
    }
    if (p.endsWith('/oauth2/v2.0/devicecode')) return json(res, 400, { error: 'invalid_request', error_description: 'AADSTS50199: device code flow is blocked by policy' });
    if (p.endsWith('/oauth2/v2.0/token')) {
      const f = new URLSearchParams(data);
      if (f.get('grant_type') === 'refresh_token') {
        refreshes++;
        return json(res, 200, { access_token: `at-r${refreshes}`, refresh_token: `rt-${refreshes}`, expires_in: 3600 });
      }
      if (f.get('grant_type') === 'authorization_code') {
        tokenCalls++;
        const ok = f.get('code') === 'good-code' && f.get('redirect_uri') === 'http://localhost' && crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') === challenge;
        if (!ok) return json(res, 400, { error: 'invalid_grant', error_description: 'bad code or verifier' });
        return json(res, 200, { access_token: 'at-1', refresh_token: 'rt-0', expires_in: 3600 });
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (!/^Bearer at-/.test(req.headers.authorization || '')) return json(res, 401, { error: { message: 'no token' } });
    if (p === '/v1.0/me') return json(res, 200, ME);
    if (p === '/v1.0/me/joinedTeams') return json(res, 200, { value: [{ id: 'T1', displayName: 'Eng' }] });
    if (p === '/v1.0/teams/T1/channels') return json(res, 200, { value: [{ id: 'C1', displayName: 'General' }, { id: 'C2', displayName: 'Claude' }] });
    if (p.startsWith('/v1.0/teams/T1/channels/C2/messages')) {
      const parts = p.slice('/v1.0/teams/T1/channels/C2/messages'.length).split('/').filter(Boolean);
      if (parts.at(-1) === 'setReaction') return json(res, 204, {});
      if (parts.at(-1) === 'softDelete') {
        const top = chan.find((x) => x.id === parts[0]);
        if (top) top.deletedDateTime = new Date().toISOString();
        return json(res, top ? 204 : 404, {});
      }
      if (!parts.length && req.method === 'GET') return json(res, 200, { value: [...chan].reverse() });
      const b = data ? JSON.parse(data) : {};
      const mk = () => ({ id: `c${++n}`, webUrl: `https://teams.microsoft.com/l/message/C2/c${n}`, subject: b.subject || null, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { user: { id: ME.id } }, body: b.body, attachments: b.attachments || [], bot: true, replies: [] });
      if (!parts.length && req.method === 'POST') {
        const m = mk();
        chan.push(m);
        return json(res, 201, m);
      }
      const top = chan.find((x) => x.id === parts[0]);
      if (!top) return json(res, 404, { error: { message: 'no thread' } });
      if (parts[1] === 'replies' && parts.length === 2 && req.method === 'POST') {
        const m = mk();
        delete m.replies;
        top.replies.push(m);
        return json(res, 201, m);
      }
      if (req.method === 'PATCH') {
        const m = parts[2] ? top.replies.find((x) => x.id === parts[2]) : top;
        if (b.subject !== undefined) m.subject = b.subject;
        if (b.body) Object.assign(m, { body: b.body, attachments: b.attachments || [] });
        return json(res, 204, {});
      }
    }
    let m;
    if ((m = /^\/v1\.0\/chats\/([^/]+)\/messages$/.exec(p))) {
      if (req.method === 'GET' && m[1] === 'flow-chat') return json(res, 200, { value: [...flowMsgs].reverse() });
      if (req.method === 'GET') return json(res, 200, { value: [...chat].reverse().slice(0, Number(url.searchParams.get('$top')) || 20) });
      const b = JSON.parse(data);
      if (refuseCards && b.attachments?.length) return json(res, 403, { error: { message: 'cards not allowed' } });
      const msg = { id: `m${++n}`, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { user: { id: ME.id } }, body: b.body, attachments: b.attachments || [], bot: true };
      chat.push(msg);
      return json(res, 201, msg);
    }
    if ((m = /^\/v1\.0\/chats\/([^/]+)\/messages\/([^/]+)\/(setReaction|unsetReaction)$/.exec(p))) {
      const emoji = JSON.parse(data).reactionType;
      if (m[3] === 'setReaction') reactions.push(m[2], `${m[2]}:${emoji}`);
      else reactions.push(`${m[2]}:-${emoji}`);
      return json(res, 204, {});
    }
    if ((m = /^\/v1\.0\/chats\/([^/]+)\/messages\/([^/]+)$/.exec(p)) && req.method === 'PATCH') {
      const msg = chat.find((x) => x.id === m[2]);
      if (!msg) return json(res, 404, { error: { message: 'gone' } });
      const up = JSON.parse(data);
      msg.body = up.body;
      msg.attachments = up.attachments || [];
      edits.push(m[2]);
      return json(res, 204, {});
    }
    json(res, 404, { error: { message: `no route ${req.method} ${p}` } });
  });
});

// ---------- stand-in localhost sign-in pages (what an MCP server on the machine would run) ----------
const ssoHits = []; // callbacks the SSO page got: { code, state, cookie }
const formHits = []; // username/password posts the form page got
const readBody = (req) => new Promise((r) => {
  let d = '';
  req.on('data', (c) => (d += c));
  req.on('end', () => r(d));
});
const ssoServer = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/login') {
    res.writeHead(302, { 'set-cookie': 'flow=f123; HttpOnly', location: `https://idp.example/authorize?state=st9&redirect_uri=${encodeURIComponent(`http://localhost:${ssoPort}/callback`)}` });
    return res.end();
  }
  if (u.pathname === '/callback') {
    ssoHits.push({ code: u.searchParams.get('code'), state: u.searchParams.get('state'), cookie: req.headers.cookie || '' });
    const ok = u.searchParams.get('state') === 'st9' && /flow=f123/.test(req.headers.cookie || '');
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html' });
    return res.end(ok ? '<p>Signed in, you can close this tab.</p>' : '<p>Bad state</p>');
  }
  res.writeHead(404).end();
});
const loginPage = (err = '') => `<html><body>${err ? `<p class="err">${err}</p>` : ''}<form method="post" action="/login"><input type="hidden" name="csrf" value="tok42"><label for="u">Username</label><input id="u" name="username"><label for="p">Password</label><input id="p" type="password" name="password"><button>Sign in</button></form></body></html>`;
const formServer = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/login' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sess=s77' });
    return res.end(loginPage());
  }
  if (u.pathname === '/login' && req.method === 'POST') {
    const f = new URLSearchParams(await readBody(req));
    formHits.push({ username: f.get('username'), password: f.get('password'), csrf: f.get('csrf'), cookie: req.headers.cookie || '' });
    if (f.get('username') === 'nissan' && f.get('password') === 's3cret!' && f.get('csrf') === 'tok42' && /sess=s77/.test(req.headers.cookie || '')) {
      res.writeHead(302, { location: '/done' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(loginPage('Wrong username or password'));
  }
  if (u.pathname === '/done') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end('<p>Signed in.</p>');
  }
  res.writeHead(404).end();
});
const sealServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(fs.readFileSync(path.join(root, 'docs', 'seal.html')));
});
const unesc = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"');
const hrefIn = (m, re) => {
  for (const x of textOf(m).matchAll(/href="([^"]+)"/g)) if (re.test(unesc(x[1]))) return unesc(x[1]);
  return null;
};

/** The person writes in the chat, optionally as a reply to one of the bridge's messages. */
function say(text, replyTo) {
  const id = `u${++n}`;
  chat.push({ id, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { user: { id: ME.id } }, body: { contentType: 'html', content: replyTo ? `<attachment id="${replyTo}"></attachment><p>${text}</p>` : `<p>${text}</p>` }, attachments: replyTo ? [{ id: replyTo, contentType: 'messageReference' }] : [] });
  return id;
}
const botMsgs = () => chat.filter((m) => m.bot);
const textOf = (m) => m.body.content + (m.attachments || []).map((a) => (a.contentType === 'application/vnd.microsoft.card.adaptive' ? a.content : '')).join('');
const findBot = (re) => botMsgs().find((m) => re.test(textOf(m)));
const lastBot = () => botMsgs().at(-1);

// ---------- processes ----------
let server;
let bridge;
let cookie = '';
const bridgeLog = [];
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || 'GET', headers: { 'content-type': 'application/json', cookie, ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok && !opts.allowError) throw new Error(`${p}: ${j.error || res.status}`);
  return opts.allowError ? { status: res.status, ...j } : j;
}

async function main() {
  await new Promise((r) => graph.listen(gport, '127.0.0.1', r));
  await new Promise((r) => ssoServer.listen(ssoPort, '127.0.0.1', r));
  await new Promise((r) => formServer.listen(formPort, '127.0.0.1', r));
  await new Promise((r) => sealServer.listen(sealPort, '127.0.0.1', r));
  server = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
  server.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));
  await until(async () => fetch(base + '/api/me').then(() => true).catch(() => false), 15_000, 'server');
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw' }) });
  cookie = login.headers.get('set-cookie').split(';')[0];

  console.log('Graph defaults');
  {
    const g = new Graph({ tenant: 't', clientId: 'c', tokenFile: path.join(tmp, 'none.json'), graphUrl: undefined, loginUrl: undefined });
    check(g.o.loginUrl === 'https://login.microsoftonline.com' && g.o.graphUrl === 'https://graph.microsoft.com/v1.0' && g.browserStart().startsWith('https://login.microsoftonline.com/t/'), 'unset URLs keep the Microsoft defaults (no undefined/ links)');
  }
  console.log('Bridge API is locked');
  const tokenFile = path.join(env.CW_DATA_DIR, 'bridge-token');
  check(fs.existsSync(tokenFile), 'a bridge token is generated');
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  check((await api('/api/bridge/attention', { headers: { cookie: '' }, allowError: true })).status === 401, 'no token: refused');
  check((await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}`, origin: 'http://evil' }, allowError: true })).status === 403, 'a browser page: refused');
  const first = (await api('/api/sessions')).sessions.find((x) => x.name === 'Assistant');
  check(first?.pinned, 'the Assistant chat exists and is pinned from the start', first);
  check(first?.permissionMode === 'auto', 'the Assistant starts in Auto mode', first);
  const empty = await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } });
  check(Array.isArray(empty.items) && empty.items.length === 0, 'nothing is waiting at start');

  console.log('Start the bridge: device code is blocked, so browser sign-in with a pasted address');
  bridge = spawn(process.execPath, [path.join(root, 'teams-bridge', 'bridge.mjs')], {
    env: { ...env, CLAUDE_UI_URL: base, CW_BRIDGE_TOKEN_FILE: tokenFile, TEAMS_DATA_DIR: path.join(tmp, 'teams'), TEAMS_CLIENT_ID: 'client', TEAMS_TENANT_ID: 'tenant', TEAMS_GRAPH_URL: `http://127.0.0.1:${gport}/v1.0`, TEAMS_LOGIN_URL: `http://127.0.0.1:${gport}`, TEAMS_POLL_SECONDS: '2', TEAMS_AWAY_MINUTES: '0', TEAMS_AUTH: 'auto', TEAMS_ASSISTANT: '0', TEAMS_CARDS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bridge.stdout.on('data', (d) => (bridgeLog.push(String(d)), process.env.VERBOSE && process.stdout.write(`[bridge] ${d}`)));
  bridge.stderr.on('data', (d) => (bridgeLog.push(String(d)), process.stderr.write(`[bridge] ${d}`)));
  const signin = await until(async () => {
    const r = await api('/api/bridge-status');
    return r.status?.state === 'signin-browser' && r.status;
  }, 20_000, 'browser sign-in link');
  const link = new URL(signin.url);
  challenge = link.searchParams.get('code_challenge');
  check(link.pathname.endsWith('/tenant/oauth2/v2.0/authorize') && link.searchParams.get('redirect_uri') === 'http://localhost' && link.searchParams.get('code_challenge_method') === 'S256' && /Chat\.ReadWrite/.test(link.searchParams.get('scope')), 'a PKCE sign-in link with the localhost redirect', signin.url);
  const bs = await api('/api/bridge-status');
  check(bs.enabled && bs.token === token, 'Settings > Teams gets the state and the bridge token');
  check((await api('/api/bridge-signin', { method: 'POST', body: { url: 'hello' }, allowError: true })).status === 400, 'a pasted non-address is refused');
  await api('/api/bridge-signin', { method: 'POST', body: { url: `http://localhost/?code=good-code&state=wrong` } });
  await until(async () => (await api('/api/bridge-status')).status?.state === 'signin-error', 10_000, 'state mismatch error');
  check(true, 'an address from another sign-in is rejected with a message');
  await api('/api/bridge-signin', { method: 'POST', body: { url: `http://localhost/?code=good-code&state=${link.searchParams.get('state')}&session_state=x` } });
  await until(() => findBot(/Connected/), 20_000, 'connected message');
  check(true, 'pasting the address signs in; the bridge posts "Connected" in the chat');
  const st = await api('/api/bridge-status');
  check(st.status?.state === 'ok', 'Claude UI knows the bridge state', st);
  check(fs.existsSync(path.join(tmp, 'teams', 'token.json')) && (fs.statSync(path.join(tmp, 'teams', 'token.json')).mode & 0o077) === 0, 'Microsoft tokens are stored private (600)');

  console.log('/new starts a chat; a permission prompt reaches Teams; a reply answers it');
  say('/new demo: @@ask Bash {"command":"ls -la"}');
  const perm = await until(() => findBot(/Bash[\s\S]*ls -la[\s\S]*Reply to this message/), 15_000, 'permission message');
  check(/Reply to this message/.test(perm.body.content), 'the prompt says how to answer');
  check(findBot(/Started <b>/), 'the bridge confirms the new chat');
  const answerMsg = say('yes', perm.id);
  await until(() => /Answered: allowed/.test(chat.find((m) => m.id === perm.id).body.content), 15_000, 'prompt marked answered');
  check(true, 'the prompt is edited to show the answer');
  await until(() => reactions.includes(`${answerMsg}:✅`), 5000, 'answer reaction');
  check(true, 'your answer gets a ✅');
  const done = await until(() => findBot(/finished:[\s\S]*answer: allowed/), 15_000, 'turn finished message');
  check(done, 'a finished turn of a chat started from Teams is reported');
  const sessions = (await api('/api/sessions')).sessions;
  const sid = sessions.find((s) => s.cwd === fs.realpathSync(repo))?.id;
  check(sid, 'the chat runs in the demo folder', sessions.map((s) => s.cwd));

  console.log('A turn that says the same thing again updates the posted message');
  const sameWords = () => botMsgs().filter((m) => /Same words here/.test(textOf(m)) && /finished/.test(textOf(m)));
  say('@@say Same words here');
  await until(() => sameWords().length === 1, 15_000, 'first finished message');
  await api(`/api/sessions/${sid}`, { method: 'PATCH', body: { name: 'Renamed demo chat' } });
  say('@@say Same words here');
  await until(() => sameWords().some((m) => /Renamed demo chat(<\/b>)? finished/.test(textOf(m))), 15_000, 'finished message renamed');
  await sleep(2500);
  check(sameWords().length === 1, 'the same words again edit the one message (new title) instead of posting it again', sameWords().map(textOf));

  console.log('Background agents: "update" until they end, and only the new words after');
  const repoMsgs = (re) => botMsgs().filter((m) => re.test(textOf(m)));
  say('@@say Agent started, checking.<br>@@bgtask 2500 The agent found it.');
  const upd = await until(() => repoMsgs(/Agent started, checking\./)[0], 15_000, 'update message');
  check(/update \(a background task is still running\)/.test(textOf(upd)) && !/finished/.test(textOf(upd)), 'a turn with a background agent still running says "update", not "finished"', textOf(upd));
  const follow = await until(() => repoMsgs(/The agent found it\./)[0], 15_000, 'follow-up message');
  check(/finished/.test(textOf(follow)) && !/Agent started, checking/.test(textOf(follow)), "the follow-up turn says finished and doesn't repeat the earlier report", textOf(follow));
  say('@@say Quiet agent running.<br>@@bgtask 2500');
  const q1 = await until(() => repoMsgs(/Quiet agent running\./)[0], 15_000, 'quiet update');
  check(/still running/.test(textOf(q1)), 'the quiet one starts as an update');
  await until(() => /finished/.test(textOf(chat.find((m) => m.id === q1.id))), 15_000, 'quiet update marked finished');
  await sleep(2500);
  check(repoMsgs(/Quiet agent running\./).length === 1, 'an agent ending with nothing to say turns that update into "finished" in place', repoMsgs(/Quiet agent running\./).map(textOf));
  check(botMsgs().some((m) => /Renamed demo chat<\/b> finished\.$/.test(m.body.content) && (m.attachments || []).some((a) => a.contentType === 'messageReference' && a.id === q1.id)), 'and a short "finished." reply to it notifies you');
  const before2 = botMsgs().length;
  say('@@say Two agents running.<br>@@bgtask 1500 First agent done.<br>@@bgtask 4000 Both agents done.');
  const live = await until(() => repoMsgs(/Two agents running\./)[0], 15_000, 'live message');
  await until(() => /First agent done\./.test(textOf(chat.find((m) => m.id === live.id))), 15_000, 'live message edited');
  check(/still running/.test(textOf(chat.find((m) => m.id === live.id))), 'while an agent still runs, the next report edits the same live message');
  const fin = await until(() => repoMsgs(/Both agents done\./)[0], 15_000, 'final message');
  check(fin.id !== live.id && /finished/.test(textOf(fin)) && !/still running/.test(textOf(chat.find((m) => m.id === live.id))), 'the result comes as a new message, and the live one stops saying "still running"');
  check(botMsgs().length - before2 === 2, 'two messages for the whole run: the live one and the result', botMsgs().slice(before2).map(textOf));

  console.log('Plain text goes to the same chat; #code answers a question');
  say('@@ask AskUserQuestion {"questions":[{"question":"Colour?","header":"Colour","multiSelect":false,"options":[{"label":"Red","description":"warm"},{"label":"Blue","description":"cool"}]}]}');
  const q = await until(() => findBot(/Colour\?[\s\S]*2\. Blue[\s\S]*Reply to this message/), 15_000, 'question message');
  check(q, 'the question shows numbered options');
  say('#2 2');
  await until(() => findBot(/answer: allowed \{"Colour\?":"Blue"\}/), 15_000, 'question answered with Blue');
  check(true, '"#2 2" answers Blue');

  console.log('Several questions: one at a time (Question 1 of 3), answers sent together');
  {
    const qs3 = { questions: [
      { question: 'Database?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: 'server' }, { label: 'SQLite', description: 'file' }] },
      { question: 'Platforms?', header: 'Platforms', multiSelect: true, options: [{ label: 'Web', description: '' }, { label: 'iOS', description: '' }, { label: 'Android', description: '' }] },
      { question: 'Sign-in?', header: 'Sign-in', multiSelect: false, options: [{ label: 'Email link', description: '' }, { label: 'SSO', description: '' }] },
    ] };
    say(`@@ask AskUserQuestion ${JSON.stringify(qs3)}`);
    const s1 = await until(() => findBot(/Question 1 of 3[\s\S]*Database\?/), 15_000, 'question 1 of 3');
    check(!/Platforms\?/.test(textOf(s1)), 'the first message shows only the first question', textOf(s1));
    check(/one at a time/.test(textOf(s1)), 'it says the questions come one at a time and go together');
    say('2', s1.id);
    const s2 = await until(() => findBot(/Question 2 of 3[\s\S]*Platforms\?/), 15_000, 'question 2 of 3');
    const askedQs = () => fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.asked === 'AskUserQuestion' && /Database/.test(JSON.stringify(x.answer || '')));
    check(askedQs().length === 0, 'nothing reaches Claude after the first answer');
    say('1, 3', s2.id);
    const s3 = await until(() => findBot(/Question 3 of 3[\s\S]*Sign-in\?/), 15_000, 'question 3 of 3');
    // A plain reply (no quote) partway through answers the next question; "back" asks the last one again.
    say('back');
    await until(() => botMsgs().filter((m) => /Question 2 of 3/.test(textOf(m))).length === 2, 15_000, 'back to question 2');
    check(true, '"back" asks question 2 again');
    say('2', s3.id);
    await until(() => findBot(/Question 3: <b>SSO<\/b>\. Still on question 2 of 3/), 15_000, 'later answer kept');
    check(true, 'a reply to a later question after "back" answers that question, not the current one');
    say('Web, iOS');
    await until(() => botMsgs().filter((m) => /Question 3 of 3/.test(textOf(m))).length === 2, 15_000, 'question 3 again');
    // Changing an earlier answer by replying to its message.
    say('Postgres', s1.id);
    await until(() => findBot(/Question 1: <b>Postgres<\/b>/), 15_000, 'changed answer');
    check(true, 'a reply to an earlier question changes that answer');
    say('Magic link');
    await until(() => findBot(/answer: allowed \{"Database\?":"Postgres","Platforms\?":"Web, iOS","Sign-in\?":"Magic link"\}/), 15_000, 'all three answered together');
    check(true, 'all three answers reach Claude together, in one reply');
    check(s3, 'every question had its own message');
    say('#99 yes');
    await until(() => findBot(/There's no #99/), 15_000, '#99 handled as a command');
    check(true, 'a #N command is not taken as an answer');
  }

  console.log('A bare "no" with one open request denies it, with the reason');
  say('@@ask Write {"file_path":"/tmp/x","content":"hi"}');
  await until(() => findBot(/Write[\s\S]*Reply to this message/), 15_000, 'write prompt');
  await sleep(2500); // let the bridge see #3 as open
  say('no not now');
  await until(() => findBot(/answer: denied: The user denied this from Teams: not now/), 15_000, 'denied with reason');
  check(true, 'denied, and Claude gets the reason');

  console.log('SSO sign-in whose link only opens on the server: the real page goes out, the pasted address comes back');
  say(`@@elicit corp-sso http://localhost:${ssoPort}/login`);
  const sso = await until(() => findBot(/corp-sso[\s\S]*needs you to sign in/), 15_000, 'sso sign-in message');
  const ssoLink = hrefIn(sso, /^https:/);
  check(ssoLink?.startsWith('https://idp.example/authorize') && !/localhost:\d+\/login/.test(textOf(sso).replace(/redirect_uri=[^"&]+/g, '')), 'the card links the real sign-in page, not the localhost link', textOf(sso));
  check(/can't load[\s\S]*reply with it/.test(textOf(sso)), 'it says to reply with the address the page ends on');
  say('done', sso.id);
  await until(() => findBot(/Reply with the address the sign-in page ended on/), 10_000, 'done is not enough');
  check(true, '"done" alone asks for the address instead of accepting');
  say(`http://localhost:${ssoPort + 7}/callback?code=c1&amp;state=st9`, sso.id);
  await until(() => findBot(/No sign-in is waiting on port/), 10_000, 'wrong port refused');
  check(ssoHits.length === 0, 'an address for another port is refused and nothing is opened');
  const cbMsg = say(`http://localhost:${ssoPort}/callback?code=good&amp;state=st9`, sso.id);
  await until(() => ssoHits.length === 1, 10_000, 'callback delivered');
  check(ssoHits[0].code === 'good' && ssoHits[0].state === 'st9' && /flow=f123/.test(ssoHits[0].cookie), 'the server opens the address on its own localhost, with the cookie from the first visit', ssoHits[0]);
  await until(() => findBot(/elicit: accept/), 15_000, 'elicitation accepted');
  check(reactions.includes(`${cbMsg}:✅`), 'the sign-in finishes, the chat goes on, and your reply gets a ✅');
  const fakeLog = () => fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8');
  check(!/code=good/.test(fakeLog().split('\n').filter((l) => /prompt/.test(l)).join('\n')), 'the address never reaches the chat as a message');

  console.log('Username/password page on localhost: encrypted on the phone, submitted by the server');
  say(`@@elicit corp-form http://localhost:${formPort}/login`);
  const fm = await until(() => findBot(/corp-form[\s\S]*needs you to sign in/), 15_000, 'form sign-in message');
  const sealLink1 = hrefIn(fm, /seal\.html#/);
  check(sealLink1 && /Enter username and password/.test(textOf(fm)) && /Never type a password in Teams/.test(textOf(fm)), 'the card links the encrypt page for username and password', textOf(fm));
  const params = (l) => new URLSearchParams(new URL(l).hash.slice(1));
  const p1 = params(sealLink1);
  check(JSON.parse(Buffer.from(p1.get('f'), 'base64url')).map((x) => x.n).join() === 'username,password' && p1.get('s') === 'corp-form', 'the link carries the fields and a one-time key, all after the #');
  say(await sealFor(p1.get('id'), p1.get('k'), { username: 'nissan', password: 'wrong' }), fm.id);
  const retry = await until(() => findBot(/didn't accept it/), 15_000, 'wrong password note');
  check(formHits.at(-1)?.password === 'wrong' && formHits.at(-1).csrf === 'tok42' && /sess=s77/.test(formHits.at(-1).cookie), 'the server submits the form with its hidden fields and cookie', formHits.at(-1));
  const sealLink2 = hrefIn(retry, /seal\.html#/);
  check(sealLink2 && params(sealLink2).get('id') !== p1.get('id'), 'a wrong password gets a new one-time link', textOf(retry));
  let code2;
  try {
    const { chromium } = createRequire(import.meta.url)('playwright');
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(sealLink2);
    check((await page.textContent('h1')) === 'Sign in to corp-form', 'the encrypt page opens on the phone with the server name');
    check(!(await page.evaluate(() => location.hash)), 'it takes the key out of the address bar at once');
    const requests = [];
    page.on('request', (r) => requests.push(r.url()));
    await page.fill('#f0', 'nissan');
    await page.fill('#f1', 's3cret!');
    await page.click('button[type=submit]');
    code2 = await page.inputValue('#code');
    check(/^cw1\./.test(code2) && !code2.includes('s3cret'), 'it gives back a scrambled code', code2);
    check(requests.length === 0, 'the page sends nothing anywhere', requests);
    await browser.close();
  } catch (e) {
    console.log('  (no browser here, sealing in Node instead:', e.message.split('\n')[0], ')');
    const p2 = params(sealLink2);
    code2 = await sealFor(p2.get('id'), p2.get('k'), { username: 'nissan', password: 's3cret!' });
  }
  const codeMsg = say(code2, retry.id);
  await until(() => reactions.includes(`${codeMsg}:✅`), 15_000, 'form sign-in finished');
  const elicited = () => fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8').split('\n').filter((l) => l.includes('"elicited":"corp-form"'));
  await until(() => elicited().length, 10_000, 'form elicitation answered');
  check(/"action":"accept"/.test(elicited()[0]), 'the MCP gets accept', elicited());
  check(formHits.at(-1)?.password === 's3cret!' && formHits.at(-1).username === 'nissan', 'the server submits the decrypted username and password to the localhost page');
  check(true, 'the sign-in finishes and your reply gets a ✅');
  say(code2);
  await until(() => findBot(/gone or already finished/), 10_000, 'replayed code refused');
  check(true, 'the same code again is refused: the key is gone');
  check(!chat.some((m) => /s3cret/.test(textOf(m))), 'the password never appears in Teams');
  check(!fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8').includes('s3cret') && !JSON.stringify(await api(`/api/sessions/${sid}/events`, { allowError: true })).includes('s3cret'), 'nor in the chat or its transcript');

  console.log('Answered in the web UI: the Teams message says so');
  say('@@ask Bash {"command":"rm -rf build"}');
  const p4 = await until(() => findBot(/rm -rf build[\s\S]*Reply to this message/), 15_000, 'prompt 4');
  const ui = await api(`/api/bridge/attention`, { headers: { authorization: `Bearer ${token}` } });
  const item = ui.items.find((i) => i.id.startsWith('perm:'));
  check(item?.kind === 'permission' && item.tool === 'Bash' && item.detail === 'rm -rf build', 'the attention list has the prompt', ui.items);
  // The web UI answers over the chat socket; stopping the chat denies it the same way (not through the bridge).
  const { WebSocket } = await import('ws');
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${sid}`, { headers: { cookie, origin: base } });
  await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
  ws.send(JSON.stringify({ t: 'perm', reqId: item.id.split(':')[2], behavior: 'deny' }));
  await until(() => /Answered in the web UI: denied/.test(chat.find((m) => m.id === p4.id).body.content), 15_000, 'UI answer shown');
  check(true, 'the Teams prompt shows "Answered in the web UI"');
  ws.close();
  say('#4 yes');
  await until(() => findBot(/That one was already answered/), 10_000, 'already answered note');
  check(true, 'a late reply is told it was already answered');

  console.log('notify_user reaches Teams');
  say('@@call ui__notify_user {"text":"Build finished, 2 tests fail"}');
  await until(() => findBot(/Build finished, 2 tests fail/), 15_000, 'notify message');
  check(true, 'notify_user posts to Teams');

  console.log('Projects: a message goes to the coordinator, its reply comes back; decisions');
  const { project } = await api('/api/cprojects', { method: 'POST', body: { name: 'Demo', goal: 'Test', folders: [repo] } });
  say('/project demo: hello coordinator');
  await until(() => findBot(/<b>Demo<\/b>:<br>/), 20_000, 'coordinator reply');
  check(true, 'the coordinator reply is posted');
  const call = (tool, input) => `@@call project__${tool} ${JSON.stringify(input)}`;
  await api(`/api/cprojects/${project.id}/threads`, { method: 'POST', body: { title: 'Thread C', brief: call('request_decision', { question: 'Pick a colour', options: [{ label: 'Red' }, { label: 'Blue' }], recommended: 1 }) } });
  const dec = await until(() => findBot(/needs a decision[\s\S]*Pick a colour[\s\S]*2\. <b>Blue<\/b> \(recommended\)/), 20_000, 'decision message');
  check(dec, 'the decision shows its options and the recommendation');
  say('2', dec.id);
  const d = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.decisions.find((x) => x.answer), 15_000, 'decision answered');
  check(d.answer.choice === 1 && d.answer.by?.kind === 'user', 'the decision is answered as you', d.answer);
  await until(() => /Answered: Blue/.test(chat.find((m) => m.id === dec.id).body.content), 10_000, 'decision marked');
  check(true, 'the decision is marked answered');

  console.log('Commands');
  say('/status');
  await until(() => findBot(/<b>Status<\/b>/), 10_000, 'status');
  check(/Demo/.test(findBot(/<b>Status<\/b>/).body.content), '/status lists projects');
  say('/whatever');
  await until(() => findBot(/Here's what I understand/), 10_000, 'help');
  check(true, 'an unknown command shows help');

  console.log('Someone else in the chat is ignored');
  const before = botMsgs().length;
  chat.push({ id: `x${++n}`, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { user: { id: 'someone-else' } }, body: { content: '/status' }, attachments: [] });
  await sleep(5000);
  check(botMsgs().length === before, 'messages from other people do nothing');

  console.log('Restart keeps state: no second "Connected", old prompts not re-sent');
  bridge.kill();
  await new Promise((r) => bridge.once('exit', r));
  const count = botMsgs().length;
  bridge = spawn(process.execPath, [path.join(root, 'teams-bridge', 'bridge.mjs')], {
    env: { ...env, CLAUDE_UI_URL: base, CW_BRIDGE_TOKEN_FILE: tokenFile, TEAMS_DATA_DIR: path.join(tmp, 'teams'), TEAMS_CLIENT_ID: 'client', TEAMS_TENANT_ID: 'tenant', TEAMS_GRAPH_URL: `http://127.0.0.1:${gport}/v1.0`, TEAMS_LOGIN_URL: `http://127.0.0.1:${gport}`, TEAMS_POLL_SECONDS: '2', TEAMS_AWAY_MINUTES: '0', TEAMS_UI_LINK: 'http://bamba:8787', TEAMS_FLOW_URL: `http://127.0.0.1:${gport}/flow`, TEAMS_FLOW_CHAT_ID: 'flow-chat' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bridge.stderr.on('data', (d) => process.stderr.write(`[bridge] ${d}`));
  await sleep(6000);
  check(botMsgs().length === count, 'nothing is re-posted after a restart', botMsgs().slice(count).map((m) => m.body.content));
  check(tokenCalls === 1, 'no new sign-in after a restart (the saved token is reused)', tokenCalls);

  console.log('The Assistant (bridge restarted with it on, the default)');
  say('/new demo: @@ask Bash {"command":"npm test"}');
  const p6 = await until(() => findBot(/Wants to use Bash[\s\S]*npm test/), 15_000, 'npm test card');
  const card6 = JSON.parse(p6.attachments[0].content);
  check(p6.attachments[0].contentType === 'application/vnd.microsoft.card.adaptive' && card6.type === 'AdaptiveCard', 'requests are posted as Adaptive Cards');
  check(card6.actions?.[0]?.url?.startsWith('http://bamba:8787/#s='), 'the card links to the chat in the web UI', card6.actions);
  const open6 = (await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } })).items.find((i) => i.detail === 'npm test');
  check(open6, 'the prompt is in the attention list');
  say(`what is waiting?<br>@@call assistant__overview {}<br>@@say One thing waits: npm test.`);
  const askMsg = chat.at(-1).id;
  await until(() => findBot(/Claude<\/b> › One thing waits: npm test\./), 20_000, 'assistant reply');
  await until(() => reactions.includes(`${askMsg}:✅`), 5000, 'done reaction');
  check(reactions.indexOf(`${askMsg}:👀`) < reactions.indexOf(`${askMsg}:-👀`) && reactions.indexOf(`${askMsg}:-👀`) < reactions.indexOf(`${askMsg}:✅`), 'your message gets 👀 until the Assistant answers, then ✅', reactions.filter((x) => x.startsWith(askMsg)));
  check(true, 'plain text goes to the Assistant and its reply comes back to Teams');
  const sessions2 = (await api('/api/sessions')).sessions;
  const asst = sessions2.find((x) => x.name === 'Assistant');
  check(asst && asst.model === 'haiku', 'the Assistant is a chat in the web UI, on Haiku', asst);
  const log = fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const overview = log.find((x) => x.call === 'assistant__overview');
  check(overview && /npm test/.test(overview.result), 'its overview tool sees the waiting prompt', overview?.result);
  const argv = log.find((x) => x.argv?.includes('--allowedTools') && x.argv.includes('mcp__assistant__*'))?.argv || [];
  check(argv[argv.indexOf('--tools') + 1] === '', 'the Assistant has no file or shell tools');
  say(`yes run the tests<br>@@call assistant__answer_request {"id":"${open6.id}","quote":"yes run the tests","behavior":"allow"}<br>@@say Done, npm test is running.`);
  await until(() => /Answered: allowed/.test(textOf(chat.find((m) => m.id === p6.id))), 20_000, 'prompt answered by the Assistant');
  check(!JSON.parse(chat.find((m) => m.id === p6.id).attachments[0].content).actions, 'the answered card shows the answer and drops its link');
  check(true, 'the Assistant answers a request when the user clearly said so');
  await until(() => findBot(/Done, npm test is running\./), 10_000, 'assistant confirmation');
  check(true, 'and confirms in Teams');
  const said = findBot(/Done, npm test is running\./);
  say('I meant the other tests<br>@@say Got it, the other tests.', said.id);
  await until(() => findBot(/Got it, the other tests\./), 20_000, 'reply to the quote reply');
  const prompts = fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.prompt);
  const quoted = prompts.find((x) => /I meant the other tests/.test(x.prompt))?.prompt || '';
  check(/^> Done, npm test is running\.\n\nI meant the other tests/.test(quoted), 'a Teams quote reply reaches the Assistant with the quoted message on top', quoted);
  // Some clients send the quote as a <blockquote> in the body instead of an attachment.
  const bqId = `m${++n}`;
  chat.push({ id: bqId, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { user: { id: ME.id } }, body: { contentType: 'html', content: '<blockquote itemtype="http://schema.skype.com/Reply" itemid="1"><strong itemprop="mri">Me</strong><span itemprop="time">1</span><p itemprop="preview">the old soak crash</p></blockquote><p>that one please<br>@@say On the soak crash.</p>' }, attachments: [] });
  await until(() => findBot(/On the soak crash\./), 20_000, 'reply to the blockquote reply');
  const bq = fs.readFileSync(env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.prompt && /that one please/.test(x.prompt))?.prompt || '';
  check(/^> the old soak crash\n\nthat one please/.test(bq), 'a <blockquote> reply is passed on the same way', bq);

  console.log('Buttons through a Teams workflow');
  const flowSay = (d) => flowMsgs.push({ id: `f${++n}`, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { application: { displayName: 'Workflows' } }, body: { contentType: 'html', content: `<p>cw:${JSON.stringify(d).replace(/"/g, '&quot;')}</p>` } });
  say('/new demo: @@ask Bash {"command":"npm run build"}');
  const fc = await until(() => flowCards.find((c) => JSON.stringify(c).includes('npm run build')), 15_000, 'workflow card');
  const yes = fc.actions.find((a) => a.title === 'Yes');
  check(yes?.type === 'Action.Submit' && fc.actions.some((a) => a.title === 'No'), 'the workflow card has Yes / No buttons');
  check(yes.data.url?.endsWith('/chats/48%3Anotes/messages') && /<attachment id=/.test(JSON.parse(yes.data.post).body.content) && JSON.parse(yes.data.post).attachments[0].contentType === 'messageReference', 'each button carries a ready quote reply to the request');
  flowSay({ cw: 'forged', a: 'yes' });
  await sleep(3000);
  check(!findBot(/finished:[\s\S]*npm run build|answer: allowed \{\}[\s\S]*build/), 'an answer without the card secret is ignored');
  const open8 = (await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } })).items.find((i) => i.detail === 'npm run build');
  check(open8, 'so the request is still open');
  flowSay({ ...yes.data, text: '' });
  await until(async () => !(await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } })).items.some((i) => i.detail === 'npm run build'), 15_000, 'answered by the button');
  check(true, 'tapping Yes in the workflow card allows it');
  say(`/new demo: @@ask AskUserQuestion {"questions":[{"question":"Size?","options":[{"label":"S"},{"label":"M"},{"label":"L"}]}]}`);
  const qc = await until(() => flowCards.find((c) => JSON.stringify(c).includes('Size?')), 15_000, 'question workflow card');
  check(['S', 'M', 'L'].every((l) => qc.actions.some((a) => a.title === l)), 'a question gets a button per option');
  flowSay(qc.actions.find((a) => a.title === 'L').data);
  await until(() => findBot(/answer: allowed \{\\*"Size\?\\*":\\*"L\\*"\}/), 15_000, 'question answered L');
  check(true, 'tapping an option answers the question');
  // The workflow sends the button's quote reply as you (Send a Microsoft Graph HTTP request).
  say('/new demo: @@ask Bash {"command":"npm run lint"}');
  const lc = await until(() => flowCards.find((c) => JSON.stringify(c).includes('npm run lint')), 15_000, 'lint card');
  const lyes = lc.actions.find((a) => a.title === 'Yes').data;
  await fetch(`http://127.0.0.1:${gport}${new URL(lyes.url).pathname}`, { method: 'POST', headers: { authorization: 'Bearer at-flow', 'content-type': 'application/json' }, body: lyes.post });
  chat.at(-1).bot = false; // it's you writing, not the bridge
  await until(async () => !(await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } })).items.some((i) => i.detail === 'npm run lint'), 15_000, 'lint answered');
  check(true, "the workflow's quote reply (sent as you) answers it like a reply you typed");

  console.log('A tenant that refuses cards gets formatted text');
  refuseCards = true;
  say('/new demo: @@ask Bash {"command":"make lint"}');
  const p7 = await until(() => findBot(/wants to use <b>Bash<\/b>:<br><code>make lint<\/code>/), 15_000, 'text fallback');
  check(!p7.attachments.length, 'the request falls back to a text message');
  refuseCards = false;

  console.log('Channel mode: one thread per chat');
  {
    const gone = new Promise((r) => bridge.once('exit', r));
    bridge.kill();
    await gone;
    const dir2 = path.join(tmp, 'teams'); // the same state as in chat mode: switching must start fresh
    bridge = spawn(process.execPath, [path.join(root, 'teams-bridge', 'bridge.mjs')], {
      env: { ...env, CLAUDE_UI_URL: base, CW_BRIDGE_TOKEN_FILE: tokenFile, TEAMS_DATA_DIR: dir2, TEAMS_CLIENT_ID: 'client', TEAMS_TENANT_ID: 'tenant', TEAMS_GRAPH_URL: `http://127.0.0.1:${gport}/v1.0`, TEAMS_LOGIN_URL: `http://127.0.0.1:${gport}`, TEAMS_POLL_SECONDS: '2', TEAMS_AWAY_MINUTES: '0', TEAMS_CHANNEL: 'Eng / Claude', TEAMS_PING_URL: `http://127.0.0.1:${gport}/ping`, TEAMS_FLOW_URL: `http://127.0.0.1:${gport}/flow`, TEAMS_FLOW_CHAT_ID: 'flow-chat' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    bridge.stdout.on('data', (d) => bridgeLog.push(String(d)));
    bridge.stderr.on('data', (d) => process.stderr.write(`[bridge] ${d}`));
    const txt = (m) => m.body.content + (m.attachments || []).map((a) => a.content || '').join('');
    await until(() => chan.find((m) => /Connected\. Each project and chat gets its own thread/.test(m.body.content)), 15_000, 'channel connected');
    check(true, 'switching from a chat to a channel: the bridge finds it by name and says hello there');
    const chanSay = (text, rootId) => {
      const m = { id: `u${++n}`, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { user: { id: ME.id } }, body: { contentType: 'html', content: `<p>${text}</p>` }, attachments: [], replies: [] };
      if (rootId) chan.find((x) => x.id === rootId).replies.push(m);
      else chan.push(m);
      return m.id;
    };
    const t1 = chanSay('/new demo: @@ask Bash {"command":"make docs"}');
    const thread = () => chan.find((x) => x.id === t1);
    await until(() => thread().replies.some((m) => /make docs/.test(txt(m)) && /Wants to use Bash/.test(txt(m))), 15_000, 'request in the thread');
    check(thread().replies.some((m) => /Started/.test(txt(m))), 'the new chat is confirmed in the same thread');
    check(true, "the chat's request is posted in its thread");
    chanSay('yes', t1);
    await until(() => thread().replies.some((m) => /finished/.test(txt(m)) && /answer: allowed/.test(txt(m))), 15_000, 'finished in thread');
    check(true, 'yes in the thread answers it, and the result comes back in the same thread');
    // Buttons: the workflow answers as a reply in the request's thread.
    chanSay('@@ask Bash {"command":"make site"}', t1);
    const wf = await until(() => flowRaw.find((x) => JSON.stringify(x).includes('make site')), 15_000, 'workflow card for the thread');
    check(wf.reply?.message === t1 && wf.reply.team === 'T1' && wf.reply.channel === 'C2', 'the workflow is told which thread to reply in', wf.reply);
    const yes2 = wf.attachments[0].content.actions.find((a) => a.title === 'Yes');
    thread().replies.push({ id: `w${++n}`, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { application: { displayName: 'Workflows' } }, body: { contentType: 'html', content: `<p>cw:${JSON.stringify(yes2.data).replace(/"/g, '&quot;')}</p>` } });
    await until(async () => !(await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } })).items.some((i) => i.detail === 'make site'), 15_000, 'make site answered');
    check(true, "the workflow's reply in the thread answers the request");
    // The clean way: the workflow posts its "✅ Yes" card (data hidden) in the Workflows chat; the thread gets a quote reply.
    chanSay('@@ask Bash {"command":"make site2"}', t1);
    const wf2 = await until(() => flowRaw.find((x) => JSON.stringify(x).includes('make site2')), 15_000, 'workflow card 2');
    const no2 = wf2.attachments[0].content.actions.find((a) => a.title === 'No');
    const doneCard = no2.data.done.replace('CWDATA', Buffer.from(JSON.stringify({ ...no2.data, text: 'not now' })).toString('base64'));
    check(/✅ No/.test(doneCard) && /make site2/.test(doneCard) && !/"cw"/.test(JSON.stringify(JSON.parse(doneCard).body.filter((b) => b.isVisible !== false))), 'the confirmation card shows "✅ No" and the question, with the data hidden');
    flowMsgs.push({ id: `w${++n}`, messageType: 'message', createdDateTime: new Date(Date.now() + n).toISOString(), from: { application: { displayName: 'Workflows' } }, body: { contentType: 'html', content: '<attachment id="x"></attachment>' }, attachments: [{ id: 'x', contentType: 'application/vnd.microsoft.card.adaptive', content: doneCard }] });
    await until(async () => !(await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } })).items.some((i) => i.detail === 'make site2'), 15_000, 'make site2 answered');
    check(true, 'tapping No answers the request (with the reason)');
    const q2 = await until(() => thread().replies.find((m) => (m.attachments || []).some((a) => a.contentType === 'messageReference') && /✓ denied/.test(m.body.content)), 10_000, 'quote reply');
    check(q2, 'the thread gets a quote reply to the question with the answer');
    chanSay('@@ask Bash {"command":"make site3"}', t1);
    const wf3 = await until(() => flowRaw.find((x) => JSON.stringify(x).includes('make site3')), 15_000, 'workflow card 3');
    const y3 = wf3.attachments[0].content.actions.find((a) => a.title === 'Yes').data;
    check(new URL(y3.url).pathname === `/v1.0/teams/T1/channels/C2/messages/${t1}/replies`, "the button's quote reply goes into the request's thread", y3.url);
    await fetch(`http://127.0.0.1:${gport}${new URL(y3.url).pathname}`, { method: 'POST', headers: { authorization: 'Bearer at-flow', 'content-type': 'application/json' }, body: y3.post });
    await until(async () => !(await api('/api/bridge/attention', { headers: { authorization: `Bearer ${token}` } })).items.some((i) => i.detail === 'make site3'), 15_000, 'make site3 answered');
    check(true, 'and answers it, like a quote reply you typed');
    chanSay('now the readme<br>@@say continued in the thread', t1);
    await until(() => thread().replies.some((m) => /continued in the thread/.test(txt(m))), 15_000, 'follow-up in thread');
    check(true, 'other text in the thread goes to that chat');
    const t2 = chanSay('what is going on?<br>@@say Nothing waits on you.');
    await until(() => chan.find((x) => x.id === t2).replies.some((m) => /Nothing waits on you\./.test(txt(m))), 20_000, 'assistant reply in thread');
    check(true, "a new post goes to the Assistant, and its answer is a reply under that post");
    const docsChat = (await api('/api/sessions')).sessions.find((x) => /make docs/.test(x.name));
    const t3 = chanSay(`ask the docs chat<br>@@call assistant__message_chat {"chat":"${docsChat.id}","text":"@@say relayed answer here"}<br>@@say I asked it.`);
    await until(() => thread().replies.some((m) => /relayed answer here/.test(txt(m))), 20_000, "relayed answer in the chat's thread");
    check(true, "a chat the Assistant passed your words to answers in its own thread");
    const a3 = await until(() => chan.find((x) => x.id === t3).replies.find((m) => /I asked it\./.test(txt(m))), 20_000, 'assistant reply');
    check(a3.body.content.includes(`parentMessageId=${t1}`), "the Assistant's reply links the chat's thread", a3.body.content);
    check(thread().subject && /make docs|ask Bash/.test(thread().subject), "the chat's thread is named after the chat", thread().subject);
    chanSay('/project demo: hello from the channel');
    const pt = await until(() => chan.find((m) => m.bot && m.subject === 'Demo'), 20_000, 'project thread');
    check(/Project thread/.test(pt.body.content), "the coordinator's reply opens a thread named after the project", pt.body.content);
    const pg = await until(() => pings.find((c) => c.body?.[0]?.text === 'Demo'), 10_000, 'ping');
    const cp = pt.replies.find((m) => /<b>Demo<\/b>:|"text":"Demo"/.test(txt(m)));
    check(cp && pg.actions?.[0]?.url === cp.webUrl, "the phone ping links to the coordinator's post in its thread", pg.actions);

    console.log('Channel mode: the channel is the coordinator, each chat answers in its own thread');
    // A chat started in the web UI has no thread until you ask about it.
    const { session: web } = await api('/api/sessions', { method: 'POST', body: { cwd: repo, kind: 'chat', name: 'Fix login test', prompt: '@@say The login test was flaky because of a race in the session cookie. Fixed it and added a retry-free check.' } });
    await sleep(1500);
    await until(async () => (await api('/api/sessions')).sessions.find((x) => x.id === web.id)?.state !== 'busy', 15_000, 'web chat done');
    check(!chan.some((m) => m.subject === 'Fix login test'), 'a web UI chat gets no thread by itself');
    const q1 = chanSay(`how did the login test chat go?<br>@@call assistant__open_thread {"chat":"${web.id}"}<br>@@say It fixed the flaky login test (a cookie race). Details in its thread.`);
    const wroot = await until(() => chan.find((m) => m.bot && m.subject === 'Fix login test' && !m.deletedDateTime), 20_000, 'chat thread opened');
    check(/✅ <b>Done<\/b>: The login test was flaky because of a race in the session cookie\./.test(wroot.body.content), 'its thread opens with a status card: done, with the first line of the result', wroot.body.content);
    const a1 = await until(() => chan.find((x) => x.id === q1).replies.find((m) => /cookie race/.test(txt(m))), 20_000, 'assistant summary');
    check(a1.body.content.includes(wroot.webUrl) && /Fix login test/.test(a1.body.content), 'the short answer at the top links that thread', a1.body.content);
    // In its thread, the chat itself answers.
    const wthread = () => chan.find((x) => x.id === wroot.id);
    chanSay('which file did you change?<br>@@say I changed tests/login.spec.ts.', wroot.id);
    await until(() => wthread().replies.some((m) => /tests\/login\.spec\.ts/.test(txt(m))), 20_000, 'chat answers in its thread');
    check(true, 'a reply in the thread goes to that chat, and its answer comes back there');
    // Busy: a long step with tools. The card follows the tools; a message meanwhile gets a status line and waits.
    chanSay('now run the whole suite<br>@@call ui__notify_user {"text":"x"}<br>@@sleep 2500<br>@@say All 214 tests pass.', wroot.id);
    await until(() => /🔄 <b>Working<\/b>/.test(wthread().body.content), 15_000, 'card shows working');
    check(true, 'the card at the top switches to Working while the chat runs');
    await until(() => /notify_user/.test(wthread().body.content), 15_000, 'card shows the tool');
    check(true, 'and shows the tool it is running', wthread().body.content);
    chanSay("what's the status?<br>@@say Still all green.", wroot.id);
    const busy = await until(() => wthread().replies.find((m) => /is busy/.test(txt(m))), 15_000, 'busy note');
    check(/queued/.test(busy.body.content), 'a message to a busy chat gets a one-line status at once and says it is queued', busy.body.content);
    await until(() => wthread().replies.some((m) => /Still all green/.test(txt(m))), 25_000, 'queued answer');
    check(wthread().replies.some((m) => /All 214 tests pass/.test(txt(m))), "the step's result is posted in the thread");
    check(true, 'then the chat answers the queued message in the thread');
    await until(() => /✅ <b>Done<\/b>/.test(wthread().body.content), 15_000, 'card done');
    check(true, 'when it finishes, the card says Done');
    check(!chan.find((x) => x.id === q1).replies.some((m) => /214 tests/.test(txt(m))), "nothing about the chat's steps lands at the top level");
    console.log('/teams: follow a chat in its own Teams thread, or stop');
    const { WebSocket: WS } = await import('ws');
    const webSend = async (id, text) => {
      const ws = new WS(`ws://127.0.0.1:${port}/ws?id=${id}`, { headers: { cookie, origin: base } });
      await new Promise((r, j) => (ws.once('open', r), ws.once('error', j)));
      ws.send(JSON.stringify({ t: 'send', text }));
      await sleep(300);
      ws.close();
    };
    const sess = async (id) => (await api('/api/sessions')).sessions.find((x) => x.id === id);
    const idle = (id) => until(async () => (await sess(id))?.state === 'idle', 20_000, 'chat idle');
    // Asked in plain words: the chat follows itself with the ui tool (no Teams MCP needed).
    const { session: fw } = await api('/api/sessions', { method: 'POST', body: { cwd: repo, kind: 'chat', name: 'Deploy notes', prompt: 'keep me posted in Teams\n@@call ui__follow_in_teams {}\n@@say Wrote the deploy notes.' } });
    const froot = await until(() => chan.find((m) => m.bot && m.subject === 'Deploy notes' && !m.deletedDateTime), 20_000, 'followed chat thread');
    const fthread = () => chan.find((x) => x.id === froot.id);
    await until(() => fthread().replies.some((m) => /🔔 Following <b>Deploy notes<\/b>/.test(txt(m))), 15_000, 'following note');
    check(true, 'follow_in_teams from the chat opens its Teams thread with a "Following" note');
    await until(() => fthread().replies.some((m) => /Wrote the deploy notes\./.test(txt(m))), 20_000, 'followed result');
    check(true, "the chat's result is posted in its thread");
    await idle(fw.id);
    const s1 = await until(async () => ((await sess(fw.id))?.teamsUrl ? sess(fw.id) : null), 10_000, 'teams url');
    check(s1.teamsFollow && s1.teamsUrl === froot.webUrl, "the web UI learns the thread's link (Open its Teams thread)", s1);
    // /teams off from the web UI.
    const off = await api(`/api/sessions/${fw.id}/teams`, { method: 'POST', body: { on: false } });
    check(!off.following && /Stopped following this chat in Teams/.test(off.text), '/teams off answers in the chat', off);
    await until(() => fthread().replies.some((m) => /🔕 Stopped following/.test(txt(m))), 15_000, 'stopped note');
    check(true, 'and says so in its Teams thread');
    const countIn = (re) => fthread().replies.filter((m) => re.test(txt(m))).length;
    await webSend(fw.id, '@@say Second note, quietly.');
    await sleep(800);
    await idle(fw.id);
    await sleep(1500);
    check(!countIn(/Second note, quietly/), 'after /teams off a finished turn is not posted (even while away)', fthread().replies.map(txt).slice(-3));
    check(/Second note, quietly/.test(fthread().body.content), 'but the status card at the top still follows it', fthread().body.content);
    // Asking the Assistant about it links the thread but does not turn updates back on.
    const q5 = chanSay(`how are the deploy notes?<br>@@call assistant__open_thread {"chat":"${fw.id}"}<br>@@say It wrote them.`);
    await until(() => chan.find((x) => x.id === q5).replies.some((m) => /It wrote them\./.test(txt(m))), 20_000, 'assistant answer');
    const s2 = await sess(fw.id);
    check(s2.teamsOff && !s2.teamsThread && !s2.teamsFollow, 'asking the Assistant about a stopped chat keeps it stopped', s2);
    await webSend(fw.id, '@@say Third note, still quiet.');
    await sleep(800);
    await idle(fw.id);
    await sleep(1500);
    check(!countIn(/Third note, still quiet/), 'so its next result is not posted either');
    // Writing in its thread still gets an answer there.
    chanSay('which environment?<br>@@say Staging.', froot.id);
    await until(() => fthread().replies.some((m) => /Staging\./.test(txt(m))), 20_000, 'answer while stopped');
    check(true, 'a message written in its thread is still answered there');
    // "Keep me posted" to the Assistant turns it back on.
    const q6 = chanSay(`keep me posted on the deploy notes<br>@@call assistant__follow_in_teams {"chat":"${fw.id}"}<br>@@say Following it again.`);
    await until(() => fthread().replies.filter((m) => /🔔 Following <b>Deploy notes<\/b>/.test(txt(m))).length === 2, 20_000, 'following again');
    check(fthread().replies.some((m) => /through the Assistant/.test(txt(m))), 'the Assistant follows it again, and its thread says so');
    await until(() => chan.find((x) => x.id === q6).replies.some((m) => /Following it again\./.test(txt(m)) && m.body.content.includes(froot.webUrl)), 20_000, 'assistant link');
    check(true, "the Assistant's answer links the chat's thread");
    await webSend(fw.id, '@@say Fourth note, posted.');
    await until(() => countIn(/Fourth note, posted/), 20_000, 'posted again');
    check(true, 'its results are posted again');

    console.log('/teams in a project: the project chat, and a thread of its own');
    const proj = (await api('/api/cprojects')).projects.find((x) => x.name === 'Demo');
    const pf = await api(`/api/cprojects/${proj.id}/teams`, { method: 'POST', body: { on: true } });
    check(pf.following && pf.target.type === 'project', '/teams in the project chat follows the project', pf);
    await until(() => pt.replies.some((m) => /🔔 Following <b>Demo<\/b>/.test(txt(m))) || chan.find((x) => x.id === pt.id).replies.some((m) => /🔔 Following <b>Demo<\/b>/.test(txt(m))), 15_000, 'project following note');
    check(true, "the project's Teams thread says it is followed");
    check((await api('/api/cprojects')).projects.find((x) => x.id === proj.id).teams, 'the project list shows it as followed (⋯ menu says Stop following)');
    const brief = `@@sleep 2500\n@@call project__post_message {"kind":"result","text":"Docs pass done: 3 pages fixed."}`;
    await api(`/api/cprojects/${proj.id}/messages`, { method: 'POST', body: { text: `@@call project__start_thread ${JSON.stringify({ title: 'Docs pass', brief })}` } });
    const dt = await until(async () => (await api(`/api/cprojects/${proj.id}`)).project.threads?.find((t) => t.title === 'Docs pass'), 20_000, 'project thread');
    const tf = await api(`/api/sessions/${dt.id}/teams`, { method: 'POST', body: { on: true } });
    check(tf.target.type === 'chat' && tf.target.name === 'Demo · Docs pass', 'a project thread gets a Teams thread of its own', tf.target);
    const droot = await until(() => chan.find((m) => m.bot && m.subject === 'Demo · Docs pass'), 15_000, 'project thread in Teams');
    await until(() => chan.find((x) => x.id === droot.id).replies.some((m) => /Docs pass done: 3 pages fixed\./.test(txt(m))), 25_000, 'thread reply in Teams');
    check(true, "the thread's reply to you is posted in its own Teams thread");
    await api(`/api/sessions/${dt.id}/teams`, { method: 'POST', body: { on: false } });
    await until(() => chan.find((x) => x.id === droot.id).replies.some((m) => /🔕 Stopped following/.test(txt(m))), 15_000, 'thread stopped');
    chanSay(`which pages?<br>@@call project__post_message {"kind":"result","text":"Pages a, b and c."}`, droot.id);
    await until(() => chan.find((x) => x.id === droot.id).replies.some((m) => /Pages a, b and c\./.test(txt(m))), 25_000, 'answer from a stopped thread');
    check(true, 'after /teams off, a question written in its Teams thread still gets its answer there');
    const feed = (await api(`/api/cprojects/${proj.id}`)).project.feed;
    check(feed.some((e) => e.type === 'notice' && /Following "Docs pass" in Teams/.test(e.body.text)), 'the project page shows a notice for it', feed.filter((e) => e.type === 'notice'));
    await api(`/api/cprojects/${proj.id}/teams`, { method: 'POST', body: { on: false } });
    await until(() => chan.find((x) => x.id === pt.id).replies.some((m) => /🔕 Stopped following <b>Demo<\/b>/.test(txt(m))), 15_000, 'project stopped');
    check(true, '/teams off in the project chat stops it');

    console.log('/teams update every 5m: periodic status updates, separate from following');
    const { session: nb } = await api('/api/sessions', { method: 'POST', body: { cwd: repo, kind: 'chat', name: 'Nightly build', prompt: '@@say Set up the nightly build.' } });
    await idle(nb.id);
    const up = await api(`/api/sessions/${nb.id}/teams-updates`, { method: 'POST', body: { every: '5m' } });
    check(up.every === 5 && /every 5 minutes/.test(up.text), '/teams update every 5m turns them on', up);
    const nroot = await until(() => chan.find((m) => m.bot && m.subject === 'Nightly build' && !m.deletedDateTime), 15_000, 'update thread');
    const nthread = () => chan.find((x) => x.id === nroot.id).replies;
    const updates = () => nthread().filter((m) => /⏱ <b>Nightly build<\/b> · update \(every 5 min\)/.test(txt(m)));
    await until(() => updates().length === 1, 15_000, 'first update');
    check(/💤 Idle since/.test(txt(updates()[0])), 'the first update goes out at once: idle, with its last result', txt(updates()[0]));
    const s5 = await sess(nb.id);
    check(!s5.teamsThread && !s5.teamsFollow && s5.teamsEvery === 5, 'it does not turn on result updates', s5);
    await sleep(7000);
    check(updates().length === 1, 'while nothing runs it says "idle" once, then stays quiet', updates().map(txt));
    await webSend(nb.id, '@@sleep 9000\n@@say Nightly build passed.');
    await until(() => updates().some((m) => /🔄 Working/.test(txt(m))), 15_000, 'working update');
    check(true, 'once it works, the next update says what it is doing');
    await idle(nb.id);
    await until(() => updates().filter((m) => /💤 Idle since/.test(txt(m))).length === 2, 15_000, 'idle again');
    check(!nthread().some((m) => /Nightly build passed\./.test(txt(m)) && !/⏱/.test(txt(m))), 'when it finishes, the next update says idle; the result itself is not posted (not followed)');
    // A run that starts and ends between two updates still gets reported at the next one.
    const idles = () => updates().filter((m) => /💤 Idle since/.test(txt(m))).length;
    const i0 = idles();
    await sleep(5500); // just after an update
    await webSend(nb.id, '@@say Quick fix done.');
    await idle(nb.id);
    await until(() => idles() === i0 + 1, 15_000, 'update after a short run');
    check(/Quick fix done/.test(txt(updates().at(-1))), 'a run between two updates still shows in the next one (idle, last: …)', txt(updates().at(-1)));
    const off5 = await api(`/api/sessions/${nb.id}/teams-updates`, { method: 'POST', body: { every: 0 } });
    const n5 = updates().length;
    await webSend(nb.id, '@@sleep 7000\n@@say again');
    await sleep(8000);
    check(off5.every === 0 && updates().length === n5, '/teams update off stops them', { off5, n: updates().length });
    await idle(nb.id);
    const pu = await api(`/api/cprojects/${proj.id}/teams-updates`, { method: 'POST', body: { every: 60 } });
    check(pu.every === 60 && pu.target.type === 'project', 'the project chat can have them too', pu);
    const pup = await until(() => chan.find((x) => x.id === pt.id).replies.find((m) => /⏱ <b>Demo<\/b> · update \(every 1 h\)/.test(txt(m))), 15_000, 'project update');
    check(/threads?:/.test(txt(pup)), "a project's update lists its threads", txt(pup));
    await api(`/api/cprojects/${proj.id}/teams-updates`, { method: 'POST', body: { every: 0 } });

    // Archiving the chat in Claude UI removes its thread.
    await api(`/api/sessions/${web.id}`, { method: 'PATCH', body: { archived: true } });
    await until(() => wthread().deletedDateTime, 15_000, 'thread deleted');
    check(true, 'archiving the chat in Claude UI deletes its thread');
  }

}

main()
  .catch((e) => {
    failures++;
    console.error('ERROR', e);
    console.error(bridgeLog.join('').slice(-3000));
    console.error("chat:", JSON.stringify(chat.slice(-8).map((m) => [m.id, m.body.content.slice(0, 200)]), null, 1));
  })
  .finally(async () => {
    // Wait for both to exit before removing their folders (the server writes logs on the way out).
    const gone = (p) => (p && p.exitCode === null && p.signalCode === null ? new Promise((r) => p.once('exit', r)) : null);
    const waits = [gone(bridge), gone(server)];
    bridge?.kill();
    server?.kill('SIGTERM');
    await Promise.race([Promise.all(waits), sleep(5000)]);
    graph.close();
    ssoServer.close();
    formServer.close();
    sealServer.close();
    console.log(`\n${passes} passed, ${failures} failed`);
    if (!failures) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {}
    }
    process.exit(failures ? 1 : 0);
  });
