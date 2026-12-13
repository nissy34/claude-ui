// Company AI gateway mode: every claude process this server starts talks
// to an Anthropic-compatible gateway with a personal key instead of a Claude login or Bedrock.
//
// Same three variables the gateway's own setup puts in ~/.claude/settings.json on a machine with
// no browser (ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY),
// but kept in the data folder (mode 0600) and passed in the environment of the processes this
// server starts, so the UI can change them and the host's own Claude Code is left alone.
//
// The key is never sent back to the browser, logged, or written anywhere else.
import fs from 'node:fs';
import path from 'node:path';
import { config, PRIVATE_ENV } from './config.js';

const FILE = () => path.join(config.dataDir, 'gateway.json');

// Set any of these and Claude Code skips the gateway: it goes to Bedrock / Vertex / Foundry, or
// sends a different credential. Removed from the server's own environment in gateway mode.
export const CONFLICT_ENV = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
];
// Model pins that usually hold a Bedrock model id (the gateway's setup says to remove ANTHROPIC_MODEL).
// Dropped from the server's environment only: a per-environment value set in the UI still wins.
const MODEL_PINS = ['ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'];
// In ~/.claude/settings.json "env", Claude Code applies these over the environment we pass, so
// they break gateway mode even though we remove them from the environment.
const SETTINGS_CONFLICTS = [...CONFLICT_ENV, 'AWS_PROFILE', 'AWS_REGION', 'ANTHROPIC_MODEL', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'];


let cached;
function load() {
  if (cached !== undefined) return cached;
  try {
    const j = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    cached = { enabled: !!j.enabled, baseUrl: String(j.baseUrl || ''), token: String(j.token || ''), discovery: j.discovery !== false, failover: failoverCfg(j.failover), failoverUntil: Number(j.failoverUntil) || 0, failoverKind: String(j.failoverKind || ''), advisorOff: String(j.advisorOff || ''), saved: true };
  } catch {
    cached = { enabled: false, baseUrl: '', token: '', discovery: true, failover: failoverCfg(), failoverUntil: 0, failoverKind: '', advisorOff: '', saved: false };
  }
  return cached;
}

function save(c) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = FILE() + '.tmp';
  c = { enabled: c.enabled, baseUrl: c.baseUrl, token: c.token, discovery: c.discovery, failover: c.failover, failoverUntil: c.failoverUntil || 0, failoverKind: c.failoverKind || '', advisorOff: c.advisorOff || '' };
  fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
  try {
    fs.chmodSync(FILE(), 0o600);
  } catch {}
  cached = { ...c, saved: true };
  scheduleFailoverEnd();
  for (const fn of listeners) {
    try {
      fn();
    } catch {}
  }
}

const listeners = new Set();
export function onGatewayChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Claude Code's advisor tool asks for a second model in the same request (advisorModel, e.g. Fable),
 * and a gateway key that doesn't allow that model refuses the whole turn. Turn the advisor off for
 * chats on the gateway (CLAUDE_CODE_DISABLE_ADVISOR_TOOL), remembering which model was refused;
 * chats restart into it like any gateway change. Settings > Account can turn it back on.
 */
export function disableGatewayAdvisor(model) {
  const c = { ...load() };
  if (c.advisorOff) return false;
  c.advisorOff = String(model || 'advisor').slice(0, 100);
  save(c);
  return true;
}

/** True when the UI's gateway setting is on and complete. */
export function gatewayActive() {
  const c = load();
  return !!((c.enabled || failoverEngaged()) && c.baseUrl && c.token);
}

// ---- Failover: the gateway steps in while the subscription's usage limit is reached ----
// On by choice; once on, it triggers on the weekly limits only, unless the 5-hour one is ticked too.
function failoverCfg(f = {}) {
  return { enabled: !!f.enabled, weekly: f.weekly !== false, fiveHour: !!f.fiveHour };
}

