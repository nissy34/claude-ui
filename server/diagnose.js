// "Ask about this chat": a read-only helper chat that explains why something in claude-ui didn't
// work as expected.
//
// Normal chats don't know they run inside claude-ui and can't see its code, its logs or their own
// UI state, so they guess when asked "why did that happen?". The helper is a separate chat, opened
// on request for one target (a chat, a project thread or a coordinator). It runs in claude-ui's
// own source folder with only Read/Grep/Glob, plus the built-in `diagnose` MCP tools
// (server/mcp-diagnose.js), which read the target's state, its event log, its CLI transcript, its
// project's events and the server log. It changes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { transcriptPath } from './chat.js';
import { commit } from './server-admin.js';
import { recentLogs } from './server-log.js';

/** claude-ui's own folder: its source (server/, web/src/, docs/). */
export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_PARTS = ['server', 'web/src', 'docs', 'scripts', 'docker', 'README.md', 'package.json', 'Dockerfile', 'docker-compose.yml'];
let sourceDir = null;
let copyError = null;

/**
 * Copy files by reading and writing them. Not fs.cp/copyFile: on some home folders (bamba's, an NFS
 * mount) copyfile fails with EPERM, as it also tries to carry over the file's owner and times.
 * Skips node_modules, dist and symlinks.
 */
function copyTree(from, to) {
  const st = fs.lstatSync(from);
  if (st.isDirectory()) {
    if (/^(node_modules|dist|\.git)$/.test(path.basename(from))) return;
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) copyTree(path.join(from, name), path.join(to, name));
  } else if (st.isFile()) fs.writeFileSync(to, fs.readFileSync(from));
}

/**
 * Where the helper runs and its MCP server starts from. With the session runner, the CLI runs in
 * the runner container, whose image is only updated by `deploy.sh --runner`: its /app is an older
 * claude-ui (no mcp-diagnose.js at all after a first deploy of this feature, and old code to read
 * after any later one). So the running server copies its own source into the data folder both
 * containers share, once per server start (on first use), and the helper uses that copy. Without a runner the
 * CLI sees the server's own folder.
 */
export function helperSourceDir(store) {
  if (!config.runnerSocket) return APP_DIR;
  if (sourceDir && fs.existsSync(path.join(sourceDir, 'server', 'mcp-diagnose.js'))) return sourceDir;
  const dest = path.join(config.dataDir, 'claude-ui-source');
  const tmp = `${dest}.tmp-${process.pid}`;
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const part of SOURCE_PARTS) {
      const from = path.join(APP_DIR, part);
      if (fs.existsSync(from)) copyTree(from, path.join(tmp, part));
    }
    if (commit) fs.writeFileSync(path.join(tmp, 'COMMIT'), commit + '\n');
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
    sourceDir = dest;
    // Helper CLIs still running from before this server started (they live on in the runner) sit in
    // the folder just replaced: restart them on their next turn, so they get a working folder again.
    for (const h of store?.sessions?.values() || []) if (h.meta.diagnose && h.proc) h.envStale = true;
  } catch (e) {
    copyError = `could not copy claude-ui's source to ${dest}: ${e.message}`;
    console.warn(`[diagnose] ${copyError}`);
    fs.rmSync(tmp, { recursive: true, force: true });
    sourceDir = APP_DIR;
  }
  return sourceDir;
}
export const DIAGNOSE_TOOLS = ['overview', 'events', 'transcript', 'project_events', 'server_logs'];
const STARTED = Date.now();

const clip = (s, n) => {
  s = typeof s === 'string' ? s : s == null ? '' : JSON.stringify(s);
  return s.length > n ? s.slice(0, n) + `… [+${s.length - n}]` : s;
};
const oneLine = (s, n) => clip(String(s || '').replace(/\s+/g, ' ').trim(), n);
const time = (ts) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) : '-');

function regex(q) {
  if (!q) return null;
  try {
    return new RegExp(q, 'i');
  } catch {
    const g = String(q).toLowerCase();
    return { test: (s) => s.toLowerCase().includes(g) };
  }
}

