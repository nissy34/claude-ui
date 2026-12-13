// Chat sessions: the real `claude` CLI in headless stream-JSON mode, one long-lived process
// per session. Tool permission prompts come back over stdio (`--permission-prompt-tool stdio`),
// the same control protocol the Agent SDK uses, so the browser can answer them.
import { refreshPr } from './pr-cache.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openPipe, onLines, runner, RunnerProc } from './proc.js';
import { UPDATE_TOOL } from './self-update.js';
import { spawn } from 'node:child_process';
import { sessionExtras, envNetworkSettings, envAlwaysAllowHost } from './environments.js';
import { setupSummary } from './project-env.js';
import { fileURLToPath } from 'node:url';
import { browserAvailable } from './browser.js';
import { config } from './config.js';
import { claudeEnv, withGatewayArgs, onRateLimit, failoverEngaged, limitKind, gatewayActive, disableGatewayAdvisor } from './gateway.js';
import { resolveCommand } from './launch.js';
import { withOpener } from './opener.js';
import { toolResultParts, saveChatImage, loadChatImage } from './tool-images.js';
import { elicitationEvent, elicitationResponse, mcpAuthMethods, slimServers } from './mcp-admin.js';
import { allowRuleFor, withAllowRules } from './allow-rules.js';

const CHAT_DIR = path.join(config.dataDir, 'chats');
fs.mkdirSync(CHAT_DIR, { recursive: true });

const MAX_TEXT = 30_000; // cap stored tool output per result
const MAX_EVENTS_SENT = 1500;
/** The CLI refuses its skip-permissions flags as root, unless IS_SANDBOX=1: adding one there would stop every chat starting. */
function bypassAllowed() {
  return process.getuid?.() !== 0 || process.env.IS_SANDBOX === '1';
}

const MODE_ALIASES = { ask: 'default', manual: 'default', normal: 'default', edits: 'acceptEdits', 'accept-edits': 'acceptEdits', acceptedits: 'acceptEdits', bypass: 'bypassPermissions', bypasspermissions: 'bypassPermissions', yolo: 'bypassPermissions' };
const IDLE_MS = config.chatIdleMinutes * 60_000;

export function claudeProjectDir(cwd) {
  return path.join(config.claudeConfigDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}
export function transcriptPath(cwd, id) {
  return path.join(claudeProjectDir(cwd), `${id}.jsonl`);
}

const MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-sessions.js');
const commandCache = new Map(); // cwd -> commands with descriptions
/** Commands (with descriptions) the CLI last listed for a folder ([] when none has run there yet). */
export function cachedCommands(cwd) {
  return (cwd && commandCache.get(cwd)) || [];
}
const commandInfo = (list) => list.map((c) => ({ name: c.name, description: (c.description || '').slice(0, 300), argumentHint: c.argumentHint || '', builtin: !!c.builtin, aliases: c.aliases || [] }));
const commandProbes = new Map(); // folder (+ extra folders) -> { at, pending, promise } for folderCommands
/**
 * Plugins or skills changed (Settings > Plugins): forget the lists probed for the New chat page, so
 * the next one asks a CLI again. A running chat's own list is kept: its CLI reports the change.
 */
export function forgetFolderCommands() {
  commandProbes.clear();
  // Also the lists chats left behind: a stopped chat's list may still name a removed plugin's skills.
  // Running chats put theirs back when their CLI reports the change.
  commandCache.clear();
}
let probesRunning = 0;
const probeQueue = [];
// At most two probe CLIs at once (clicking through folders on the New chat page asks for each).
async function probeLimited(cwd, addDirs) {
  if (probesRunning >= 2) await new Promise((r) => probeQueue.push(r));
  probesRunning++;
  try {
    return await probeCli(cwd, { addDirs });
  } finally {
    probesRunning--;
    probeQueue.shift()?.();
  }
}
/**
 * The / menu for a chat that hasn't started yet (the New chat page): the commands and skills a CLI
 * started in `cwd` (with an environment's other folders as `addDirs`) lists, the way Claude Code
 * shows them before the first message. Asks a short-lived CLI (initialize only, no turn, no hooks,
 * no MCP servers) at most once a minute per folder. A new chat there starts with this list until
 * its own CLI answers; it never replaces a list a running chat reported.
 */
export async function folderCommands(cwd, addDirs = []) {
  const key = [cwd, ...addDirs].join('\0');
  const prev = commandProbes.get(key);
  if (prev && (Date.now() - prev.at < 60_000 || prev.pending)) return prev.promise;
  const gen = modelsGeneration();
  const entry = { at: Date.now(), pending: true };
  entry.promise = probeLimited(cwd, addDirs).then((r) => {
    entry.pending = false;
    if (!Array.isArray(r?.commands)) {
      entry.at = 0; // try again next time
      return cachedCommands(cwd);
    }
    // MCP prompts only show up once a chat's MCP servers are running; keep the ones a chat saw.
    const mcp = cachedCommands(cwd).filter((c) => c.name.startsWith('mcp__') && !r.commands.some((x) => x.name === c.name));
    const list = [...commandInfo(r.commands), ...mcp];
    if (!commandCache.has(cwd)) commandCache.set(cwd, list);
    if (Array.isArray(r.models)) setModels(r.models, gen);
    return list;
  });
  commandProbes.set(key, entry);
  return entry.promise;
}
/** The command name a message starts with ("/ship fix it" -> "ship"), or null. */
export function slashName(text) {
  return /^\/([^\s/]+)(?:\s|$)/.exec(String(text || '').trimStart())?.[1] || null;
}
import { setModels, cachedModels, modelsGeneration, probeCli, resolveModelId, modelRefusalNote } from './models.js';
import { coauthorAttribution } from './git-identity.js';
import { globalNotesPrompt } from './notes.js';
import { firstExchange, generateTitle, queueTitle, transcriptTitle } from './chat-title.js';
import { bgTaskMethods, isTaskMessage } from './bg-tasks.js';
import { diagnoseLaunch, diagnoseMcpPath } from './diagnose.js';
const MCP_BROWSER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-browser.js');
const MCP_UI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-ui.js');
const MCP_SERVER_ADMIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-server-admin.js');
const MCP_ASSISTANT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-assistant.js');
// The Assistant chat: the user's chief of staff, reached from Teams (through the bridge) or the web UI.
const ASSISTANT_PROMPT = [
  "You are the user's chief of staff for their Claude Code agents. They talk to you from Microsoft Teams (messages arrive here through the Teams bridge) or from this chat in the web UI.",
  'Your tools (mcp__assistant__*) see and act on everything: requests waiting on the user (permission prompts, questions, plans, MCP sign-ins, project decisions), projects and their coordinators, and individual chats.',
  'How to work:',
  '- Turn what the user writes into the right action: answer a waiting request, message a project coordinator, start a chat in a folder, send to or stop a chat, or summarize. Call overview first when you need to know what exists or what they mean.',
  '- Answer a waiting request only when their latest message clearly says what to answer for that one request. If it could mean several requests, or the answer is unclear, ask a short question that names the options (e.g. "The npm test one or the rm -rf one?"). Never approve something they did not clearly approve.',
  '- Work belongs to projects when it is about a project; pass it to the coordinator in their words rather than doing it yourself. You have no file or shell tools.',
  '- Reply in one to four short plain sentences, like a text message: what you did or found, and anything they need to decide. No headings, no tables, no preamble. Name things the way the user does.',
  '- Messages starting with [Context] describe what the user was replying to in Teams.',
  '- In Teams you are the top of a channel where each chat and project has its own thread. Give short summaries there. When a message is about one specific chat or project (how is it going, what did it do, tell it something), answer in a sentence and call open_thread for it, so the details continue in that thread, where the chat itself answers. Broad questions ("what is running?") you answer yourself without opening threads. message_chat, message_project and start_chat open the thread on their own.',
  '- "Keep me posted on X" / "stop updating me on X": follow_in_teams. A chat the user stopped stays quiet in Teams when you ask about it or open its thread; only follow_in_teams turns it back on.',
  '- "Update me on X every 30 minutes" / "stop the periodic updates": teams_updates (separate from follow_in_teams, which posts results).',
].join('\n');
// Chats run inside this web UI, which shows artifacts; skills and habits from other apps
// expect an "Artifact" tool, so say which tool that is here. (Some CLI logins also have a
// claude.ai Artifact tool, which publishes to claude.ai instead of this UI.)
const ARTIFACTS_PROMPT =
  'You are running inside a self-hosted web UI that shows artifacts next to the chat. To publish a report, page or document for the user, ' +
  'use mcp__ui__publish_artifact: path for an existing file, or content for new HTML or Markdown. It opens in a side panel next to this chat when the user has the chat open (otherwise when they next open it) and is listed on the Artifacts page; its result says which. ' +
  'This is the Artifact tool here: use it instead of any claude.ai Artifact tool, unless the user asks for a claude.ai link. ' +
  'HTML and SVG files you create with the Write tool open there automatically too.';
// Code review findings as a card (Desktop's Code review card), and follow-up work as suggestion cards.
const CARDS_PROMPT =
  'When you finish a code review (for example /code-review, or the user asks you to review changes), also call mcp__ui__report_review once with every finding (file, line, severity, title, detail): the UI shows them as a card the user can walk through in the diff and fix one by one. ' +
  'When you notice worthwhile work outside the current task, offer it with mcp__ui__suggest_tasks instead of doing it unasked or listing it at the end of your reply.';
const MCP_PROJECT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-project.js');
const MCP_NOTES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-notes.js');
const MCP_SCHEDULE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp-schedule.js');

/** How a message from another session is introduced to Claude. */
const INTERRUPT_GRACE_MS = Number(process.env.CW_INTERRUPT_GRACE_MS) || 5000;
const queueId = () => Math.random().toString(36).slice(2, 10);

function fromLabel(f) {
  if (f.role === 'github') return `[${f.name}: pull request activity sent by this web UI's auto-fix, not by a person or another session. Act on it in this chat.]`;
  if (f.role === 'desktop')
    return f.kind === 'handoff'
      ? "[Handoff from Claude Desktop, the user's Claude app. It can't see this chat; the user follows along here, and Desktop can read this chat later. Shared notes (the notes tools) may hold more context.]"
      : "[Message from Claude Desktop, the user's Claude app. Reply in this chat; the user reads it here and Desktop can read it later.]";
  const what = f.kind === 'question' ? 'Question' : f.kind === 'reply' ? 'Reply' : 'Message';
  const tail =
    f.kind === 'question'
      ? ` - it is blocked waiting for your reply; answer with send_to_session to session id ${f.id}`
      : f.kind === 'reply'
        ? ' - a late reply to a question you asked earlier'
        : '';
  return `[${what} from ${f.role} session "${f.name}" (session id ${f.id})${tail}]`;
}

export function childEnv(sessionId, extra = {}) {
  const env = claudeEnv(extra);
  // Lets "edit an earlier message" restore files to that point.
  env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = '1';
  // Used by the built-in sessions MCP server (child sessions).
  env.CW_INTERNAL_URL = config.internalUrl;
  env.CW_INTERNAL_TOKEN = config.internalToken;
  env.CW_SESSION_ID = sessionId;
  return withOpener(env, sessionId);
}

function clip(s, n = MAX_TEXT) {
  if (typeof s !== 'string') return s;
  return s.length > n ? s.slice(0, n) + `\n… [${s.length - n} more characters]` : s;
}

/** A tool_result's text (clipped) and the URLs of any pictures it returned. */
function resultEvent(content) {
  const { text, images } = toolResultParts(content);
  return images.length ? { text: clip(text), images } : { text: clip(text) };
}

function promptText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return '';
}