/** The gateway is standing in for the subscription right now (until its limit resets). */
export function failoverEngaged() {
  const c = load();
  return !!(c.failover.enabled && !c.enabled && c.failoverUntil > Date.now() && c.baseUrl && c.token);
}

/** Which limit a rate_limit_event's info is about: 'weekly', 'five_hour' or ''. */
export function limitKind(info) {
  const t = String(info?.rateLimitType || '');
  if (t.startsWith('seven_day')) return 'weekly';
  if (t === 'five_hour') return 'five_hour';
  return '';
}

/**
 * A chat saw the CLI's rate_limit_event. If the subscription is now blocked by a limit the
 * failover covers, switch every chat to the gateway until it resets. Returns true when this
 * event made the gateway step in (or moved its end later).
 */
export function onRateLimit(info) {
  const c = load();
  if (!c.failover.enabled || c.enabled || !c.baseUrl || !c.token) return false;
  // Rejected and not carried by extra usage (overage): the subscription can't answer.
  if (info?.status !== 'rejected' || info.isUsingOverage || !info.resetsAt) return false;
  const kind = limitKind(info);
  if (!((kind === 'weekly' && c.failover.weekly) || (kind === 'five_hour' && c.failover.fiveHour))) return false;
  const until = Number(info.resetsAt) * 1000;
  if (!(until > Date.now()) || (failoverEngaged() && until <= c.failoverUntil)) return false;
  save({ ...c, failoverUntil: until, failoverKind: kind });
  return true;
}

let endTimer = null;
function scheduleFailoverEnd() {
  clearTimeout(endTimer);
  const c = load();
  if (!c.failoverUntil) return;
  const ms = c.failoverUntil - Date.now();
  // Past its end: back to the subscription (the next limit, if any, switches again).
  if (ms <= 0) return endFailover();
  endTimer = setTimeout(scheduleFailoverEnd, Math.min(ms + 1000, 2 ** 31 - 1));
  endTimer.unref?.();
}

/** Back to the subscription now (the limit reset, or the user asked). */
export function endFailover() {
  const c = load();
  if (!c.failoverUntil) return gatewayStatus();
  save({ ...c, failoverUntil: 0, failoverKind: '' });
  return gatewayStatus();
}

/** Called once at start: picks up a failover that was running before a restart. */
export function startFailoverTimer() {
  scheduleFailoverEnd();
}

// The gateway's own variables. Once the switch has been turned off in the UI they are also
// removed from the server's environment (.env), so "off" really means the Claude login.
const GATEWAY_ENV = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY'];

/** Turned off in the UI (saved), as opposed to never set up here. */
function switchedOff() {
  const c = load();
  return c.saved && !gatewayActive();
}

/**
 * Gateway set up outside the UI (.env or ~/.claude/settings.json). It applies only until the
 * switch here is used: from then on the switch decides (see gatewaySettingsEnv).
 */
function externalGateway() {
  if (switchedOff() || loadTok().use) return null;
  if (process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_AUTH_TOKEN) return { source: 'env', baseUrl: process.env.ANTHROPIC_BASE_URL };
  const e = settingsEnv();
  if (e.ANTHROPIC_BASE_URL && e.ANTHROPIC_AUTH_TOKEN) return { source: 'settings', baseUrl: e.ANTHROPIC_BASE_URL };
  return null;
}

/** Any gateway in use (the UI's, or one configured by hand): the Claude login doesn't matter then. */
export function gatewayMode() {
  if (failoverEngaged()) return { source: 'failover', baseUrl: load().baseUrl, until: load().failoverUntil, kind: load().failoverKind };
  if (gatewayActive()) return { source: 'ui', baseUrl: load().baseUrl };
  return externalGateway();
}

function settingsFile() {
  return path.join(config.claudeConfigDir, 'settings.json');
}

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
  } catch {
    return null;
  }
}

function settingsEnv() {
  const s = readSettings();
  return s && s.env && typeof s.env === 'object' ? s.env : {};
}

