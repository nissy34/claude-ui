// MCP logins: OAuth sign-in/sign-out and MCP elicitation (forms an MCP server asks the user to fill in).
//
// Claude's MCP OAuth flow redirects to http://localhost:<port>/callback on the machine running Claude.
// The sign-in page opens in the server's own browser, so that redirect reaches Claude by itself
// (watchSignIn notices). Without a server browser the user pastes the failed address back and we
// hand it to Claude with the control request mcp_oauth_callback_url.
// Tokens live in Claude's own credential store, so a sign-in from any process applies to every chat.
//
// The same methods run on a chat's process (ChatSession) and on McpAdmin, a background
// `claude` process per folder that the Settings page uses when no chat is involved.
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { claudeEnv, withGatewayArgs } from './gateway.js';
import { resolveCommand } from './launch.js';
import { withOpener } from './opener.js';

const FLOW_TTL = 15 * 60_000;

// ---------- elicitation ----------
export function elicitationEvent(reqId, req) {
  return {
    reqId,
    server: req.mcp_server_name,
    message: String(req.message || '').slice(0, 4000),
    mode: req.mode || (req.url ? 'url' : 'form'),
    url: req.url || null,
    schema: req.requested_schema || null,
    order: req.property_order || null,
    title: req.title || req.display_name || null,
    ts: Date.now(),
  };
}

export function elicitationResponse(action, content) {
  const a = ['accept', 'decline', 'cancel'].includes(action) ? action : 'cancel';
  return a === 'accept' && content && typeof content === 'object' ? { action: a, content } : { action: a };
}

// Rows from mcp_status carry each server's config (headers, env); keep only what the UI shows.
export function slimServers(list) {
  return (list || []).map((x) => ({
    name: x.name,
    status: x.status,
    ...(x.error ? { error: String(x.error).slice(0, 300) } : {}),
    ...(x.scope ? { scope: x.scope } : {}),
    ...(x.transport || x.config?.type ? { transport: x.transport || x.config.type } : {}),
  }));
}

let signedInListener = null;
/** Called after any process finishes a sign-in, so running chats can reconnect that server. */
export function onSignedIn(fn) {
  signedInListener = fn;
}