/** Convert a Claude Code transcript (.jsonl) into chat events, so resumed conversations show their history. */
export function eventsFromTranscript(file, saveImages = () => []) {
  const events = [];
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return events;
  }
  for (const line of lines) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.isSidechain || o.isMeta) continue;
    const ts = o.timestamp ? Date.parse(o.timestamp) : undefined;
    if (o.type === 'user' && o.message) {
      const c = o.message.content;
      const hasToolResult = Array.isArray(c) && c.some((x) => x.type === 'tool_result');
      if (hasToolResult) {
        for (const x of c) {
          if (x.type === 'tool_result') events.push({ k: 'tool_result', toolUseId: x.tool_use_id, ...resultEvent(x.content), isError: !!x.is_error, ts });
        }
      } else {
        const text = promptText(c).trim();
        if (text && !text.startsWith('<')) {
          let t = text
            .replace(/\n\n<mentioned_chats>[\s\S]*<\/mentioned_chats>$/, '')
            .replace(/^The user ran these shell commands \(output below\) before this message:\n[\s\S]*?<\/bash-stdout>(?:\n<bash-exit-code>\d+<\/bash-exit-code>)?\n\n(?!<bash-input>)/, '');
          let from;
          const fm = /^\[(Question|Reply|Message) from (\w+) session "(.*?)" \(session id ([\w-]+)\)[^\]\n]*\]\n\n/.exec(t);
          if (fm) (from = { kind: fm[1] === 'Message' ? undefined : fm[1].toLowerCase(), role: fm[2], name: fm[3], id: fm[4] }), (t = t.slice(fm[0].length));
          const images = Array.isArray(c) ? saveImages(c.filter((x) => x.type === 'image' && x.source?.type === 'base64').map((x) => x.source)) : [];
          events.push({ k: 'user', text: t, ts, ...(images.length ? { images } : {}), ...(from ? { from } : {}) });
        }
      }
    } else if (o.type === 'assistant' && o.message?.content) {
      for (const b of o.message.content) {
        if (b.type === 'text' || b.type === 'tool_use' || b.type === 'thinking') events.push({ k: 'block', msgId: o.message.id, block: b, ts });
      }
    }
  }
  return events;
}

// Pictures sent with a message are saved once (by content hash) and the chat log keeps their URLs.
const loadImages = (urls) => (Array.isArray(urls) ? urls.map(loadChatImage).filter(Boolean) : []);

export class ChatSession {
  saveImages(images) {
    return Array.isArray(images) ? images.map((i) => i && saveChatImage(this.id, i.media_type, i.data)).filter(Boolean) : [];
  }

  constructor(meta, store) {
    this.meta = meta;
    this.store = store;
    this.proc = null;
    this.clients = new Set();
    this.pending = new Map(); // request_id -> permission request event
    this.controlWaiters = new Map();
    this.elicits = new Map(); // request_id -> MCP elicitation (a form or link an MCP server asks the user for)
    this.oauth = new Map(); // MCP server name -> { state, port, authUrl, at } while a sign-in waits for its callback
    // A new chat shows the / menu (with descriptions) before its process has started.
    if (meta.commandInfo) commandCache.set(meta.cwd, meta.commandInfo);
    else if (commandCache.has(meta.cwd)) meta.commandInfo = commandCache.get(meta.cwd);
    else if (commandCache.size) meta.commandInfo = [...commandCache.values()].pop();
    this.turns = 0; // user turns in flight
    this.stderr = [];
    this.seenBlocks = new Set();
    this.idleTimer = null;
    this.events = this.loadEvents();
  }

  get id() {
    return this.meta.id;
  }
  get logFile() {
    return path.join(CHAT_DIR, `${this.meta.id}.jsonl`);
  }
  get running() {
    return !!this.proc;
  }
  get state() {
    if (this.pending.size || this.elicits.size) return 'waiting';
    return this.turns > 0 ? 'busy' : 'idle';
  }

  toJSON() {
    return { ...this.meta, commands: undefined, commandInfo: undefined, models: undefined, tools: undefined, mcpServers: undefined, inbox: undefined, status: this.running ? 'running' : 'idle', state: this.state, live: this.running, clients: this.clients.size };
  }

