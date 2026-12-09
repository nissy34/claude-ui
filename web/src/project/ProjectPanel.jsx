// The project page's right-hand panel: Threads (grouped by status, open one in place) and Context
// (instructions, memory, files). The project chat stays on the left.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, timeAgo } from '../api.js';
import { Button, IconButton, Input, Menu, MenuItem, MenuSeparator, Modal, ModalBody, ModalHead, Spinner, Textarea, useDismiss } from '../ui/index.jsx';
import { confirmDialog, promptDialog } from '../ui/dialogs.jsx';
import { DecisionCard, Edited, Md, MemoryUpdate, PublishedCard, publishedDoc } from './ProjectCards.jsx';
import { ProjectMemory } from './ProjectFiles.jsx';
import { projectAction } from './useProject.js';
import { AttachImageButton, ImageThumbs, PostAttachments, TextWithImages, usePastedImages } from './pastedImages.jsx';
import { EditableUserMessage } from './UserMessageEdit.jsx';
import { ProjectUsageRing } from './ProjectUsage.jsx';
import PrBar, { repoLabels } from '../chat/PrBar.jsx';
import ModelMenu from '../chat/ModelMenu.jsx';
import { BrowserIcon } from '../chat/BrowserView.jsx';
import { askWhy } from '../chat/askWhy.js';
import QuoteReply, { QuoteCards } from '../chat/QuoteReply.jsx';
import { withQuote, quotesHaveNote } from '../chat/quote.js';
import { parseSlash, useSlashMenu } from '../chat/SlashMenu.jsx';
import { TEAMS_COMMAND, teamsCommand, teamsUpdateCommand, followSession, updatesSession, askUpdateEvery } from '../chat/teams.js';
import { RELOAD_MCP_COMMAND, reloadMcpCommand, reloadMcp } from '../chat/reloadMcp.js';
import Permission from '../chat/Permission.jsx';

// Passages in a thread that select-to-reply can quote: Claude's posts and the user's own bubbles.
const THREAD_QUOTABLE = '.pjp-thread .md, .pjp-thread .pjp-bubble';

const short = (ts) => {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};
// One-line preview of Markdown. Only markup is dropped: inline code keeps its text as written
// (a `return a*b` stays a*b), and lone * or _ inside words survive.
const plain = (md) => {
  const code = [];
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]+)`/g, (_, c) => `\u0000${code.push(c) - 1}\u0000`)
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+)/gm, '')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2')
    .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
    .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\u0000(\d+)\u0000/g, (_, i) => code[i])
    .replace(/\s+/g, ' ')
    .trim();
};
const kb = (n) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);

// ---------------------------------------------------------------- icons
export function StatusIcon({ status }) {
  const c = { width: 18, height: 18, viewBox: '0 0 18 18', className: `pjp-icon st-${status}`, 'aria-hidden': true };
  if (status === 'waiting')
    return (
      <svg {...c}>
        <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="1.8" />
        <path d="M7.3 6v6M10.7 6v6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  if (status === 'working' || status === 'landing')
    return (
      <svg {...c} className={`${c.className} spin`}>
        <path d="M9 2a7 7 0 1 1-7 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  if (status === 'resolved')
    return (
      <svg {...c}>
        <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M5.8 9.2l2.2 2.2 4.2-4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  if (status === 'snoozed')
    return (
      <svg {...c}>
        <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M9 5.5V9l2.4 1.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    );
  // idle, queued, review: a dashed ring (queued gets a dot)
  return (
    <svg {...c}>
      <circle cx="9" cy="9" r="7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.2 2.6" />
      {status === 'queued' && <circle cx="9" cy="9" r="1.8" fill="currentColor" />}
    </svg>
  );
}

export const PrIcon = ({ merged }) => (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    {merged ? (
      <path d="M5 3.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm0 0v9M3.5 12.5a1.5 1.5 0 1 0 0 .01M12.5 11a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm0 0c0-4-4-5.5-9-5.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    ) : (
      <path d="M4 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm0 0v6m0 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm8 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm0 0V6.5c0-1.4-1-2.5-2.5-2.5H8m0 0 1.6-1.6M8 4l1.6 1.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    )}
  </svg>
);

/** A thread's PRs: the list, or its single PR (older data). */
export const threadPrs = (t) => (t?.prs?.length ? t.prs : t?.pr?.url ? [t.pr] : []);

export function PrChip({ pr, repo }) {
  if (!pr?.url) return null;
  const st = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : pr.state === 'DRAFT' ? 'draft' : 'open';
  return (
    <a className={`pjp-pr ${st}`} href={pr.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title={`${pr.title || ''} · ${st}${pr.summary?.fail ? ` · ${pr.summary.fail} failing` : ''}`}>
      <PrIcon merged={st === 'merged'} />
      {repo ? `${repo}#` : '#'}
      {pr.number}
      {pr.summary?.fail ? <span className="pjp-fail">{pr.summary.fail}✕</span> : null}
    </a>
  );
}

/** Something in the thread waits on you, even while it works (older servers: only the Waiting status). */
export const needsYou = (t) => t.status === 'waiting' || !!t.needsYou;

/** One line on what a thread needs from you, or what it last said. */
export function threadLine(t, decisions) {
  if (t.status === 'waiting' || t.needsYou) {
    const d = decisions.find((x) => x.thread === t.id && !x.answer);
    if (d) return `Decision: ${d.question}`;
    if (t.pendingPermissions) return 'Needs your permission to continue';
    if (t.error) return t.error;
  }
  if (t.status === 'queued') return 'Queued: waiting for a free slot';
  if (t.status === 'snoozed' && t.reminder?.at) return `Reminder ${new Date(t.reminder.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}${t.reminder.note ? `: ${plain(t.reminder.note)}` : ''}`;
  if (t.backgroundOnly) return `Working in the background: ${t.background} task${t.background === 1 ? '' : 's'} running`;
  if (t.stuck) return 'No activity for a while: open it to check, or nudge it';
  return t.lastPost ? plain(t.lastPost.text) : plain(t.checklist?.steps?.find((s) => s.status === 'in_progress')?.step || '');
}

// ---------------------------------------------------------------- the panel
export default function ProjectPanel({ project, tab, setTab, threadId, openThread, onSelect, onError, onNewThread, reload, onFullUsage, side, docs }) {
  const waiting = project.threads.filter(needsYou).length;
  if (threadId && project.threads.some((t) => t.id === threadId))
    return <ThreadPane project={project} threadId={threadId} backLabel={tab === 'context' ? 'Context' : tab === 'view' ? 'Custom view' : 'Threads'} onBack={() => openThread(null)} onSelect={onSelect} openThread={openThread} onError={onError} onFullUsage={onFullUsage} reload={reload} side={side} docs={docs} />;
  return (
    <div className="pjp">
      <div className="pjp-head">
        <div className="pjp-tabs" role="tablist">
          <button role="tab" className={tab === 'threads' ? 'on' : ''} onClick={() => setTab('threads')}>
            Threads {waiting > 0 && <span className="pjp-badge">{waiting}</span>}
          </button>
          <button role="tab" className={tab === 'context' ? 'on' : ''} onClick={() => setTab('context')}>
            Context
          </button>
          {project.view && (
            <button role="tab" className={tab === 'view' ? 'on' : ''} onClick={() => setTab('view')}>
              Custom view
            </button>
          )}
          {!project.view && (
            <button className="pjp-tab-add" title="Add a Custom view: a page Claude keeps up to date, like a dashboard or a checklist" onClick={() => api(`/api/cprojects/${project.id}/view`, { method: 'POST', body: {} }).then(() => (reload(), setTab('view'))).catch(onError)}>
              ＋
            </button>
          )}
        </div>
        <span className="spacer" />
        {tab === 'threads' && (
          <IconButton size="sm" title="Start a thread yourself" onClick={onNewThread}>
            ＋
          </IconButton>
        )}
      </div>
      {tab === 'view' && project.view ? <ViewTab project={project} onError={onError} reload={reload} onRemoved={() => setTab('threads')} /> : tab === 'context' ? <ContextTab project={project} onError={onError} reload={reload} docs={docs} /> : <ThreadsList project={project} openThread={openThread} />}
    </div>
  );
}

