#!/usr/bin/env node
// A stand-in for the `claude` CLI in stream-JSON mode, for tests (CW_CLAUDE_BIN=scripts/fake-claude.mjs).
// It starts the MCP servers from --mcp-config and follows directives found in each prompt:
//   @@call <server>__<tool> <json>   call that MCP tool (shown as a tool_use + tool_result)
//   @@say <text>                     reply with text
//   @@sayjson <json string>          reply with that text (for multi-line replies)
//   @@sleep <ms>                     wait (keeps the turn running)
//   @@fail [text]                    end the turn with an error (text = the error)
//   @@write <path> <text>            write a file in the working folder (like an Edit)
//   @@writetool <path> <text>        the same, shown as a Write tool_use + tool_result (as the real CLI does)
//   @@bashfail <command>             a Bash call that fails (tool_result with is_error)
//   @@usage <tokens>                 report this many input tokens on this turn's replies (context size)
//   @@ratelimit <json>               emit a rate_limit_event with these plan usage windows
//   @@limit <json>                   the subscription is out: emit a rejected rate_limit_event with this info
//                                    and fail the turn (ignored on a gateway: ANTHROPIC_AUTH_TOKEN set)
//   @@ask <tool> <json>              ask permission to use a tool (can_use_tool) and wait; then say the answer
//   @@bgtask <ms> [text]             start a background agent that ends <ms> later and wakes a follow-up turn
//                                    (text starting with @@ is that turn's script, lines split by ' ;; ')
//   @@bash <command>                 a Bash call that succeeds (tool_use + tool_result "ok")
//   @@approve <tool> <json>          like @@ask, without saying the answer afterwards
//   @@elicit <server> <url> [words]  an MCP server asks the user to open a link (URL-mode elicitation); then say the answer (or words if accepted)
// FAKE_PERM_DEST=<destination>: where the permission suggestions say an "always" rule goes (default session)
// FAKE_CLAUDE_SCRIPT=<file.json>: [{ "match": "words", "run": ["@@say …", …] }] adds those directives
// to any message containing the words, so demos can show plain messages.
//                                    with no user message (saying [text], or nothing)
// PreToolUse HTTP hooks run before @@write/@@writetool (a refused write is redone at the path the
// refusal names, as Claude would). PostToolUse HTTP hooks from --settings run after each tool call, like the real CLI's
// ($VAR headers from allowedEnvVars); additionalContext they return is logged as hookContext.
// Directives inside a JSON argument are passed along verbatim, so a test can make one session
// tell another what to do. With no directive it replies "ok: <first line of the prompt>".
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const bgTimers = new Map(); // @@bgtask timers, by task id (stop_task clears one)
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sessionId = arg('--session-id') || arg('--resume') || crypto.randomUUID();
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const log = process.env.FAKE_CLAUDE_LOG;
const note = (o) => log && fs.appendFileSync(log, JSON.stringify({ pid: process.pid, sessionId, ...o }) + '\n');
note({ argv });
// FAKE_CLAUDE_LOG_ENV=K1,K2: also log those variables as this process got them (gateway tests).
if (process.env.FAKE_CLAUDE_LOG_ENV) note({ argv, env: Object.fromEntries(process.env.FAKE_CLAUDE_LOG_ENV.split(',').map((k) => [k, process.env[k] ?? null])) });

// One-shot `-p "<prompt>" --output-format json` (the OAuth token test): one result, like the real CLI.
// The token in FAKE_CLAUDE_GOOD_TOKEN works; any other gets the real CLI's 401 answer.
if (arg('--output-format') === 'json') {
  const good = !!process.env.CLAUDE_CODE_OAUTH_TOKEN && process.env.CLAUDE_CODE_OAUTH_TOKEN === process.env.FAKE_CLAUDE_GOOD_TOKEN;
  out(good ? { type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: sessionId } : { type: 'result', subtype: 'success', is_error: true, api_error_status: 401, result: 'Not logged in · Please run /login', session_id: sessionId });
  process.exit(0);
}