  loadEvents() {
    try {
      return fs
        .readFileSync(this.logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /** Seed history from an existing Claude transcript (used when resuming a past conversation). */
  // Rebuild the chat from Claude's transcript (after the conversation continued in the terminal UI).
  resync() {
    const file = transcriptPath(this.meta.cwd, this.meta.claudeSessionId);
    const evs = eventsFromTranscript(file, (imgs) => this.saveImages(imgs));
    if (!evs.length) return;
    evs.push({ k: 'notice', text: 'Synced with the terminal session', ts: Date.now() });
    fs.writeFileSync(this.logFile, evs.map((e) => JSON.stringify(e)).join('\n') + '\n');
    this.events = evs;
    this.broadcast({ t: 'reload' });
  }

  seedFromTranscript() {
    const file = transcriptPath(this.meta.cwd, this.meta.claudeSessionId);
    const evs = eventsFromTranscript(file, (imgs) => this.saveImages(imgs));
    if (evs.length) {
      evs.push({ k: 'notice', text: 'Resumed from an earlier conversation', ts: Date.now() });
      fs.writeFileSync(this.logFile, evs.map((e) => JSON.stringify(e)).join('\n') + '\n');
      this.events = evs;
    }
  }

  /** Whether this chat still wants a generated title (see chat-title.js for the order of preference). */
  needsTitle() {
    const m = this.meta;
    return config.autoTitles && m.kind === 'chat' && !m.customName && !m.autoTitle && (m.titleTries || 0) < 2 && !this.titling;
  }

  /** Replace the first-message placeholder with a short title. Never overrides a rename. */
  async autoTitle() {
    if (!this.needsTitle()) return;
    const m = this.meta;
    this.titling = true;
    try {
      let title = '';
      let source = 'model';
      const stored = m.claudeSessionId && (await transcriptTitle(transcriptPath(m.cwd, m.claudeSessionId)).catch(() => null));
      if (stored) ({ title, source } = stored);
      else {
        const { user, assistant } = firstExchange(this.events);
        if (!user && !assistant) return;
        m.titleTries = (m.titleTries || 0) + 1;
        title = await queueTitle(() => generateTitle({ user, assistant, env: sessionExtras(m).env }));
      }
      // The user may have renamed it while the title was being made.
      if (!title || m.customName || !this.store.get(m.id)) return this.store.save();
      m.name = title;
      m.autoTitle = source;
      if (source === 'custom') m.customName = true;
      this.store.save();
      this.store.changed?.();
      this.broadcastState();
    } finally {
      this.titling = false;
    }
  }

  record(ev, { persist = true } = {}) {
    ev.ts ||= Date.now();
    if (persist) {
      this.events.push(ev);
      fs.appendFile(this.logFile, JSON.stringify(ev) + '\n', () => {});
    }
    this.broadcast({ t: 'ev', ev });
    // The attention feed (server/attention.js) sees prompts, answers and finished turns of every chat.
    for (const fn of this.store.recordHooks || []) {
      try {
        fn(this, ev);
      } catch (e) {
        console.error('record hook failed', e);
      }
    }
    // Projects: the engine sees every event of its sessions (turns, prompts, permissions).
    if (this.meta.cproject) {
      try {
        this.store.onRecord?.(this, ev);
      } catch (e) {
        console.error('project hook failed', e);
      }
    }
  }

  /** Whether Claude's transcript contains this text (used to confirm a wake was delivered). */
  transcriptHas(text) {
    try {
      return fs.readFileSync(transcriptPath(this.meta.cwd, this.meta.claudeSessionId), 'utf8').includes(text);
    } catch {
      return false;
    }
  }

  broadcastState() {
    this.broadcast({ t: 'state', state: this.state, live: this.running, meta: this.meta, turns: this.turns, inbox: this.inboxSummary(), waitingOn: this.waitingSummary(), oauth: this.oauthFlows() });
    this.store.changed();
  }

  broadcast(msg) {
    const s = JSON.stringify(msg);
    for (const ws of this.clients) if (ws.readyState === 1) ws.send(s);
  }

  // Messages from other sessions waiting for this chat's current turn to end. Kept in meta so a
  // server restart doesn't lose them.
  get inbox() {
    return (this.meta.inbox ||= []);
  }

  inboxSummary() {
    return this.inbox.map((b) => {
      b.id ||= queueId();
      return {
        id: b.id,
        mine: !b.from,
        from: b.from ? { id: b.from.id, name: b.from.name, role: b.from.role, kind: b.from.kind } : undefined,
        name: b.from?.name || 'you',
        role: b.from?.role,
        kind: b.from?.kind,
        text: b.text.slice(0, 4000),
        preview: b.text.slice(0, 200),
        images: b.images || 0,
        refs: b.refs?.length ? b.refs : undefined,
        now: !!b.now,
        // Claude reads it after its current step (steering), not only when the turn ends.
        steer: !!this.steerHook && !b.from && !b.images?.length && !b.refs?.length && !b.text.trim().startsWith('/'),
        ts: b.ts,
      };
    });
  }

  waitingSummary() {
    const w = this.waiting;
    if (!w) return null;
    const t = this.store.get(w.to);
    return { id: w.to, name: t?.meta.name || 'another chat', since: w.since };
  }

  snapshot() {
    return {
      t: 'chat',
      meta: this.meta,
      state: this.state,
      live: this.running,
      turns: this.turns,
      inbox: this.inboxSummary(),
      waitingOn: this.waitingSummary(),
      oauth: this.oauthFlows(),
      events: this.events.slice(-MAX_EVENTS_SENT),
      truncated: Math.max(0, this.events.length - MAX_EVENTS_SENT),
      pending: [...this.pending.values()],
      tasks: this.tasksSummary(),
      nextPrompt: this.nextPrompt || null,
    };
  }

  // ---------- process ----------
  ensureProcess() {
    if (this.proc && this.envStale && !this.isBusy()) this.dropStaleProcess();
    if (this.proc) return;
    this.envStale = false;
    this.mcpReloadPending = null; // a new process reads the MCP config fresh
    const m = this.meta;
    const args = [
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool', 'stdio',
      '--replay-user-messages',
      ...config.claudeArgs,
    ];
    if (config.promptSuggestions) args.push('--prompt-suggestions');
    if (m.assistant) {
      // The Assistant: only its own tools, no file or shell access, nothing that asks for permission.
      args.push('--mcp-config', JSON.stringify({ mcpServers: { assistant: { type: 'stdio', command: process.execPath, args: [MCP_ASSISTANT] } } }));
      args.push('--append-system-prompt', ASSISTANT_PROMPT, '--tools', '', '--allowedTools', 'mcp__assistant__*');
    } else if (m.diagnose) {
      // "Ask about this chat" helper: claude-ui's source, read-only tools and the diagnose MCP (server/diagnose.js).
      args.push(...diagnoseLaunch(this));
    } else {
      const builtin = {};
      // A session in a Project gets the project tools, its role prompt and the project's folders.
      const proj = m.cproject ? this.store.projectLaunch?.(this) : null;
      if (proj) builtin.project = { type: 'stdio', command: process.execPath, args: [MCP_PROJECT, proj.role] };
      if (config.childSessions && !proj) builtin.sessions = { type: 'stdio', command: process.execPath, args: [MCP_SCRIPT] };
      if (config.schedules) builtin.schedule = { type: 'stdio', command: process.execPath, args: [MCP_SCHEDULE] };
      builtin.ui = { type: 'stdio', command: process.execPath, args: [MCP_UI] };
      if (config.updaterSocket) builtin.server = { type: 'stdio', command: process.execPath, args: [MCP_SERVER_ADMIN] };
      if (config.desktopMcp) builtin.notes = { type: 'stdio', command: process.execPath, args: [MCP_NOTES] };
      if (browserAvailable()) builtin.browser = { type: 'stdio', command: process.execPath, args: [MCP_BROWSER] };
      if (Object.keys(builtin).length) args.push('--mcp-config', JSON.stringify({ mcpServers: builtin }));
      const extra = [proj?.prompt, envSetupPrompt(m), ARTIFACTS_PROMPT, proj ? '' : CARDS_PROMPT, builtin.sessions ? this.sessionsPrompt() : '', builtin.notes ? globalNotesPrompt() : ''].filter(Boolean).join('\n\n');
      if (extra) args.push('--append-system-prompt', extra);
      // Talking to other chats and looking at the browser page never need a prompt; starting
      // sessions, changing their options, and navigating, clicking and typing still ask.
      const allowed = [];
      if (builtin.sessions) allowed.push(...['send_to_session', 'read_session', 'list_sessions', 'rename_session'].map((t) => `mcp__sessions__${t}`));
      if (builtin.browser) allowed.push(...['snapshot', 'screenshot', 'console', 'scroll', 'wait_for', 'back', 'reload', 'resize'].map((t) => `mcp__browser__${t}`));
      if (builtin.schedule) allowed.push('mcp__schedule__list_scheduled_tasks');
      allowed.push('mcp__ui__update_plan', 'mcp__ui__publish_artifact', 'mcp__ui__suggest_tasks', 'mcp__ui__report_review');
      if (builtin.server) allowed.push('mcp__server__check_for_update');
      if (builtin.notes) allowed.push(...['list_notes', 'read_note', 'write_note'].map((t) => `mcp__notes__${t}`));
      if (proj?.allowed) allowed.push(...proj.allowed);
      if (allowed.length) args.push('--allowedTools', allowed.join(','));
      if (proj?.disallowed?.length) args.push('--disallowedTools', proj.disallowed.join(','));
      // A chat in an environment gets its network access (sandbox, WebFetch rules and hook).
      const envNet = !proj && m.envId ? envNetworkSettings(m, config.internalUrl && process.env.CW_PROJECT_HOOKS !== '0' ? `${config.internalUrl}/internal/env/webfetch` : null) : null;
      let settings = withAllowRules(proj?.settings || envNet, m.allowRules);
      // Co-Authored-By: Claude <model> on commits (server/git-identity.js), named for this chat's model.
      const attribution = coauthorAttribution(this.attributionModel());
      this.attrCommit = attribution.commit;
      this.attrBase = settings?.attribution || {};
      settings = { ...(settings || {}), attribution: { ...this.attrBase, ...attribution } };
      // Updating the server always asks (and the server checks the answer too: self-update.js).
      if (builtin.server) settings.permissions = { ...(settings.permissions || {}), ask: [...(settings.permissions?.ask || []), UPDATE_TOOL] };
      // Steering: after each tool call the CLI asks this server for messages the user typed
      // meanwhile (an HTTP hook), and Claude reads them mid-turn instead of after the turn.
      if (!proj && config.internalUrl && process.env.CW_CHAT_STEER !== '0') {
        const hook = { type: 'http', url: `${config.internalUrl}/internal/chat/hook`, headers: { 'x-cw-token': '$CW_INTERNAL_TOKEN', 'x-cw-session': '$CW_SESSION_ID' }, allowedEnvVars: ['CW_INTERNAL_TOKEN', 'CW_SESSION_ID'], timeout: 5 };
        settings.hooks = { ...(settings.hooks || {}), PostToolUse: [...(settings.hooks?.PostToolUse || []), { matcher: '*', hooks: [hook] }] };
        this.steerHook = true;
      } else this.steerHook = false;
      args.push('--settings', JSON.stringify(settings));
      if (proj && typeof proj.tools === 'string') args.push('--tools', proj.tools);
      for (const d of proj?.addDirs || []) args.push('--add-dir', d);
    }
    // 'default' is the CLI's normal ask-first mode; newer CLIs call it 'manual', so just omit the flag.
    if (m.permissionMode && m.permissionMode !== 'default') args.push('--permission-mode', m.permissionMode);
    // Lets the user switch to bypass permissions mid-chat (set_permission_mode) without starting in it.
    if (!m.assistant && !m.diagnose && bypassAllowed()) args.push('--allow-dangerously-skip-permissions');
    // Always name the model, 'default' too: a resumed conversation with no --model goes on with
    // the model it last ran on (verified with CLI 2.1.346), so a chat on "Default" that once ran
    // Fable kept asking for Fable after a switch to a gateway that doesn't allow it.
    if (!config.claudeArgs.includes('--model')) args.push('--model', m.model || 'default');
    if (m.effort) args.push('--effort', m.effort);
    const uploads = path.join(config.dataDir, 'uploads', m.id);
    fs.mkdirSync(uploads, { recursive: true });
    args.push('--add-dir', uploads);
    const envx = sessionExtras(m);
    for (const d of envx.addDirs) args.push('--add-dir', d);
    const fork = this.forkAt;
    this.forkAt = undefined;
    // A project thread's home folder goes when it is resolved with nothing left in it to keep; reopened, it comes back empty.
    if (m.home && m.cwd && !fs.existsSync(m.cwd)) fs.mkdirSync(m.cwd, { recursive: true });
    if (fork && fork.from && fs.existsSync(transcriptPath(m.cwd, fork.from))) {
      args.push('--resume', fork.from, '--fork-session');
      if (fork.at) args.push('--resume-session-at', fork.at);
    } else if (fork) {
      m.claudeSessionId = crypto.randomUUID();
      args.push('--session-id', m.claudeSessionId);
    } else if (m.claudeSessionId && fs.existsSync(transcriptPath(m.cwd, m.claudeSessionId))) {
      args.push('--resume', m.claudeSessionId);
    } else {
      m.claudeSessionId ||= crypto.randomUUID();
      args.push('--session-id', m.claudeSessionId);
    }

    let proc;
    try {
      const cmd = resolveCommand(config.claudeBin, withGatewayArgs(args));
      const env = childEnv(m.id, envx.env);
      // Our own switch decides; an inherited CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=0 would silence them.
      if (config.promptSuggestions) delete env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION;
      // The CLI watches the user's skill folder for new skills only when it exists at launch
      // (verified with CLI 2.1.340): make sure it does, so a skill added later shows without a reload.
      try {
        fs.mkdirSync(path.join(env.CLAUDE_CONFIG_DIR || config.claudeConfigDir, 'skills'), { recursive: true });
      } catch {}
      proc = openPipe({ id: m.id, file: cmd.file, args: cmd.args, cwd: m.cwd, env, meta: { name: m.name } });
      // The CLI's total_cost_usd is a running total for its process: a new process starts from 0.
      m.cliCostSeen = 0;
    } catch (e) {
      this.record({ k: 'error', text: `Could not start ${config.claudeBin}: ${e.message}` });
      return;
    }
    this.stderr = [];
    this.wireProcess(proc);
    // Ask for the command list with descriptions (what the SDK's supportedCommands() uses), for the / menu.
    const gen = modelsGeneration();
    this.control({ subtype: 'initialize' })
      .then((r) => {
        if (!Array.isArray(r?.commands)) return;
        if (Array.isArray(r.models)) setModels(r.models, gen);
        this.reloadBase = r.commands.map((c) => c.name);
        this.setCommands(r.commands);
        // The advisor model Claude Code adds to each request (advisorModel), to explain a gateway refusing it.
        return this.control({ subtype: 'get_settings' }, 5000).then((g) => {
          if (g?.applied && 'advisor' in g.applied) this.meta.advisorModel = g.applied.advisor || null;
        });
      })
      .catch(() => {});
    this.store.save();
  }

  /** Hook a started (or reattached) CLI process up to this chat. */
  wireProcess(proc) {
    const m = this.meta;
    this.proc = proc;
    m.pid = proc.pid ?? null;
    proc.on('spawn', () => {
      if (this.proc === proc) m.pid = proc.pid;
    });
    proc.on('error', (e) => this.record({ k: 'error', text: `Could not start ${config.claudeBin}: ${e.message}` }));
    proc.stdin.on('error', () => {});
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => {
      this.stderr.push(d);
      if (this.stderr.length > 50) this.stderr.shift();
    });
    onLines(proc, (line) => {
      if (!line.trim()) return;
      this.heard = true;
      clearTimeout(this.watchdog);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      try {
        this.onMessage(msg);
      } catch (e) {
        console.error('chat message handling failed', e);
      }
    });
    proc.on('exit', (code, signal) => this.onProcessExit(proc, code, signal));
  }

  onProcessExit(proc, code, signal) {
    const m = this.meta;
    if (this.proc !== proc) return;
    // Another server took this process over (a stray old container): let go without a word.
    if (proc.detachedFromUs) {
      this.proc = null;
      m.pid = null;
      return this.broadcastState();
    }
    this.proc = null;
    m.pid = null;
    const hadWork = this.turns > 0 || this.pending.size > 0;
    this.cancelWait('Claude stopped');
    this.turns = 0;
    for (const id of this.pending.keys()) this.record({ k: 'perm_done', reqId: id, behavior: 'cancelled' });
    this.pending.clear();
    for (const id of this.elicits.keys()) this.record({ k: 'elicit_done', reqId: id, action: 'cancelled' });
    this.elicits.clear();
    for (const w of this.controlWaiters.values()) w.reject(new Error('process exited'));
    this.controlWaiters.clear();
    this.oauth.clear();
    this.endTasksOnExit();
    clearTimeout(this.watchdog);
    if (this.quietExit) this.quietExit = false;
    else if (hadWork || (code && code !== 0 && !this.stopping)) {
      const err = this.stderr.join('').trim().split('\n').slice(-8).join('\n');
      const why = this.stopping ? 'Claude was stopped before it finished.' : `Claude exited (${signal || `code ${code}`}).`;
      this.record({ k: 'error', resumable: true, text: `${why} Press Resume or send a message to pick up where it left off.${err ? `\n\n${err}` : ''}` });
      console.warn(`[chat ${m.id}] "${m.name}": ${why}${err ? ` stderr: ${err.replace(/\s+/g, ' ').slice(0, 1500)}` : ''}`);
    }
    this.stopping = false;
    this.store.save();
    this.broadcastState();
  }

  /**
   * The server is going down and the CLI runs in the session runner: leave it running and save
   * what this chat knows about it, so the next server picks it up where this one stopped.
   */
  detachProcess() {
    const proc = this.proc;
    const d = proc?.detach?.();
    if (!d) return false;
    this.proc = null;
    clearTimeout(this.watchdog);
    clearTimeout(this.idleTimer);
    clearTimeout(this.interruptTimer);
    this.meta.runtime = {
      runnerId: runner.runnerId,
      offset: d.offset,
      turns: this.turns,
      heard: !!this.heard,
      interrupted: !!this.interrupted,
      stopping: !!this.stopping,
      pending: [...this.pending.values()],
      elicits: [...this.elicits.values()],
      oauth: [...this.oauth.entries()],
      tasks: [...this.taskMap().entries()],
      stderr: this.stderr.slice(-10),
      at: Date.now(),
    };
    return true;
  }

  /** After a server restart: take over the CLI the runner kept running (info from the runner's list). */
  async reattach(client, info) {
    const rt = this.meta.runtime && this.meta.runtime.runnerId === client.info.runnerId ? this.meta.runtime : null;
    delete this.meta.runtime;
    if (rt) {
      this.turns = rt.turns || 0;
      this.heard = rt.heard;
      this.interrupted = rt.interrupted;
      this.stopping = rt.stopping;
      for (const ev of rt.pending || []) this.pending.set(ev.reqId, ev);
      for (const ev of rt.elicits || []) this.elicits.set(ev.reqId, ev);
      for (const [k, v] of rt.oauth || []) this.oauth.set(k, v);
      for (const [k, v] of rt.tasks || []) this.taskMap().set(k, v);
      this.stderr = rt.stderr || [];
    } else {
      // No snapshot from this runner (it wasn't saved, or a different runner): replay everything it
      // still has, from a clean slate, so the turn state is rebuilt from the output itself.
      this.turns = 0;
      this.stderr = [];
    }
    const { proc } = await RunnerProc.attach(client, this.id, 'pipe', rt ? rt.offset : 0, { beforeReplay: (p) => this.wireProcess(p) });
    this.meta.pid = proc.pid;
    if (info.alive) this.touchIdle();
    this.broadcastState();
    return proc;
  }

  /**
   * After a reattach: a helper CLI started by an older server (it lives on in the runner, maybe with
   * an MCP path that never existed there) restarts from the current copy of claude-ui. Idle: now,
   * before the server takes messages. Mid-turn: when the turn ends (envStale).
   */
  async restartStaleHelper() {
    const d = this.meta.diagnose;
    if (!d || !this.proc || d.launchedFrom === diagnoseMcpPath(this.store)) return;
    if (this.isBusy()) return void (this.envStale = true);
    this.quietExit = true;
    await this.stopAndWait();
  }

  /** The runner kept no process for this chat (it restarted): say so if a turn was cut off. */
  runtimeLost() {
    const rt = this.meta.runtime;
    delete this.meta.runtime;
    if (!rt || !(rt.turns > 0)) return;
    if (config.autoResume && !this.meta.cproject) {
      this.meta.resumeOnStart = true;
      this.record({ k: 'notice', text: 'Claude was stopped while the server restarted. Picking up where it left off.' });
    } else this.record({ k: 'error', resumable: true, text: 'Claude was stopped while the server restarted. Press Resume or send a message to pick up where it left off.' });
  }

  writeLine(obj) {
    if (!this.proc) return false;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }

  control(request, timeoutMs = 15_000) {
    const request_id = crypto.randomBytes(8).toString('hex');
    return new Promise((resolve, reject) => {
      if (!this.writeLine({ type: 'control_request', request_id, request })) return reject(new Error('not running'));
      this.controlWaiters.set(request_id, { resolve, reject });
      setTimeout(() => {
        if (this.controlWaiters.delete(request_id)) reject(new Error('control request timed out'));
      }, timeoutMs);
    });
  }

  touchIdle() {
    clearTimeout(this.idleTimer);
    if (!IDLE_MS) return;
    this.idleTimer = setTimeout(() => {
      // Free the process when nothing is happening; the next message resumes the same conversation.
      // Keep the process (and its localhost OAuth listener) while an MCP sign-in is waiting, and while
      // background shells or agents run, since they end with it.
      if (this.proc && this.state === 'idle' && !this.oauthWaiting() && !this.liveTaskCount()) this.stop();
      else if (this.proc) this.touchIdle();
    }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  onMessage(msg) {
    const m = this.meta;
    m.lastActivity = Date.now();
    if (isTaskMessage(msg)) return this.onTaskMessage(msg);
    // A background task finishing makes Claude Code start a turn on its own: show the chat as working.
    if ((msg.type === 'assistant' || msg.type === 'stream_event') && this.turns === 0 && !msg.parent_tool_use_id) {
      this.turns = 1;
      this.broadcastState();
      if (m.cproject) this.store.onSignal?.(this, 'turn_started');
    }
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          if (msg.session_id) m.claudeSessionId = msg.session_id;
          m.activeModel = msg.model;
          // Started before the model was known (an alias, first chat): pick the name up after this turn.
          if (!m.assistant) this.syncAttribution();
          m.permissionMode = msg.permissionMode || m.permissionMode;
          m.commands = msg.slash_commands || [];
          m.tools = msg.tools || [];
          m.mcpServers = msg.mcp_servers || [];
          m.cliVersion = msg.claude_code_version;
          m.apiKeySource = msg.apiKeySource;
          // false when the CLI talks to a gateway (ANTHROPIC_BASE_URL), true for the Claude login / API.
          m.servedByAnthropic = typeof msg.served_by_anthropic === 'boolean' ? msg.served_by_anthropic : null;
          this.broadcastState();
        } else if (msg.subtype === 'commands_changed' && Array.isArray(msg.commands)) {
          // The CLI's command list changed: a skill file added or removed (it watches the skill
          // folders), or plugins reloaded (/reload-plugins, /reload-mcp, a plugin installed in
          // Settings). Keep the / menu in step without a restart.
          this.setCommands(msg.commands);
        } else if (msg.subtype === 'status') {
          this.broadcast({ t: 'status', status: msg.status });
        } else if (msg.subtype === 'compact_boundary') {
          this.record({ k: 'notice', text: 'Conversation compacted' });
        }
        break;
      case 'stream_event': {
        const e = msg.event;
        if (e?.type === 'content_block_delta') {
          const d = e.delta;
          const text = d.type === 'text_delta' ? d.text : d.type === 'thinking_delta' ? d.thinking : null;
          if (text) this.broadcast({ t: 'delta', msgId: msg.api_message_id, index: e.index, kind: d.type === 'thinking_delta' ? 'thinking' : 'text', text, parent: msg.parent_tool_use_id || null });
        }
        break;
      }
      case 'assistant': {
        const msgId = msg.message?.id;
        for (const b of msg.message?.content || []) {
          if (!['text', 'tool_use', 'thinking'].includes(b.type)) continue;
          const key = `${msgId}:${b.id || b.type}:${(b.text || b.thinking || '').length}`;
          if (this.seenBlocks.has(key)) continue;
          this.seenBlocks.add(key);
          this.record({ k: 'block', msgId, block: b, parent: msg.parent_tool_use_id || null, uuid: msg.uuid });
        }
        // The model that really answered (not a subagent's; '<synthetic>' is the CLI's own error message).
        if (!msg.parent_tool_use_id && msg.message?.model && /^claude-/i.test(msg.message.model)) {
          this.repliedThisTurn = true;
          if (msg.message.model !== m.activeModel) {
            m.activeModel = msg.message.model;
            this.broadcastState();
          }
        }
        const u = msg.message?.usage;
        if (u && !msg.parent_tool_use_id) {
          m.contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
        }
        break;
      }
      case 'user': {
        const c = msg.message?.content;
        const isToolResult = Array.isArray(c) && c.some((x) => x.type === 'tool_result');
        if (!isToolResult && msg.uuid && !msg.parent_tool_use_id) {
          // Echo of a prompt we sent (--replay-user-messages): remember its id for edit/rewind.
          this.record({ k: 'user_uuid', uuid: msg.uuid });
          break;
        }
        if (Array.isArray(c)) {
          for (const x of c) {
            if (x.type === 'tool_result') {
              this.record({ k: 'tool_result', toolUseId: x.tool_use_id, ...resultEvent(x.content), isError: !!x.is_error, parent: msg.parent_tool_use_id || null, uuid: msg.uuid });
            }
          }
        }
        break;
      }
      case 'result':
        this.turns = Math.max(0, this.turns - 1);
        if (this.turns === 0) clearTimeout(this.interruptTimer);
        // Effort changed mid-turn: restart once idle so the next message launches with it.
        // Then deliver messages other sessions sent while this turn ran.
        if (this.turns === 0) this.cancelWait('its turn ended');
        if (this.turns === 0 && (this.effortPending || this.inbox.length)) {
          const restart = this.effortPending;
          this.effortPending = false;
          setTimeout(async () => {
            if (restart && this.state === 'idle') {
              this.quietExit = true;
              await this.stopAndWait();
            }
            this.flushInbox();
          }, 200);
        }
        if (this.turns === 0 && this.envStale) setTimeout(() => this.envStale && !this.isBusy() && this.dropStaleProcess(), 100);
        // MCP servers changed in Settings (or /reload-mcp) while this turn ran: reload them now.
        if (this.turns === 0 && this.mcpReloadPending)
          setTimeout(() => {
            if (!this.mcpReloadPending || this.isBusy()) return;
            this.reloadMcp(null, this.mcpReloadPending).catch((e) => this.mcpNotice(`Could not reload MCP servers: ${e.message}`, 'error'));
          }, 150);
        if (this.turns === 0 && this.failoverResume) {
          const kind = this.failoverResume;
          const failed = !!msg.is_error && !this.interrupted;
          this.failoverResume = null;
          setTimeout(() => {
            if (!failed || !gatewayActive()) return;
            const what = kind === 'five_hour' ? '5-hour' : 'weekly';
            this.record({ k: 'notice', text: `Subscription reached its ${what} limit. Continuing on the AI gateway until it resets.` });
            this.deliver({ text: `(The Claude subscription reached its ${what} usage limit, so this conversation now continues on the company AI gateway.) Continue from where you left off.`, from: { role: 'system', kind: 'system' } });
          }, 600);
        }
        if (this.interrupted) {
          this.interrupted = false;
          if (msg.is_error) {
            msg.result = 'Interrupted';
            msg.errors = [];
          }
        }
        // total_cost_usd is the process's running total (verified with CLI 2.1.346: 0.04, 0.08, 0.12
        // over three equal turns), so a turn costs what it added. Adding the total itself counted
        // every earlier turn again on each turn (a long-lived coordinator showed $197,858).
        // max(): a replay of output already seen (after a server restart) adds nothing.
        const cum = Number(msg.total_cost_usd) || 0;
        const turnCost = Math.max(0, cum - (m.cliCostSeen || 0));
        m.cliCostSeen = Math.max(m.cliCostSeen || 0, cum);
        m.totalCost = (m.totalCost || 0) + turnCost;
        const tokens = turnTokens(msg);
        m.totalTokens = (m.totalTokens || 0) + tokens;
        // The real context window of the model this turn ran on, as the CLI reports it (e.g.
        // 1,000,000 for 1M-context models). Re-read every turn so a mid-chat model switch shows.
        {
          const win = mainModelWindow(msg.modelUsage, m.activeModel);
          if (win) m.contextWindow = win;
        }
        this.record({
          k: 'result',
          subtype: msg.subtype,
          isError: !!msg.is_error,
          text: msg.is_error ? msg.result || (msg.errors || []).join('; ') : undefined,
          durationMs: msg.duration_ms,
          cost: turnCost,
          tokens,
          // A model the gateway won't serve: which one, and why this chat asked for it.
          ...(msg.is_error ? modelNoteFor(msg.result || (msg.errors || []).join('; '), m, { firstRequest: !this.repliedThisTurn }) : {}),
          turns: msg.num_turns,
        });
        this.repliedThisTurn = false;
        if (this.clients.size === 0) m.attention = true;
        this.store.save();
        this.broadcastState();
        this.touchIdle();
        if (!msg.is_error) this.autoTitle();
        // A turn may have pushed a branch or opened a PR: refresh the sidebar's PR icon.
        if (this.turns === 0) setTimeout(() => refreshPr(this, this.store), 4000).unref?.();
        break;
      case 'autocompact_state':
        // The window autocompact works against (model window minus room for output). Only used
        // until the first result reports the model's real window; older CLIs never send this.
        if (msg.value?.effective_window) {
          m.compactWindow = msg.value.effective_window;
          m.compactAt = msg.value.threshold;
        }
        break;
      case 'prompt_suggestion':
        // Ephemeral: not logged. Dropped as soon as anything is sent.
        if (typeof msg.suggestion === 'string' && msg.suggestion.trim() && this.turns === 0) {
          this.nextPrompt = msg.suggestion.trim().slice(0, 500);
          this.broadcast({ t: 'suggestion', text: this.nextPrompt });
        }
        break;
      case 'rate_limit_event':
        m.rateLimit = msg.rate_limit_info;
        // Subscription out of its weekly (or, if chosen, 5-hour) limit with the gateway failover on:
        // every chat moves to the gateway, and this turn continues there once it ends.
        if (onRateLimit(msg.rate_limit_info) || (failoverEngaged() && msg.rate_limit_info?.status === 'rejected')) this.failoverResume = limitKind(msg.rate_limit_info) || 'limit';
        // Plan limits are account-wide: keep the latest from any chat for views like a project's.
        if (msg.rate_limit_info) this.store.rateLimit = { ...msg.rate_limit_info, at: Date.now() };
        if (m.cproject) this.store.onSignal?.(this, 'rate_limit', msg.rate_limit_info);
        this.broadcastState();
        break;
      case 'control_request':
        this.onControlRequest(msg);
        break;
      case 'control_response': {
        const r = msg.response || {};
        const w = this.controlWaiters.get(r.request_id);
        if (w) {
          this.controlWaiters.delete(r.request_id);
          r.subtype === 'error' ? w.reject(new Error(r.error)) : w.resolve(r.response);
        }
        break;
      }
      case 'control_cancel_request':
        if (this.pending.delete(msg.request_id)) {
          this.record({ k: 'perm_done', reqId: msg.request_id, behavior: 'cancelled' });
          this.broadcastState();
        }
        if (this.elicits.delete(msg.request_id)) {
          this.record({ k: 'elicit_done', reqId: msg.request_id, action: 'cancelled' });
          this.broadcastState();
        }
        break;
    }
  }

  onControlRequest(msg) {
    const req = msg.request || {};
    if (req.subtype === 'can_use_tool') {
      const ev = {
        k: 'perm',
        reqId: msg.request_id,
        tool: req.tool_name,
        input: req.input,
        toolUseId: req.tool_use_id,
        suggestions: req.permission_suggestions || null,
        reason: req.decision_reason || null,
        blockedPath: req.blocked_path || null,
        parent: req.agent_id || null,
      };
      this.pending.set(msg.request_id, ev);
      this.record(ev);
      if (this.clients.size === 0) this.meta.attention = true;
      this.broadcastState();
      return;
    }
    if (req.subtype === 'elicitation') {
      // An MCP server asks the user for input (e.g. a username and password) or to open a link.
      const ev = { k: 'elicit', ...elicitationEvent(msg.request_id, req) };
      this.elicits.set(msg.request_id, ev);
      this.record(ev);
      if (this.clients.size === 0) this.meta.attention = true;
      this.broadcastState();
      return;
    }
    // Anything else we don't implement: answer with an error so the CLI doesn't wait forever.
    this.writeLine({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: `Unsupported request: ${req.subtype}` } });
  }

  // ---------- actions from the browser ----------
  /** "!cmd": run a shell command in the chat's folder; its output goes to Claude with the next message. */
  runShell(cmd) {
    const m = this.meta;
    const isWin = process.platform === 'win32';
    const p = spawn(isWin ? 'cmd.exe' : process.env.SHELL || 'bash', isWin ? ['/d', '/s', '/c', cmd] : ['-lc', cmd], { cwd: m.cwd, env: childEnv(m.id, sessionExtras(m).env), windowsHide: true });
    let out = '';
    const add = (d) => {
      if (out.length < 200_000) out += d;
    };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    const timer = setTimeout(() => p.kill('SIGKILL'), 120_000);
    const finish = (code, err) => {
      clearTimeout(timer);
      const text = clip(out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '') + (err ? `\n${err}` : ''));
      this.record({ k: 'shell', cmd, text, code });
      (this.shellContext ||= []).push(`<bash-input>${cmd}</bash-input>\n<bash-stdout>${text.slice(0, 30_000)}</bash-stdout>${code ? `\n<bash-exit-code>${code}</bash-exit-code>` : ''}`);
    };
    p.on('error', (e) => finish(-1, e.message));
    p.on('close', (code) => finish(code));
  }