// ---------------------------------------------------------------- custom view
function ViewTab({ project, onError, reload, onRemoved }) {
  const v = project.view;
  const [picking, setPicking] = useState(false);
  const [menu, setMenu] = useState(false);
  const ask = () => window.dispatchEvent(new CustomEvent('cw-pj-draft', { detail: { project: project.id, text: 'Make a custom view for this project: ' } }));
  const post = (body) => api(`/api/cprojects/${project.id}/view`, { method: 'POST', body }).then(reload).catch(onError);
  return (
    <div className="pjp-body pjp-view">
      {v.empty ? (
        <div className="pjp-view-empty">
          <div className="pjp-view-ico">◰</div>
          <b>Nothing here yet</b>
          <p className="muted small">Pin a page to see it here, or ask Claude to make one, like a dashboard, a checklist or a weekly digest.</p>
          <div className="pjp-view-actions">
            <Button size="sm" onClick={() => setPicking(true)}>
              Pin a page
            </Button>
            <Button size="sm" onClick={ask}>
              Ask Claude
            </Button>
          </div>
          <button className="linklike small muted" onClick={() => post({ remove: true }).then(onRemoved)}>
            Remove this tab
          </button>
        </div>
      ) : (
        <>
          <div className="pjp-view-bar">
            <span className="pjp-view-title" title={v.path}>
              {v.title}
            </span>
            <span className="spacer" />
            {v.url && (
              <a className="small" href={v.url} target="_blank" rel="noreferrer">
                Open ↗
              </a>
            )}
            <div className="menu-wrap">
              <IconButton size="sm" title="More" onClick={() => setMenu((m) => !m)}>
                ⋯
              </IconButton>
              {menu && (
                <Menu place="down" align="end">
                  <button onClick={() => (setMenu(false), setPicking(true))}>Pin another page…</button>
                  <button onClick={() => (setMenu(false), ask())}>Ask Claude to change it</button>
                  <button onClick={() => (setMenu(false), post({ remove: true }).then(onRemoved))}>Remove the Custom view</button>
                </Menu>
              )}
            </div>
          </div>
          {v.missing ? <div className="pjp-ctx-row muted">The pinned file is gone: {v.path}</div> : <iframe key={v.mtime} className="pjp-view-frame" src={v.url} title={v.title} sandbox="allow-scripts allow-popups allow-forms allow-modals allow-downloads" />}
        </>
      )}
      {picking && <PinPicker project={project} onClose={() => setPicking(false)} onPick={(a) => (setPicking(false), post({ session: a.sessionId, path: a.path, title: a.title || a.name }))} onError={onError} />}
    </div>
  );
}

