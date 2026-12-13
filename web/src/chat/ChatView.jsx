import { BrowserIcon } from './BrowserView.jsx';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, wsUrl } from '../api.js';
import ArtifactsGallery from '../ArtifactsGallery.jsx';
import { buildItems, lastTodos, isPublishTool, isPinViewTool, isPlanTool, publishedPath, publishedTitle, localPageFromUrl } from './model.js';
import { renderMarkdown } from './markdown.js';
import SuggestedTasks from './SuggestedTasks.jsx';
import InstructionsDialog from './InstructionsDialog.jsx';
import FileMenu from './FileMenu.jsx';
import { FolderBrowser } from '../project/FolderBrowser.jsx';
import FindBar from './FindBar.jsx';
import ReviewCard from './ReviewCard.jsx';
import ToolCard, { Todos, ToolGroup, ImageLightbox } from './ToolCard.jsx';
import Permission from './Permission.jsx';
import { Elicitation, McpSignInBar, startSignIn, needsSignIn, deliverCallback, LOCAL_CALLBACK } from './McpAuth.jsx';
import Composer from './Composer.jsx';
import QuoteReply, { BubbleQuotes } from './QuoteReply.jsx';
import { splitQuote } from './quote.js';
import Linkify from './Linkify.jsx';
import { MentionText, chatToken } from './mentions.jsx';
import { getPrefs, rememberFolderMode } from '../prefs.js';
import SidePanel from './SidePanel.jsx';
import SessionRail from './SessionRail.jsx';
import { isLive as taskLive, BackgroundPill } from './BackgroundTasks.jsx';
import { ChatCtx } from './ctx.js';
import SideChat from './SideChat.jsx';
import PrBar from './PrBar.jsx';
import TerminalView from '../TerminalView.jsx';
import { Button, IconButton, Menu, Modal, ModalHead, useDismiss } from '../ui/index.jsx';
import { promptDialog } from '../ui/dialogs.jsx';
import { askWhy } from './askWhy.js';
import { deleteChat } from './deleteChat.js';
import { TEAMS_COMMAND, teamsCommand, teamsUpdateCommand, followSession, updatesSession, askUpdateEvery, ownCommand } from './teams.js';
import { RELOAD_MCP_COMMAND, reloadMcpCommand, reloadMcp } from './reloadMcp.js';
import { copyText } from '../ui/clipboard.js';
import { useGatewayMode, useOAuthTokenMode } from '../Gateway.jsx';

/** How the running claude process signs in, from its init message. */
function signedInWith(m) {
  if (m.servedByAnthropic === false) return 'AI gateway (billed to the gateway key)';
  if (m.apiKeySource && m.apiKeySource !== 'none') return `API key (${m.apiKeySource})`;
  if (m.servedByAnthropic === true) return 'Claude subscription';
  return '–';
}

const AUTH_RE = /oauth|authenticat|\/login|not logged in|invalid api key|credentials/i;

function notify(title, body) {
  if (!getPrefs().notifications || !document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body, icon: '/icon.svg', tag: 'claude-web' });
  } catch {}
}

const copy = (text) => copyText(text);