/** Keys in ~/.claude/settings.json "env" that override what gateway mode passes. */
export function settingsConflicts() {
  const e = settingsEnv();
  const c = load();
  return SETTINGS_CONFLICTS.filter((k) => {
    if (e[k] == null || e[k] === '') return false;
    // Same gateway already written there by hand: not a conflict.
    if (k === 'ANTHROPIC_BASE_URL') return trimUrl(e[k]) !== trimUrl(c.baseUrl);
    if (k === 'ANTHROPIC_AUTH_TOKEN') return e[k] !== c.token;
    return true;
  });
}

/** Remove those keys from ~/.claude/settings.json (a copy of the old file is kept next to it). */
export function fixSettingsConflicts() {
  const s = readSettings();
  const keys = settingsConflicts();
  if (!s || !keys.length) return { removed: [] };
  const f = settingsFile();
  fs.copyFileSync(f, f + '.before-gateway');
  for (const k of keys) delete s.env[k];
  if (!Object.keys(s.env).length) delete s.env;
  fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
  return { removed: keys, backup: f + '.before-gateway' };
}

/**
 * Move a gateway written by hand into ~/.claude/settings.json (as the gateway's own setup does)
 * into this server's setting, so the switch here can turn it off. A copy of the old file is kept.
 */
export function importFromSettings() {
  const s = readSettings();
  const e = s?.env || {};
  if (!e.ANTHROPIC_BASE_URL || !e.ANTHROPIC_AUTH_TOKEN) throw new Error('No gateway in settings.json to take over.');
  const c = { ...load(), enabled: true, baseUrl: trimUrl(e.ANTHROPIC_BASE_URL), token: String(e.ANTHROPIC_AUTH_TOKEN).trim() };
  if ('CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY' in e) c.discovery = e.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY !== '0';
  const f = settingsFile();
  fs.copyFileSync(f, f + '.before-gateway');
  for (const k of GATEWAY_ENV) delete s.env[k];
  if (!Object.keys(s.env).length) delete s.env;
  fs.writeFileSync(f, JSON.stringify(s, null, 2) + '\n');
  save(c);
  return gatewayStatus();
}

function trimUrl(u) {
  return String(u || '').trim().replace(/\/+$/, '');
}

function hint(token) {
  return token ? `…${token.slice(-4)}` : '';
}

/** What Settings shows. Never includes the key itself. */
export function gatewayStatus() {
  const c = load();
  const ext = externalGateway();
  const envConflicts = CONFLICT_ENV.filter((k) => process.env[k]);
  return {
    enabled: c.enabled,
    active: gatewayActive(),
    baseUrl: c.baseUrl,
    hasToken: !!c.token,
    tokenHint: hint(c.token),
    discovery: c.discovery,
    failover: c.failover,
    failoverUntil: failoverEngaged() ? c.failoverUntil : 0,
    failoverKind: failoverEngaged() ? c.failoverKind : '',
    // The advisor tool, turned off on the gateway because the gateway refused its model (that model's id).
    advisorOff: c.advisorOff || '',
    mode: gatewayMode(),
    external: ext && !gatewayActive() ? ext : null,
    settingsConflicts: settingsConflicts(),
    envConflicts,
    settingsPath: settingsFile(),
    // An apiKeyHelper (another way to hand Claude Code a key) also skips the Claude login.
    apiKeyHelper: !!readSettings()?.apiKeyHelper,
    // A gateway written into settings.json by hand (ignored by chats here once the switch is used).
    settingsGateway: !!(settingsEnv().ANTHROPIC_BASE_URL && settingsEnv().ANTHROPIC_AUTH_TOKEN),
    // A Claude OAuth token in use instead of the server's Claude login (see tokenStatus).
    login: oauthTokenMode(),
  };
}