// ---------- OAuth methods, mixed into ChatSession and McpAdmin ----------
// Each host provides: proc, control(req, ms), ensureProcess(), touchIdle(), oauth (Map),
// setMcpServers(list), onMcpSignedIn(name), and a cached server list (mcpServerList()).
export const mcpAuthMethods = {
  oauthWaiting() {
    const now = Date.now();
    for (const [name, f] of this.oauth) if (now - f.at > FLOW_TTL) this.oauth.delete(name);
    return this.oauth.size > 0;
  },

  oauthFlows() {
    this.oauthWaiting();
    return [...this.oauth].map(([name, f]) => ({ name, port: f.port, authUrl: f.authUrl, at: f.at }));
  },

  async mcpStatus({ start = false } = {}) {
    if (!this.proc) {
      if (!start) return this.mcpServerList();
      this.ensureProcess();
      if (!this.proc) throw new Error('Claude could not start');
      this.touchIdle();
    }
    const r = await this.control({ subtype: 'mcp_status' }, 60_000);
    this.setMcpServers(r?.mcpServers);
    return this.mcpServerList();
  },

  async mcpAuthenticate(name) {
    name = String(name || '');
    if (!name) throw new Error('Which server?');
    this.ensureProcess();
    if (!this.proc) throw new Error('Claude is not running');
    this.touchIdle();
    // No redirectUri: keep the provider's registered localhost callback.
    const r = await this.control({ subtype: 'mcp_authenticate', serverName: name }, 120_000);
    if (!r?.requiresUserAction) {
      this.oauth.delete(name);
      this.refreshMcpSoon(name, false);
      return { done: true };
    }
    if (r.callbackExpected) this.oauth.set(name, { state: r.state, port: r.callbackPort, authUrl: r.authUrl, at: Date.now() });
    this.setMcpServers(null, { keep: true });
    this.watchSignIn(name, r.state);
    return { authUrl: r.authUrl, callbackExpected: !!r.callbackExpected, port: r.callbackPort };
  },

  /** The flow a pasted callback URL belongs to, matched by its OAuth state (or port). */
  oauthFlowFor(url) {
    this.oauthWaiting();
    const state = url.searchParams.get('state');
    for (const [name, f] of this.oauth) if (state && f.state === state) return name;
    for (const [name, f] of this.oauth) if (!f.state && f.port && String(f.port) === url.port) return name;
    return null;
  },

  async mcpCallback(name, callbackUrl) {
    if (!this.proc) throw new Error('This sign-in has ended (Claude stopped). Press Sign in again.');
    await this.control({ subtype: 'mcp_oauth_callback_url', serverName: name, callbackUrl }, 60_000);
    this.oauth.delete(name);
    this.onMcpSignedIn(name);
    this.refreshMcpSoon(name, true);
    signedInListener?.(name, this);
    return { ok: true };
  },

  // When the redirect reaches Claude by itself (sign-in done in the built-in browser), notice it.
  watchSignIn(name, state) {
    const started = Date.now();
    const tick = async () => {
      const f = this.oauth.get(name);
      if (!f || f.state !== state || !this.proc || Date.now() - started > FLOW_TTL) return;
      try {
        const s = (await this.mcpStatus()).find((x) => x.name === name);
        if (s?.status === 'connected') {
          this.oauth.delete(name);
          this.onMcpSignedIn(name);
          this.setMcpServers(null, { keep: true });
          signedInListener?.(name, this);
          return;
        }
      } catch {}
      setTimeout(tick, 3000);
    };
    setTimeout(tick, 3000);
  },

  cancelSignIn(name) {
    this.oauth.delete(name);
    this.setMcpServers(null, { keep: true });
  },

  async mcpSignOut(name) {
    this.ensureProcess();
    if (!this.proc) throw new Error('Claude is not running');
    this.touchIdle();
    await this.control({ subtype: 'mcp_clear_auth', serverName: String(name || '') }, 60_000);
    this.oauth.delete(name);
    await this.mcpStatus().catch(() => {});
    return { ok: true };
  },

  async mcpReconnect(name) {
    if (!this.proc) return;
    await this.control({ subtype: 'mcp_reconnect', serverName: name }, 60_000).catch(() => {});
    await this.mcpStatus().catch(() => {});
  },

  /**
   * Pick up MCP config changes in the running Claude, without restarting it (the conversation stays).
   * Verified with CLI 2.1.335: mcp_reconnect re-reads that server's config (a changed command, URL,
   * env or password applies); reload_plugins re-reads the config and connects new servers and drops
   * removed ones, but leaves existing ones as they are. Servers from --mcp-config (scope "dynamic",
   * our built-in ones) are untouched by both.
   *  - name: reconnect that server, or load it if this Claude doesn't have it yet.
   *  - no name: reload_plugins, then reconnect every server it already had (reconnect: false skips that).
   * reload_plugins changes the tool list, so mid-turn it waits for the turn to end (mcpReloadPending).
   * Returns { running, deferred, servers, added, removed, newCommands }.
   */
  async mcpReload(name, opts = {}) {
    try {
      return await this.mcpReloadNow(name, opts);
    } catch (e) {
      // Claude stopped meanwhile: the next start reads the config fresh anyway.
      if (!this.proc || /not running|process exited/.test(e.message)) return { running: false };
      throw e;
    }
  },

  async mcpReloadNow(name, { reconnect = true, why = '' } = {}) {
    if (!this.proc) return { running: false };
    const before = await this.mcpStatus().catch(() => this.mcpServerList());
    // Built-in (--mcp-config) servers aren't the user's to reload.
    const has = name && before.some((s) => s.name === name && s.scope !== 'dynamic');
    if (name && has) {
      await this.control({ subtype: 'mcp_reconnect', serverName: name }, 60_000);
      return { running: true, servers: await this.settleMcp(await this.mcpStatus().catch(() => this.mcpServerList())) };
    }
    if (this.isBusy?.()) {
      const p = this.mcpReloadPending;
      // Keep the strongest request: a queued Reload all still reconnects; any /reload-mcp still answers.
      // reconnect: true (every server) beats 'plugins' (plugin servers only) beats false.
      const want = name ? false : reconnect;
      const strongest = want === true || p?.reconnect === true ? true : want || p?.reconnect || false;
      // Two Settings changes (plugins, skills, MCP servers) stay a Settings reload; a /reload-mcp wins.
      const merged = !p || p.why === why ? why : p.why && why ? 'settings' : '';
      this.mcpReloadPending = { reconnect: strongest, why: merged };
      return { running: true, deferred: true };
    }
    this.mcpReloadPending = null;
    // reload_plugins also re-reads plugins (their skills, commands, agents, hooks) and answers with
    // the new command list (verified with CLI 2.1.340): a chat keeps its / menu in step from it.
    // "New" is measured against the list of the last initialize or reload, not the live one: the
    // CLI's skill-folder watcher may have listed a new skill already (it is still news here).
    const commandsBefore = this.reloadBase || this.meta?.commandInfo?.map((c) => c.name);
    const rp = await this.control({ subtype: 'reload_plugins' }, 120_000);
    let newCommands = [];
    if (Array.isArray(rp?.commands) && this.setCommands) {
      this.setCommands(rp.commands);
      const had = new Set(commandsBefore || []);
      if (commandsBefore) newCommands = rp.commands.map((c) => c.name).filter((n) => !had.has(n));
      this.reloadBase = rp.commands.map((c) => c.name);
    }
    let servers = await this.mcpStatus().catch(() => this.mcpServerList());
    if (!name && reconnect) {
      // reload_plugins leaves servers it already had as they were: reconnect them so new settings
      // (or a plugin's updated files, for reconnect 'plugins') apply.
      const had = new Set(before.map((s) => s.name));
      const again = servers.filter((s) => had.has(s.name) && !['disabled', 'needs-auth'].includes(s.status) && (reconnect === 'plugins' ? isPluginServer(s) : s.scope !== 'dynamic' || isPluginServer(s)));
      await Promise.all(again.map((s) => this.control({ subtype: 'mcp_reconnect', serverName: s.name }, 60_000).catch(() => {})));
      if (again.length) servers = await this.mcpStatus().catch(() => this.mcpServerList());
    }
    servers = await this.settleMcp(servers);
    const was = new Set(before.map((s) => s.name));
    const now = new Set(servers.map((s) => s.name));
    return { running: true, servers, added: [...now].filter((n) => !was.has(n)), removed: [...was].filter((n) => !now.has(n)), newCommands };
  },

  /** Servers just added connect in the background: wait a little (8 s at most) so the answer says how it went. */
  async settleMcp(servers) {
    for (let i = 0; i < 16 && servers.some((s) => s.status === 'pending' && s.scope !== 'dynamic'); i++) {
      await new Promise((r) => setTimeout(r, 500));
      servers = await this.mcpStatus().catch(() => servers);
    }
    return servers;
  },

  /** A server turned on or off for a folder in Settings: tell the running Claude. */
  async mcpSetEnabled(name, enabled) {
    if (!this.proc) return { running: false };
    await this.control({ subtype: 'mcp_toggle', serverName: name, enabled: !!enabled }, 60_000);
    return { running: true, servers: await this.mcpStatus().catch(() => this.mcpServerList()) };
  },

  // Claude reconnects a configured server after sign-in by itself; nudge it if it hasn't yet.
  refreshMcpSoon(name, reconnect) {
    const check = async (tries) => {
      try {
        const list = await this.mcpStatus();
        const s = list.find((x) => x.name === name);
        if (!s || s.status === 'connected' || tries <= 0) return;
        if (reconnect && tries === 3 && s.status !== 'pending') await this.control({ subtype: 'mcp_reconnect', serverName: name }, 60_000).catch(() => {});
        setTimeout(() => check(tries - 1), 1500);
      } catch {}
    };
    setTimeout(() => check(4), 1200);
  },
};