  /** What this chat is told about its parent and children (the sessions tools). */
  sessionsPrompt() {
    const m = this.meta;
    const parent = m.parentId && this.store.get(m.parentId);
    let t =
      `This chat (session id ${m.id}) runs in a web UI that runs several Claude sessions side by side. With the sessions tools you can start child sessions for parallel work (start_session), check on them (read_session), change their model, effort or mode (set_session_options), and talk to any session with send_to_session.\n\n` +
      'send_to_session is one messaging tool for every direction (parent to child, child to parent, any chat to any chat). Its arguments are id (a session id, or "parent"), message, and optionally wait_for_reply and timeout_minutes. The other side sees who sent it, with your session id, so it can reply to you the same way. Two ways to use it:\n' +
      '- Plain message (default): non-blocking. Use it for instructions, progress updates on long tasks (at real milestones, not every step), things the other side should know early, and final results. Keep working after sending.\n' +
      '- wait_for_reply=true: a blocking question. The tool call waits until that session answers with send_to_session to you, and returns the answer, so you carry on in the same turn. Use it when you are blocked, need a decision, or need information only that session or the user has. Ask one clear, self-contained question. Do not ask about things you can find out yourself.\n\n' +
      'Incoming messages start with a label like [Message from child session "name" (session id ...)]. A [Question from ...] means that session is blocked until you reply, so answer it with send_to_session to its session id before going on with other long work. Messages that arrive while you are busy are queued and delivered together, in order, when your current turn ends. Child results arrive as messages, so you do not need to poll children with read_session.\n\n' +
      'Sessions are other chats of this web UI. They are not the subagents you start with your Agent/Task tool, and not background shells: those are your own CLI tasks, their results arrive by themselves, and you message or stop them with your own tools (SendMessage, TaskStop), never with the sessions tools.';
    if (parent)
      t += `\n\nYou are a child session. Your parent is the chat "${parent.meta.name}" (session id ${parent.id}). It started you and may be orchestrating other sessions; it is not the user, though it may pass on the user's wishes. Reach it with send_to_session and the arguments {"id": "parent", "message": "..."}. When you finish the task you were given, send the parent your result (a concise summary plus where any files are). On a long task, send an update at real milestones. If you are stuck or need a decision, ask with wait_for_reply=true instead of guessing.`;
    return t;
  }