// ---- MCP clients ----
const servers = {};
let mcpCfg = {};
try {
  mcpCfg = JSON.parse(arg('--mcp-config') || '{}').mcpServers || {};
} catch {}
// FAKE_CLAUDE_USER_MCP=1: also start the user's MCP servers from $CLAUDE_CONFIG_DIR/.claude.json, as the real CLI does.
if (process.env.FAKE_CLAUDE_USER_MCP === '1') {
  try {
    const user = JSON.parse(fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), '.claude.json'), 'utf8')).mcpServers || {};
    mcpCfg = { ...user, ...mcpCfg };
  } catch {}
}
for (const [name, cfg] of Object.entries(mcpCfg)) {
  if (cfg.type && cfg.type !== 'stdio') continue;
  const p = spawn(cfg.command, cfg.args || [], { env: { ...process.env, ...(cfg.env || {}) }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiters = new Map();
  let id = 0;
  readline.createInterface({ input: p.stdout }).on('line', (l) => {
    try {
      const m = JSON.parse(l);
      waiters.get(m.id)?.(m);
      waiters.delete(m.id);
    } catch {}
  });
  // A server that couldn't start or quit answers every call with an error (the real CLI: connection closed).
  let dead = false;
  const closed = () => ({ error: { code: -32000, message: `MCP server "${name}" failed: Connection closed` } });
  p.on('error', () => p.emit('exit'));
  p.on('exit', () => {
    dead = true;
    for (const w of waiters.values()) w(closed());
    waiters.clear();
  });
  const rpc = (method, params) =>
    new Promise((resolve) => {
      if (dead) return resolve(closed());
      const i = ++id;
      waiters.set(i, resolve);
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
    });
  servers[name] = { rpc, proc: p, ready: rpc('initialize', { protocolVersion: '2024-11-05' }) };
}

let hooks = [];
let preHooks = []; // [{ matcher: RegExp, hook }]
try {
  const st = JSON.parse(arg('--settings') || '{}');
  hooks = (st.hooks?.PostToolUse || []).flatMap((h) => h.hooks || []).filter((h) => h.type === 'http');
  preHooks = (st.hooks?.PreToolUse || []).flatMap((h) => (h.hooks || []).filter((x) => x.type === 'http').map((x) => ({ matcher: new RegExp(`^(?:${h.matcher || '.*'})$`), hook: x })));
} catch {}
const hookHeaders = (h) => {
  const allowed = new Set(h.allowedEnvVars || []);
  const headers = { 'content-type': 'application/json' };
  for (const [k, v] of Object.entries(h.headers || {})) headers[k] = String(v).replace(/\$([A-Z_][A-Z0-9_]*)/g, (m, n) => (allowed.has(n) ? process.env[n] || '' : ''));
  return headers;
};
/** PreToolUse HTTP hooks (the edit hook): returns the deny reason, or null to go ahead. */
async function preToolUse(toolName, input) {
  for (const { matcher, hook } of preHooks) {
    if (!matcher.test(toolName)) continue;
    try {
      const r = await fetch(hook.url, { method: 'POST', headers: hookHeaders(hook), body: JSON.stringify({ session_id: sessionId, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: input, cwd: process.cwd() }) });
      const j = await r.json().catch(() => ({}));
      if (j.hookSpecificOutput?.permissionDecision === 'deny') {
        note({ hookDenied: toolName, reason: j.hookSpecificOutput.permissionDecisionReason });
        return j.hookSpecificOutput.permissionDecisionReason || 'denied';
      }
    } catch (e) {
      note({ hookError: e.message });
    }
  }
  return null;
}
/** Where a refused edit says to redo it ("Make the change there instead: <path>."), as Claude would. */
const redoPath = (reason) => reason?.match(/Make the change there instead: (\S+?)\. /)?.[1] || null;
async function postToolUse(toolName, input, response) {
  for (const h of hooks) {
    const allowed = new Set(h.allowedEnvVars || []);
    const headers = { 'content-type': 'application/json' };
    for (const [k, v] of Object.entries(h.headers || {})) headers[k] = String(v).replace(/\$([A-Z_][A-Z0-9_]*)/g, (m, n) => (allowed.has(n) ? process.env[n] || '' : ''));
    try {
      const r = await fetch(h.url, { method: 'POST', headers, body: JSON.stringify({ session_id: sessionId, hook_event_name: 'PostToolUse', tool_name: toolName, tool_input: input, tool_response: response }) });
      const j = await r.json().catch(() => ({}));
      const ctx = j.hookSpecificOutput?.additionalContext;
      if (ctx) note({ hookContext: ctx });
    } catch (e) {
      note({ hookError: e.message });
    }
  }
}

// FAKE_CLAUDE_COMMANDS=<json list of {name, description, builtin, local}>: the slash commands it lists
// (local: the CLI answers it itself, without echoing the prompt).
const fakeCommands = process.env.FAKE_CLAUDE_COMMANDS ? JSON.parse(process.env.FAKE_CLAUDE_COMMANDS) : [];
// Like the real CLI, the folder's own skills (.claude/skills/<name>/SKILL.md) are listed too.
for (const dir of [process.cwd(), ...argv.flatMap((a, i) => (a === '--add-dir' ? [argv[i + 1]] : []))]) {
  let names = [];
  try {
    names = fs.readdirSync(path.join(dir, '.claude', 'skills'));
  } catch {}
  for (const name of names) {
    try {
      const md = fs.readFileSync(path.join(dir, '.claude', 'skills', name, 'SKILL.md'), 'utf8');
      fakeCommands.push({ name, description: /^description:\s*(.*)$/m.exec(md)?.[1] || '', builtin: false });
    } catch {}
  }
}
// Like the real CLI (2.1.346): a resumed conversation started without --model goes on with the
// model it last ran on; --model default is the account default.
const modelFile = path.join(os.tmpdir(), 'fake-claude-models', sessionId);
let fakeModel = arg('--model');
if (!fakeModel) {
  try {
    fakeModel = fs.readFileSync(modelFile, 'utf8');
  } catch {}
}
if (!fakeModel || fakeModel === 'default') fakeModel = 'fake-model';
try {
  fs.mkdirSync(path.dirname(modelFile), { recursive: true });
  fs.writeFileSync(modelFile, fakeModel);
} catch {}
note({ model: fakeModel });
out({ type: 'system', subtype: 'init', session_id: sessionId, model: fakeModel, permissionMode: arg('--permission-mode') || 'default', tools: [], mcp_servers: Object.keys(servers).map((n) => ({ name: n, status: 'connected' })), slash_commands: fakeCommands.map((c) => c.name), claude_code_version: 'fake' });

let msgN = 0;
let cumCost = 0;
// FAKE_CLAUDE_ADVISOR=<model id>: the advisor model (get_settings applied.advisor), sent with every turn.
const FAKE_ADVISOR = process.env.FAKE_CLAUDE_ADVISOR || ''; // total_cost_usd is the process's running total, as the real CLI reports it
// get_context_usage: a /context breakdown like the CLI's.
let fakeEffort = arg('--effort') || 'medium';
const FAKE_CONTEXT = { totalTokens: 41200, maxTokens: 200000, percentage: 21, model: 'claude-fake', categories: [{ name: 'System prompt', tokens: 3100 }, { name: 'System tools', tokens: 14800 }, { name: 'MCP tools', tokens: 6200 }, { name: 'Memory files', tokens: 1900 }, { name: 'Messages', tokens: 15200 }, { name: 'Free space', tokens: 158800 }], memoryFiles: [{ path: 'CLAUDE.md', tokens: 1900 }] };
const asks = new Map(); // can_use_tool request id -> resolve
const queue = [];
let running = false;

async function runTurn(text) {
  const t0 = Date.now();
  if (process.env.FAKE_CLAUDE_SCRIPT) {
    try {
      const rules = JSON.parse(fs.readFileSync(process.env.FAKE_CLAUDE_SCRIPT, 'utf8'));
      const hit = rules.find((r) => text.toLowerCase().includes(r.match.toLowerCase()));
      if (hit) text = `${text}\n${hit.run.join('\n')}`;
    } catch {}
  }
  const lines = text.split('\n');
  let said = false;
  let failed = false;
  // The advisor's model goes in every request: a gateway key that doesn't allow it refuses the turn.
  if (FAKE_ADVISOR && process.env.ANTHROPIC_AUTH_TOKEN && process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL !== '1' && (process.env.FAKE_GATEWAY_DENY || '').split(',').includes(FAKE_ADVISOR)) {
    note({ advisorRefused: FAKE_ADVISOR });
    out({ type: 'result', subtype: 'success', is_error: true, result: `Failed to authenticate. API Error: 403 Model '${FAKE_ADVISOR}' is not allowed for virtual key 'USER: fake'`, duration_ms: 5, num_turns: 1, total_cost_usd: cumCost, session_id: sessionId });
    return;
  }
  let inputTokens = 100;
  // Only top-level directives of the prompt (not ones nested inside JSON strings).
  for (const line of lines) {
    const m = /^@@(call|sayjson|say|sleep|fail|write|writetool|bashfail|bash|usage|ratelimit|limit|ask|approve|bgtask|elicit)\b\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    let [, cmd, rest] = m;
    if (cmd === 'usage') {
      inputTokens = Number(rest) || 100;
    } else if (cmd === 'ratelimit') {
      out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: JSON.parse(rest || '{}') }, session_id: sessionId });
    } else if (cmd === 'say' || cmd === 'sayjson') {
      if (cmd === 'sayjson') rest = JSON.parse(rest);
      out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'text', text: rest }], usage: { input_tokens: inputTokens, output_tokens: 10 } }, parent_tool_use_id: null, session_id: sessionId });
      said = true;
    } else if (cmd === 'bgtask') {
      // @@bgtask <ms> [#<task id>] [words to say when it ends]
      const [, ms, fixedId, words] = /^(\d+)\s*(?:#(\S+)\s*)?([\s\S]*)$/.exec(rest) || [, '500', null, ''];
      const taskId = fixedId || `task_${crypto.randomBytes(4).toString('hex')}`;
      out({ type: 'system', subtype: 'task_started', task_id: taskId, task_type: 'local_agent', description: 'fake agent', is_backgrounded: true, session_id: sessionId });
      bgTimers.set(taskId, setTimeout(() => {
        bgTimers.delete(taskId);
        out({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'completed' }, session_id: sessionId });
        // Words that start with @@ are a script for the follow-up turn, lines split by ' ;; '.
        queue.push(words.startsWith('@@') ? words.split(' ;; ').join('\n') : words ? `@@say ${words}` : '@@quiet');
        drain();
      }, Number(ms)));
    } else if (cmd === 'sleep') {
      await new Promise((r) => setTimeout(r, Number(rest) || 100));
    } else if (cmd === 'limit') {
      if (!process.env.ANTHROPIC_AUTH_TOKEN) {
        out({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...JSON.parse(rest || '{}') }, session_id: sessionId });
        failed = 'Claude AI usage limit reached';
      }
    } else if (cmd === 'fail') {
      failed = rest || true;
    } else if (cmd === 'write') {
      const sp = rest.indexOf(' ');
      let file = sp < 0 ? rest : rest.slice(0, sp);
      const denied = await preToolUse('Write', { file_path: path.resolve(file) });
      if (denied && !(file = redoPath(denied))) continue;
      if (denied && (await preToolUse('Write', { file_path: file }))) continue;
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.writeFileSync(path.resolve(file), (sp < 0 ? '' : rest.slice(sp + 1)) + '\n');
      await postToolUse('Write', { file_path: file }, 'ok');
    } else if (cmd === 'writetool') {
      const sp = rest.indexOf(' ');
      let file = path.resolve(sp < 0 ? rest : rest.slice(0, sp));
      let useId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
      out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'tool_use', id: useId, name: 'Write', input: { file_path: file, content: sp < 0 ? '' : rest.slice(sp + 1) } }] }, parent_tool_use_id: null, session_id: sessionId });
      const denied = await preToolUse('Write', { file_path: file, content: sp < 0 ? '' : rest.slice(sp + 1) });
      if (denied) {
        out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: denied, is_error: true }] }, parent_tool_use_id: null, session_id: sessionId, uuid: crypto.randomUUID() });
        if (!(file = redoPath(denied)) || (await preToolUse('Write', { file_path: file }))) continue;
        useId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
        out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'tool_use', id: useId, name: 'Write', input: { file_path: file, content: sp < 0 ? '' : rest.slice(sp + 1) } }] }, parent_tool_use_id: null, session_id: sessionId });
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, (sp < 0 ? '' : rest.slice(sp + 1)) + '\n');
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: `File created successfully at: ${file}` }] }, parent_tool_use_id: null, session_id: sessionId, uuid: crypto.randomUUID() });
      await postToolUse('Write', { file_path: file }, 'ok');
    } else if (cmd === 'bash') {
      const useId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
      out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'tool_use', id: useId, name: 'Bash', input: { command: rest } }] }, parent_tool_use_id: null, session_id: sessionId });
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: 'ok' }] }, parent_tool_use_id: null, session_id: sessionId, uuid: crypto.randomUUID() });
      await postToolUse('Bash', { command: rest }, 'ok');
    } else if (cmd === 'bashfail') {
      const useId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
      out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'tool_use', id: useId, name: 'Bash', input: { command: rest } }] }, parent_tool_use_id: null, session_id: sessionId });
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: 'Exit code 1\nboom', is_error: true }] }, parent_tool_use_id: null, session_id: sessionId, uuid: crypto.randomUUID() });
      await postToolUse('Bash', { command: rest }, 'Exit code 1');
    } else if (cmd === 'ask' || cmd === 'approve') {
      const sp = rest.indexOf(' ');
      const tool = sp < 0 ? rest : rest.slice(0, sp);
      let input = {};
      try {
        input = sp < 0 ? {} : JSON.parse(rest.slice(sp + 1));
      } catch {}
      const reqId = `req_${crypto.randomBytes(4).toString('hex')}`;
      const useId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
      out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'tool_use', id: useId, name: tool, input }] }, parent_tool_use_id: null, session_id: sessionId });
      const r = await new Promise((resolve) => {
        asks.set(reqId, resolve);
        out({ type: 'control_request', request_id: reqId, request: { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: useId, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: tool }], behavior: 'allow', destination: process.env.FAKE_PERM_DEST || 'session' }] } });
      });
      note({ asked: tool, answer: r });
      const ans = r?.behavior === 'allow' ? `allowed${r.updatedInput?.answers ? ` ${JSON.stringify(r.updatedInput.answers)}` : ''}${r.updatedPermissions ? ' always' : ''}` : `denied${r?.message ? `: ${r.message}` : ''}`;
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: ans }] }, parent_tool_use_id: null, session_id: sessionId, uuid: crypto.randomUUID() });
      if (cmd === 'ask') {
        out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'text', text: `answer: ${ans}` }] }, parent_tool_use_id: null, session_id: sessionId });
        said = true;
      }
    } else if (cmd === 'elicit') {
      const [server, url, ...words] = rest.split(/\s+/);
      const reqId = `req_${crypto.randomBytes(4).toString('hex')}`;
      const r = await new Promise((resolve) => {
        asks.set(reqId, resolve);
        out({ type: 'control_request', request_id: reqId, request: { subtype: 'elicitation', mcp_server_name: server, message: `Sign in to ${server}`, mode: 'url', url, elicitation_id: reqId } });
      });
      note({ elicited: server, answer: r });
      out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'text', text: r?.action === 'accept' && words.length ? words.join(' ') : `elicit: ${r?.action}` }] }, parent_tool_use_id: null, session_id: sessionId });
      said = true;
    } else if (cmd === 'call') {
      const sp = rest.indexOf(' ');
      const full = sp < 0 ? rest : rest.slice(0, sp);
      let input = {};
      try {
        input = sp < 0 ? {} : JSON.parse(rest.slice(sp + 1));
      } catch (e) {
        input = { _parseError: e.message };
      }
      const [server, tool] = full.split('__');
      const useId = `toolu_${crypto.randomBytes(6).toString('hex')}`;
      out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'tool_use', id: useId, name: `mcp__${server}__${tool}`, input }], usage: { input_tokens: inputTokens, output_tokens: 10 } }, parent_tool_use_id: null, session_id: sessionId });
      let result = 'no such server';
      const s = servers[server];
      if (s) {
        await s.ready;
        const r = await s.rpc('tools/call', { name: tool, arguments: input });
        result = r.result?.content?.map((c) => c.text).join('\n') || JSON.stringify(r.error || r);
      }
      note({ call: full, input, result: result.slice(0, 1500) });
      out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: useId, content: result }] }, parent_tool_use_id: null, session_id: sessionId, uuid: crypto.randomUUID() });
      await postToolUse(`mcp__${server}__${tool}`, input, result);
    }
  }
  if (!said && !failed && !lines.some((l) => /^@@(call|write|writetool|bashfail|bash|approve|bgtask|quiet)/.test(l.trim()))) {
    out({ type: 'assistant', message: { id: `msg_${++msgN}`, role: 'assistant', content: [{ type: 'text', text: `ok: ${lines.find((l) => l.trim()) || ''}`.slice(0, 200) }] }, parent_tool_use_id: null, session_id: sessionId });
  }
  out({ type: 'result', subtype: failed ? 'error_during_execution' : 'success', is_error: failed, result: failed ? (typeof failed === 'string' ? failed : 'fake failure') : 'done', duration_ms: Date.now() - t0, num_turns: 1, total_cost_usd: (cumCost += Math.max(0.001, inputTokens * 3e-6)), modelUsage: { 'claude-fake': { inputTokens, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }, session_id: sessionId });
}