export function diagnosePrompt(target) {
  const m = target?.meta || {};
  const what = m.cproject ? (m.role === 'coordinator' ? 'a project coordinator' : 'a project thread') : 'a chat';
  return [
    `You are claude-ui's own troubleshooter. claude-ui is a self-hosted web UI for Claude Code: a Node server (server/) that runs \`claude\` CLI processes in stream-JSON mode for chats, and Projects (a coordinator plus thread sessions, server/cprojects.js), with a React UI (web/src/).`,
    `The user opened you from ${what} named "${m.name || '?'}" (session id ${m.id || '?'}) to ask why something there did not work as expected. That session is "the target".`,
    `Your working folder is claude-ui's source code${commit ? ` (commit ${commit})` : ''}: the code that is running right now. Docs are in docs/ and README.md. Ignore node_modules/ and dist/.`,
    '',
    'Tools:',
    '- mcp__diagnose__overview: the target\'s state as the server sees it (process, mode, model, waiting permission prompts, queued messages, tasks, PR, CLI stderr, project and thread status). Call it first.',
    '- mcp__diagnose__events: the target\'s event log, the same rows the UI shows (messages, tool calls and results, permission prompts and answers, errors, notices), with timestamps. Filter with grep, page with before.',
    "- mcp__diagnose__transcript: the target's raw Claude Code transcript (what the CLI itself recorded), for when the UI log and the CLI disagree.",
    "- mcp__diagnose__project_events: for project sessions, the project's event log (wakes, deliveries, posts, decisions, status changes) for the target.",
    '- mcp__diagnose__server_logs: the claude-ui server log (errors, CLI exits, sign-ins, failed API calls).',
    "- Read, Grep, Glob: claude-ui's source, and the target's working folder.",
    '',
    'How to work:',
    '- Find the actual cause from evidence before answering: what happened (events with times), what the code does in that case (file:line), and why the two led to what the user saw. Say plainly when the evidence is not enough, and what would settle it.',
    '- Separate "claude-ui did this" (a bug or a design choice in this code) from "the model in that chat chose this" and from outside causes (CLI, network, sign-in, usage limit).',
    '- You are read-only. Do not change files, run commands, or message the target. If the cause is a bug, say where and what the fix would be, in a few lines; the user can start a chat to fix it.',
    '- Answer in short plain prose: the cause first, then the evidence, then the fix or workaround. No preamble.',
  ].join('\n');
}

/** The helper chat for a target: the open one if there is one, else a new one. */
export function openDiagnosis(store, target, question) {
  // A helper from before the source moved (a deploy turned the runner on) starts afresh.
  const live = [...store.sessions.values()].find((s) => s.meta.diagnose?.target === target.id && !s.meta.archived && s.meta.cwd === helperSourceDir(store));
  let s = live;
  if (!s) {
    s = store.create({ cwd: helperSourceDir(store), kind: 'chat', name: `Why? ${target.meta.name || 'chat'}`.slice(0, 80), permissionMode: 'default' });
    s.meta.customName = true;
    s.meta.diagnose = { target: target.id, targetName: target.meta.name, targetCwd: target.meta.cwd };
    // Shows under the chat in the sidebar, with a link back to it in the header.
    s.meta.parentId = target.id;
    s.meta.project = s.meta.cwd;
  }
  // Say so in the helper when the copy failed: with a runner its tools can't start from /app.
  if (copyError && !live) s.record({ k: 'error', text: `This helper may not be able to use its tools: ${copyError}. With the session runner, the runner's /app is an older claude-ui.` });
  const q = String(question || '').trim();
  if (q) s.submit({ text: q });
  store.save();
  return { session: s, reused: !!live };
}

/** The diagnose MCP server a helper starts now (ChatSession restarts a helper launched with another). */
export const diagnoseMcpPath = (store) => path.join(helperSourceDir(store), 'server', 'mcp-diagnose.js');