/** Update the setting. token: undefined keeps the saved key, '' removes it. */
export function setGateway({ enabled, baseUrl, token, discovery, failover, advisorOff }) {
  const c = { ...load() };
  if (advisorOff !== undefined) c.advisorOff = advisorOff ? String(advisorOff).slice(0, 100) : '';
  if (baseUrl !== undefined) {
    const u = trimUrl(baseUrl);
    if (u && !/^https?:\/\/[^\s/]+/i.test(u)) throw new Error('The gateway address must start with https://');
    c.baseUrl = u;
  }
  if (token !== undefined) {
    const t = String(token).trim();
    if (/\s/.test(t)) throw new Error('The key has spaces in it. Paste only the key.');
    c.token = t;
  }
  if (discovery !== undefined) c.discovery = !!discovery;
  if (enabled !== undefined) c.enabled = !!enabled;
  if (failover !== undefined) {
    c.failover = failoverCfg({ ...c.failover, ...failover });
    // Failover turned off, or a limit kind it was standing in for unticked: back to the subscription.
    if (!c.failover.enabled || (c.failoverKind === 'weekly' && !c.failover.weekly) || (c.failoverKind === 'five_hour' && !c.failover.fiveHour)) {
      c.failoverUntil = 0;
      c.failoverKind = '';
    }
  }
  if ((c.enabled || c.failover.enabled) && (!c.baseUrl || !c.token)) throw new Error('Enter the gateway address and your key first.');
  save(c);
  return gatewayStatus();
}

// ---- Claude OAuth token: sign in with a token from `claude setup-token` ----
// The long-lived token (CLAUDE_CODE_OAUTH_TOKEN) is billed to the Claude subscription it was made
// with, like the interactive login, but needs no browser and doesn't expire for a year. Kept in
// the data folder (claude-token.json, mode 0600) and never sent back to the browser.
//
// `use` is the choice in Settings > Account: 'token' (this token), 'login' (the server's own Claude
// login, even if .env or settings.json set a token) or '' (never chosen: the environment as it is).
// The gateway, when in use (Always, or standing in as fallback), still wins over both.
const TOKEN_FILE = () => path.join(config.dataDir, 'claude-token.json');

// Claude Code picks any of these over CLAUDE_CODE_OAUTH_TOKEN (cloud providers, API keys, another
// endpoint), so they are removed while the token is in use.
const TOKEN_OVERRIDES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_API_KEY', ...GATEWAY_ENV];

let tokCached;
function loadTok() {
  if (tokCached !== undefined) return tokCached;
  try {
    const j = JSON.parse(fs.readFileSync(TOKEN_FILE(), 'utf8'));
    tokCached = { use: ['token', 'login'].includes(j.use) ? j.use : '', token: String(j.token || '') };
  } catch {
    tokCached = { use: '', token: '' };
  }
  return tokCached;
}

function saveTok(t) {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = TOKEN_FILE() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ use: t.use, token: t.token }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, TOKEN_FILE());
  try {
    fs.chmodSync(TOKEN_FILE(), 0o600);
  } catch {}
  tokCached = { use: t.use, token: t.token };
  for (const fn of listeners) {
    try {
      fn();
    } catch {}
  }
}

/** Chats sign in with the saved token right now (chosen, saved, and no gateway in front of it). */
export function oauthTokenActive() {
  const t = loadTok();
  return t.use === 'token' && !!t.token && !gatewayActive();
}

/** { source: 'ui' | 'env' | 'settings' } when chats sign in with an OAuth token, else null. */
export function oauthTokenMode() {
  if (oauthTokenActive()) return { source: 'ui', hint: hint(loadTok().token) };
  if (loadTok().use || gatewayMode()) return null;
  if (settingsEnv().CLAUDE_CODE_OAUTH_TOKEN) return { source: 'settings' };
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return { source: 'env' };
  return null;
}