async function drain() {
  if (running) return;
  running = true;
  while (queue.length) await runTurn(queue.shift());
  running = false;
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.type === 'control_response' && asks.has(m.response?.request_id)) {
    const fn = asks.get(m.response.request_id);
    asks.delete(m.response.request_id);
    fn(m.response.response);
    return;
  }
  if (m.type === 'control_request') {
    const sub = m.request?.subtype;
    // Like the real CLI: bypass mid-session only if launched able to (FAKE_CLAUDE_NO_BYPASS: launched before the allow flag).
    const canBypass = (!process.env.FAKE_CLAUDE_NO_BYPASS && argv.includes('--allow-dangerously-skip-permissions')) || argv.includes('--dangerously-skip-permissions') || arg('--permission-mode') === 'bypassPermissions';
    if (sub === 'set_permission_mode') note({ sessionId, setMode: m.request.mode, ok: m.request.mode !== 'bypassPermissions' || canBypass });
    if (sub === 'set_permission_mode' && m.request.mode === 'bypassPermissions' && !canBypass) {
      out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions' } });
      return;
    }
    // FAKE_CLAUDE_IGNORE_EFFORT: a CLI that says yes to effortLevel but keeps its launch effort (get_settings shows it).
    if (sub === 'apply_flag_settings' && 'effortLevel' in (m.request.settings || {}) && !process.env.FAKE_CLAUDE_IGNORE_EFFORT) fakeEffort = m.request.settings.effortLevel || 'medium';
    // FAKE_CLAUDE_NO_LIVE_EFFORT: an older CLI that can't change effort in a running session.
    if (sub === 'apply_flag_settings') note({ sessionId, applyFlagSettings: m.request.settings, ok: !(process.env.FAKE_CLAUDE_NO_LIVE_EFFORT && 'effortLevel' in (m.request.settings || {})) });
    if (sub === 'apply_flag_settings' && process.env.FAKE_CLAUDE_NO_LIVE_EFFORT && 'effortLevel' in (m.request.settings || {})) {
      out({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'apply_flag_settings: unrecognized effortLevel' } });
      return;
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: sub === 'initialize' ? { commands: fakeCommands, models: process.env.FAKE_CLAUDE_MODELS ? JSON.parse(process.env.FAKE_CLAUDE_MODELS) : [] } : sub === 'get_context_usage' ? FAKE_CONTEXT : sub === 'get_settings' ? { effective: {}, applied: { effort: fakeEffort, advisor: FAKE_ADVISOR || null } } : {} } });
    if (sub === 'interrupt') queue.length = 0;
    if (sub === 'stop_task' && bgTimers.has(m.request.task_id)) {
      clearTimeout(bgTimers.get(m.request.task_id));
      bgTimers.delete(m.request.task_id);
      out({ type: 'system', subtype: 'task_updated', task_id: m.request.task_id, patch: { status: 'stopped' }, session_id: sessionId });
    }
    if (sub === 'set_model') {
      note({ sessionId, setModel: m.request.model });
      fakeModel = !m.request.model || m.request.model === 'default' ? 'fake-model' : m.request.model;
      try {
        fs.writeFileSync(modelFile, fakeModel);
      } catch {}
    }
    return;
  }
  if (m.type === 'user') {
    const c = m.message?.content;
    const text = typeof c === 'string' ? c : (c || []).filter((x) => x.type === 'text').map((x) => x.text).join('\n');
    const images = Array.isArray(c) ? c.filter((x) => x.type === 'image').length : 0;
    note({ prompt: text.slice(0, 20000), ...(images ? { images } : {}) });
    // A command marked local (like /mcp) is answered by the CLI itself: no echo of the prompt
    // (so no user_uuid), no model call, just a result.
    const local = fakeCommands.find((x) => x.local && new RegExp(`^/${x.name}(\\s|$)`).test(text.trim()));
    if (local) {
      setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false, result: `${local.name} handled locally`, duration_ms: 5, num_turns: 0, total_cost_usd: 0, session_id: sessionId }), 100);
      return;
    }
    out({ type: 'user', message: m.message, uuid: crypto.randomUUID(), session_id: sessionId, parent_tool_use_id: null });
    queue.push(text);
    drain();
  }
});
process.stdin.on('end', () => {
  for (const s of Object.values(servers)) s.proc.kill();
  setTimeout(() => process.exit(0), 50);
});