/** Launch arguments for a helper chat (ChatSession.ensureProcess). */
export function diagnoseLaunch(s) {
  const m = s.meta;
  const target = s.store.get(m.diagnose.target);
  const src = helperSourceDir(s.store);
  m.diagnose.launchedFrom = diagnoseMcpPath(s.store);
  const args = ['--mcp-config', JSON.stringify({ mcpServers: { diagnose: { type: 'stdio', command: process.execPath, args: [m.diagnose.launchedFrom] } } }), '--strict-mcp-config'];
  args.push('--append-system-prompt', diagnosePrompt(target || { meta: { id: m.diagnose.target, name: m.diagnose.targetName } }));
  args.push('--tools', 'Read,Grep,Glob', '--allowedTools', ['Read', 'Grep', 'Glob', ...DIAGNOSE_TOOLS.map((t) => `mcp__diagnose__${t}`)].join(','));
  const cwd = target?.meta.cwd || m.diagnose.targetCwd;
  if (cwd && cwd !== src && fs.existsSync(cwd)) args.push('--add-dir', cwd);
  return args;
}

// ---------------------------------------------------------------- tools

function summarizeEvent(e) {
  switch (e.k) {
    case 'user':
      return `user${e.from ? ` (from ${e.from.role || ''} "${e.from.name}")` : ''}: ${oneLine(e.text, 600)}`;
    case 'block': {
      const b = e.block || {};
      if (b.type === 'text') return `${e.parent ? 'subagent ' : ''}assistant: ${oneLine(b.text, 800)}`;
      if (b.type === 'thinking') return `thinking: ${oneLine(b.thinking, 300)}`;
      if (b.type === 'tool_use') return `${e.parent ? 'subagent ' : ''}tool_use ${b.name} [${b.id}]: ${oneLine(JSON.stringify(b.input), 500)}`;
      return `block ${b.type}`;
    }
    case 'tool_result':
      return `tool_result [${e.toolUseId}]${e.isError ? ' ERROR' : ''}: ${oneLine(e.text, 600)}`;
    case 'perm':
      return `permission prompt [${e.reqId}] ${e.tool}: ${oneLine(JSON.stringify(e.input), 400)}${e.reason ? ` (reason: ${oneLine(e.reason, 200)})` : ''}`;
    case 'perm_done':
      return `permission answered [${e.reqId}]: ${e.behavior}${e.by ? ` by ${e.by}` : ''}${e.message ? ` (${oneLine(e.message, 200)})` : ''}`;
    case 'result':
      return `turn ended: ${e.subtype || ''}${e.isError ? ' ERROR' : ''}${e.text ? ` ${oneLine(e.text, 400)}` : ''}${e.cost != null ? ` cost $${Number(e.cost).toFixed(4)}` : ''}`;
    case 'error':
      return `ERROR: ${oneLine(e.text, 1200)}`;
    case 'notice':
      return `notice: ${oneLine(e.text, 600)}`;
    default: {
      const { k, ts, ...rest } = e;
      return `${k}: ${oneLine(JSON.stringify(rest), 400)}`;
    }
  }
}