  /**
   * A message from another session (child, parent, or any chat using send_to_session). While this
   * chat is mid-turn it waits in an inbox; at the end of the turn everything queued is delivered in
   * order as one turn, each part labelled with its sender, so nothing is dropped or lands mid-turn.
   */
  deliver({ text, from, steer }) {
    if (this.isBusy() || this.store.draining) {
      const item = this.enqueue({ text, from });
      // Steer: stop the current turn and send this right away (like Send now in the chat).
      if (steer) {
        this.sendQueuedNow(item.id).catch(() => {});
        return { queued: 0, interrupted: true };
      }
      return { queued: this.inbox.length };
    }
    if (this.send({ text, from })) return { queued: 0 };
    // Couldn't start a turn (e.g. the conversation is open in the terminal): keep it for later.
    this.enqueue({ text, from });
    return { queued: this.inbox.length, held: true };
  }

  /** Mid-turn (or while Claude waits on a permission or a form), new messages wait in the queue. */
  isBusy() {
    return this.turns > 0 || this.pending.size > 0 || !!this.settingUp;
  }

  enqueue({ text, from, images, refs }) {
    const item = { id: queueId(), text, from, ts: Date.now() };
    // Images are saved to disk and the queue keeps their URLs, so a restart doesn't lose them
    // and sessions.json doesn't fill up with base64.
    const urls = this.saveImages(images);
    if (urls.length) item.images = urls;
    if (refs?.length) item.refs = refs;
    this.inbox.push(item);
    this.store.save();
    this.broadcastState();
    return item;
  }

  /**
   * A message the user typed in the composer. Like Claude Desktop, while Claude is working it is
   * queued (shown in the chat with Send now / Edit / Remove) and sent when the turn ends.
   */
  submit(msg) {
    const images = Array.isArray(msg.images) ? msg.images : [];
    const refs = (Array.isArray(msg.refs) ? msg.refs : [])
      .map((id) => this.store.get(id))
      .filter((c) => c && c !== this && c.meta.kind === 'chat')
      .slice(0, 5)
      .map((c) => ({ id: c.id, name: c.meta.name }));
    // While the server drains before a restart, new messages wait in the queue (kept across it).
    if (this.isBusy() || this.store.draining) {
      if (typeof msg.text !== 'string' || (!msg.text.trim() && !images.length)) return false;
      this.enqueue({ text: msg.text, images, refs });
      return true;
    }
    return this.send(msg);
  }