/** What Settings shows about the token. Never includes the token itself. */
export function tokenStatus() {
  const t = loadTok();
  return {
    use: t.use,
    hasToken: !!t.token,
    tokenHint: hint(t.token),
    active: oauthTokenActive(),
    mode: oauthTokenMode(),
    // Chosen, but the gateway answers instead (Always, or standing in while a limit is reached).
    gateway: t.use === 'token' && !!t.token && gatewayActive() ? (failoverEngaged() ? 'failover' : 'always') : '',
    // Set outside the UI: applies until a choice is made here.
    envToken: !!process.env.CLAUDE_CODE_OAUTH_TOKEN,
    settingsToken: !!settingsEnv().CLAUDE_CODE_OAUTH_TOKEN,
    // Also picked over the token by Claude Code; chats here turn it off while the token is in use.
    apiKeyHelper: !!readSettings()?.apiKeyHelper,
    settingsPath: settingsFile(),
  };
}

/** Normalise a pasted token, or throw a readable error. */
export function cleanToken(token) {
  const t = String(token || '').trim();
  if (!t) throw new Error('Paste the token first.');
  if (/\s/.test(t)) throw new Error('The token has spaces in it. Paste only the token.');
  if (t.startsWith('sk-ant-api')) throw new Error('That is an API key, not an OAuth token. Run claude setup-token to make a token.');
  if (!t.startsWith('sk-ant-')) throw new Error('That does not look like a Claude token (they start with sk-ant-oat). Run claude setup-token and paste what it prints.');
  return t;
}

/** Update the choice. token: undefined keeps the saved token, '' removes it. */
export function setToken({ use, token }) {
  const t = { ...loadTok() };
  if (token !== undefined) t.token = token === '' ? '' : cleanToken(token);
  if (use !== undefined) {
    if (!['token', 'login'].includes(use)) throw new Error('Unknown sign-in choice');
    t.use = use;
  }
  if (!t.token && t.use === 'token') {
    if (token === '') t.use = 'login';
    else throw new Error('Paste a token first.');
  }
  saveTok(t);
  return tokenStatus();
}

/**
 * Environment and --settings env for trying a token (saved or just typed) with the real CLI,
 * whatever the gateway is set to.
 */
export function tokenTestEnv(token) {
  const tok = token ? cleanToken(token) : loadTok().token;
  if (!tok) throw new Error('Paste a token first.');
  const env = { ...process.env };
  for (const k of PRIVATE_ENV) delete env[k];
  for (const k of [...TOKEN_OVERRIDES, 'ANTHROPIC_AUTH_TOKEN']) delete env[k];
  env.CLAUDE_CODE_OAUTH_TOKEN = tok;
  const settings = Object.fromEntries([...TOKEN_OVERRIDES, 'ANTHROPIC_AUTH_TOKEN'].map((k) => [k, '']));
  if (settingsEnv().CLAUDE_CODE_OAUTH_TOKEN) settings.CLAUDE_CODE_OAUTH_TOKEN = tok;
  return { env, settings };
}

/**
 * Apply gateway mode to the environment of a claude (or shell) process this server starts.
 * `env` is already the merged environment; `extra` is what the user set for this chat's
 * environment in the UI (kept as is). Also strips the server's private variables.
 */
export function applyGateway(env, extra = {}) {
  for (const k of PRIVATE_ENV) delete env[k];
  if (!gatewayActive()) {
    if (switchedOff()) for (const k of GATEWAY_ENV) if (!(k in extra)) delete env[k];
    const t = loadTok();
    if (oauthTokenActive()) {
      for (const k of TOKEN_OVERRIDES) delete env[k];
      env.CLAUDE_CODE_OAUTH_TOKEN = t.token;
    } else if (t.use === 'login') delete env.CLAUDE_CODE_OAUTH_TOKEN;
    return env;
  }
  const c = load();
  for (const k of CONFLICT_ENV) delete env[k];
  for (const k of MODEL_PINS) if (!(k in extra)) delete env[k];
  env.ANTHROPIC_BASE_URL = c.baseUrl;
  env.ANTHROPIC_AUTH_TOKEN = c.token;
  if (c.discovery) env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  else delete env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
  if (c.advisorOff) env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
  return env;
}