function PinPicker({ project, onClose, onPick, onError }) {
  const [arts, setArts] = useState(null);
  const [q, setQ] = useState('');
  useEffect(() => {
    api(`/api/artifacts?cproject=${encodeURIComponent(project.id)}`)
      .then((r) => setArts(r.artifacts.filter((a) => /^(html?|svg|md)$/.test(a.ext))))
      .catch(onError);
  }, [project.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = (arts || []).filter((a) => !q || `${a.title || ''} ${a.name}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <Modal onClose={onClose}>
      <ModalHead onClose={onClose}>Pin a page</ModalHead>
      <ModalBody>
        <Input autoFocus placeholder="Search pages" value={q} onChange={(e) => setQ(e.target.value)} />
        {!arts && <Spinner />}
        {arts?.length === 0 && <p className="muted small">This project has no pages yet. Ask Claude to make one.</p>}
        <div className="pjp-pick-list">
          {shown.map((a) => (
            <button key={a.sessionId + a.path} className="pjp-pick" onClick={() => onPick(a)}>
              <b>{a.title || a.name}</b>
              <span className="muted small">{project.threads.find((t) => t.id === a.sessionId)?.title || a.sessionName || ''}</span>
            </button>
          ))}
        </div>
      </ModalBody>
    </Modal>
  );
}

const GROUPS = [
  ['waiting', 'Waiting on you', ['waiting']],
  ['working', 'Working', ['working', 'queued', 'landing']],
  ['idle', 'Idle', ['review', 'idle']],
  ['snoozed', 'Reminder set', ['snoozed']],
];

function ThreadsList({ project, openThread }) {
  // Resolved starts folded, unless nothing else is open.
  const [closed, setClosed] = useState(() => ({ resolved: project.threads.some((t) => t.status !== 'resolved') }));
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const list = project.threads.filter((t) => !needle || t.title.toLowerCase().includes(needle));
  const groups = [...GROUPS.map(([k, label, sts]) => [k, label, list.filter((t) => sts.includes(t.status))]), ['resolved', 'Resolved', list.filter((t) => t.status === 'resolved')]];
  return (
    <div className="pjp-body">
      {project.threads.length > 6 && <input className="pjp-search" placeholder="Find a thread" value={q} onChange={(e) => setQ(e.target.value)} />}
      {project.threads.length === 0 && <div className="pjp-empty">No threads yet. Ask in the project chat and the coordinator starts them, or press ＋.</div>}
      {groups.map(([k, label, items]) =>
        items.length ? (
          <section key={k} className="pjp-group">
            <button className="pjp-group-head" onClick={() => setClosed((c) => ({ ...c, [k]: !c[k] }))}>
              {label} · {items.length} <span className="chev">{closed[k] ? '›' : '⌄'}</span>
            </button>
            {!closed[k] &&
              items
                .sort((a, b) => b.lastActivity - a.lastActivity)
                .map((t) => <ThreadRow key={t.id} t={t} project={project} onOpen={() => openThread(t.id)} />)}
          </section>
        ) : null
      )}
    </div>
  );
}

function ThreadRow({ t, project, onOpen }) {
  const line = threadLine(t, project.decisions);
  // Working, but something waits on you too (usually an open decision card): show both.
  const alsoNeedsYou = t.needsYou && t.status !== 'waiting';
  const extras = t.pr?.url || t.sideOf;
  return (
    <div className={`pjp-row st-${t.status}`} role="button" tabIndex={0} onClick={onOpen} onKeyDown={(e) => e.key === 'Enter' && onOpen()}>
      <StatusIcon status={t.stuck ? 'waiting' : t.status} />
      <div className="pjp-row-main">
        <div className="pjp-row-top">
          <span className="pjp-row-title">{t.title}</span>
          {alsoNeedsYou && (
            <span className="pjp-needs" title="Still working; a decision or prompt waits on you">
              Needs you
            </span>
          )}
          <span className="pjp-row-time">{short(t.lastActivity)}</span>
        </div>
        {line && <div className="pjp-row-line">{line}</div>}
        {extras && (
          <div className="pjp-row-extras">
            {t.sideOf && <span className="pjp-chip">side question</span>}
            {threadPrs(t).map((pr, _, all) => (
              <PrChip key={pr.url} pr={pr} repo={repoLabels(all).get(pr.url)} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- one thread, in the panel
/** The folder name a thread's library files go in (server cprojects.js slug()). */
export const librarySlug = (s) =>
  String(s || 'thread').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'thread';

/**
 * What a thread made, oldest first, as reader items: pages it published (its feed's cards) and the
 * files it left in its library folder. Each carries the whole list, so the reader can step through it.
 */
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/**
 * Under your message in a thread's Conversation: whether it reached the thread yet. A message sent
 * while the thread works waits for its current step (a command can take minutes), then is handed over
 * mid-turn; what the thread writes stays in its work log until the turn ends, unless it posts.
 */
export function seenText(seen) {
  if (!seen) return null;
  if (seen.seenAt) return `Seen ${clock(seen.seenAt)}${seen.midTurn && !seen.replied && seen.working ? ', still working' : ''}`;
  if (seen.queued) return seen.working ? 'Sent. It reads it after its current step' : 'Sent';
  return null;
}

function SeenLine({ seen }) {
  const text = seenText(seen);
  return text ? <div className="pjp-seen">{text}</div> : null;
}

export function threadArtifacts(feed, files) {
  const list = [
    ...(feed || []).filter((e) => e.type === 'artifact.published').map((e) => ({ ...publishedDoc(e.body), at: Date.parse(e.ts) || 0 })),
    ...(files || []).map((f) => ({ key: 'lib:' + f.path, title: f.path.split('/').pop(), path: f.path, url: f.url, at: f.modified || 0 })),
  ].sort((a, b) => a.at - b.at);
  return list.map((x) => ({ ...x, group: list }));
}

/** A chip above the thread's composer for the newest thing it made; the others are one click away. */
function ThreadArtifacts({ list, docs }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  useDismiss(open, () => setOpen(false), root);
  if (!list.length || !docs) return null;
  const newest = list[list.length - 1];
  const shownKey = docs.isOpen ? docs.tab : null;
  const show = (x) => (setOpen(false), docs.open(x));
  return (
    <div className="pjp-arts" ref={root}>
      <button className={`pjp-art-chip ${shownKey === newest.key ? 'on' : ''}`} onClick={() => show(newest)} title={newest.path}>
        <span className="pjp-art-ico" aria-hidden="true">
          ▤
        </span>
        <span className="pjp-art-name">{newest.title}</span>
      </button>
      {list.length > 1 && (
        <div className="menu-wrap">
          <button className="pjp-art-more" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} title="Everything this thread made">
            {list.length} artifacts ⌄
          </button>
          {open && (
            <Menu place="up" align="right" className="pjp-art-menu">
              {[...list].reverse().map((x) => (
                <MenuItem key={x.key} on={shownKey === x.key} onClick={() => show(x)} hint={x.key.startsWith('art:') ? 'Published page' : 'File'}>
                  <span className="pjp-art-name">{x.title}</span>
                </MenuItem>
              ))}
            </Menu>
          )}
        </div>
      )}
    </div>
  );
}

function ThreadPane({ project, threadId, backLabel = 'Threads', onBack, onSelect, openThread, onError, onFullUsage, reload, side, docs }) {
  const t = project.threads.find((x) => x.id === threadId);
  const [feedRaw, setFeed] = useState(null);
  // The feed of the thread shown (null while it loads, also right after switching threads).
  const feed = feedRaw?.tid === threadId ? feedRaw.list : null;
  const files = feedRaw?.tid === threadId ? feedRaw.files : null;
  // What it made, for the chip above the composer; opened from anywhere in the thread, the reader can
  // step through all of it.
  const arts = useMemo(() => threadArtifacts(feed, files), [feed, files]);
  const openArt = (d) => docs?.open(arts.find((x) => x.key === d.key) || d);
  // Opened from elsewhere (the Context tab), the shown item gets this thread's list once it loads.
  const shownDoc = docs?.isOpen ? docs.items.find((x) => x.key === docs.tab) : null;
  useEffect(() => {
    if (!shownDoc || shownDoc.group) return;
    const mine = arts.find((x) => x.key === shownDoc.key);
    if (mine) docs.open(mine);
  }, [arts, shownDoc?.key, !!shownDoc?.group]); // eslint-disable-line react-hooks/exhaustive-deps
  const [perms, setPerms] = useState([]);
  const [text, setText] = useState('');
  const [menu, setMenu] = useState(false);
  const [sending, setSending] = useState(false);
  // Changes, Browser and Terminal open in the side panel next to the thread (the normal chat's
  // panel). The browser is the headless Chromium the thread drives, so the user can watch it or
  // finish a sign-in / MFA step themselves.
  const panelTab = side?.side?.tab || null;
  const showBrowser = panelTab === 'browser' || side?.side?.split === 'browser';
  const browserPage = useBrowserPage(threadId, !showBrowser);
  const ref = useRef(null);
  useEffect(() => {
    // A late answer for the thread shown before must not land in this one.
    let gone = false;
    api(`/api/cprojects/${project.id}/threads/${threadId}/feed`)
      .then((r) => gone || (setFeed({ tid: threadId, list: r.feed, files: r.files || [] }), setPerms(r.permissions || [])))
      .catch((e) => gone || onError(e));
    return () => {
      gone = true;
    };
  }, [project.id, threadId, t?.lastActivity, t?.pendingPermissions, project.lastActivity]); // eslint-disable-line react-hooks/exhaustive-deps
  // Pages this thread published while you weren't looking at it open in the side panel when you do
  // (also live: the feed reloads as the thread works), once each.
  // Not while the thread's own panel (Changes, Browser, Terminal) is open: those wait, unseen, and
  // open once it is closed. Only what was opened counts as shown.
  useEffect(() => {
    if (!feed || !docs || side?.side) return;
    const unseen = feed.filter((e) => e.type === 'artifact.published' && e.body.unseen).slice(-6);
    if (!unseen.length) return;
    unseen.forEach((e) => {
      e.body.unseen = false;
      openArt(publishedDoc(e.body));
    });
    api(`/api/sessions/${threadId}/artifacts/seen`, { method: 'POST', body: { paths: unseen.map((e) => e.body.path) } }).catch(() => {});
  }, [feed, !!side?.side]); // eslint-disable-line react-hooks/exhaustive-deps
  const answerPerm = (a) => {
    setPerms((list) => list.filter((x) => x.reqId !== a.reqId));
    const { reqId, ...body } = a;
    api(`/api/cprojects/${project.id}/threads/${threadId}/permissions/${encodeURIComponent(reqId)}`, { method: 'POST', body }).catch(onError);
  };
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [feed?.length, threadId]);
  const act = (a, body) => projectAction(project.id, threadId, a, body).catch(onError);
  // Pictures pasted, dropped or attached: saved to the library, sent as paths the engine turns into images.
  const images = usePastedImages(project.id, onError);
  // Passages picked with select-to-reply (one card each), quoted at the top of the next message.
  const [quote, setQuote] = useState([]);
  const taRef = useRef(null);
  useEffect(() => (images.clear(), setQuote([])), [threadId]); // eslint-disable-line react-hooks/exhaustive-deps
  const post = (v) => api(`/api/cprojects/${project.id}/threads/${threadId}/message`, { method: 'POST', body: { text: v } });
  const commands = useThreadCommands(project.id, threadId, t?.status, /^\s*\//.test(text));
  const slash = useSlashMenu({ commands, text, setText, taRef });
  // /btw and /claude-ui:why open here, like in a chat; every other command goes to the thread.
  const runLocal = async (v) => {
    const c = parseSlash(v);
    if (!c || images.pasted.length) return false;
    if (c.name === 'btw') {
      if (!c.args) await sideQuestion();
      else {
        const r = await api(`/api/cprojects/${project.id}/threads/${threadId}/side`, { method: 'POST', body: { question: c.args } });
        openThread(r.thread.id);
      }
      return true;
    }
    const ownWhy = commands.some((x) => x.name === 'why' && !x.local);
    if (c.name === 'claude-ui:why' || (c.name === 'why' && !ownWhy)) {
      const s = await askWhy(threadId, c.args, { title: 'Ask about this thread', what: 'this thread' });
      if (s) onSelect(s.id, s);
      return true;
    }
    const own = commands.some((x) => x.name === 'teams' && !x.local);
    const every = teamsUpdateCommand(v, own);
    if (every !== null) {
      await updatesSession(threadId, every);
      return true;
    }
    const teams = teamsCommand(v, own);
    if (teams !== null) {
      await followSession(threadId, teams);
      return true;
    }
    const reload = reloadMcpCommand(v, commands.some((x) => x.name === 'reload-mcp' && !x.local));
    if (reload !== null) {
      await reloadMcp(threadId, reload);
      return true;
    }
    return false;
  };
  const send = async () => {
    const v = images.attach(text);
    if ((!v && !quotesHaveNote(quote)) || sending || images.uploading) return;
    slash.close();
    setSending(true);
    try {
      if (!quote.length && (await runLocal(text))) {
        setText('');
        setSending(false);
        return;
      }
    } catch (e) {
      onError(e);
      setSending(false);
      return;
    }
    try {
      await post(withQuote(quote, v));
      setText('');
      setQuote([]);
      images.clear();
    } catch (e) {
      onError(e);
    }
    setSending(false);
  };
  // Cmd/Ctrl+Enter in the select-to-reply popover sends straight away.
  const sendReply = (v) => {
    post(v).catch(onError);
  };
  const sideQuestion = async () => {
    setMenu(false);
    const q = await promptDialog('Side question', '', { ok: 'Ask', placeholder: 'What do you want to know?' });
    if (!q?.trim()) return;
    try {
      const r = await api(`/api/cprojects/${project.id}/threads/${threadId}/side`, { method: 'POST', body: { question: q } });
      openThread(r.thread.id);
    } catch (e) {
      onError(e);
    }
  };
  const remind = async () => {
    setMenu(false);
    const v = await promptDialog('Remind in how many minutes?', '60', { ok: 'Snooze' });
    if (v && Number(v) > 0) act('remind', { minutes: Number(v) });
  };
  const decisions = Object.fromEntries(project.decisions.map((d) => [d.id, d]));
  const threadTitle = (id) => project.threads.find((x) => x.id === id)?.title;
  // Previous / next in the order the Threads list shows (most recent activity first).
  const order = [...project.threads].sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0)).map((x) => x.id);
  const at = order.indexOf(threadId);
  const prevId = at > 0 ? order[at - 1] : null;
  const nextId = at >= 0 && at < order.length - 1 ? order[at + 1] : null;
  return (
    <div className="pjp">
      <div className="pjp-head">
        <div className="pjp-crumbs">
          <button className="linklike" onClick={onBack}>
            {backLabel}
          </button>
          <span className="sep">›</span>
          <span className="pjp-crumb-title" title={t.title}>
            {t.title}
          </span>
        </div>
        {t.status === 'working' ? (
          <IconButton size="sm" title="Stop" onClick={() => act('stop')}>
            ■
          </IconButton>
        ) : null}
        <IconButton size="sm" className={`pjp-side-btn ${panelTab === 'changes' ? 'on' : ''}`} title="Changes: review this thread's diff" aria-pressed={panelTab === 'changes'} onClick={() => side.toggle('changes')}>
          ±
        </IconButton>
        {browserPage !== false && (
          <IconButton
            size="sm"
            className={`pjp-browser-btn ${panelTab === 'browser' ? 'on' : browserPage ? 'pjp-browser-live' : ''}`}
            title={browserPage ? `Browser: ${browserPage} (watch it, or click and type to finish a sign-in)` : 'Browser: the page this thread opens in its built-in browser'}
            aria-pressed={panelTab === 'browser'}
            onClick={() => side.toggle('browser')}
          >
            <BrowserIcon />
          </IconButton>
        )}
        <IconButton size="sm" className={`pjp-side-btn hide-mobile ${panelTab === 'terminal' ? 'on' : ''}`} title="Terminal in this thread's folder" aria-pressed={panelTab === 'terminal'} onClick={() => side.toggle('terminal')}>
          ›_
        </IconButton>
        <IconButton size="sm" title={t.status === 'resolved' ? 'Reopen' : 'Resolve'} className={t.status === 'resolved' ? 'on' : ''} onClick={() => act(t.status === 'resolved' ? 'reopen' : 'resolve')}>
          ✓
        </IconButton>
        <div className="menu-wrap">
          <IconButton size="sm" title="More" onClick={() => setMenu((m) => !m)}>
            ⋯
          </IconButton>
          {menu && (
            <Menu place="down">
              <button disabled={!prevId} onClick={() => (setMenu(false), openThread(prevId))}>Previous thread</button>
              <button disabled={!nextId} onClick={() => (setMenu(false), openThread(nextId))}>Next thread</button>
              <MenuSeparator />
              <button
                onClick={async () => {
                  setMenu(false);
                  const title = await promptDialog('Rename thread', t.title, { ok: 'Rename' });
                  if (title?.trim() && title.trim() !== t.title) act('rename', { title: title.trim() });
                }}
              >
                Rename…
              </button>
              <button onClick={sideQuestion}>Side question…</button>
              <button
                onClick={async () => {
                  setMenu(false);
                  try {
                    const s = await askWhy(threadId, '', { title: 'Ask about this thread', what: 'this thread' });
                    if (s) onSelect(s.id, s);
                  } catch (e) {
                    onError(e);
                  }
                }}
              >
                Ask why something went wrong…
              </button>
              <button onClick={() => (setMenu(false), followSession(threadId, !t.teams).catch(onError))}>{t.teams ? 'Stop following in Teams' : 'Follow in Teams'}</button>
              <button
                onClick={async () => {
                  setMenu(false);
                  try {
                    if (t.teamsEvery) return await updatesSession(threadId, 0);
                    const n = await askUpdateEvery(promptDialog);
                    if (n) await updatesSession(threadId, n);
                  } catch (e) {
                    onError(e);
                  }
                }}
              >
                {t.teamsEvery ? `Stop Teams updates (every ${t.teamsEvery} min)` : 'Teams status updates…'}
              </button>
              {t.teams?.url && <button onClick={() => (setMenu(false), window.open(t.teams.url, '_blank', 'noopener'))}>Open its Teams thread ↗</button>}
              <button onClick={remind}>{t.reminder ? 'Change reminder…' : 'Remind me…'}</button>
              {t.reminder && <button onClick={() => (setMenu(false), act('remind', {}))}>Clear reminder</button>}
              <button onClick={() => (setMenu(false), act('fork').then((r) => r?.thread && openThread(r.thread.id)))}>Fork</button>
              {t.stuck && <button onClick={() => (setMenu(false), act('nudge'))}>Nudge</button>}
              <button onClick={() => (setMenu(false), onSelect(threadId))}>Open the work log</button>
            </Menu>
          )}
        </div>
        <IconButton size="sm" title="Open as a full chat (work log)" onClick={() => onSelect(threadId)}>
          ⤢
        </IconButton>
      </div>
      {!showBrowser && browserPage && (
        <button className="pjp-browser-bar" onClick={() => side.open('browser')} title="Open the thread's browser to watch it, or to finish a sign-in or MFA step yourself">
          <BrowserIcon /> Browser open: <span className="mono">{browserPage}</span>
          <span className="spacer" />
          <span className="linklike">Show</span>
        </button>
      )}
      <div className="pjp-body pjp-thread" ref={ref}>
        {!feed && <Spinner />}
        {feed?.map((e) => {
          const b = e.body || {};
          switch (e.type) {
            case 'thread.started':
              return (
                <div key={e.id} className="pjp-msg user">
                  <div className="pjp-fwd">{b.adopted ? 'Moved in from a regular chat' : e.from?.kind === 'user' ? 'Started by you' : e.from?.kind === 'desktop' ? 'From Claude Desktop' : 'Forwarded from project chat'} ↰</div>
                  <div className="pjp-bubble">
                    <ClampText text={b.brief} />
                  </div>
                </div>
              );
            case 'user.message':
              return (
                <EditableUserMessage key={e.id} projectId={project.id} e={e} className="pjp-msg user" who="the thread" onError={onError}>
                  <div className="pjp-bubble">
                    <TextWithImages projectId={project.id} project={project} text={b.text} onOpen={docs?.isOpen ? docs.open : undefined} />
                  </div>
                  <SeenLine seen={e.seen} />
                </EditableUserMessage>
              );
            case 'session.message':
              return e.from?.id === threadId ? (
                <div key={e.id} className="pjp-msg">
                  <div className="pjp-fwd left">To the coordinator</div>
                  <Md text={b.text} />
                </div>
              ) : (
                <div key={e.id} className="pjp-msg user">
                  <div className="pjp-fwd">{e.from?.kind === 'desktop' ? 'From Claude Desktop' : e.from?.kind === 'thread' ? `From ${threadTitle(e.from.id) || 'a thread'}` : 'Forwarded from project chat'} ↰</div>
                  <div className="pjp-bubble">{b.text}</div>
                </div>
              );
            case 'checklist.updated':
              // Pinned above the composer; a new task in the thread shows where it begins.
              return b.startNew ? (
                <div key={e.id} className="pjp-note">
                  New task{b.title ? `: ${b.title}` : ''}
                </div>
              ) : null;
            case 'artifact.published':
              return (
                <div key={e.id} className="pjp-msg">
                  <PublishedCard body={b} shown={docs?.isOpen && docs.tab === publishedDoc(b).key} onOpen={openArt} />
                </div>
              );
            case 'thread.post':
              return (
                <div key={e.id} className="pjp-msg">
                  {b.replyTo?.length > 0 && <div className="pjp-fwd left">↳ Answering your message</div>}
                  {b.kind !== 'result' && <span className={`pk pk-${b.kind}`}>{b.kind}</span>}
                  <Md text={b.text} onThread={(id) => project.threads.some((x) => x.id === id) && openThread(id)} />
                  <Edited at={b.edited} />
                  <PostAttachments project={project} attachments={b.attachments} onOpen={docs?.open} />
                  <div className="pjp-time">{new Date(e.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
                </div>
              );
            case 'decision.requested':
              return <DecisionCard key={e.id} projectId={project.id} decision={decisions[b.id]} threadTitle={t.title} onError={onError} />;
            case 'thread.renamed':
              return (
                <div key={e.id} className="pjp-note">
                  Renamed to “{b.title}”{e.from?.kind === 'user' ? ' by you' : ''}
                </div>
              );
            case 'pr.comments':
              if (!b.items?.length) return null;
              return (
                <div key={e.id} className="pjp-note">
                  {b.items.length === 1 ? `New on the PR from @${b.items[0].author || 'someone'}` : `${b.items.length} new comments and reviews on the PR`}
                </div>
              );
            case 'pr.updated':
              if (b.quiet) return null;
              return (
                <div key={e.id} className="pjp-note">
                  {b.summary}
                </div>
              );
            case 'reminder.set':
              return (
                <div key={e.id} className="pjp-note">
                  ⏰ Snoozed until {new Date(b.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
                  {b.note ? `: ${b.note}` : ''}
                </div>
              );
            case 'thread.resolved':
              return (
                <div key={e.id} className="pjp-note">
                  ✓ Resolved{b.auto ? ` (${b.auto})` : ''}
                </div>
              );
            case 'thread.reopened':
              return (
                <div key={e.id} className="pjp-note">
                  Reopened
                </div>
              );
            case 'notice':
              return (
                <div key={e.id} className="pjp-note">
                  {b.text}
                </div>
              );
            // What passed between threads: notes this thread shared, notes handed to it, signals about it.
            case 'note.shared':
              return (
                <div key={e.id} className="pjp-note pjp-act" title={b.files?.length ? b.files.join(', ') : undefined}>
                  <span className="pjp-act-k">↗ Shared {NOTE_LABEL[b.kind] || b.kind}</span> {b.text}
                  <span className="muted">
                    {' '}
                    · {(b.pushTo || []).filter((x) => x !== project.coordinatorId).length ? `handed to ${(b.pushTo || []).filter((x) => x !== project.coordinatorId).map((x) => threadTitle(x) || 'a thread').join(', ')}` : 'searchable'}
                  </span>
                </div>
              );
            case 'notes.delivered':
              return (
                <div key={e.id} className="pjp-note pjp-act">
                  <span className="pjp-act-k">↘ {b.via === 'tool' ? 'Handed notes mid-turn' : 'Handed notes'}</span>
                  {b.notes.map((n) => (
                    <div key={n.id} className="pjp-act-line">
                      {NOTE_LABEL[n.kind] || n.kind} from {n.from}: {n.text}
                    </div>
                  ))}
                </div>
              );
            case 'memory.changed':
              return <MemoryUpdate key={e.id} body={b} ts={e.ts} />;
            case 'signal':
              return (
                <div key={e.id} className="pjp-note pjp-act warn">
                  <span className="pjp-act-k">⚑ {SIGNAL_LABEL[b.kind] || b.kind}</span> {b.text}
                </div>
              );
            default:
              return null;
          }
        })}
        {t.status === 'working' && (
          <div className="pjp-typing">
            <Spinner /> Working…
          </div>
        )}
        {perms.map((perm) => (
          <div key={perm.reqId} className="pjp-perm">
            <Permission perm={perm} cwd={t.cwd} onAnswer={answerPerm} onMode={() => {}} showBody={false} />
          </div>
        ))}
        {t.pendingPermissions > perms.length && (
          <div className="pjp-note warn">
            {perms.length ? 'It also needs an answer in the work log.' : 'It needs your permission to continue.'}{' '}
            <button className="linklike" onClick={() => onSelect(threadId)}>
              Answer in the work log
            </button>
          </div>
        )}
      </div>
      <div className="pjp-dock">
        <ThreadArtifacts key={'arts' + threadId} list={arts} docs={docs} />
        <PinnedChecklist key={threadId} checklist={t.checklist} status={t.status} />
        {threadPrs(t).length ? (
          threadPrs(t).map((pr, _, all) => (
            // PRs in more than one repo: each row names its repo.
            <PrBar key={pr.url} pr={pr} sessionId={threadId} fallbackBranch={t.branch} repo={repoLabels(all).get(pr.url)} />
          ))
        ) : (
          t.branch && (
            <div className="pjp-prbar none">
              <span className="mono">⎇ {t.branch}</span>
              {/* Worktrees in more than one repo: name them (each gets its own PR row once it has one). */}
              {t.repos?.length > 0 && <span className="muted small pjp-repos">in {t.repos.map((r) => r.name).join(', ')}</span>}
            </div>
          )
        )}
      </div>
      <QuoteReply
        listRef={ref}
        quotable={THREAD_QUOTABLE}
        onSend={sendReply}
        onQuote={(q) => {
          setQuote((qs) => [...qs, q]);
          // Focus inside the tap itself so phones open the keyboard.
          taRef.current?.focus();
        }}
      />
      <div className="pjp-composer">
        {slash.menu}
        <QuoteCards quotes={quote} onRemove={(i) => setQuote((qs) => qs.filter((_, j) => j !== i))} />
        <ImageThumbs images={images} />
        <textarea
          ref={taRef}
          rows={1}
          value={text}
          placeholder={commands.length ? 'Steer this thread…  (/ for commands)' : 'Steer this thread…'}
          onChange={(e) => {
            setText(e.target.value);
            slash.onChange(e.target.value, e.target.selectionStart);
          }}
          {...images.handlers}
          onKeyDown={(e) => {
            if (slash.onKeyDown(e)) return;
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !matchMedia('(pointer: coarse)').matches) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="pjp-composer-foot">
          <AttachImageButton images={images} />
          <span className="muted small">{t.status === 'working' && !t.backgroundOnly ? 'Delivered when its current step ends' : t.status === 'resolved' ? 'Sending reopens it' : ''}</span>
          <span className="spacer" />
          <ThreadModelMenu project={project} t={t} reload={reload} onError={onError} />
          <ProjectUsageRing project={project} context={t.context} currentThread={t.id} onOpenThread={openThread} onFullUsage={onFullUsage} />
          <button className="pjp-send" disabled={(!text.trim() && !images.pasted.length && !quotesHaveNote(quote)) || sending || images.uploading} onClick={send} aria-label="Send">
            ↵
          </button>
        </div>
      </div>
    </div>
  );
}

/** Handled on this page rather than sent: shown first in a thread's / menu, as in a chat. */
const THREAD_LOCAL_COMMANDS = [
  { name: 'btw', description: 'Ask a side question without adding it to this thread (opens a side thread)', argumentHint: '<question>', local: true },
  { name: 'claude-ui:why', description: "Ask why something here didn't work as expected, in a read-only helper chat that sees claude-ui's code, logs and this thread", argumentHint: '<what went wrong>', local: true },
  { ...TEAMS_COMMAND, description: "Follow this thread in Teams: its replies to you go to its own Teams thread (/teams off stops)", local: true },
  { ...RELOAD_MCP_COMMAND, local: true },
];
// /clear would wipe the thread's brief and context without the project knowing: open the thread as a full chat for that.
const THREAD_HIDDEN_COMMANDS = new Set(['btw', 'clear']);

/**
 * The thread's slash commands (the same list as its own chat), fetched again when it starts or stops
 * working, and each time a "/" opens the menu (a plugin installed or a skill added meanwhile shows).
 */
function useThreadCommands(projectId, threadId, status, asking) {
  const [list, setList] = useState([]);
  // Counts each time the menu opens: fetched then, not when it closes.
  const [opened, setOpened] = useState(0);
  useEffect(() => {
    if (asking) setOpened((n) => n + 1);
  }, [asking]);
  useEffect(() => {
    let stop = false;
    api(`/api/cprojects/${projectId}/threads/${threadId}/commands`)
      .then((r) => !stop && setList(r.commands || []))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [projectId, threadId, status, opened]);
  return useMemo(() => {
    // A /teams or /reload-mcp of the thread's own wins; ours is then /claude-ui:<name> (as in a chat).
    const own = new Set(list.filter((c) => c.name === 'teams' || c.name === 'reload-mcp').map((c) => c.name));
    const local = THREAD_LOCAL_COMMANDS.map((l) => (own.has(l.name) ? { ...l, name: `claude-ui:${l.name}` } : l));
    return [...local, ...list.filter((c) => !THREAD_HIDDEN_COMMANDS.has(c.name) && !local.some((l) => l.name === c.name))];
  }, [list]);
}

/**
 * Whether the thread has a page open in its built-in browser: the page's host (or title), '' when
 * no page is open, false when the server has no built-in browser. Checked every few seconds while
 * `poll` is on; reading the state never starts the browser.
 */
function useBrowserPage(sessionId, poll) {
  const [page, setPage] = useState('');
  useEffect(() => {
    setPage('');
    let stop = false;
    let timer;
    const check = () =>
      api(`/api/sessions/${sessionId}/browser`)
        .then((s) => {
          if (stop) return;
          if (s.available === false) return setPage(false);
          const url = s.open && s.url && s.url !== 'about:blank' ? s.url : '';
          let host = '';
          try {
            host = url ? new URL(url).host || s.title || url : '';
          } catch {
            host = s.title || url;
          }
          setPage(host);
        })
        .catch(() => {})
        .finally(() => {
          if (!stop && poll) timer = setTimeout(check, document.hidden ? 15000 : 5000);
        });
    check();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [sessionId, poll]);
  return page;
}

/**
 * The thread's checklist, pinned above the composer; folds to one line, and starts folded once
 * every step is done or the thread is resolved. A step spins only while the thread is actually
 * running: a resolved or idle thread whose list was left mid-way says so instead of looking busy.
 */
function PinnedChecklist({ checklist, status }) {
  const steps = checklist?.steps || [];
  const done = steps.filter((x) => x.status === 'completed').length;
  const allDone = steps.length > 0 && done === steps.length;
  const settled = allDone || status === 'resolved';
  const [open, setOpen] = useState(!settled);
  const was = useRef(settled);
  useEffect(() => {
    if (settled !== was.current) setOpen(!settled); // fold when it finishes, unfold when new steps arrive
    was.current = settled;
  }, [settled]);
  if (!steps.length) return null;
  const live = status === 'working';
  const current = steps.find((x) => x.status === 'in_progress');
  const left = steps.length - done;
  const summary = allDone ? 'All steps done' : status === 'resolved' ? `Resolved with ${left} step${left > 1 ? 's' : ''} not checked off` : !live && current ? `Stopped at: ${current.step}` : current?.step;
  return (
    <div className={`pjp-cl pinned ${open ? 'open' : 'closed'} ${live ? 'live' : 'still'}`}>
      <button className="pjp-cl-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className="pjp-cl-title">{open ? checklist.title || 'Checklist' : summary || checklist.title || 'Checklist'}</span>
        <span className="pjp-cl-count">
          {done}/{steps.length}
        </span>
        <span className="pjp-cl-bar">
          <span style={{ width: `${(100 * done) / steps.length}%` }} />
        </span>
        <span className="chev">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="pjp-cl-steps">
          {steps.map((x, i) => (
            <div key={i} className={`pjp-cl-step ${x.status}`}>
              <span className="mk">{x.status === 'completed' ? '✓' : ''}</span>
              {x.step}
            </div>
          ))}
          {!live && !allDone && <div className="pjp-cl-note">{status === 'resolved' ? 'The thread was resolved without checking these off.' : 'Not running now: this is where the thread left its list.'}</div>}
        </div>
      )}
    </div>
  );
}

/** A thread's model: switch it from its next turn, or make the pick the project's default for new threads. */
function ThreadModelMenu({ project, t, reload, onError }) {
  const def = project.settings.models.thread.model || '';
  const picked = t.model || '';
  const setDefault = (id) => api(`/api/cprojects/${project.id}`, { method: 'PATCH', body: { models: { thread: { model: id } } } }).then(reload).catch(onError);
  return (
    <ModelMenu
      className="pj-model-chip"
      align="right"
      value={picked}
      active={t.context?.model}
      title="This thread's model"
      onPick={(id) => projectAction(project.id, t.id, 'model', { model: id }).then(reload).catch(onError)}
      note={t.status === 'working' && !t.backgroundOnly ? 'Applies from its next turn; the current step finishes on the model it started with.' : 'Applies from its next turn, in the same conversation.'}
      footer={(close) =>
        picked !== def ? (
          <>
            <div className="sep" />
            <button type="button" onClick={() => (close(), setDefault(picked))}>
              <span className="check" />
              <span className="menu-label">
                Use for new threads
                <span className="desc">New threads in this project start on this model</span>
              </span>
            </button>
          </>
        ) : (
          <div className="model-note">The project default for new threads</div>
        )
      }
    />
  );
}

function ClampText({ text }) {
  const [open, setOpen] = useState(false);
  const long = (text || '').length > 400;
  return (
    <>
      {open || !long ? text : text.slice(0, 400) + '…'}
      {long && (
        <button className="linklike small pjp-more" onClick={() => setOpen((o) => !o)}>
          {open ? 'Less' : 'More'}
        </button>
      )}
    </>
  );
}

// ---------------------------------------------------------------- context
const NOTE_LABEL = { fix: 'fix', gotcha: 'gotcha', reusable: 'reusable helper', fact: 'fact', warning: 'warning', decision: 'your decision' };
const SIGNAL_LABEL = { overlap: 'File overlap', stuck: 'Possibly stuck', dependency_landed: 'Dependency landed' };

function ActivityRow({ a, project, onRetract }) {
  const title = (id) => project.threads.find((t) => t.id === id)?.title || (id === 'user' ? 'You' : id);
  const when = short(a.ts);
  if (a.type === 'note')
    return (
      <div className="pjp-ctx-row pjp-act-row" title={a.files?.length ? a.files.join(', ') : undefined}>
        <span className={`pjp-kind k-${a.kind}`}>{NOTE_LABEL[a.kind] || a.kind}</span>
        <span className="pjp-act-text">
          {a.text}
          <span className="muted">
            {' '}
            · {a.from === 'user' ? 'you' : title(a.from)}
            {a.to?.length ? ` → ${a.to.map(title).join(', ')}` : a.kind === 'decision' ? '' : ' · searchable'}
          </span>
        </span>
        {a.kind !== 'decision' && (
          <button className="pjp-ctx-del" title="Retract this note" onClick={() => onRetract(a.noteId)}>
            ✕
          </button>
        )}
        <span className="pjp-row-time">{when}</span>
      </div>
    );
  if (a.type === 'signal')
    return (
      <div className="pjp-ctx-row pjp-act-row">
        <span className="pjp-kind k-signal">{SIGNAL_LABEL[a.kind] || a.kind}</span>
        <span className="pjp-act-text">{a.text}</span>
        <span className="pjp-row-time">{when}</span>
      </div>
    );
  if (a.type === 'delivered')
    return (
      <div className="pjp-ctx-row pjp-act-row muted">
        <span className="pjp-kind">handed</span>
        <span className="pjp-act-text">
          {a.notes.length} note{a.notes.length > 1 ? 's' : ''} to {a.to === project.coordinatorId ? 'the coordinator' : title(a.to)} {a.via === 'tool' ? 'mid-turn' : 'with its wake'}
        </span>
        <span className="pjp-row-time">{when}</span>
      </div>
    );
  return null;
}

function ContextTab({ project, onError, reload, docs }) {
  const [open, setOpen] = useState({ instructions: true, memory: false, files: true, artifacts: true, activity: false });
  const [arts, setArts] = useState(null);
  const [mem, setMem] = useState(null);
  const [lib, setLib] = useState(null);
  const [editing, setEditing] = useState(null); // instructions text while editing
  const [memModal, setMemModal] = useState(null); // file name, or '' for the list
  const [dirs, setDirs] = useState({});
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  const load = () => {
    api(`/api/cprojects/${project.id}/memory`)
      .then((r) => setMem(r.files))
      .catch(onError);
    api(`/api/cprojects/${project.id}/library`)
      .then(setLib)
      .catch(onError);
    api(`/api/artifacts?cproject=${encodeURIComponent(project.id)}&published=1`)
      .then((r) => setArts(r.artifacts))
      .catch(onError);
  };
  useEffect(load, [project.id, project.lastActivity]); // eslint-disable-line react-hooks/exhaustive-deps
  const tree = useMemo(() => {
    const top = new Map();
    for (const f of lib?.files || []) {
      const [head, ...rest] = f.path.split('/');
      if (!rest.length) top.set(f.path, { file: f });
      else {
        const d = top.get(head) || { dir: head, files: [], modified: 0, size: 0 };
        d.files.push({ ...f, name: rest.join('/') });
        d.modified = Math.max(d.modified, f.modified);
        d.size += f.size;
        top.set(head, d);
      }
    }
    return [...top.values()].sort((a, b) => (b.modified || b.file?.modified || 0) - (a.modified || a.file?.modified || 0));
  }, [lib]);
  const used = (lib?.files || []).reduce((n, f) => n + f.size, 0);
  const saveInstructions = async () => {
    try {
      await api(`/api/cprojects/${project.id}`, { method: 'PATCH', body: { instructions: editing } });
      setEditing(null);
      reload();
    } catch (e) {
      onError(e);
    }
  };
  const upload = async (list) => {
    setBusy(true);
    for (const f of list) {
      if (f.size > 25 << 20) {
        onError(new Error(`${f.name} is over 25 MB`));
        continue;
      }
      const data = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result).split(',')[1] || '');
        r.onerror = rej;
        r.readAsDataURL(f);
      });
      await api(`/api/cprojects/${project.id}/library`, { method: 'POST', body: { name: f.name, data } }).catch(onError);
    }
    setBusy(false);
    load();
  };
  const del = async (p) => {
    if (!(await confirmDialog(`Delete ${p}?`, { title: 'Delete file', ok: 'Delete', danger: true }))) return;
    await api(`/api/cprojects/${project.id}/library/file?path=${encodeURIComponent(p)}`, { method: 'DELETE' }).catch(onError);
    load();
  };
  const href = (p) => `/api/cprojects/${project.id}/library/file?path=${encodeURIComponent(p)}`;
  const toggle = (k) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const instr = project.settings.instructions || '';
  // A file or artifact opens in the project page's side panel; Enter does the same from the keyboard.
  const openRow = (item) => ({
    role: 'button',
    tabIndex: 0,
    onClick: () => docs?.open(item),
    onKeyDown: (e) => e.key === 'Enter' && e.target === e.currentTarget && docs?.open(item),
  });
  const shownKey = docs?.isOpen ? docs.tab : null;
  // A file in a thread's library folder (library/<thread title>) opens with that thread beside it.
  const libThread = (rel) => rel.includes('/') && project.threads.find((t) => librarySlug(t.title) === rel.split('/')[0])?.id;
  const FileRow = ({ f, name, depth = 0 }) => {
    const key = 'lib:' + f.path;
    return (
      <div className={`pjp-ctx-row file ${shownKey === key ? 'on' : ''}`} style={{ paddingLeft: 30 + depth * 18 }} title={`${f.path} · ${kb(f.size)}`} {...openRow({ key, title: f.path.split('/').pop(), path: f.path, url: f.url || href(f.path), thread: libThread(f.path) || undefined })}>
        <span className="pjp-ico">▤</span>
        <span className="pjp-ctx-name">{name}</span>
        <a className="pjp-ctx-del" title="Download" href={href(f.path)} download onClick={(e) => e.stopPropagation()}>
          ⤓
        </a>
        <button className="pjp-ctx-del" title="Delete" onClick={(e) => (e.stopPropagation(), del(f.path))}>
          ✕
        </button>
        <span className="pjp-row-time">{short(f.modified)}</span>
      </div>
    );
  };
  return (
    <div
      className="pjp-body pjp-ctx"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files?.length) upload([...e.dataTransfer.files]);
      }}
    >
      <div className="pjp-ctx-top">
        <span className="muted">Every session in the project reads this</span>
        <span className="spacer" />
        <button className="linklike" onClick={() => input.current?.click()} disabled={busy}>
          {busy ? 'Uploading…' : '＋ Add context'}
        </button>
        <input ref={input} type="file" multiple hidden onChange={(e) => (upload([...e.target.files]), (e.target.value = ''))} />
      </div>

      <button className="pjp-ctx-sec" onClick={() => toggle('instructions')}>
        <span className="chev">{open.instructions ? '⌄' : '›'}</span> Instructions <span className="muted">{instr.trim() ? 1 : 0}</span>
      </button>
      {open.instructions &&
        (editing !== null ? (
          <div className="pjp-ctx-edit">
            <Textarea rows={6} autoFocus value={editing} onChange={(e) => setEditing(e.target.value)} placeholder="Standing rules for every session, e.g. Open a draft PR for every change. Never touch the payments module." />
            <div className="pjp-ctx-actions">
              <span className="muted small">{editing.length} / 16,000</span>
              <span className="spacer" />
              <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={saveInstructions}>
                Save
              </Button>
            </div>
          </div>
        ) : (
          <div className="pjp-ctx-row" role="button" tabIndex={0} onClick={() => setEditing(instr)}>
            <span className="pjp-ico">✎</span>
            <span className="pjp-ctx-name">Project instructions</span>
            <span className="muted pjp-ctx-desc">{instr.trim() ? plain(instr).slice(0, 80) : 'None yet'}</span>
          </div>
        ))}

      <button className="pjp-ctx-sec" onClick={() => toggle('memory')}>
        <span className="chev">{open.memory ? '⌄' : '›'}</span> Memory <span className="muted">{mem?.length ?? ''}</span>
      </button>
      {open.memory && (
        <>
          {mem?.length === 0 && <div className="pjp-ctx-row muted">Nothing remembered yet. Threads and the coordinator save facts here.</div>}
          {mem?.map((f) => (
            <div key={f.name} className="pjp-ctx-row" role="button" tabIndex={0} onClick={() => setMemModal(f.name)}>
              <span className="pjp-ico">◇</span>
              <span className="pjp-ctx-name">{f.name}</span>
              <span className="muted pjp-ctx-desc">{f.description}</span>
              <span className="pjp-row-time">{short(Date.parse(f.modified))}</span>
            </div>
          ))}
          <button className="linklike small pjp-ctx-add" onClick={() => setMemModal('')}>
            Manage memory
          </button>
        </>
      )}

      <button className="pjp-ctx-sec" onClick={() => toggle('files')}>
        <span className="chev">{open.files ? '⌄' : '›'}</span> Files <span className="muted">{lib?.files.length ?? ''}</span>
      </button>
      {open.files && (
        <>
          {lib?.files.length === 0 && <div className="pjp-ctx-row muted">No files yet. Threads put deliverables here; drop files to add them.</div>}
          {tree.map((n) =>
            n.file ? (
              <FileRow key={n.file.path} f={n.file} name={n.file.path} />
            ) : (
              <React.Fragment key={n.dir}>
                <div className="pjp-ctx-row" role="button" tabIndex={0} onClick={() => setDirs((d) => ({ ...d, [n.dir]: !d[n.dir] }))}>
                  <span className="chev small">{dirs[n.dir] ? '⌄' : '›'}</span>
                  <span className="pjp-ico">▭</span>
                  <span className="pjp-ctx-name">{n.dir}</span>
                  <span className="muted pjp-ctx-desc">{n.files.length}</span>
                  <span className="pjp-row-time">{short(n.modified)}</span>
                </div>
                {dirs[n.dir] && n.files.sort((a, b) => b.modified - a.modified).map((f) => <FileRow key={f.path} f={f} name={f.name} depth={1} />)}
              </React.Fragment>
            )
          )}
        </>
      )}
      <button className="pjp-ctx-sec" onClick={() => toggle('artifacts')}>
        <span className="chev">{open.artifacts ? '⌄' : '›'}</span> Artifacts <span className="muted">{arts?.length ?? ''}</span>
      </button>
      {open.artifacts && (
        <>
          {arts?.length === 0 && <div className="pjp-ctx-row muted">No artifacts yet. Pages and documents that threads publish show up here.</div>}
          {arts?.map((a) => (
            <div key={a.sessionId + a.path} className={`pjp-ctx-row file ${shownKey === 'art:' + a.sessionId + a.path ? 'on' : ''}`} title={a.path} {...openRow({ key: 'art:' + a.sessionId + a.path, title: a.title || a.name, path: a.path, url: a.url, thread: project.threads.some((t) => t.id === a.sessionId) ? a.sessionId : undefined })}>
              <span className="pjp-ico">◰</span>
              <span className="pjp-ctx-name">{a.title || a.name}</span>
              <span className="muted pjp-ctx-desc">{project.threads.find((t) => t.id === a.sessionId)?.title || a.sessionName || ''}</span>
              <span className="pjp-row-time">{short(a.mtime)}</span>
            </div>
          ))}
        </>
      )}
      <button className="pjp-ctx-sec" onClick={() => toggle('activity')}>
        <span className="chev">{open.activity ? '⌄' : '›'}</span> Activity <span className="muted">{project.notes?.length || ''}</span>
      </button>
      {open.activity && (
        <>
          {!project.activity?.length && <div className="pjp-ctx-row muted">Nothing passed between threads yet. Notes threads share, what was handed to whom, and signals show up here.</div>}
          {(project.activity || [])
            .filter((a) => a.type !== 'retracted')
            .slice(0, 40)
            .map((a) => (
              <ActivityRow key={a.id} a={a} project={project} onRetract={(nid) => api(`/api/cprojects/${project.id}/notes/${nid}`, { method: 'DELETE' }).then(reload).catch(onError)} />
            ))}
        </>
      )}
      <div className="pjp-storage">
        <div className="bar">
          <span style={{ width: `${Math.min(100, Math.max(0.5, (used / (1 << 30)) * 100))}%` }} />
        </div>
        <span className="muted small">{kb(used)} in the project library</span>
      </div>
      {memModal !== null && (
        <Modal size="wide" onClose={() => (setMemModal(null), load())}>
          <ModalHead title="Project memory" onClose={() => (setMemModal(null), load())} />
          <ModalBody className="pjp-modal-body">
            <ProjectMemory project={project} onError={onError} initial={memModal || null} />
          </ModalBody>
        </Modal>
      )}
    </div>
  );
}