// A plugin's MCP server ("plugin:<plugin>:<server>"). The CLI reports these with scope "dynamic",
// like our --mcp-config ones (verified with CLI 2.1.340), but they are the user's to reconnect.
const isPluginServer = (s) => /^plugin:/.test(s.name || '');

// ---------- McpAdmin: a background claude process for the Settings page ----------
const IDLE_MS = 5 * 60_000;
const admins = new Map(); // cwd -> McpAdmin

export class McpAdmin {
  constructor(cwd) {
    this.cwd = cwd;
    this.proc = null;
    this.oauth = new Map();
    this.elicits = new Map();
    this.servers = [];
    this.waiters = new Map();
    this.stderr = [];
  }

  static for(cwd) {
    if (!admins.has(cwd)) admins.set(cwd, new McpAdmin(cwd));
    return admins.get(cwd);
  }
  static all() {
    return [...admins.values()];
  }

  mcpServerList() {
    return this.servers;
  }
  setMcpServers(list, { keep } = {}) {
    if (!keep) this.servers = slimServers(list);
  }
  onMcpSignedIn() {}

  snapshot() {
    return { cwd: this.cwd, running: !!this.proc, servers: this.servers, oauth: this.oauthFlows(), elicits: [...this.elicits.values()] };
  }

  ensureProcess() {
    if (this.proc) return;
    const env = withOpener(claudeEnv());
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', ...config.claudeArgs];
    let proc;
    try {
      const cmd = resolveCommand(config.claudeBin, withGatewayArgs(args));
      proc = spawn(cmd.file, cmd.args, { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      return;
    }
    this.proc = proc;
    proc.on('error', () => {});
    proc.stdin.on('error', () => {});
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      this.stderr.push(d);
      if (this.stderr.length > 20) this.stderr.shift();
    });
    readline.createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === 'control_response') {
        const r = msg.response || {};
        const w = this.waiters.get(r.request_id);
        if (w) {
          this.waiters.delete(r.request_id);
          r.subtype === 'error' ? w.reject(new Error(r.error)) : w.resolve(r.response);
        }
      } else if (msg.type === 'control_request') {
        const req = msg.request || {};
        if (req.subtype === 'elicitation') this.elicits.set(msg.request_id, elicitationEvent(msg.request_id, req));
        else this.write({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: `Unsupported request: ${req.subtype}` } });
      } else if (msg.type === 'control_cancel_request') {
        this.elicits.delete(msg.request_id);
      }
    });
    proc.on('exit', () => {
      if (this.proc !== proc) return;
      this.proc = null;
      for (const w of this.waiters.values()) w.reject(new Error('Claude exited'));
      this.waiters.clear();
      this.oauth.clear();
      this.elicits.clear();
    });
    this.control({ subtype: 'initialize' }, 60_000).catch(() => {});
  }

  write(obj) {
    if (!this.proc) return false;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }

  control(request, timeoutMs = 15_000) {
    const request_id = crypto.randomBytes(8).toString('hex');
    return new Promise((resolve, reject) => {
      if (!this.write({ type: 'control_request', request_id, request })) return reject(new Error('not running'));
      this.waiters.set(request_id, { resolve, reject });
      setTimeout(() => {
        if (this.waiters.delete(request_id)) reject(new Error('Claude did not answer in time'));
      }, timeoutMs);
    });
  }

  answerElicit({ reqId, action, content }) {
    if (!this.elicits.delete(reqId)) return;
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: elicitationResponse(action, content) } });
  }

  touchIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.oauthWaiting() || this.elicits.size) return this.touchIdle();
      this.stop();
    }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  stop() {
    clearTimeout(this.idleTimer);
    try {
      this.proc?.kill();
    } catch {}
  }
}
Object.assign(McpAdmin.prototype, mcpAuthMethods);

export function stopAllAdmins() {
  for (const a of admins.values()) a.stop();
}