function overview(store, engine, target) {
  const m = target.meta;
  const out = {
    claudeUi: { commit: commit || 'unknown (not set in this build)', sourceDir: helperSourceDir(store), serverUptimeMinutes: Math.round((Date.now() - STARTED) / 60_000), runner: !!config.runnerSocket, defaultMode: config.defaultMode, now: time(Date.now()) },
    target: {
      id: m.id,
      name: m.name,
      kind: m.kind,
      cwd: m.cwd,
      worktree: m.worktree || null,
      environment: m.envName || null,
      created: time(m.createdAt),
      lastActivity: time(m.lastActivity),
      archived: !!m.archived,
      parentId: m.parentId || null,
      model: m.model || 'default',
      activeModel: m.activeModel || null,
      effort: m.effort || 'default',
      permissionMode: m.permissionMode || 'default',
      claudeSessionId: m.claudeSessionId || null,
      servedByAnthropic: m.servedByAnthropic,
      contextTokens: m.contextTokens || 0,
      contextWindow: m.contextWindow || null,
      rateLimit: m.rateLimit || null,
      pr: m.pr || null,
      allowRules: m.allowRules || [],
    },
  };
  if (m.kind === 'chat' && typeof target.snapshot === 'function') {
    out.process = {
      running: target.running,
      pid: m.pid || null,
      state: target.state,
      turnsInFlight: target.turns,
      waitingOn: target.waitingSummary?.() || null,
      stderrTail: (target.stderr || []).join('').trim().split('\n').slice(-15).join('\n') || null,
      runtimeSnapshot: m.runtime ? { at: time(m.runtime.at), turns: m.runtime.turns } : null,
    };
    out.waitingPermissionPrompts = [...target.pending.values()].map((p) => ({ reqId: p.reqId, tool: p.tool, input: clip(p.input, 600), since: time(p.ts) }));
    out.waitingForms = [...(target.elicits?.values() || [])].map((e) => ({ reqId: e.reqId, server: e.server, message: oneLine(e.message, 300) }));
    out.mcpSignIns = target.oauthFlows?.() || [];
    out.queuedMessages = target.inboxSummary?.().map((b) => ({ from: b.name, preview: b.preview, now: b.now, at: time(b.ts) })) || [];
    out.backgroundTasks = target.tasksSummary?.() || [];
    out.mcpServers = (m.mcpServers || []).map((x) => ({ name: x.name, status: x.status }));
    out.eventCount = target.events.length;
  }
  const p = engine?.projectOf(target);
  if (p) {
    const isCoord = p.state.coordinator === target.id;
    const t = p.state.threads[target.id];
    out.project = {
      id: p.id,
      name: p.settings.name,
      folder: p.dir,
      paused: !!p.state.paused,
      policy: p.settings.policy,
      models: p.settings.models,
      role: isCoord ? 'coordinator' : t ? 'thread' : 'unknown',
      queuedWakesForTarget: (p.state.queue[target.id] || []).length,
    };
    if (t) out.thread = p.threadSummary(t);
    const open = Object.values(p.state.decisions).filter((d) => !d.answer && (isCoord || d.thread === target.id));
    out.openDecisions = open.map((d) => ({ id: d.id, question: d.question, options: (d.options || []).map((o) => o.label || o), thread: d.thread }));
    if (isCoord) out.threads = Object.values(p.state.threads).map((x) => ({ id: x.id, title: x.title, status: p.statusOf(x.id) }));
  }
  out.files = {
    eventLog: target.logFile || null,
    cliTranscript: m.claudeSessionId ? transcriptPath(m.cwd, m.claudeSessionId) : null,
    projectEvents: p ? path.join(p.dir, 'events.jsonl') : null,
    note: 'Read these through the events, transcript and project_events tools; they are outside the folders you can Read.',
  };
  return out;
}