function Markdown({ text, streaming }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div className={`md ${streaming ? 'streaming' : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

function Thinking({ text, streaming }) {
  const { showThinking } = React.useContext(ChatCtx);
  const [open, setOpen] = useState(!!showThinking);
  useEffect(() => setOpen(!!showThinking), [showThinking]);
  return (
    <div className="thinking">
      <button className="thinking-head" onClick={() => setOpen((o) => !o)}>
        {streaming ? <span className="spinner" /> : '✳'} {streaming ? 'Thinking…' : 'Thought process'} <span className="chev">{open ? '▾' : '▸'}</span>
      </button>
      {open && <div className="thinking-body"><Linkify text={text} /></div>}
    </div>
  );
}

// Placeholder transcript shown until the chat's history arrives from the server.
function LoadingTranscript() {
  return (
    <div className="chat-loading" role="status" aria-live="polite">
      <div className="chat-loading-label">
        <span className="spinner" /> Loading conversation…
      </div>
      <div className="sk-user">
        <span className="sk-bar" style={{ width: '70%' }} />
      </div>
      <div className="sk-assistant">
        <span className="sk-bar" style={{ width: '92%' }} />
        <span className="sk-bar" style={{ width: '84%' }} />
        <span className="sk-bar" style={{ width: '60%' }} />
      </div>
      <div className="sk-tool" />
      <div className="sk-user">
        <span className="sk-bar" style={{ width: '45%' }} />
      </div>
      <div className="sk-assistant">
        <span className="sk-bar" style={{ width: '88%' }} />
        <span className="sk-bar" style={{ width: '72%' }} />
      </div>
    </div>
  );
}

// Long chats render their latest rows first; older ones are added as you scroll up.
const PAGE_ROWS = 60;

function fmtTime(ts) {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Messages sent with file attachments end with a list of uploaded paths; show those as chips.
function splitAttachments(text) {
  const m = /(?:^|\n\n)Attached files:\n((?:- .+(?:\n|$))+)$/.exec(text || '');
  if (!m) return [text, []];
  return [text.slice(0, m.index), m[1].trim().split('\n').map((l) => l.slice(2))];
}

const ROLE_NAME = { child: 'child chat', parent: 'parent chat' };
const KIND_NAME = { question: 'Question from', reply: 'Reply from' };

/** A message waiting for the current turn to end, shown in the chat like Claude Desktop does. */
// Chats a message mentioned: its refs (id + name as sent) first, then the chats that exist now.
const withRefs = (chats, refs) => (refs?.length ? [...refs, ...(chats || [])] : chats);
// Refs whose @chat: token isn't in the text (shown as a row under the bubble instead of inline).
const offText = (refs, text) => (refs || []).filter((r) => !r.name || !String(text || '').includes('@' + chatToken(r)));

/** Pictures sent with a message: thumbnails (click to enlarge), or a count for older messages. */
function SentImages({ images }) {
  const [big, setBig] = useState(null);
  const [broken, setBroken] = useState({});
  if (typeof images === 'number') return images > 0 ? <div className="img-note">🖼 {images} image{images > 1 ? 's' : ''}</div> : null;
  if (!images?.length) return null;
  return (
    <div className="sent-images">
      {images.map((src, n) =>
        broken[src] ? (
          <span key={src + n} className="sent-image-gone">🖼</span>
        ) : (
          <button key={src + n} type="button" className="sent-image" title="Click to enlarge" onClick={() => setBig(src)}>
            <img src={src} alt={`Image ${n + 1}`} loading="lazy" onError={() => setBroken((b) => ({ ...b, [src]: true }))} />
          </button>
        ),
      )}
      {big && <ImageLightbox src={big} alt="Sent image" onClose={() => setBig(null)} />}
    </div>
  );
}

function QueuedMessage({ item, busy, onNow, onEdit, onRemove, onOpen, chats }) {
  const [quoted, body, split] = splitQuote(splitAttachments(item.text)[0]);
  const [open, setOpen] = useState(false);
  const long = item.text.length > 600 || item.text.split('\n').length > 8;
  return (
    <div className={`msg user queued ${item.mine ? '' : 'from-session'}`}>
      {!item.mine && (
        <div className="from-label">
          {item.role === 'desktop' ? (
            <>{item.kind === 'handoff' ? 'Handed off from' : 'From'} Claude Desktop</>
          ) : (
            <>
              {KIND_NAME[item.kind] || 'From'} {ROLE_NAME[item.role] || 'chat'}{' '}
              <button className="linklike" onClick={() => onOpen?.(item.from?.id)} title="Open that chat">
                {item.name}
              </button>
              {item.kind === 'question' && <span className="from-hint"> · it is waiting for a reply</span>}
            </>
          )}
        </div>
      )}
      <div className={`bubble ${long && !open ? 'clamped' : ''}`} onClick={long && !open ? () => setOpen(true) : undefined}>
        <BubbleQuotes quotes={quoted} split={split} />
        <SentImages images={item.images} />
        <MentionText text={body} chats={withRefs(chats, item.refs)} onOpenChat={onOpen} />
        {offText(item.refs, body).length > 0 && (
          <div className="attach-row in-bubble">
            {offText(item.refs, body).map((r) => (
              <span key={r.id} className="attach">
                💬 {r.name}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="queued-row">
        <span className="queued-tag">{item.now ? 'Sending…' : busy ? (item.steer ? 'Claude reads it after its current step' : 'Queued') : 'Waiting to send'}</span>
        {!item.now && (
          <>
            <Button size="sm" onClick={onNow} title={busy ? 'Stop what Claude is doing and send this now' : 'Send this now'}>
              Send now
            </Button>
            {item.mine && !(item.images > 0) && (
              <IconButton onClick={onEdit} title="Edit (moves it back to the message box)" aria-label="Edit">
                ✎
              </IconButton>
            )}
            <IconButton onClick={onRemove} title="Remove from the queue" aria-label="Remove">
              ✕
            </IconButton>
          </>
        )}
      </div>
    </div>
  );
}

function UserMessage({ item, canEdit, onEdit, onOpen, onFork, chats }) {
  const [full, attached] = splitAttachments(item.text);
  const [quoted, body, split] = splitQuote(full);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  if (editing) {
    return (
      <div className="msg user editing">
        <div className="edit-box">
          <textarea autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} />
          <div className="row">
            <span className="muted text-sm" style={{ marginRight: 'auto' }}>
              Later messages are removed and files are restored to this point.
            </span>
            <Button size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button
              variant="primary" size="sm"
              disabled={!draft.trim()}
              onClick={() => {
                setEditing(false);
                onEdit(item.index, draft);
              }}
            >
              Send
            </Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className={`msg user ${item.from ? 'from-session' : ''}`}>
      {item.from?.role === 'desktop' && (
        <div className="from-label">
          {item.from.kind === 'handoff' ? 'Handed off from' : 'From'} Claude Desktop
        </div>
      )}
      {item.from?.role === 'project' && <div className="from-label">{item.from.name === 'You (project)' ? 'From you, via the project' : `From the project · ${item.from.name}`}</div>}
      {item.from?.role === 'github' && <div className="from-label">{item.from.name}</div>}
      {item.from && item.from.role !== 'desktop' && item.from.role !== 'project' && item.from.role !== 'github' && (
        <div className="from-label">
          {KIND_NAME[item.from.kind] || 'From'} {ROLE_NAME[item.from.role] || 'chat'}{' '}
          <button className="linklike" onClick={() => onOpen?.(item.from.id)} title="Open that chat">
            {item.from.name}
          </button>
          {item.from.kind === 'question' && <span className="from-hint"> · it waited for a reply</span>}
          {item.from.kind === 'reply' && <span className="from-hint"> · answered the question Claude was waiting on</span>}
        </div>
      )}
      {item.steered && <div className="from-label">Sent while Claude was working · read after its current step</div>}
      <div className="bubble">
        <BubbleQuotes quotes={quoted} split={split} />
        <SentImages images={item.images} />
        <MentionText text={body} chats={withRefs(chats, item.refs)} onOpenChat={onOpen} />
        {offText(item.refs, body).length > 0 && (
          <div className="attach-row in-bubble">
            {offText(item.refs, body).map((r) => (
              <span key={r.id} className="attach" title="Claude got this chat's conversation as context">
                💬 {r.name}
              </span>
            ))}
          </div>
        )}
        {attached.length > 0 && (
          <div className="attach-row in-bubble">
            {attached.map((f) => (
              <span key={f} className="attach" title={f}>
                📄 {f.split(/[\\/]/).pop()}
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="msg-actions">
        {item.ts && <span className="ts" title={new Date(item.ts).toLocaleString()}>{fmtTime(item.ts)}</span>}
        <IconButton title="Copy" onClick={() => copy(item.text)}>
          ⧉
        </IconButton>
        {onFork && (
          <IconButton title="Fork: continue this conversation from here in a new chat" onClick={() => onFork(item.index)}>
            ⑂ <span className="lbl">Fork</span>
          </IconButton>
        )}
        {canEdit && (
          <IconButton
            
            title="Edit and resend"
            onClick={() => {
              setDraft(item.text);
              setEditing(true);
            }}
          >
            ✎ <span className="lbl">Edit</span>
          </IconButton>
        )}
      </div>
    </div>
  );
}

function fmtDuration(ms) {
  if (!ms) return '';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function fmtTokens(n) {
  if (!n) return '';
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100000 ? 0 : 1)}k` : String(n);
}

function InfoDialog({ meta, onClose, onSignIn }) {
  const rl = meta.rateLimit?.unifiedWindows || {};
  return (
    <Modal onClose={onClose}>
      <ModalHead title="Session info" onClose={onClose} />
      <div className="modal-body">
        <div className="info-grid">
          <span className="k">Folder</span>
          <span className="v">{meta.cwd}</span>
          {meta.worktree && (
            <>
              <span className="k">Worktree branch</span>
              <span className="v">{meta.worktree.branch}</span>
            </>
          )}
          <span className="k">Model</span>
          <span className="v">{meta.activeModel || meta.model || 'default'}</span>
          <span className="k">Permission mode</span>
          <span className="v">{meta.permissionMode || 'default'}</span>
          <span className="k">Effort</span>
          <span className="v">{meta.effort || 'default'}</span>
          <span className="k">Context</span>
          <span className="v">{meta.contextTokens ? `${fmtTokens(meta.contextTokens)} tokens` : '–'}</span>
          <span className="k">Session cost</span>
          <span className="v">{meta.totalCost ? `$${meta.totalCost.toFixed(2)} (API-equivalent estimate)` : '–'}</span>
          <span className="k">Signed in with</span>
          <span className="v">{signedInWith(meta)}</span>
          <span className="k">Claude Code</span>
          <span className="v">{meta.cliVersion || '–'}</span>
          <span className="k">Conversation id</span>
          <span className="v mono text-sm">
            {meta.claudeSessionId || '–'}
          </span>
        </div>
        {Object.keys(rl).length > 0 && (
          <>
            <span className="label">Usage limits</span>
            {Object.entries(rl).map(([k, w]) => (
              <div key={k}>
                <div className="row text-md">
                  <span className="grow">{k.replace('_', '-').replace('hour', 'hour window').replace('day', 'day window')}</span>
                  <span className="muted">
                    {Math.round((w.utilization || 0) * 100)}%{w.resetsAt ? ` · resets ${new Date(w.resetsAt * 1000).toLocaleString()}` : ''}
                  </span>
                </div>
                <div className="meter">
                  <span style={{ width: `${Math.min(100, (w.utilization || 0) * 100)}%` }} />
                </div>
              </div>
            ))}
          </>
        )}
        <span className="label">MCP servers</span>
        {(meta.mcpServers || []).length === 0 && <span className="muted text-md">Shown after the first message.</span>}
        {(meta.mcpServers || []).map((m) => (
          <div key={m.name} className="mcp-row">
            <span className={`dot ${m.status === 'connected' ? 'on' : m.status === 'pending' ? 'busy' : 'off'}`} />
            <span className="grow">{m.name}</span>
            <span className="muted">{m.status}</span>
            {needsSignIn(m) && (
              <Button variant="primary" size="sm" className="mcp-signin" onClick={() => onSignIn(m.name)}>
                Sign in
              </Button>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}

export default function ChatView({ session, sessions, onSelect, onCreate, onMenu, onError, onDeleted, onSettings, projectBar, projectConversation, onMoveToProject, focused = true }) {
  // In split view only the focused chat takes the keyboard shortcuts.
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  // A Project thread can show its Conversation (posts and cards) instead of the full Work log.
  const [projectView, setProjectView] = useState('log');
  const [events, setEvents] = useState([]);
  const [offset, setOffset] = useState(0);
  const [deltas, setDeltas] = useState({});
  const [meta, setMeta] = useState(session);
  const [state, setState] = useState(session.state || 'idle');
  const [, setTurns] = useState(0);
  const [conn, setConn] = useState('connecting');
  const [loaded, setLoaded] = useState(false); // history received at least once
  const [hidden, setHidden] = useState(null); // rows not rendered yet at the top of a long chat
  const growRef = useRef(null); // scroll height before showing earlier rows, to keep the view in place
  const [status, setStatus] = useState(null);
  const [nextPrompt, setNextPrompt] = useState(null);
  const [stick, setStick] = useState(true);
  const [showTodos, setShowTodos] = useState(true);
  const [panel, setPanel] = useState(() => (window.matchMedia('(min-width: 1200px)').matches && localStorage.getItem('cw.panel') === 'open' ? 'changes' : null));
  // Session details rail (Desktop's right-hand column). Open by default on wide screens.
  const [rail, setRail] = useState(() => {
    try {
      const v = localStorage.getItem('cw.rail');
      return v ? v === 'open' : window.matchMedia('(min-width: 1400px)').matches;
    } catch {
      return false;
    }
  });
  const toggleRail = (v) =>
    setRail((r) => {
      const next = typeof v === 'boolean' ? v : !r;
      try {
        localStorage.setItem('cw.rail', next ? 'open' : 'closed');
      } catch {}
      return next;
    });
  // Rail and side panel side by side need a wide window; below that the open panel wins and
  // showing the rail closes the panel (phones show either as an overlay).
  const [roomy, setRoomy] = useState(() => window.matchMedia('(min-width: 1600px), (max-width: 860px)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1600px), (max-width: 860px)');
    const on = () => setRoomy(mq.matches);
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  const [files, setFiles] = useState([]);
  const [wide, setWide] = useState(false);
  const [changesKey, setChangesKey] = useState(0);
  const pendingArtifacts = useRef(new Map());
  // The browser is on one of Claude's own pages (shown in the artifact panel instead).
  const browsingOwnPage = useRef(false);
  // Published artifacts' titles, for their side panel tabs (three report.html tabs look alike).
  const [artTitles, setArtTitles] = useState({});
  const [menu, setMenu] = useState(false);
  const moreRef = useRef(null);
  useDismiss(menu, () => setMenu(false), moreRef);
  const [info, setInfo] = useState(false);
  const [gallery, setGallery] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const [split, setSplit] = useState(null); // the side panel's second pane, when split
  const [inbox, setInbox] = useState([]);
  const [waitingOn, setWaitingOn] = useState(null);
  const [oauth, setOauth] = useState(session.oauth || []);
  const [insert, setInsert] = useState(null); // {text, key}: put a queued message back in the box
  const [side, setSide] = useState(null); // { q } while the side chat is open
  // Other panes (browser element picker, file path menus) put text in this chat's message box.
  useEffect(() => {
    const on = (e) => e.detail?.sessionId === session.id && e.detail.text && setInsert({ text: e.detail.text, inline: !!e.detail.inline, key: `ext-${Date.now()}` });
    window.addEventListener('cw-composer-insert', on);
    return () => window.removeEventListener('cw-composer-insert', on);
  }, [session.id]);
  const [find, setFind] = useState(0); // Find bar: 0 closed, else a counter (Ctrl+F again refocuses)
  const [addFolder, setAddFolder] = useState(false); // Add folder browser
  const [instr, setInstr] = useState(null); // Instructions and memory dialog: 'instructions' | 'memory'
  // View modes (Ctrl+O cycles, like Desktop): normal, thinking (thinking open, tools folded), verbose.
  const [viewMode, setViewMode] = useState(() => {
    const v = localStorage.getItem('cw.verbose');
    return v === '1' ? 'verbose' : v === 'thinking' ? 'thinking' : 'normal';
  });
  const verbose = viewMode === 'verbose';
  const [quote, setQuote] = useState([]); // passages quoted into the main message box, one card each
  const [tasks, setTasks] = useState([]); // background shells, Monitor watches and agents
  const [taskFocus, setTaskFocus] = useState(null);
  // Tool call id -> its background task, for the "Running in background" tag on tool cards.
  // Keyed on a string so progress updates don't re-render every tool card.
  const bgKey = tasks.map((t) => (t.toolUseId ? `${t.toolUseId}|${t.id}|${taskLive(t) ? 1 : 0}` : '')).join(',');
  const bgTasks = useMemo(() => {
    const m = {};
    for (const s of bgKey.split(',')) {
      const [tool, id, live] = s.split('|');
      if (tool) m[tool] = { id, live: live === '1' };
    }
    return m;
  }, [bgKey]);
  const wsRef = useRef(null);
  const listRef = useRef(null);
  const deltaOrder = useRef(0);
  const reconnectRef = useRef(null);

  const send = useCallback(
    (msg) => {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(msg));
        return true;
      }
      onError(new Error('Not connected to the server yet'));
      return false;
    },
    [onError]
  );

  useEffect(() => {
    let closed = false;
    let retry = 500;
    let timer;
    const connect = () => {
      const ws = new WebSocket(wsUrl(`/ws?id=${session.id}`));
      wsRef.current = ws;
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.t === 'chat') {
          setEvents(m.events);
          setOffset(m.truncated || 0);
          setMeta(m.meta);
          setState(m.state);
          setTurns(m.turns || 0);
          setInbox(m.inbox || []);
          setWaitingOn(m.waitingOn || null);
          setOauth(m.oauth || []);
          setTasks(m.tasks || []);
          setNextPrompt(m.nextPrompt || null);
          setDeltas({});
          // Artifacts published while this chat wasn't open (e.g. a thread working while you were on
          // the project page): open them now, as they would have opened live.
          // (The panel keeps 6 tabs; only what was opened counts as shown.)
          const unseen = (m.meta?.published || []).filter((x) => x.seen === false).slice(-6);
          if (unseen.length) {
            setTimeout(() => unseen.forEach((x) => ctxRef.current?.openArtifact(x.path, x.title)), 200);
            api(`/api/sessions/${session.id}/artifacts/seen`, { method: 'POST', body: { paths: unseen.map((x) => x.path) } }).catch(() => {});
          }
          setConn('open');
          setLoaded(true);
          retry = 500;
        } else if (m.t === 'ev') {
          const e = m.ev;
          setEvents((list) => [...list, e]);
          // Like Desktop: show the browser when Claude uses it, and new pages/images it writes.
          if (e.k === 'block' && e.block?.type === 'tool_use' && !e.parent) {
            const { name, input } = e.block;
            // Claude checking a page it wrote (file:// or a /raw/ URL) keeps it in the artifact panel,
            // rather than swapping the page it just opened there for the Browser.
            if (name === 'mcp__browser__navigate') {
              const page = localPageFromUrl(input?.url);
              browsingOwnPage.current = !!page;
              if (page) ctxRef.current?.openArtifact(page);
              else ctxRef.current?.openBrowser();
            } else if (/^mcp__browser__(click|type)$/.test(name)) {
              if (!browsingOwnPage.current) ctxRef.current?.openBrowser();
            }
            // Opened once the file is written: before that (e.g. while asking permission) the page doesn't exist yet.
            else if (name === 'Write' && /\.(html?|svg)$/i.test(input?.file_path || '')) pendingArtifacts.current.set(e.block.id, input.file_path);
            // publish_artifact: the path is in its result (content is saved to a file by the server).
            else if (isPublishTool(name)) pendingArtifacts.current.set(e.block.id, null);
            // pin_view: the project's Custom view, opened like any page once it is pinned.
            else if (isPinViewTool(name) && input?.path) pendingArtifacts.current.set(e.block.id, { path: input.path, title: input.title });
          }
          if (e.k === 'tool_result' && pendingArtifacts.current.has(e.toolUseId)) {
            const pending = pendingArtifacts.current.get(e.toolUseId);
            const file = pending?.path || pending || publishedPath(e.text);
            const title = pending?.title || publishedTitle(e.text);
            pendingArtifacts.current.delete(e.toolUseId);
            if (!e.isError && file) {
              setTimeout(() => ctxRef.current?.openArtifact(file, title), 200);
              // Shown here, so it doesn't open again next time (or on the project page).
              if (pending === null) api(`/api/sessions/${session.id}/artifacts/seen`, { method: 'POST', body: { path: file } }).catch(() => {});
            }
          }
          if (e.k === 'block' || e.k === 'result') {
            setDeltas((d) => {
              if (e.k === 'result') return {};
              const next = { ...d };
              for (const key of Object.keys(next)) if (next[key].msgId === e.msgId) delete next[key];
              return next;
            });
          }
          if (e.k === 'tool_result' || e.k === 'result') setChangesKey((k) => k + 1);
          if (e.k === 'elicit') notify(`${e.server} needs your input`, session.name);
          if (e.k === 'perm') notify('Claude needs your permission', `${e.tool} in ${session.name}`);
          if (e.k === 'result') notify(e.isError ? 'Claude stopped with an error' : 'Claude finished', session.name);
          if (e.k === 'result' || e.k === 'error') setStatus(null);
        } else if (m.t === 'delta') {
          const key = `${m.msgId}:${m.index}`;
          setDeltas((d) => ({
            ...d,
            [key]: { key, msgId: m.msgId, kind: m.kind, parent: m.parent, order: d[key]?.order ?? deltaOrder.current++, text: (d[key]?.text || '') + m.text },
          }));
        } else if (m.t === 'state') {
          setState(m.state);
          setTurns(m.turns || 0);
          setInbox(m.inbox || []);
          setWaitingOn(m.waitingOn || null);
          setOauth(m.oauth || []);
          setMeta({ ...m.meta, live: m.live });
        } else if (m.t === 'tasks') setTasks(m.tasks || []);
        else if (m.t === 'status') setStatus(m.status);
        else if (m.t === 'suggestion') setNextPrompt(m.text || null);
        else if (m.t === 'reload') ws.close(4000, 'reload');
        else if (m.t === 'error') onError(new Error(m.error));
      };
      ws.onclose = (ev) => {
        if (closed) return;
        if (ev.code === 4004) return setConn('gone');
        setConn(ev.code === 4000 ? 'open' : 'reconnecting');
        timer = setTimeout(connect, ev.code === 4000 ? 0 : retry);
        retry = Math.min(retry * 2, 8000);
      };
    };
    reconnectRef.current = connect;
    connect();
    const onVis = () => {
      if (document.visibilityState === 'visible' && wsRef.current?.readyState === WebSocket.CLOSED) {
        clearTimeout(timer);
        retry = 500;
        connect();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      closed = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
      wsRef.current?.close();
    };
  }, [session.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const items = useMemo(() => buildItems(events, deltas, offset), [events, deltas, offset]);
  // Fold runs of tool calls into one summary row ("Edited app.js, ran 2 commands"), like Desktop.
  // Calls that ask for something or show their own card stay on their own.
  const rows = useMemo(() => {
    const ALONE = new Set(['TodoWrite', 'Task', 'Agent', 'ExitPlanMode', 'AskUserQuestion', 'EnterPlanMode', 'mcp__ui__suggest_tasks', 'mcp__ui__report_review']);
    const groupable = (it) =>
      it.type === 'tool' &&
      !ALONE.has(it.name) &&
      !isPlanTool(it.name) &&
      !isPublishTool(it.name) &&
      !/^mcp__sessions__/.test(it.name) &&
      !it.children?.length &&
      !(it.perm && !it.perm.done) &&
      it.perm?.done !== 'deny';
    const out = [];
    let run = [];
    const flush = () => {
      if (run.length >= 2) out.push({ type: 'group', tools: run, key: run[0].id });
      else out.push(...run);
      run = [];
    };
    for (const it of items) {
      if (!verbose && groupable(it)) run.push(it);
      else if (it.type === 'thinking' && !verbose && run.length && !it.text?.trim()) continue;
      else {
        flush();
        out.push(it);
      }
    }
    flush();
    return out;
  }, [items, verbose]);
  const todos = useMemo(() => lastTodos(events), [events]);
  const pendingPerms = items.filter((i) => i.type === 'tool' && i.perm && !i.perm.done).length + items.filter((i) => (i.type === 'perm' || i.type === 'elicit') && !i.done).length;
  const busy = state === 'busy' || state === 'waiting';
  const liveTasks = useMemo(() => tasks.filter(taskLive), [tasks]);
  // The PR this chat works on (its branch's, else the newest it linked to), pinned above the composer.
  // Looked up when the chat opens and after each turn; meta.pr (the sidebar's copy) shows until then.
  const [prLive, setPrLive] = useState(undefined);
  const hasFolder = !!meta.cwd && !meta.noFolder && (meta.kind || 'chat') === 'chat';
  useEffect(() => setPrLive(undefined), [session.id]);
  useEffect(() => {
    if (busy || !hasFolder) return;
    let live = true;
    const timer = setTimeout(() => {
      api(`/api/sessions/${session.id}/pr`)
        .then((r) => {
          if (!live || !r.available || r.error) return;
          setPrLive(r.pr || (r.linked?.[0] ? { ...r.linked[0], linked: true } : null));
        })
        .catch(() => {});
    }, 1200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [session.id, busy, hasFolder]);
  const barPr = prLive !== undefined ? prLive : meta.pr;
  // Resume shows on an exit error only while it is the latest thing in the chat.
  const lastResumable = busy ? -1 : rows.findLastIndex((r) => ['error', 'user', 'text', 'tool', 'group'].includes(r.type));
  // Try again: only under the latest turn, when it ended in an error that wasn't a Stop.
  const lastResult = busy ? -1 : rows.findLastIndex((r) => r.type === 'result' || r.type === 'user');
  const retryable = (it) => it.isError && !/^interrupted$/i.test(it.text || '') && !['error_max_turns'].includes(it.subtype);
  const modelGone = (t) => /model[^.]{0,80}(not (found|available|supported|allowed|permitted)|unavailable|does not exist|isn't available|no longer)|not_found_error.*model|invalid model/i.test(t || '');
  // Rows added after the chat opened always show; only the history above them is held back.
  useEffect(() => {
    if (hidden == null && loaded && rows.length) setHidden(Math.max(0, rows.length - PAGE_ROWS));
  }, [hidden, loaded, rows.length]);
  const start = Math.min(hidden ?? Infinity, Math.max(0, rows.length - PAGE_ROWS));
  const visibleRows = start > 0 ? rows.slice(start) : rows;
  const showEarlier = () => {
    const el = listRef.current;
    if (!el || start <= 0 || growRef.current != null) return;
    growRef.current = el.scrollHeight - el.scrollTop;
    setHidden(Math.max(0, start - PAGE_ROWS));
  };
  // Commands with descriptions when the CLI gave them, plus any other names it listed.
  const commandList = useMemo(() => {
    const info = meta.commandInfo || [];
    const known = new Set(info.flatMap((c) => [c.name, ...(c.aliases || [])]));
    const list = [...info, ...(meta.commands || []).filter((n) => !known.has(n)).map((name) => ({ name }))].filter((c) => c.name !== 'btw');
    // Handled here: /btw opens the side chat, /why the "Ask about this chat" helper, /teams follows
    // this chat in Teams. Namespaced like a plugin command, so it never hides a /why of the user's own.
    const why = meta.diagnose || meta.assistant ? [] : [{ name: 'claude-ui:why', description: "Ask why something here didn't work as expected, in a read-only helper chat that sees claude-ui's code, logs and this chat", argumentHint: '<what went wrong>' }];
    const teams = meta.diagnose || meta.assistant ? [] : [{ ...TEAMS_COMMAND, name: ownCommand(meta, 'teams') ? 'claude-ui:teams' : 'teams' }];
    const reload = meta.diagnose || meta.assistant ? [] : [{ ...RELOAD_MCP_COMMAND, name: ownCommand(meta, 'reload-mcp') ? 'claude-ui:reload-mcp' : 'reload-mcp' }];
    return [{ name: 'btw', description: 'Ask a side question without adding it to the conversation (Ctrl/⌘ ;)', argumentHint: '<question>' }, ...why, ...teams, ...reload, ...list];
  }, [meta.commandInfo, meta.commands, meta.diagnose, meta.assistant]);
  const chatList = useMemo(() => sessions.filter((x) => x.kind === 'chat'), [sessions]);
  const mentionable = useMemo(() => sessions.filter((x) => x.kind === 'chat' && x.id !== session.id && !x.archived).sort((a, b) => b.lastActivity - a.lastActivity), [sessions, session.id]);
  const lastError = [...items].reverse().find((i) => i.type === 'error' || i.type === 'result');
  // A gateway that won't serve one model says "Failed to authenticate. … Model 'x' is not allowed": that is a model problem, not a sign-in one.
  const authProblem = lastError && (lastError.type === 'error' || lastError.isError) && !lastError.modelNote && AUTH_RE.test(lastError.text || '');
  const parent = meta.parentId && sessions.find((s) => s.id === meta.parentId);
  // A wide panel (or one split side by side) needs the room: the rail steps aside.
  const showRail = rail && !projectConversation && (!panel || (roomy && !wide));
  const children = sessions.filter((s) => s.parentId === session.id && s.kind === 'chat');
  // The chat's terminals (several, as tabs); termId picks the one on screen.
  const shells = sessions.filter((s) => s.parentId === session.id && s.kind === 'shell');
  const [termId, setTermId] = useState(null);
  const [termMin, setTermMin] = useState(false); // drawer folded to its header
  const drawerSession = shells.find((s) => s.id === termId) || shells[shells.length - 1];
  const newTerminal = async () => {
    const s = await onCreate({ cwd: meta.cwd, kind: 'shell', parentId: session.id, name: `${meta.name} terminal ${shells.length + 1}` }, { navigate: false });
    if (s?.id) setTermId(s.id);
    setTerminal(true);
  };
  const closeTerminal = (id) => api(`/api/sessions/${id}`, { method: 'DELETE' }).catch(onError);
  const termTabs = shells.length > 0 && (
    <div className="term-tabs" role="tablist">
      {shells.map((t, i) => (
        <span key={t.id} role="tab" aria-selected={t.id === drawerSession?.id} className={`term-tab${t.id === drawerSession?.id ? ' on' : ''}`} onClick={() => setTermId(t.id)}>
          {i + 1}
          <button title="Close this terminal" aria-label={`Close terminal ${i + 1}`} onClick={(e) => (e.stopPropagation(), closeTerminal(t.id))}>
            ✕
          </button>
        </span>
      ))}
      <IconButton size="sm" title="New terminal" aria-label="New terminal" onClick={newTerminal}>
        +
      </IconButton>
    </div>
  );

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (growRef.current != null) {
      // Earlier rows were just added above: keep what you were looking at in place.
      el.scrollTop = el.scrollHeight - growRef.current;
      growRef.current = null;
    } else if (stick) el.scrollTop = el.scrollHeight;
  }, [items, inbox, stick, start]);
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
    if (el.scrollTop < 400 && start > 0) showEarlier();
  };

  const answer = (a) => send({ t: 'perm', ...a });
  const setMode = (mode) => {
    send({ t: 'mode', mode });
    if (session.kind !== 'terminal' && !meta.cproject && mode !== 'bypassPermissions') rememberFolderMode(meta.project || meta.cwd, mode);
  };
  const submit = (text, images, refs) => {
    const btw = /^\/btw(?:\s+([\s\S]*))?$/.exec((text || '').trim());
    if (btw && !images?.length) {
      setSide({ q: btw[1] || '', key: Date.now() });
      return true;
    }
    // /claude-ui:why always; plain /why too unless the chat has a /why command of its own.
    const ownWhy = ownCommand(meta, 'why');
    const why = !meta.diagnose && !meta.assistant && (ownWhy ? /^\/claude-ui:why(?:\s+([\s\S]*))?$/ : /^\/(?:claude-ui:)?why(?:\s+([\s\S]*))?$/).exec((text || '').trim());
    if (why && !images?.length) {
      whyChat(why[1] || '');
      return true;
    }
    const every = !meta.diagnose && !meta.assistant ? teamsUpdateCommand(text, ownCommand(meta, 'teams')) : null;
    if (every !== null && !images?.length) {
      teamsUpdates(every);
      return true;
    }
    const teams = !meta.diagnose && !meta.assistant ? teamsCommand(text, ownCommand(meta, 'teams')) : null;
    if (teams !== null && !images?.length) {
      followInTeams(teams);
      return true;
    }
    const reload = !meta.diagnose && !meta.assistant ? reloadMcpCommand(text, ownCommand(meta, 'reload-mcp')) : null;
    if (reload !== null && !images?.length) {
      reloadMcp(session.id, reload).catch(onError);
      return true;
    }
    // A pasted localhost sign-in address goes to the waiting MCP sign-in, not to Claude.
    if (oauth.length && !images?.length && LOCAL_CALLBACK.test((text || '').trim())) {
      deliverCallback(text, session.id).catch(onError);
      return true;
    }
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    setStick(true);
    return send({ t: 'send', text, images, refs });
  };

  // /teams, /teams off and the ⋯ menu: the server says so in the chat (a notice row).
  const followInTeams = (on) =>
    followSession(session.id, on)
      .then((r) => setMeta((m) => ({ ...m, teamsFollow: r.following, teamsOff: !r.following, teamsUrl: r.url || m.teamsUrl })))
      .catch(onError);

  // /teams update every 15m, /teams update off and the ⋯ menu: periodic status updates in Teams.
  const teamsUpdates = (every) =>
    updatesSession(session.id, every)
      .then((r) => setMeta((m) => ({ ...m, teamsEvery: r.every || undefined })))
      .catch(onError);

  const signIn = (name) => startSignIn(session.id, name, onError);
  const refreshMcp = () => api(`/api/sessions/${session.id}/mcp/status`, { method: 'POST', body: { start: !(meta.mcpServers || []).length } }).catch(() => {});

  const openPanel = (tab) => {
    setPanel(tab);
    try {
      localStorage.setItem('cw.panel', 'open');
    } catch {}
  };
  const ctx = useMemo(
    () => ({
      openFile: (p) => {
        const rel = p.startsWith(meta.cwd + '/') ? p.slice(meta.cwd.length + 1) : p;
        setFiles((f) => (f.includes(rel) ? f : [...f, rel].slice(-6)));
        openPanel(rel);
      },
      openArtifact: (p, title) => {
        const abs = /^([a-zA-Z]:)?[\\/]/.test(p) ? p : `${meta.cwd}/${p}`;
        const key = 'art:' + abs;
        if (title) setArtTitles((t) => (t[key] === title ? t : { ...t, [key]: title }));
        setFiles((f) => (f.includes(key) ? f : [...f, key].slice(-6)));
        openPanel(key);
      },
      openBrowser: () => openPanel('browser'),
      sessionId: session.id,
      openTask: (id) => {
        setTaskFocus(id);
        openPanel('tasks');
      },
      bgTasks,
      openSession: (id) => onSelect(id),
      // Auto mode blocked a call and the user approves it: allow it in this chat and run it again.
      allowDenied: (toolUseId) => send({ t: 'allow_denied', toolUseId }),
      parentId: meta.parentId || null,
      verbose,
      showThinking: viewMode !== 'normal',
    }),
    [meta.cwd, meta.parentId, onSelect, verbose, viewMode, bgTasks, send, session.id]
  );
  useEffect(() => {
    const onKey = (e) => {
      if (!focusedRef.current) return;
      if ((e.ctrlKey || e.metaKey) && e.key === ';') {
        e.preventDefault();
        setSide((v) => (v ? null : { q: '', key: Date.now() }));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  // Opened from the Artifacts gallery or the search palette: #s=<id>&a=<path> or #s=<id>&f=<path>
  useEffect(() => {
    const check = () => {
      const m = /[&#]a=([^&]+)/.exec(location.hash);
      const f = /[&#]f=([^&]+)/.exec(location.hash); // a file, from the search palette
      if ((m || f) && meta.cwd) {
        if (m) ctxRef.current.openArtifact(decodeURIComponent(m[1]));
        else ctxRef.current.openFile(decodeURIComponent(f[1]));
        history.replaceState(null, '', `#s=${session.id}`);
      }
    };
    check();
    window.addEventListener('hashchange', check);
    return () => window.removeEventListener('hashchange', check);
  }, [meta.cwd, session.id]);

  const rename = async () => {
    setMenu(false);
    const name = await promptDialog('Rename chat', meta.name);
    if (name) api(`/api/sessions/${session.id}`, { method: 'PATCH', body: { name } }).catch(onError);
  };
  const archive = () => {
    setMenu(false);
    api(`/api/sessions/${session.id}`, { method: 'PATCH', body: { archived: !meta.archived } }).catch(onError);
  };
  const remove = async () => {
    setMenu(false);
    deleteChat(session)
      .then((done) => done && onDeleted())
      .catch(onError);
  };
  const whyChat = async (question) => {
    try {
      const s = await askWhy(session.id, question);
      if (s) onSelect(s.id, s);
    } catch (e) {
      onError(e);
    }
  };
  const fork = async (index) => {
    try {
      const { session: s } = await api(`/api/sessions/${session.id}/fork`, { method: 'POST', body: Number.isInteger(index) ? { index } : {} });
      onSelect(s.id, s);
    } catch (e) {
      onError(e);
    }
  };
  const pickView = (m) => {
    try {
      localStorage.setItem('cw.verbose', m === 'verbose' ? '1' : m === 'thinking' ? 'thinking' : '0');
    } catch {}
    setViewMode(m);
  };
  const toggleVerbose = () => pickView({ normal: 'thinking', thinking: 'verbose', verbose: 'normal' }[viewMode] || 'normal');
  const exportChat = () => {
    const out = [`# ${meta.name}`, '', `Folder: ${meta.cwd}`, ''];
    for (const it of items) {
      if (it.type === 'user') out.push('## You', '', it.text, '');
      else if (it.type === 'text') out.push('## Claude', '', it.text, '');
      else if (it.type === 'tool') out.push(`> Tool: ${it.name}${it.summary ? ` ${it.summary}` : ''}`, '');
      else if (it.type === 'shell') out.push('```', `$ ${it.cmd}`, it.text || '', '```', '');
    }
    const blob = new Blob([out.join('\n')], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(meta.name || 'chat').replace(/[^\w.-]+/g, '-').slice(0, 60)}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  // Desktop shortcuts inside a chat: Ctrl+O view mode, Ctrl+` terminal, Ctrl/⌘+Shift+D changes, Ctrl/⌘+Shift+B browser.
  const keysRef = useRef({});
  keysRef.current = { toggleVerbose, toggleTerminal: () => toggleTerminal(), panel };
  useEffect(() => {
    const onKey = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = keysRef.current;
      if (!focusedRef.current) return;
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'o') (e.preventDefault(), k.toggleVerbose());
      else if (e.ctrlKey && e.key === '`') (e.preventDefault(), k.toggleTerminal());
      else if (mod && e.shiftKey && e.key.toLowerCase() === 'd') (e.preventDefault(), k.panel && k.panel !== 'browser' ? setPanel(null) : openPanel('changes'));
      else if (mod && e.shiftKey && e.key.toLowerCase() === 'b') (e.preventDefault(), k.panel === 'browser' ? setPanel(null) : openPanel('browser'));
      // Find in this chat; a terminal keeps its own Ctrl+F.
      else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && !e.target?.closest?.('.xterm, .side-panel')) (e.preventDefault(), setFind((f) => f + 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleTerminal = async () => {
    if (!terminal && !drawerSession) {
      const s = await onCreate({ cwd: meta.cwd, kind: 'shell', parentId: session.id, name: `${meta.name} terminal` }, { navigate: false });
      if (!s) return;
    }
    setTermMin(false);
    setTerminal((t) => !t);
  };
  // The terminal as a side-panel pane: make the chat's shell session if it doesn't exist yet.
  const startTerminal = async () => {
    if (!drawerSession) await onCreate({ cwd: meta.cwd, kind: 'shell', parentId: session.id, name: `${meta.name} terminal` }, { navigate: false });
  };
  const openTui = async () => {
    setMenu(false);
    try {
      const { session: t } = await api(`/api/sessions/${session.id}/terminal`, { method: 'POST' });
      onSelect(t.id);
    } catch (e) {
      onError(e);
    }
  };
  const gateway = useGatewayMode();
  const oauthToken = useOAuthTokenMode();
  const relogin = () => onCreate({ cwd: meta.cwd, kind: 'claude', name: 'Log in to Claude', login: true });

  const project = meta.noFolder ? 'No folder' : (meta.project || meta.cwd)?.split(/[\\/]/).filter(Boolean).pop();
  const rate = meta.rateLimit?.unifiedWindows?.five_hour;

  return (
    <ChatCtx.Provider value={ctx}>
      <div className="chat-shell">
        <div className="chat-view">
          {side && <SideChat key={side.key} sessionId={session.id} initial={side.q} onClose={() => setSide(null)} />}
          {instr && <InstructionsDialog sessionId={session.id} initial={instr} busy={busy} onPrompt={(t) => submit(t, [])} onClose={() => setInstr(null)} onError={onError} />}
          <div className="topbar">
            <IconButton className="menu-btn" onClick={onMenu} aria-label="Menu">
              ☰
            </IconButton>
            <div className="title" onClick={rename} title="Rename">
              <span className="tname">{meta.name}</span>
              <span className="muted tcwd">{project}</span>
              {meta.worktree && <span className="pill mono hide-mobile">⎇ {meta.worktree.branch}</span>}
              {meta.envName && <span className="pill hide-mobile" title="Environment">{meta.envName}</span>}
              {meta.diagnose && (
                <span className="pill" title={`Looking into "${meta.diagnose.targetName}". It reads claude-ui's code, the server log and that chat's history, and changes nothing.`}>
                  Read-only
                </span>
              )}
              {meta.servedByAnthropic === false && meta.live && (
                <span className="pill hide-mobile" title="This chat runs through the company AI gateway, not your Claude subscription">
                  Gateway
                </span>
              )}
            </div>
            {parent && (
              <button className="parent-link hide-mobile" onClick={() => onSelect(parent.id)}>
                ↰ {parent.name.slice(0, 30)}
              </button>
            )}
            {conn === 'reconnecting' && <span className="pill warn">reconnecting…</span>}
            <div className="tools">
              <IconButton className={`${terminal ? 'on' : ''}`} title="Terminal" onClick={toggleTerminal}>
                ›_
              </IconButton>
              <IconButton className={`${panel === 'changes' ? 'on' : ''}`} title="Changes and files" onClick={() => (panel === 'changes' ? setPanel(null) : openPanel('changes'))}>
                ± <span className="lbl hide-mobile">Changes</span>
              </IconButton>
              <IconButton className={`${panel === 'browser' ? 'on' : ''}`} title="Browser" onClick={() => (panel === 'browser' ? setPanel(null) : openPanel('browser'))}>
                <BrowserIcon /> <span className="lbl hide-mobile">Browser</span>
              </IconButton>
              <IconButton
                className={`${showRail ? 'on' : ''}`}
                title="Session details"
                aria-pressed={showRail}
                onClick={() => {
                  if (showRail) return toggleRail(false);
                  toggleRail(true);
                  if (panel && !roomy) setPanel(null);
                  else if (panel && wide) setWide(false);
                }}
              >
                ▤ <span className="lbl hide-mobile">Details</span>
              </IconButton>
              <div className="menu-wrap" ref={moreRef}>
                <IconButton title="More" onClick={() => setMenu((m) => !m)}>
                  ⋯
                </IconButton>
                {menu && (
                  <Menu place="down">
                    <button onClick={() => (setMenu(false), openPanel('tasks'))}>
                      Background tasks{liveTasks.length > 0 && <span className="count menu-count">{liveTasks.length}</span>}
                    </button>
                    <button onClick={() => (setMenu(false), setGallery(true))}>Artifacts in this chat</button>
                    <button onClick={() => (setMenu(false), setInfo(true))}>Session info and usage</button>
                    <button onClick={openTui}>Open in Claude's terminal</button>
                    <button onClick={rename}>Rename</button>
                    <button onClick={() => (setMenu(false), fork())}>Fork chat</button>
                    {!meta.diagnose && !meta.assistant && <button onClick={() => (setMenu(false), whyChat())}>Ask why something went wrong…</button>}
                    {onMoveToProject && <button onClick={() => (setMenu(false), onMoveToProject())}>Move into a project…</button>}
                    {!meta.assistant && <button onClick={() => (setMenu(false), followInTeams(!meta.teamsFollow))}>{meta.teamsFollow ? 'Stop following in Teams' : 'Follow in Teams'}</button>}
                    {!meta.assistant && (
                      <button
                        onClick={async () => {
                          setMenu(false);
                          if (meta.teamsEvery) return teamsUpdates(0);
                          const n = await askUpdateEvery(promptDialog).catch((e) => (onError(e), null));
                          if (n) teamsUpdates(n);
                        }}
                      >
                        {meta.teamsEvery ? `Stop Teams updates (every ${meta.teamsEvery} min)` : 'Teams status updates…'}
                      </button>
                    )}
                    {meta.teamsFollow && meta.teamsUrl && (
                      <button onClick={() => (setMenu(false), window.open(meta.teamsUrl, '_blank', 'noopener'))}>Open its Teams thread ↗</button>
                    )}
                    <button onClick={() => (setMenu(false), exportChat())}>Export as Markdown</button>
                    <div className="menu-head">
                      Transcript view <kbd>Ctrl O</kbd>
                    </div>
                    {[
                      ['normal', 'Normal', 'Tool calls folded, replies in full'],
                      ['thinking', 'Thinking', "Also opens Claude's thinking"],
                      ['verbose', 'Verbose', 'Every tool call and step'],
                    ].map(([id, label, desc]) => (
                      <button key={id} role="menuitemradio" aria-checked={viewMode === id} className={viewMode === id ? 'on' : ''} title={desc} onClick={() => (setMenu(false), pickView(id))}>
                        {viewMode === id ? '✓ ' : ''}
                        {label}
                      </button>
                    ))}
                    <div className="sep" />
                    <button onClick={() => (setMenu(false), setFind((f) => f + 1))}>
                      Find in chat <kbd>Ctrl F</kbd>
                    </button>
                    {!meta.noFolder && <button onClick={() => (setMenu(false), setInstr('instructions'))}>Instructions and memory…</button>}
                    {meta.claudeSessionId && <button onClick={() => (setMenu(false), copyText(meta.claudeSessionId))}>Copy session ID</button>}
                    <button onClick={archive}>{meta.archived ? 'Unarchive' : 'Archive'}</button>
                    {meta.live && <button onClick={() => (setMenu(false), send({ t: 'stop' }))}>Stop Claude process</button>}
                    {!gateway && !oauthToken && <button onClick={() => (setMenu(false), relogin())}>Log in to Claude again</button>}
                    <div className="sep" />
                    <button className="danger" onClick={remove}>
                      Delete chat
                    </button>
                  </Menu>
                )}
              </div>
            </div>
          </div>

          {typeof projectBar === 'function' ? projectBar({ view: projectView, setView: setProjectView }) : projectBar}
          {projectView === 'conversation' && projectConversation}
          {addFolder && (
            <FolderBrowser
              start={meta.project || meta.cwd}
              taken={[meta.cwd, ...(meta.addDirs || [])]}
              onClose={() => setAddFolder(false)}
              onPick={(add) => {
                setAddFolder(false);
                api(`/api/sessions/${session.id}/folders`, { method: 'POST', body: { add } }).catch(onError);
              }}
            />
          )}
          <FileMenu sessionId={session.id} cwd={meta.cwd} onOpen={(p) => ctx.openFile(p)} onAttach={(text) => setInsert({ text, inline: true, key: `at-${Date.now()}` })} />
          {find > 0 && !(projectView === 'conversation' && projectConversation) && (
            <div className="find-anchor">
              <FindBar key={find} rows={rows} listRef={listRef} start={start} reveal={(row) => setHidden(Math.max(0, row - 2))} onClose={() => setFind(0)} />
            </div>
          )}
          <div className={`messages ${projectView === 'conversation' && projectConversation ? 'is-hidden' : ''}`} ref={listRef} onScroll={onScroll}>
            <div className="messages-inner">
              {!loaded && conn !== 'gone' && <LoadingTranscript />}
              {start > 0 && (
                <button className="show-earlier" onClick={showEarlier}>
                  Show earlier messages ({start})
                </button>
              )}
              {items.length === 0 && conn === 'open' && (
                <div className="welcome">
                  <span className="mark">&gt;_</span>
                  <h2>{meta.noFolder ? 'What can I help with?' : `What are we building in ${project}?`}</h2>
                  <div className="wsub">{meta.cwd}</div>
                </div>
              )}
              {visibleRows.map((it, i) => {
                const n = start + i;
                const el = (() => { switch (it.type) {
                  case 'group':
                    return <ToolGroup key={it.key} tools={it.tools} cwd={meta.cwd} />;
                  case 'user':
                    if (it.retry)
                      return (
                        <div key={`u${it.index}`} className="notice">
                          ↻ Tried again
                        </div>
                      );
                    return <UserMessage key={`u${it.index}`} item={it} canEdit={!busy && conn === 'open' && !it.from && !it.steered} onEdit={(index, text) => send({ t: 'edit', index, text })} onFork={busy ? null : fork} onOpen={(id) => sessions?.some((x) => x.id === id) && onSelect?.(id)} chats={chatList} />;
                  case 'text':
                    return (
                      <div key={it.key || n} className="msg assistant">
                        <Markdown text={it.text} streaming={it.streaming} />
                        {!it.streaming && (
                          <div className="msg-actions">
                            <IconButton title="Copy" onClick={() => copy(it.text)}>
                              ⧉ <span className="lbl">Copy</span>
                            </IconButton>
                          </div>
                        )}
                      </div>
                    );
                  case 'thinking':
                    return <Thinking key={it.key || n} text={it.text} streaming={it.streaming} />;
                  case 'tool':
                    if (it.name === 'mcp__ui__report_review' && !it.result?.isError)
                      return <ReviewCard key={it.id} item={it} busy={busy} onSend={(t) => submit(t, [])} onOpenChanges={() => openPanel('changes')} />;
                    if (it.name === 'mcp__ui__suggest_tasks' && !it.result?.isError)
                      return <SuggestedTasks key={it.id} item={it} meta={meta} busy={busy} onCreate={onCreate} onSend={(t) => submit(t, [])} onOpen={(id) => onSelect?.(id)} />;
                    return (
                      <ToolCard key={it.id} item={it} cwd={meta.cwd}>
                        {it.perm && !(it.perm.done === 'allow' && it.perm.tool !== 'AskUserQuestion' && !verbose) && <Permission perm={it.perm} cwd={meta.cwd} onAnswer={answer} onMode={setMode} showBody={false} />}
                      </ToolCard>
                    );
                  case 'elicit':
                    return <Elicitation key={'el' + it.req.reqId} req={it.req} done={it.done} onAnswer={(a) => send({ t: 'elicit', ...a })} />;
                  case 'perm':
                    return <Permission key={it.reqId} perm={it} cwd={meta.cwd} onAnswer={answer} onMode={setMode} />;
                  case 'result':
                    return (
                      <div key={n} className={`turn-end ${it.isError ? 'err' : ''}`}>
                        {it.isError ? it.text || `Stopped (${it.subtype})` : null}
                        {it.isError && it.modelNote && <div className="model-refused">{it.modelNote}</div>}
                        {!it.isError && <span className="muted">{[fmtDuration(it.durationMs), it.cost ? `$${it.cost.toFixed(3)}` : ''].filter(Boolean).join(' · ')}</span>}
                        {n === lastResult && retryable(it) && (
                          <span className="retry-row">
                            <Button size="sm" disabled={conn !== 'open'} onClick={() => send({ t: 'retry' })}>
                              ↻ Try again
                            </Button>
                            {modelGone(it.text) && it.modelSource !== 'default' && it.modelSource !== 'side' && (
                              <Button size="sm" disabled={conn !== 'open'} onClick={() => send({ t: 'retry', model: '' })} title="Switch this chat to the default model and try again">
                                Switch to the default model
                              </Button>
                            )}
                          </span>
                        )}
                      </div>
                    );
                  case 'error':
                    return (
                      <div key={n} className="sys-error-wrap">
                        <pre className="sys-error">{it.text}</pre>
                        {it.resumable && n === lastResumable && (
                          <Button variant="primary" size="sm" disabled={conn !== 'open'} onClick={() => send({ t: 'resume' })}>
                            ↻ Resume
                          </Button>
                        )}
                      </div>
                    );
                  case 'shell':
                    return (
                      <div key={n} className="shell-run">
                        <div className="shell-cmd">
                          <span className="muted">$</span> {it.cmd}
                          {it.code ? <span className="shell-code">exit {it.code}</span> : null}
                        </div>
                        {it.text && <pre>{it.text}</pre>}
                        <div className="muted shell-note">Claude sees this with your next message.</div>
                      </div>
                    );
                  case 'notice':
                    return (
                      <div key={n} className="notice">
                        {it.text}
                      </div>
                    );
                  default:
                    return null;
                } })();
                // A box-less wrapper so Find can locate and scroll to row n.
                return el ? (
                  <div key={el.key ?? n} data-row={n} className="tr-row">
                    {el}
                  </div>
                ) : null;
              })}
              {authProblem && !busy && (
                <div className="perm">
                  <div className="perm-title">
                    {gateway ? (
                      <>
                        <b>The AI gateway refused the request.</b> Your key may have expired or reached its monthly limit, or this server can't reach the gateway (VPN). Paste a new key in Settings, Account, then send your message again.
                      </>
                    ) : oauthToken ? (
                      <>
                        <b>Claude refused the OAuth token.</b> It may have been revoked or mistyped. Run <code>claude setup-token</code> again and paste the new token in Settings, Account, then send your message again.
                      </>
                    ) : (
                      <>
                        <b>Claude is logged out on the server.</b> Open a terminal session, type <code>/login</code>, finish the sign-in, then come back and send your message again.
                      </>
                    )}
                  </div>
                  <div className="perm-actions">
                    {gateway || oauthToken ? (
                      <Button variant="primary" onClick={() => window.dispatchEvent(new CustomEvent('cw-open-settings', { detail: 'account' }))}>
                        Open Settings
                      </Button>
                    ) : (
                      <Button variant="primary" onClick={relogin}>
                        Log in again
                      </Button>
                    )}
                  </div>
                </div>
              )}
              {children.length > 0 && (
                <div className="notice">
                  Child sessions:
                  {children.map((c) => (
                    <button key={c.id} className="link-btn" onClick={() => onSelect(c.id)}>
                      {c.name.slice(0, 30)}
                      {c.state !== 'idle' ? ` (${c.state})` : ''}
                    </button>
                  ))}
                </div>
              )}
              {busy && (
                <div className="working">
                  <span className="spark">✳</span>
                  {items.some((i) => i.type === 'elicit' && !i.done) ? 'Waiting for your input' : pendingPerms ? 'Waiting for your approval' : status === 'compacting' ? 'Compacting…' : 'Working…'}
                </div>
              )}
              {inbox.map((q) => (
                <QueuedMessage
                  key={q.id}
                  item={q}
                  busy={busy}
                  onNow={() => send({ t: 'queue_now', id: q.id })}
                  onRemove={() => send({ t: 'queue_remove', id: q.id })}
                  onEdit={() => {
                    if (!send({ t: 'queue_remove', id: q.id })) return;
                    setInsert({ text: q.text, images: Array.isArray(q.images) ? q.images : [], key: q.id });
                  }}
                  onOpen={(id) => sessions?.some((x) => x.id === id) && onSelect?.(id)}
                  chats={chatList}
                />
              ))}
            </div>
          </div>

          {!stick && (
            <button className="jump" onClick={() => setStick(true)}>
              ↓ Latest
            </button>
          )}

          {todos && todos.items.length > 0 && todos.items.some((t) => t.status !== 'completed') && (
            <div className="todo-dock">
              <button className="todo-head" onClick={() => setShowTodos((s) => !s)}>
                <span className="todo-title">{todos.title || 'Tasks'}</span>
                <span className="todo-count">
                  {todos.items.filter((t) => t.status === 'completed').length}/{todos.items.length}
                </span>
                <span className="todo-bar">
                  <span style={{ width: `${(100 * todos.items.filter((t) => t.status === 'completed').length) / todos.items.length}%` }} />
                </span>
                <span className="chev">{showTodos ? '▾' : '▸'}</span>
              </button>
              {showTodos && <Todos todos={todos.items} />}
            </div>
          )}

          {waitingOn && (
            <div className="inbox-bar waiting">
              <span className="dot-pulse" /> Waiting for a reply from{' '}
              <button className="linklike" onClick={() => onSelect?.(waitingOn.id)}>
                {waitingOn.name}
              </button>
              <span>. Claude carries on as soon as it answers.</span>
            </div>
          )}
          <QuoteReply
            listRef={listRef}
            disabled={conn !== 'open'}
            onSend={(text) => submit(text, [])}
            onQuote={(q) => {
              setQuote((qs) => [...qs, q]);
              // Focus inside the tap itself so phones open the keyboard.
              listRef.current?.closest('.chat-view')?.querySelector('.composer textarea')?.focus();
            }}
          />
          {liveTasks.length > 0 && panel !== 'tasks' && (
            <BackgroundPill
              tasks={liveTasks}
              onOpen={(id) => {
                setTaskFocus(id);
                openPanel('tasks');
              }}
            />
          )}
          <McpSignInBar sessionId={session.id} flows={oauth} onError={onError} />
          {barPr?.url && (
            <div className="chat-prbar">
              {/* A linked PR may be in another of the chat's folders' repos: name it. */}
              <PrBar pr={barPr} sessionId={session.id} fallbackBranch={meta.worktree?.branch} repo={barPr.linked ? String(barPr.url).split("/pull/")[0].split("/").pop() : undefined} />
            </div>
          )}
          <Composer
            focused={focused}
            sessionId={session.id}
            initialDraft={meta.draft}
            quote={quote}
            onClearQuote={() => setQuote([])}
            onRemoveQuote={(i) => setQuote((qs) => qs.filter((_, j) => j !== i))}
            disabled={conn !== 'open'}
            busy={busy}
            onSend={submit}
            onStop={() => send({ t: 'interrupt' })}
            mode={meta.permissionMode || 'default'}
            onMode={setMode}
            onAddFolder={session.kind === 'chat' && !meta.cproject ? () => setAddFolder(true) : undefined}
            model={meta.model || ''}
            activeModel={meta.activeModel}
            onModel={(model) => send({ t: 'model', model })}
            effort={meta.effort || ''}
            onEffort={(effort) => send({ t: 'effort', effort })}
            commands={commandList}
            footer=""
            usage={meta.rateLimit?.unifiedWindows}
            mcpServers={meta.mcpServers}
            onMcpSignIn={signIn}
            onMcpRefresh={refreshMcp}
            onSettings={onSettings}
            onBrowser={() => openPanel('browser')}
            chats={mentionable}
            context={{ used: meta.contextTokens, window: meta.contextWindow, compactWindow: meta.compactWindow, model: meta.model }}
            onCompact={() => submit('/compact', [])}
            insert={insert}
            nextPrompt={busy ? null : nextPrompt}
            onError={onError}
          />

          {terminal && drawerSession && !(panel && (panel === 'terminal' || split === 'terminal')) && (
            <div className={`term-drawer${termMin ? ' min' : ''}`}>
              <div className="term-drawer-head">
                ›_ Terminal · {meta.cwd}
                {termTabs}
                <span className="spacer" />
                <IconButton title={termMin ? 'Restore' : 'Minimize'} aria-label={termMin ? 'Restore terminal' : 'Minimize terminal'} onClick={() => setTermMin((v) => !v)}>
                  {termMin ? '▴' : '▾'}
                </IconButton>
                <IconButton title="Close" onClick={() => setTerminal(false)}>
                  ✕
                </IconButton>
              </div>
              <TerminalView key={drawerSession.id} session={drawerSession} onMenu={() => {}} onError={onError} onDeleted={() => shells.length <= 1 && setTerminal(false)} />
            </div>
          )}
        </div>
        {showRail && (
          <SessionRail
            sessionId={session.id}
            onRemoveFolder={session.kind === 'chat' && !meta.cproject ? (remove) => api(`/api/sessions/${session.id}/folders`, { method: 'POST', body: { remove } }).catch(onError) : undefined}
            meta={meta}
            state={state}
            conn={conn}
            refreshKey={changesKey}
            busy={busy}
            liveTasks={liveTasks}
            parent={parent}
            onSelect={onSelect}
            onOpenArtifact={(p, t) => ctx.openArtifact(p, t)}
            onOpenChanges={() => openPanel('changes')}
            onOpenTasks={() => openPanel('tasks')}
            onAllOutputs={() => setGallery(true)}
            onCompact={() => submit('/compact', [])}
            onPrompt={(t) => submit(t, [])}
            onSignIn={signIn}
            onInfo={() => setInfo(true)}
            onInstructions={(k) => setInstr(k)}
            onClose={() => toggleRail(false)}
            onError={onError}
          />
        )}
        {panel && (
          <SidePanel
            sessionId={session.id}
            tab={panel}
            files={files}
            titles={artTitles}
            onTab={setPanel}
            onCloseFile={(f) => {
              setFiles((list) => list.filter((x) => x !== f));
              if (panel === f) setPanel('changes');
              if (split === f) setSplit(null);
            }}
            onClose={() => {
              setPanel(null);
              try {
                localStorage.setItem('cw.panel', 'closed');
              } catch {}
            }}
            refreshKey={changesKey}
            onOpenFile={ctx.openFile}
            onPrompt={(t) => submit(t, [])}
            busy={busy}
            onError={onError}
            wide={wide}
            onWide={() => setWide((w) => !w)}
            tasks={tasks}
            taskFocus={taskFocus}
            split={split}
            onSplit={setSplit}
            terminal={
              drawerSession && (panel === 'terminal' || split === 'terminal') ? (
                <div className="term-pane">
                  {shells.length > 0 && <div className="term-pane-head">{termTabs}</div>}
                  <TerminalView key={drawerSession.id} session={drawerSession} onMenu={() => {}} onError={onError} onDeleted={() => shells.length <= 1 && (setSplit((x) => (x === 'terminal' ? null : x)), panel === 'terminal' && setPanel('changes'))} />
                </div>
              ) : null
            }
            onStartTerminal={meta.noFolder ? undefined : startTerminal}
          />
        )}
        {info && <InfoDialog meta={meta} onClose={() => setInfo(false)} onSignIn={signIn} />}
        {gallery && (
          <ArtifactsGallery
            sessionId={session.id}
            sessionName={meta.name}
            onClose={() => setGallery(false)}
            onError={onError}
            onOpen={(a) => {
              setGallery(false);
              if (a.sessionId === session.id) ctx.openArtifact(a.path, a.title);
              else location.hash = `s=${a.sessionId}&a=${encodeURIComponent(a.path)}`;
            }}
            onOpenChat={(a) => {
              setGallery(false);
              onSelect(a.sessionId);
            }}
          />
        )}
      </div>
    </ChatCtx.Provider>
  );
}