  /**
   * Steering (PostToolUse hook, see launch): the user's own queued text messages go to Claude after
   * its current tool call, as additional context, without stopping the turn. Messages with
   * pictures, slash commands, Send now picks and other sessions' messages still wait for the turn
   * to end. Returns the hook's answer.
   */
  takeSteer() {
    if (!this.steerHook || this.turns <= 0 || this.store.draining) return {};
    const take = this.inbox.filter((b) => !b.from && !b.now && !b.images?.length && !b.refs?.length && typeof b.text === 'string' && b.text.trim() && !b.text.trim().startsWith('/'));
    if (!take.length) return {};
    this.meta.inbox = this.inbox.filter((b) => !take.includes(b));
    for (const b of take) this.record({ k: 'user', text: b.text, steered: true });
    this.store.save();
    this.broadcastState();
    const text = take.map((b) => b.text.trim()).join('\n\n---\n\n');
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: `The user sent this message while you were working. It is a new message from the user, not part of the tool result. Take it into account now: adjust or stop what you are doing as it asks, and answer it.\n\n<user_message>\n${text}\n</user_message>`,
      },
    };
  }

  /** Send now: stop the current turn and send this queued message as soon as it has stopped. */
  async sendQueuedNow(id) {
    const item = this.inbox.find((b) => b.id === id);
    if (!item) return;
    item.now = true;
    this.store.save();
    this.broadcastState();
    if (this.turns > 0 && this.proc) await this.interrupt();
    else {
      // Nothing to stop (e.g. only a permission prompt, or a message held while idle).
      for (const reqId of [...this.pending.keys()]) this.answerPermission({ reqId, behavior: 'deny', message: 'The user sent a new message instead' });
      this.flushInbox();
    }
  }

  removeQueued(id) {
    const before = this.inbox.length;
    this.meta.inbox = this.inbox.filter((b) => b.id !== id);
    if (this.meta.inbox.length === before) return;
    this.store.save();
    this.broadcastState();
  }

  flushInbox() {
    if (!this.inbox.length || this.isBusy() || this.store.draining) return;
    // Send now picks those messages; otherwise everything queued goes together, in order.
    const picked = this.inbox.some((b) => b.now) ? this.inbox.filter((b) => b.now) : this.inbox;
    const rest = this.inbox.filter((b) => !picked.includes(b));
    const batch = picked.map(({ now, ...b }) => ({ ...b, imageData: loadImages(b.images) }));
    this.meta.inbox = rest;
    const ok = batch.length === 1 && batch[0].from ? this.send(batch[0]) : this.send({ batch });
    if (!ok) this.meta.inbox = [...picked.map(({ now, ...b }) => b), ...this.meta.inbox];
    this.store.save();
    this.broadcastState();
  }

  /**
   * This chat asked `to` a question (send_to_session with wait_for_reply) and its tool call is
   * blocked until `to` replies with send_to_session, the wait times out, or the turn ends.
   */
  waitForReply(to, timeoutMs) {
    this.cancelWait('it asked something else');
    return new Promise((resolve) => {
      const w = { to, since: Date.now(), resolve };
      w.timer = setTimeout(() => this.settleWait(w, { answered: false, reason: 'timeout' }), timeoutMs);
      w.timer.unref?.();
      this.waiting = w;
      this.broadcastState();
    });
  }

  settleWait(w, result) {
    if (this.waiting !== w) return false;
    this.waiting = null;
    clearTimeout(w.timer);
    w.resolve(result);
    this.broadcastState();
    return true;
  }

  /** A message from `fromId`: if this chat is blocked waiting on exactly that session, it is the reply. */
  takeReply(fromId, text, expectsReply = false) {
    const w = this.waiting;
    return !!(w && w.to === fromId && this.settleWait(w, { answered: true, reply: text, expectsReply }));
  }

  cancelWait(reason) {
    if (this.waiting) this.settleWait(this.waiting, { answered: false, reason });
  }

  /**
   * Try again after a reply failed (server error, overload, lost connection): asks Claude to go on
   * from where it stopped; the conversation already holds the message. `model` switches first (the
   * Switch model button, when the model was unavailable).
   */
  async retry({ model } = {}) {
    if (this.isBusy()) throw new Error('Claude is already working');
    if (typeof model === 'string') await this.setModel(model);
    this.send({ text: 'Your last reply failed with an error before it finished. Please try again, continuing from where you stopped.', retry: true });
  }

  send({ text, images, refs, from, batch, envelope, wake, retry }) {
    if (batch) {
      // Several queued messages (yours and other sessions') sent as one turn, in order.
      text = batch.map((b) => (b.from?.name ? `${fromLabel(b.from)}\n\n${b.text}` : b.text)).join('\n\n---\n\n');
      images = batch.flatMap((b) => b.imageData || []);
      refs = [...new Set(batch.flatMap((b) => (b.refs || []).map((r) => r.id)))];
    }
    text = typeof text === 'string' ? text : '';
    if (this.nextPrompt) {
      this.nextPrompt = null;
      this.broadcast({ t: 'suggestion', text: null });
    }
    const imgs = Array.isArray(images) ? images.filter((i) => i && /^image\/(png|jpeg|gif|webp)$/.test(i.media_type) && typeof i.data === 'string').slice(0, 10) : [];
    if (!text.trim() && !imgs.length) return false;
    const m = this.meta;
    const tui = m.tuiId && this.store.get(m.tuiId);
    if (tui && tui.running) {
      this.record({ k: 'error', text: 'This conversation is open in the terminal. Use "Back to chat" there first, so the two don\'t write to it at once.' }, { persist: false });
      return false;
    }
    if (!m.customName && !m.namedFromPrompt && text.trim()) {
      m.name = text.trim().split('\n')[0].slice(0, 60);
      m.namedFromPrompt = true;
    }
    m.attention = false;
    m.draft = undefined;
    this.ensureProcess();
    if (!this.proc) return false;
    // @-mentioned chats: Claude gets each one's conversation as context (the log shows only your text).
    let prompt = text;
    const chats = (Array.isArray(refs) ? refs : [])
      .slice(0, 5)
      .map((id) => this.store.get(id))
      .filter((c) => c && c !== this && c.meta.kind === 'chat');
    if (chats.length) {
      const ctx = chats
        .map((c) => `<chat name="${c.meta.name.replace(/"/g, "'")}" session_id="${c.id}" folder="${c.meta.cwd}">\n${c.transcriptText(Math.floor(24000 / chats.length)) || '(empty)'}\n</chat>`)
        .join('\n\n');
      prompt = `${text}\n\n<mentioned_chats>\nThe user mentioned these other chats. Their conversations so far (tool calls left out):\n\n${ctx}\n\nYou can also read or message them with the sessions tools (read_session, send_to_session) using the session_id.\n</mentioned_chats>`;
    }
    if (this.shellContext?.length) {
      prompt = `The user ran these shell commands (output below) before this message:\n${this.shellContext.join('\n\n')}\n\n${prompt}`;
      this.shellContext = [];
    }
    // A project wake: the chat shows the readable text, Claude gets the labelled envelope.
    if (envelope) prompt = envelope;
    else if (!batch && from?.name) prompt = `${fromLabel(from)}\n\n${prompt}`;
    const content = imgs.length
      ? [...imgs.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.media_type, data: i.data } })), ...(prompt ? [{ type: 'text', text: prompt }] : [])]
      : prompt;
    this.writeLine({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: m.claudeSessionId });
    this.turns++;
    // The CLI echoes every message right away (--replay-user-messages). Silence means it hung on
    // start or resume; say so, so the chat doesn't just sit there.
    this.heard = false;
    clearTimeout(this.watchdog);
    const proc = this.proc;
    this.watchdog = setTimeout(() => {
      if (this.proc === proc && !this.heard && this.turns > 0) this.record({ k: 'error', resumable: true, text: "Claude hasn't responded for a minute. Press Resume to restart it and continue." });
    }, 60_000);
    this.watchdog.unref?.();
    if (batch) for (const b of batch) this.record({ k: 'user', text: b.text, images: Array.isArray(b.images) ? b.images : this.saveImages(b.imageData), ...(b.refs?.length ? { refs: b.refs } : {}), ...(b.from ? { from: b.from } : {}) });
    else this.record({ k: 'user', text, images: this.saveImages(imgs), ...(chats.length ? { refs: chats.map((c) => ({ id: c.id, name: c.meta.name })) } : {}), ...(from?.name ? { from } : {}), ...(wake ? { wake } : {}), ...(retry ? { retry: true } : {}) });
    clearTimeout(this.idleTimer);
    this.store.save();
    this.broadcastState();
    return true;
  }

  /**
   * The user approved a call that auto mode's classifier blocked. Add a narrow allow rule for this
   * chat (the exact Bash command, the file, the site), which Claude Code checks before the
   * classifier, then ask Claude to run it again. The rule is applied to the running process
   * (apply_flag_settings) and passed with --settings on every later start of this chat.
   */
  async allowDenied({ toolUseId }) {
    const ev = this.events.find((e) => e.k === 'block' && e.block?.type === 'tool_use' && e.block.id === toolUseId);
    if (!ev || ev.block.name === UPDATE_TOOL) return; // every update asks
    const rule = allowRuleFor(ev.block.name, ev.block.input, this.meta.cwd);
    if (!rule) return;
    const m = this.meta;
    m.allowRules = [...new Set([...(m.allowRules || []), rule])].slice(-50);
    this.record({ k: 'allowed', toolUseId, rule });
    if (this.proc) {
      try {
        await this.control({ subtype: 'apply_flag_settings', settings: { permissions: { allow: m.allowRules } } });
      } catch {
        // An older CLI without live settings: restart it so the next message launches with the rule.
        if (this.isBusy()) await this.interrupt();
        await this.stopAndWait();
      }
    }
    const cmd = ev.block.name === 'Bash' || ev.block.name === 'PowerShell' ? ev.block.input?.command : null;
    const text = cmd
      ? `I approved this blocked command. Run it again:\n\n${cmd}`
      : `I approved the blocked ${ev.block.name} call. Run it again.`;
    this.submit({ text });
    this.store.save();
    this.broadcastState();
  }

  answerPermission({ reqId, behavior, updatedInput, message, always }) {
    const p = this.pending.get(reqId);
    if (!p) return;
    this.pending.delete(reqId);
    let response;
    if (behavior === 'allow') {
      response = { behavior: 'allow', updatedInput: updatedInput && typeof updatedInput === 'object' ? updatedInput : p.input };
      if (p.tool === UPDATE_TOOL) {
        // Proof for the server that the user approved this exact update (self-update.js). Never
        // "always": every update asks.
        this.updateApproval = { input: response.updatedInput, at: Date.now() };
        always = false;
      }
      if (always && Array.isArray(p.suggestions) && p.suggestions.length) {
        // A network card in a project thread or an environment chat: the project's (environment's)
        // domain list keeps the host, so the CLI's own rule only lives for this session. Its default
        // destination is the user's settings.json, which would allow the host in every chat and
        // project and outlive removing it from the list.
        const scoped = (p.tool === 'SandboxNetworkAccess' || p.tool === 'WebFetch') && (this.meta.cproject || this.meta.envId);
        response.updatedPermissions = scoped ? p.suggestions.map((u) => (u && typeof u === 'object' ? { ...u, destination: 'session' } : u)) : p.suggestions;
      }
      // A project thread's network card: the project may keep the domain for all its threads.
      if (always) this.store.onAlwaysAllow?.(this, p);
      // The same in a chat whose environment is Limited: the domain joins the environment.
      if (always && !this.meta.cproject && this.meta.envId) {
        const host = envAlwaysAllowHost(this.meta, p);
        if (host) this.record({ k: 'notice', text: `Added ${host} to the allowed domains of ${this.meta.envName || 'this environment'}` });
      }
    } else {
      response = { behavior: 'deny', message: message || 'The user denied this action.' };
      if (message === undefined) response.interrupt = false;
    }
    if (p.toolUseId) response.toolUseID = p.toolUseId;
    this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response } });
    this.meta.attention = false;
    this.record({ k: 'perm_done', reqId, behavior, always: !!always });
    this.broadcastState();
  }

  /** The user's answer to an MCP elicitation. The values are passed to Claude and never logged. */
  answerElicit({ reqId, action, content }) {
    if (!this.elicits.has(reqId)) return;
    this.elicits.delete(reqId);
    this.writeLine({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: elicitationResponse(action, content) } });
    this.record({ k: 'elicit_done', reqId, action: elicitationResponse(action).action });
    this.broadcastState();
  }

  async interrupt() {
    if (!this.proc || this.turns === 0) return;
    this.interrupted = true;
    this.cancelWait('interrupted by the user');
    // Deny anything waiting first, then ask Claude to stop the turn.
    for (const id of [...this.pending.keys()]) this.answerPermission({ reqId: id, behavior: 'deny', message: 'Interrupted by user' });
    // The CLI can take a long time to honour an interrupt (or never), e.g. while a tool call
    // (a long Bash command, a hung MCP call) is running. If the turn hasn't ended soon, stop the
    // process: the conversation is kept and the next message resumes it.
    const proc = this.proc;
    clearTimeout(this.interruptTimer);
    this.interruptTimer = setTimeout(() => this.forceStop(proc), INTERRUPT_GRACE_MS);
    this.interruptTimer.unref?.();
    try {
      await this.control({ subtype: 'interrupt' }, INTERRUPT_GRACE_MS);
    } catch {
      // Fall back to a signal if the CLI didn't answer.
      try {
        this.proc?.kill('SIGINT');
      } catch {}
    }
  }

  /** Stop didn't end the turn in time: end the process and show the turn as interrupted. */
  forceStop(proc) {
    if (this.proc !== proc || this.turns === 0) return;
    this.interrupted = false;
    this.quietExit = true;
    this.record({ k: 'result', subtype: 'error_during_execution', isError: true, text: 'Interrupted', cost: 0 });
    // Send now (or queued messages) were waiting for this turn to end: send them on a fresh process.
    proc.once('exit', () => setTimeout(() => this.flushInbox(), 200));
    this.stop();
  }

  // ---------- MCP sign-in (OAuth): shared methods in mcp-admin.js (mcpAuthMethods) ----------
  mcpServerList() {
    return this.meta.mcpServers || [];
  }
  setMcpServers(list, { keep } = {}) {
    if (!keep) this.meta.mcpServers = slimServers(list);
    this.broadcastState();
  }
  onMcpSignedIn(name) {
    this.record({ k: 'notice', text: `Signed in to ${name}` });
  }
  /**
   * Reload MCP servers without restarting Claude (mcpReload in mcp-admin.js) and say so in the chat.
   * why 'settings': a change saved or reloaded in Settings > MCP servers, applied to every open chat.
   * Those only leave a notice where something changed for this chat; /reload-mcp always answers.
   */
  async reloadMcp(name, { reconnect = true, why = '' } = {}) {
    const r = await this.mcpReload(name || null, { reconnect, why });
    if (!r.running || r.deferred) return r;
    const fromSettings = why === 'settings';
    const user = (r.servers || []).filter((s) => s.scope !== 'dynamic');
    const mine = user.filter((s) => !name || s.name === name);
    const bad = mine.filter((s) => !['connected', 'disabled'].includes(s.status));
    const tail = bad.length ? ` Not connected: ${bad.map((s) => `${s.name} (${s.status})`).join(', ')}.` : '';
    const changes = [r.added?.length && `added ${r.added.join(', ')}`, r.removed?.length && `removed ${r.removed.join(', ')}`].filter(Boolean).join('; ');
    // Skills and commands that plugins (or skill folders) added since the last list, for the / menu.
    const fresh = (r.newCommands || []).filter((n) => !n.startsWith('mcp__'));
    const more = fresh.length > 6 ? ` and ${fresh.length - 6} more` : '';
    const newCmds = fresh.length ? ` New in the / menu: ${fresh.slice(0, 6).map((n) => `/${n}`).join(', ')}${more}.` : '';
    let text;
    if (why === 'plugins' || why === 'skills') text = changes || fresh.length || bad.length ? `${why === 'plugins' ? 'Plugins' : 'Skills'} updated from Settings${changes ? `; MCP servers ${changes}` : ''}.${newCmds}${tail}` : '';
    else if (name && !mine.length) text = fromSettings ? '' : `MCP server ${name} isn't set up for this chat, so there was nothing to reload.`;
    else if (fromSettings) text = name ? `MCP server ${name} updated from Settings.${tail}` : changes ? `MCP servers updated from Settings: ${changes}.${tail}` : bad.length ? `MCP servers reloaded from Settings.${tail}` : '';
    else text = `Reloaded ${name ? `MCP server ${name}` : `plugins, skills and ${mine.length} MCP server${mine.length === 1 ? '' : 's'}`} (the conversation continues)${changes ? `: ${changes}` : ''}.${name ? '' : newCmds}${tail}`;
    if (fromSettings && !name && newCmds && !text.includes(newCmds)) text = `${text ? `${text} ` : ''}${newCmds.trim()}`;
    if (text) this.mcpNotice(text);
    return r;
  }

  /** A notice row in the chat, and on the project page for a thread or coordinator (it shows project events). */
  mcpNotice(text, k = 'notice') {
    this.record({ k, text });
    this.store.projectNotice?.(this, text);
  }

  async setMode(mode) {
    const ok = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto', 'dontAsk'];
    if (!ok.includes(mode)) throw new Error('bad mode');
    const prev = this.meta.permissionMode;
    this.meta.permissionMode = mode;
    if (this.proc) {
      await this.control({ subtype: 'set_permission_mode', mode }).catch((e) => {
        const refused = mode === 'bypassPermissions' && /skip-permissions/.test(e.message);
        // A process launched without --allow-dangerously-skip-permissions (before this server had it)
        // can't enter bypass: start a fresh one (same conversation) that launches in the new mode.
        if (refused && bypassAllowed() && !this.meta.assistant && !this.meta.diagnose) {
          const busy = this.isBusy();
          this.restartForEnv();
          this.record({ k: 'notice', text: `Bypass permissions starts with your next message${busy ? ' after this turn' : ''} (the chat restarts its CLI; the conversation continues).` });
        } else if (refused && !bypassAllowed()) {
          // Keep the old mode: launching with --permission-mode bypassPermissions as root would fail.
          this.meta.permissionMode = prev;
          this.record({ k: 'error', text: 'Could not change mode: bypass permissions is refused when the server runs as root. Run it as a regular user, or set IS_SANDBOX=1 if it is a sandbox.' });
        } else this.record({ k: 'error', text: `Could not change mode: ${e.message}` });
      });
    }
    this.store.save();
    this.broadcastState();
  }

  async setModel(model) {
    model = String(model || '').trim().slice(0, 100) || null;
    this.meta.model = model;
    // What it runs from now on, so the model menu shows the pick rather than the model before it
    // (the CLI confirms with its next init or reply).
    this.meta.activeModel = resolveModelId(model) || null;
    if (this.proc) await this.control({ subtype: 'set_model', model: model || 'default' }).catch((e) => this.record({ k: 'error', text: `Could not change model: ${e.message}` }));
    // The commit co-author line names the model: update it in the running CLI too.
    if (this.proc && !this.meta.assistant) this.syncAttribution();
    this.store.save();
    this.broadcastState();
  }

  /**
   * The commit co-author line ("Co-Authored-By: Claude <model>") was set at launch for the model then.
   * When the model changed, overlay the new line live (apply_flag_settings); a CLI that can't
   * is restarted after its turn instead, resuming the same conversation.
   */
  syncAttribution() {
    if (!this.proc || this.attrCommit === undefined) return;
    const attribution = coauthorAttribution(this.attributionModel());
    if (attribution.commit === this.attrCommit) return;
    const proc = this.proc;
    const prev = this.attrCommit;
    this.attrCommit = attribution.commit;
    this.control({ subtype: 'apply_flag_settings', settings: { attribution: { ...(this.attrBase || {}), ...attribution } } }).catch(() => {
      if (this.proc !== proc || this.attrCommit !== attribution.commit) return;
      this.attrCommit = prev;
      this.restartForEnv();
    });
  }

  /** The concrete model id this chat runs on, as best known: its pick, the alias resolved, or what the CLI reported. */
  attributionModel() {
    const m = this.meta;
    const pick = m.model || 'default';
    if (m.model && /claude-/i.test(m.model)) return m.model;
    const hit = cachedModels()?.find((x) => x.value === pick);
    if (hit?.resolvedModel && /claude-/i.test(hit.resolvedModel)) return hit.resolvedModel;
    return m.activeModel || m.model || '';
  }

  /**
   * The sign-in changed (gateway on/off). The running process has the old one, so it is never
   * used for another turn: dropped now if idle, else as soon as its turn ends. A message sent in
   * between starts a fresh process (ensureProcess), so the switch holds from the next message on.
   */
  restartForEnv() {
    if (!this.proc) return;
    this.envStale = true;
    if (!this.isBusy()) this.dropStaleProcess();
  }

  /** Let go of the current (idle) process at once and stop it quietly; the next turn starts a new one. */
  dropStaleProcess() {
    const old = this.proc;
    if (!old) return;
    this.proc = null;
    this.meta.pid = null;
    this.envStale = false;
    try {
      old.stdin.end();
      old.kill('SIGTERM');
    } catch {}
    setTimeout(() => {
      try {
        old.kill('SIGKILL');
      } catch {}
    }, 3000).unref?.();
    this.broadcastState();
  }

  async setEffort(effort) {
    const ok = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
    if (!ok.includes(effort || '')) throw new Error('bad effort');
    this.meta.effort = effort || null;
    // Live in the running CLI (apply_flag_settings effortLevel; null = the model's default), even
    // mid-turn: it applies from the next model request. Only a CLI that refuses it restarts, idle
    // now or after its turn, and resumes the same conversation with the new --effort.
    if (this.proc) {
      const proc = this.proc;
      // Short timeouts: a CLI that ignores the request falls back quickly. A CLI that says yes is
      // checked with get_settings (applied.effort) where it can answer, so a build that takes the
      // key without acting on it still restarts.
      const live = await this.control({ subtype: 'apply_flag_settings', settings: { effortLevel: effort || null } }, 3000).then(
        () =>
          this.control({ subtype: 'get_settings' }, 3000).then(
            (r) => !effort || !r?.applied?.effort || r.applied.effort === effort,
            () => true,
          ),
        () => false,
      );
      if (live) this.effortPending = false;
      else if (this.proc === proc) {
        if (this.state === 'idle') {
          this.quietExit = true;
          await this.stopAndWait();
        } else this.effortPending = true;
      }
    }
    this.store.save();
    this.broadcastState();
  }

  /** A full command list from the CLI (initialize, reload_plugins, commands_changed): the / menu from now on. */
  setCommands(list) {
    const m = this.meta;
    m.commandInfo = commandInfo(list);
    m.commands = list.map((c) => c.name);
    commandCache.set(m.cwd, m.commandInfo);
    this.broadcastState();
  }

  /** The CLI's slash commands: with descriptions when it gave them, plus any other names it listed. */
  commandList() {
    const info = this.meta.commandInfo || [];
    const known = new Set(info.flatMap((c) => [c.name, ...(c.aliases || [])]));
    return [...info, ...(this.meta.commands || []).filter((n) => !known.has(n)).map((name) => ({ name }))];
  }

  /** The slash command a message runs in this session ("/ship fix it" -> "ship"), or null for plain text. */
  slashCommand(text) {
    const n = slashName(text);
    return n && this.commandList().some((c) => c.name === n || (c.aliases || []).includes(n)) ? n : null;
  }

  /** Change model, effort and permission mode together (the sessions MCP's set_session_options). */
  async setOptions({ model, effort, permissionMode } = {}) {
    const done = [];
    if (permissionMode != null) {
      await this.setMode(MODE_ALIASES[String(permissionMode).toLowerCase()] || permissionMode);
      done.push(`mode ${this.meta.permissionMode}`);
    }
    if (model != null) {
      await this.setModel(model === 'default' ? '' : model);
      done.push(`model ${this.meta.model || 'default'}`);
    }
    if (effort != null) {
      await this.setEffort(effort === 'default' ? '' : effort);
      done.push(`effort ${this.meta.effort || 'default'}${this.effortPending ? ' (from its next message; it is mid-turn now)' : ''}`);
    }
    return done;
  }

  /**
   * "/model sonnet", "/effort high", "/mode plan": the CLI doesn't run these in stream-json
   * mode, so handle them here like the composer's pickers. Returns true when handled.
   */
  async runLocalCommand(text) {
    const m = /^\/(model|effort|mode|permission-mode|permissions-mode)\s+(\S+)\s*$/i.exec(String(text || '').trim());
    if (!m) return false;
    const [, cmd, arg] = m;
    const key = cmd.toLowerCase() === 'model' ? 'model' : cmd.toLowerCase() === 'effort' ? 'effort' : 'permissionMode';
    try {
      const done = await this.setOptions({ [key]: arg });
      this.record({ k: 'notice', text: `Set ${done.join(', ')}` });
    } catch (e) {
      this.record({ k: 'error', text: `${text.trim()}: ${e.message}` }, { persist: false });
    }
    return true;
  }

  stopAndWait() {
    return new Promise((resolve) => {
      const p = this.proc;
      if (!p) return resolve();
      p.once('exit', () => setTimeout(resolve, 50));
      this.stop();
    });
  }

  /** Last assistant text since the last user message (for read_session). */
  /** The conversation as plain text (your messages and Claude's replies, tools left out), newest kept. */
  transcriptText(maxChars = 12000) {
    const parts = [];
    for (const e of this.events) {
      if (e.parent) continue;
      if (e.k === 'user' && e.text) parts.push(`User: ${e.text}`);
      else if (e.k === 'block' && e.block.type === 'text' && e.block.text?.trim()) {
        const last = parts[parts.length - 1];
        if (last?.startsWith('Claude: ')) parts[parts.length - 1] = `${last}\n\n${e.block.text}`;
        else parts.push(`Claude: ${e.block.text}`);
      }
    }
    let text = parts.join('\n\n');
    if (text.length > maxChars) text = '[…earlier messages left out…]\n\n' + text.slice(-maxChars);
    return text;
  }

  /** Claude's text in this conversation from event index i on (the rest of a turn after some point). */
  replySince(i) {
    return this.events
      .slice(i)
      .filter((e) => e.k === 'block' && e.block.type === 'text' && !e.parent)
      .map((e) => e.block.text)
      .join('\n\n');
  }

  lastReply() {
    let out = [];
    let ended = false; // passed this turn's own result
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.k === 'user' && !e.steered) break;
      // A turn Claude Code started by itself (a background task finished) has no user message: stop at
      // the previous turn's end instead of running into its text.
      if (e.k === 'result') {
        if (ended || out.length) break;
        ended = true;
        continue;
      }
      if (e.k === 'block' && e.block.type === 'text' && !e.parent) out.unshift(e.block.text);
    }
    return out.join('\n\n');
  }

  /**
   * Edit an earlier user message: restore files to before it (when checkpoints exist),
   * fork the Claude conversation just before it, drop later history, and send the new text.
   */
  /** Copy this conversation into another (new) chat, up to the end of the turn at index, and fork the CLI session there. */
  forkInto(target, index) {
    let cut = this.events.length;
    if (Number.isInteger(index)) {
      for (let i = index + 1; i < this.events.length; i++) if (this.events[i].k === 'user' && !this.events[i].steered) { cut = i; break; }
    }
    let at = null;
    for (let i = cut - 1; i >= 0 && !at; i--) if (this.events[i].uuid && !this.events[i].parent) at = this.events[i].uuid;
    target.forkAt = { from: this.meta.claudeSessionId, at: cut < this.events.length ? at : undefined };
    target.events = this.events.slice(0, cut).filter((e) => e.k !== 'perm');
    fs.writeFileSync(target.logFile, target.events.map((e) => JSON.stringify(e)).join('\n') + (target.events.length ? '\n' : ''));
    target.record({ k: 'notice', text: `Forked from "${this.meta.name}"` });
  }

  async editMessage({ index, text }) {
    const ev = this.events[index];
    if (!ev || ev.k !== 'user') throw new Error('That message can no longer be edited');
    if (ev.steered) throw new Error('A message sent while Claude was working can\'t be edited. Edit the message before it instead.');
    if (this.turns > 0) throw new Error('Wait for Claude to finish (or stop it) before editing');
    // The prompt's own id arrives as a user_uuid event right after it.
    let userUuid = null;
    for (let i = index + 1; i < this.events.length && !userUuid; i++) {
      if (this.events[i].k === 'user_uuid') userUuid = this.events[i].uuid;
      if (this.events[i].k === 'user') break;
    }
    let prevUuid = null;
    for (let i = index - 1; i >= 0 && !prevUuid; i--) if (this.events[i].uuid && !this.events[i].parent) prevUuid = this.events[i].uuid;

    let restored = false;
    if (userUuid) {
      try {
        this.ensureProcess();
        const r = await this.control({ subtype: 'rewind_files', user_message_id: userUuid });
        restored = r?.canRewind !== false;
      } catch {}
    }
    await this.stopAndWait();
    this.forkAt = { from: this.meta.claudeSessionId, at: prevUuid };
    this.events = this.events.slice(0, index);
    fs.writeFileSync(this.logFile, this.events.map((e) => JSON.stringify(e)).join('\n') + (this.events.length ? '\n' : ''));
    this.record({ k: 'notice', text: restored ? 'Edited message: conversation and files rewound to this point' : 'Edited message: conversation rewound to this point' });
    this.broadcast({ t: 'reload' });
    this.send({ text, images: loadImages(ev.images), refs: (ev.refs || []).map((r) => r.id) });
  }

  stop() {
    if (!this.proc) return;
    this.stopping = true;
    try {
      this.proc.stdin.end();
      this.proc.kill('SIGTERM');
    } catch {}
    const p = this.proc;
    setTimeout(() => {
      if (this.proc === p) {
        try {
          p.kill('SIGKILL');
        } catch {}
      }
    }, 3000).unref?.();
  }

  kill() {
    this.stop();
  }

  /** Restart Claude on the same conversation (--resume) and ask it to carry on. */
  async resume({ from } = {}) {
    if (this.proc && (this.turns > 0 || !this.heard)) {
      this.quietExit = true;
      await this.stopAndWait();
    }
    this.send({ text: 'Continue from where you left off.', ...(from ? { from } : {}) });
  }

  /** The server is going down: note it in the chat, since the process may outlive our exit handler. */
  shutdown() {
    if (this.detachProcess()) return;
    if (this.proc && this.turns > 0) {
      // Picked up again by the next server (projects recover their own turns).
      if (config.autoResume && !this.meta.cproject) this.meta.resumeOnStart = true;
      this.record({ k: 'error', resumable: true, text: 'The server shut down while Claude was working. Press Resume or send a message to pick up where it left off.' });
      this.quietExit = true;
    }
    this.stop();
  }

  start() {
    this.ensureProcess();
  }

  saveScreen() {}

  dispose() {
    this.stop();
    clearTimeout(this.idleTimer);
    for (const ws of this.clients) ws.close(4004, 'session deleted');
    fs.unlink(this.logFile, () => {});
  }
}