/**
 * The same choice as settings for a claude session's --settings flag. Claude Code applies the
 * "env" of ~/.claude/settings.json (and a project's .claude/settings*.json) over the environment
 * we pass, but --settings over those, so this is what makes the switch win whatever those files
 * say. An empty value unsets a variable. The key itself only goes in here when settings.json has
 * a key of its own to override (it is in the environment already otherwise).
 */
export function gatewaySettingsEnv() {
  const c = load();
  if (gatewayActive()) {
    const out = Object.fromEntries(CONFLICT_ENV.map((k) => [k, '']));
    out.ANTHROPIC_BASE_URL = c.baseUrl;
    out.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = c.discovery ? '1' : '';
    if (c.advisorOff) out.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
    if (settingsEnv().ANTHROPIC_AUTH_TOKEN) out.ANTHROPIC_AUTH_TOKEN = c.token;
    return out;
  }
  let out = null;
  if (switchedOff()) out = Object.fromEntries([...GATEWAY_ENV, 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].map((k) => [k, '']));
  const t = loadTok();
  if (oauthTokenActive()) {
    // Everything Claude Code would pick over the token is blanked. The token itself only goes in
    // the arguments when a settings.json has a token of its own to override.
    out = { ...out, ...Object.fromEntries(TOKEN_OVERRIDES.map((k) => [k, ''])) };
    if (settingsEnv().CLAUDE_CODE_OAUTH_TOKEN) out.CLAUDE_CODE_OAUTH_TOKEN = t.token;
  } else if (t.use === 'login') out = { ...out, CLAUDE_CODE_OAUTH_TOKEN: '' };
  return out;
}

/** Add gatewaySettingsEnv() to a claude session's arguments (merged into a --settings already there). */
export function withGatewayArgs(args) {
  const genv = gatewaySettingsEnv();
  if (!genv) return args;
  // An apiKeyHelper in any settings file also beats the OAuth token; an empty one turns it off.
  const more = oauthTokenActive() ? { apiKeyHelper: '' } : {};
  const out = [...args];
  const i = out.lastIndexOf('--settings');
  if (i >= 0 && i + 1 < out.length) {
    let s;
    try {
      s = JSON.parse(out[i + 1]);
    } catch {}
    if (s && typeof s === 'object') {
      out[i + 1] = JSON.stringify({ ...s, ...more, env: { ...(s.env || {}), ...genv } });
      return out;
    }
  }
  out.push('--settings', JSON.stringify({ ...more, env: genv }));
  return out;
}

/** The environment for a claude process: the server's own, plus `extra`, in gateway mode if on. */
export function claudeEnv(extra = {}) {
  return applyGateway({ ...process.env, ...extra }, extra);
}

/**
 * The gateway's model list (GET <base>/v1/models with the key), as { id, displayName }.
 * Throws with a readable message when the gateway can't be reached or refuses the key.
 * `override` tests an address/key typed in Settings before it is saved.
 */
export async function gatewayModels(override = {}) {
  const c = load();
  const baseUrl = trimUrl(override.baseUrl ?? c.baseUrl);
  const token = override.token || c.token;
  if (!baseUrl || !token) throw new Error('Enter the gateway address and your key first.');
  let r;
  try {
    r = await fetch(`${baseUrl}/v1/models?limit=1000`, {
      headers: { authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    const why = e?.cause?.code || e?.name || e?.message || 'error';
    throw new Error(`Could not reach the gateway (${why}). If it is on the company network, check this server can reach it (VPN).`);
  }
  if (r.status === 401 || r.status === 403) throw new Error(`The gateway refused the key (HTTP ${r.status}). Check the key, or get a new one from your gateway.`);
  if (!r.ok) throw new Error(`The gateway answered HTTP ${r.status}.`);
  let j;
  try {
    j = await r.json();
  } catch {
    throw new Error('The gateway did not answer with a model list. Check the address (it usually ends in /anthropic).');
  }
  const list = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : [];
  return list.filter((m) => m && typeof m.id === 'string').map((m) => ({ id: m.id, displayName: m.display_name || m.id }));
}