function events(target, { grep, before, limit = 80, kinds } = {}) {
  const evs = target.events || [];
  const re = regex(grep);
  const want = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
  const end = Number.isInteger(before) ? Math.max(0, Math.min(before, evs.length)) : evs.length;
  const rows = [];
  for (let i = end - 1; i >= 0 && rows.length < Math.min(400, Math.max(1, limit)); i--) {
    const e = evs[i];
    if (want && !want.has(e.k)) continue;
    const line = summarizeEvent(e);
    if (re && !re.test(line)) continue;
    rows.push(`#${i} ${time(e.ts)} ${line}`);
  }
  rows.reverse();
  const first = rows.length ? Number(/^#(\d+)/.exec(rows[0])[1]) : end;
  return { total: evs.length, shown: rows.length, ...(first > 0 ? { more: `Earlier rows: call again with before=${first}.` } : {}), rows };
}

function readJsonl(file, maxBytes = 30 * 1024 * 1024) {
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, st.size - maxBytes);
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf
      .toString('utf8')
      .split('\n')
      .slice(start ? 1 : 0)
      .filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function transcript(target, { grep, limit = 60, before } = {}) {
  const m = target.meta;
  if (!m.claudeSessionId) return { error: 'This session has no Claude Code transcript yet.' };
  const file = transcriptPath(m.cwd, m.claudeSessionId);
  if (!fs.existsSync(file)) return { error: `No transcript file at ${file}.` };
  const lines = readJsonl(file);
  const re = regex(grep);
  const end = Number.isInteger(before) ? Math.max(0, Math.min(before, lines.length)) : lines.length;
  const rows = [];
  for (let i = end - 1; i >= 0 && rows.length < Math.min(300, Math.max(1, limit)); i--) {
    let o;
    try {
      o = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    let s;
    const c = o.message?.content;
    if (o.type === 'user' || o.type === 'assistant') {
      const parts = (Array.isArray(c) ? c : [{ type: 'text', text: c }]).map((b) =>
        b.type === 'text' ? oneLine(b.text, 600) : b.type === 'tool_use' ? `[tool_use ${b.name}: ${oneLine(JSON.stringify(b.input), 300)}]` : b.type === 'tool_result' ? `[tool_result${b.is_error ? ' ERROR' : ''}: ${oneLine(typeof b.content === 'string' ? b.content : JSON.stringify(b.content), 400)}]` : `[${b.type}]`
      );
      s = `${o.type}${o.isSidechain ? ' (subagent)' : ''}${o.isMeta ? ' (meta)' : ''}: ${parts.join(' ')}`;
    } else s = `${o.type}${o.subtype ? `/${o.subtype}` : ''}: ${oneLine(JSON.stringify(o.content ?? o.summary ?? o), 400)}`;
    if (re && !re.test(s)) continue;
    rows.push(`#${i} ${o.timestamp ? time(Date.parse(o.timestamp)) : '-'} ${s}`);
  }
  rows.reverse();
  const first = rows.length ? Number(/^#(\d+)/.exec(rows[0])[1]) : end;
  return { file, total: lines.length, shown: rows.length, ...(first > 0 ? { more: `Earlier lines: call again with before=${first}.` } : {}), rows };
}

function projectEvents(engine, target, { grep, limit = 80, all = false } = {}) {
  const p = engine?.projectOf(target);
  if (!p) return { error: 'The target is not in a project.' };
  const id = target.id;
  const isCoord = p.state.coordinator === id;
  const re = regex(grep);
  const rows = [];
  for (let i = p.events.length - 1; i >= 0 && rows.length < Math.min(400, Math.max(1, limit)); i--) {
    const e = p.events[i];
    const mine = all || isCoord || e.thread === id || e.from?.id === id || (e.targets || []).includes(id) || e.body?.session === id || e.body?.thread === id || (e.body?.pushTo || []).includes(id);
    if (!mine) continue;
    const line = `${time(e.ts)} ${e.type} from=${e.from?.kind || '-'}${e.from?.id && e.from.id !== id ? `:${e.from.id.slice(0, 8)}` : ''}${e.targets?.length ? ` to=${e.targets.map((x) => x.slice(0, 8)).join(',')}` : ''} ${oneLine(JSON.stringify(e.body || {}), 700)}`;
    if (re && !re.test(line)) continue;
    rows.push(line);
  }
  rows.reverse();
  return { project: p.settings.name, file: path.join(p.dir, 'events.jsonl'), total: p.events.length, shown: rows.length, filter: all ? 'all events' : isCoord ? 'all events (the target is the coordinator)' : 'events about the target thread', rows };
}

function serverLogs(target, { grep, limit = 150, level, target_only = false } = {}) {
  const g = target_only ? [target.id, grep].filter(Boolean).join('.*') : grep;
  const r = recentLogs({ grep: g, limit, level });
  return { file: r.file, matching: r.total, shown: r.lines.length, lines: r.lines.map((l) => `${time(l.ts)} ${l.level} ${l.text}`) };
}

/** One diagnose tool call from a helper chat (POST /internal/diagnose/:tool). */
export function diagnoseTool(store, engine, helper, name, a = {}) {
  if (!helper?.meta.diagnose) throw new Error('Only an "Ask about this chat" helper can use these tools.');
  const target = store.get(helper.meta.diagnose.target);
  if (!target) return { error: `The chat this helper was opened for ("${helper.meta.diagnose.targetName}") no longer exists. Server logs still work.`, ...(name === 'server_logs' ? serverLogs({ id: helper.meta.diagnose.target }, a) : {}) };
  switch (name) {
    case 'overview':
      return overview(store, engine, target);
    case 'events':
      return events(target, a);
    case 'transcript':
      return transcript(target, a);
    case 'project_events':
      return projectEvents(engine, target, a);
    case 'server_logs':
      return serverLogs(target, a);
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}