Object.assign(ChatSession.prototype, mcpAuthMethods, bgTaskMethods);

// Tokens a turn used, all models and subagents included (input, output and cache reads/writes),
// the way claude.ai counts a thread's usage.
export function turnTokens(msg) {
  const sum = (u) => (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0);
  const per = Object.values(msg?.modelUsage || {}).filter(Boolean);
  if (per.length) return per.reduce((n, u) => n + sum(u), 0);
  const u = msg?.usage || {};
  return (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
}

// modelUsage on a result is keyed by canonical model id ({ 'claude-opus-5-5': { contextWindow, ... } }).
// Pick the chat's own model; subagents on other models show up as extra keys. Falls back to the
// model that read the most tokens this turn.
/** { modelNote, refusedModel } for a failed turn whose error is a model the gateway refused, else {}. */
function modelNoteFor(text, m, { firstRequest } = {}) {
  const who = m.cproject ? (m.role === 'coordinator' ? 'the coordinator' : 'this thread') : 'this chat';
  const gateway = m.servedByAnthropic === false || gatewayActive();
  const n = modelRefusalNote(text, m, { who, gateway, firstRequest });
  if (!n) return {};
  // The gateway refused the advisor's model: turn the advisor off there (chats restart into it), so
  // trying again works. Only once; Settings > Account turns it back on.
  const advisorOff = n.source === 'advisor' && gateway && gatewayActive() ? disableGatewayAdvisor(n.model) : false;
  return { modelNote: n.text, refusedModel: n.model, modelSource: n.source, ...(advisorOff ? { advisorOff: true } : {}) };
}

export function mainModelWindow(usage, activeModel) {
  const entries = Object.entries(usage || {}).filter(([, u]) => u && u.contextWindow > 0);
  if (!entries.length) return null;
  const base = String(activeModel || '').replace(/\[.*\]$/, '');
  const hit = entries.find(([k]) => k === base) || entries.find(([k]) => base && (k.startsWith(base) || base.startsWith(k)));
  if (hit) return hit[1].contextWindow;
  const size = (u) => (u.inputTokens || 0) + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0);
  return entries.sort((a, b) => size(b[1]) - size(a[1]))[0][1].contextWindow;
}

/** What a chat in an environment is told about the setup script that ran in its folder. */
function envSetupPrompt(m) {
  const r = !m.cproject && m.envId ? m.setup : null;
  if (!r) return '';
  const head = `Before this chat started, the setup script of the environment "${m.envName || 'environment'}" ran in your working folder: ${setupSummary(r).replace(/^Setup script /, '')}. Its full log is ${r.log}.`;
  return r.code === 0 ? head : `${head} Check whether it matters for the task, and tell the user if it blocked anything. Last lines:\n${r.tail}`;
}
