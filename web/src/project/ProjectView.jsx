import React, { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChatCtx } from '../chat/ctx.js';
import { api, timeAgo } from '../api.js';
import { askWhy } from '../chat/askWhy.js';
import { Button, IconButton, Input, Menu, Modal, ModalBody, ModalFoot, ModalHead, Pill, Segmented, Spinner, Textarea, useDismiss } from '../ui/index.jsx';
import { DecisionCard, Edited, Md, MemoryUpdate, PublishedCard, publishedDoc, StatusPill, SuggestionCard, ThreadCard } from './ProjectCards.jsx';
import { confirmDialog, promptDialog } from '../ui/dialogs.jsx';
import { useResizable } from '../ui/resizable.jsx';
import { ProjectSettingsModal } from './ProjectSettings.jsx';
import { ProjectUsageRing } from './ProjectUsage.jsx';
import ProjectPanel, { PrChip, StatusIcon, needsYou, threadPrs } from './ProjectPanel.jsx';
import { repoLabels } from '../chat/PrBar.jsx';
import ThreadSide, { useThreadSide } from './ThreadSide.jsx';
import ProjectDocs, { useProjectDocs } from './ProjectDocs.jsx';
import { STATUS_LABEL, STATUS_ORDER, useProject } from './useProject.js';
import { useGatewayMode, useOAuthTokenMode } from '../Gateway.jsx';
import { ImageThumbs, AttachImageButton, PostAttachments, TextWithImages, usePastedImages } from './pastedImages.jsx';
import { EditableUserMessage } from './UserMessageEdit.jsx';
import ModelMenu from '../chat/ModelMenu.jsx';
import QuoteReply, { QuoteCards } from '../chat/QuoteReply.jsx';
import { withQuote, quotesHaveNote } from '../chat/quote.js';
import { parseSlash, useSlashMenu } from '../chat/SlashMenu.jsx';
import { TEAMS_COMMAND, teamsCommand, teamsUpdateCommand, updatesProject, askUpdateEvery } from '../chat/teams.js';
import './project.css';

export default function ProjectView({ projectId, tab: initialTab, thread: initialThread, onSelect, onCreate, onMenu, onError, onDeleted, projects, onReloadProjects, sessions }) {
  const [project, reload] = useProject(projectId, onError);
  const narrow = useNarrow();
  // Room for three columns (project chat, thread, side panel): measured on the page, not the window,
  // since the sidebar takes its share.
  const [pjRef, pjWidth] = useWidth();
  const roomy = pjWidth >= 1800;
  const resize = useResizable('pj-panel', { edge: 'left', min: 320, max: () => window.innerWidth - 420, label: 'Resize threads panel' });
  // Right panel: Threads or Context; a thread opens in place. On a phone the panel is a view of its own.
  const [panel, setPanelState] = useState(['context', 'view'].includes(initialTab) ? initialTab : 'threads');
  const [threadId, setThreadId] = useState(initialThread || null);
  // The open thread's Changes / Browser / Terminal panel, a third column (full screen on a phone).
  const side = useThreadSide(threadId);
  // Files and artifacts open in a reader of their own, beside the conversation they came from (the
  // thread keeps its composer). Only one side panel shows at a time: opening a thread's panel closes
  // the reader, and opening a file closes the thread's panel.
  const docs = useProjectDocs();
  const threadPanelOpen = !!side.side;
  useEffect(() => {
    if (threadPanelOpen) docs.close();
  }, [threadPanelOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const openDoc = (item, from = 'panel') => {
    side.close();
    docs.open(item, from);
    // Something a thread made (opened from the Context tab) opens with that thread beside it.
    // The panel's tab stays as it was, so going back from the thread returns to the Context tab.
    if (item.thread && item.thread !== threadId) {
      setThreadId(item.thread);
      writeHash(panel, item.thread);
    }
  };
  const openChatDoc = (item) => openDoc(item, 'chat');
  const [mobileView, setMobileView] = useState(initialThread ? 'panel' : ['context', 'threads', 'view'].includes(initialTab) ? 'panel' : 'chat');
  const [settings, setSettings] = useState(initialTab === 'settings' ? 'general' : null);
  const [showNew, setShowNew] = useState(false);
  // Opening a project you marked unread marks it read again.
  useEffect(() => {
    if (project?.unread) api(`/api/cprojects/${project.id}`, { method: 'PATCH', body: { unread: false } }).catch(() => {});
  }, [project?.id, project?.unread]);
  useEffect(() => {
    setThreadId(initialThread || null);
    // A link to a thread (a card, a notification, the address bar) shows it on a phone too.
    if (initialThread) setMobileView('panel');
    if (initialTab === 'settings') setSettings('general');
  }, [projectId, initialThread, initialTab]);
  const writeHash = (p, t) => {
    history.replaceState(null, '', `#p=${projectId}${p === 'context' || p === 'view' ? `&tab=${p}` : ''}${t ? `&t=${t}` : ''}`);
    window.dispatchEvent(new Event('cw-hash')); // replaceState fires no hashchange: tell the presence ping
  };
  const setPanel = (p) => {
    setPanelState(p);
    writeHash(p, threadId);
  };
  const openThread = (tid) => {
    setThreadId(tid);
    // A reader opened from the project chat moves over, so the thread shows beside it.
    if (tid) docs.setFrom('panel');
    if (tid) {
      setPanelState('threads');
      setMobileView('panel');
    }
    writeHash(tid ? 'threads' : panel, tid);
  };
  if (project === false)
    return (
      <div className="pj-empty">
        <p>This project no longer exists.</p>
      </div>
    );
  if (!project)
    return (
      <div className="pj-empty">
        <Spinner /> Loading project…
      </div>
    );
  const waiting = project.threads.filter(needsYou).length;
  const thread = threadId ? project.threads.find((t) => t.id === threadId) : null;
  const threadSideOpen = !!(side.side && thread);
  // The reader is one big popup over the whole app (like the native Claude app): the file on the left and
  // the thread (or the Threads / Context panel) on the right, inside the popup, still usable. A thread's
  // own panel (Changes, Browser, Terminal) closes it. On a phone the reader covers the screen.
  const docsPop = docs.isOpen && !narrow;
  const showChat = narrow ? mobileView === 'chat' : threadSideOpen && !docsPop ? roomy : true;
  const showPanel = narrow ? mobileView === 'panel' : true;
  const panelCol = (
        <div className={`pj-right ${showChat || docsPop ? '' : 'grow'}`} ref={resize.ref} style={resize.style}>
          {resize.handle}
          {narrow && (
            <div className="pj-mobile-back">
              <button className="linklike" onClick={() => setMobileView('chat')}>
                ‹ {project.name} chat
              </button>
            </div>
          )}
          <ProjectPanel project={project} tab={panel} setTab={setPanel} threadId={threadId} openThread={openThread} onSelect={onSelect} onError={onError} onNewThread={() => setShowNew(true)} reload={reload} onFullUsage={() => setSettings('usage')} side={side} docs={{ ...docs, open: openDoc }} />
        </div>
  );
  return (
    <div className="pj pj-split" ref={pjRef}>
      {showChat && (
        <div className="pj-left">
          <div className="pj-left-head">
            <IconButton className="menu-btn" onClick={onMenu} aria-label="Menu">
              ☰
            </IconButton>
            <ProjectIcon project={project} size="md" />
            <span className="pj-name" title={project.goal || project.name}>
              {project.name}
            </span>
            <span className="spacer" />
            {narrow && (
              <button className="pj-mobile-switch" onClick={() => setMobileView('panel')}>
                Threads {waiting > 0 && <span className="pjp-badge">{waiting}</span>}
              </button>
            )}
            {project.coordinatorId && (
              <IconButton
                title="Ask why something went wrong in this project (a read-only helper chat reads claude-ui's code, logs and the coordinator's history)"
                aria-label="Ask why something went wrong"
                onClick={async () => {
                  try {
                    const s = await askWhy(project.coordinatorId, '', { title: 'Ask about this project', what: "the coordinator" });
                    if (s) onSelect(s.id, s);
                  } catch (e) {
                    onError(e);
                  }
                }}
              >
                ?
              </IconButton>
            )}
            <IconButton title="Project settings" onClick={() => setSettings('general')}>
              ⚙
            </IconButton>
          </div>
          <Banners project={project} reload={reload} onError={onError} onCreate={onCreate} />
          <ProjectChat project={project} reload={reload} openThread={openThread} onSelect={onSelect} onError={onError} onFullUsage={() => setSettings('usage')} onModels={() => setSettings('general')} openDoc={openChatDoc} shownDoc={docs.isOpen ? docs.tab : null} />
        </div>
      )}
      {/* The same elements with or without the popup (display: contents when closed), so opening it
          doesn't remount the panel and lose its state (open folders, scroll, drafts). */}
      <div className={docsPop ? 'pj-pop' : 'pj-pop-off'}>
        {docsPop && <div className="pj-pop-scrim" onClick={docs.close} aria-hidden="true" />}
        <div className={docsPop ? 'pj-pop-card' : 'pj-pop-off'} role={docsPop ? 'dialog' : undefined} aria-modal={docsPop || undefined} aria-label={docsPop ? 'Reader' : undefined}>
          {docsPop && <ProjectDocs ctl={docs} popup />}
          {showPanel && panelCol}
        </div>
      </div>
      {docs.isOpen && narrow && <ProjectDocs ctl={docs} />}
      {threadSideOpen && showPanel && <ThreadSide project={project} thread={thread} ctl={side} sessions={sessions} onCreate={onCreate} onError={onError} />}
      {showNew && <NewThreadDialog project={project} onClose={() => setShowNew(false)} onError={onError} onDone={(tid) => { reload(); if (tid) openThread(tid); }} />}
      {settings && <ProjectSettingsModal project={project} section={settings} setSection={setSettings} onClose={() => setSettings(null)} onSelect={onSelect} onError={onError} reload={reload} onDeleted={onDeleted} projects={projects} onReloadProjects={onReloadProjects} />}
    </div>
  );
}

function useWidth() {
  const [el, setEl] = useState(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, w];
}

function useNarrow(q = '(max-width: 860px)') {
  const [n, setN] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setN(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [q]);
  return n;
}

function Banners({ project, reload, onError, onCreate }) {
  // With a gateway key or an OAuth token, the fix is in Settings rather than a new /login.
  const gw = useGatewayMode();
  const token = useOAuthTokenMode();
  const gateway = gw || token;
  // Same as the chat view's "Log in again": a terminal session that runs the CLI's /login.
  const relogin = () => onCreate?.({ cwd: project.settings.folders?.[0]?.path, kind: 'claude', name: 'Log in to Claude', login: true });
  return (
    <>
      {project.paused && (
        <div className="pj-banner warn">
          {project.paused.reason}
          {project.paused.auth && gateway && (
            <Button size="sm" variant="primary" onClick={() => window.dispatchEvent(new CustomEvent('cw-open-settings', { detail: 'account' }))}>
              Open Settings
            </Button>
          )}
          {project.paused.auth && !gateway && onCreate && (
            <Button size="sm" variant="primary" onClick={relogin}>
              Log in again
            </Button>
          )}
          <Button size="sm" onClick={() => api(`/api/cprojects/${project.id}/resume`, { method: 'POST' }).then(reload).catch(onError)}>
            Resume
          </Button>
        </div>
      )}
      {project.limit && <div className="pj-banner">Usage limit reached. {project.settings.policy.continueOnReset === false ? 'Threads wait for you after it resets' : 'Work continues automatically'} at {new Date(project.limit.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.</div>}
    </>
  );
}

// ---------------------------------------------------------------- project chat
function ProjectChat({ project, reload, openThread, onSelect, onError, onFullUsage, onModels, openDoc, shownDoc }) {
  const listRef = useRef(null);
  const stick = useRef(true);
  const [text, setText] = useState(() => {
    try {
      return localStorage.getItem(`cw.pj.draft.${project.id}`) || '';
    } catch {
      return '';
    }
  });
  const [sending, setSending] = useState(false);
  const images = usePastedImages(project.id, onError); // pictures pasted, dropped or attached
  // "Ask Claude" elsewhere on the page (the Custom view tab) puts a draft here.
  useEffect(() => {
    const on = (e) => {
      if (e.detail?.project !== project.id) return;
      saveDraft(e.detail.text);
      setTimeout(() => listRef.current?.closest('.pj-chat')?.querySelector('textarea')?.focus(), 0);
    };
    window.addEventListener('cw-pj-draft', on);
    return () => window.removeEventListener('cw-pj-draft', on);
  }, [project.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const threads = useMemo(() => Object.fromEntries(project.threads.map((t) => [t.id, t])), [project.threads]);
  const decisions = useMemo(() => Object.fromEntries(project.decisions.map((d) => [d.id, d])), [project.decisions]);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [project.feed.length, project.coordinatorBusy]);
  const saveDraft = (v) => {
    setText(v);
    try {
      localStorage.setItem(`cw.pj.draft.${project.id}`, v);
    } catch {}
  };
  const uploading = images.uploading;
  const [quote, setQuote] = useState([]); // passages picked with select-to-reply, one card each
  const taRef = useRef(null);
  const post = (t) => api(`/api/cprojects/${project.id}/messages`, { method: 'POST', body: { text: t } });
  const commands = useCoordinatorCommands(project.id, project.threads.length, /^\s*\//.test(text));
  const slash = useSlashMenu({ commands, text, setText: saveDraft, taRef });
  // /claude-ui:why and /model run here; a skill goes to Claude, who hands it to a thread to run.
  const runLocal = async (v) => {
    const c = parseSlash(v);
    if (!c || images.pasted.length) return false;
    if (c.name === 'claude-ui:why' || (c.name === 'why' && !commands.some((x) => x.name === 'why' && !x.local))) {
      if (!project.coordinatorId) return false;
      const s = await askWhy(project.coordinatorId, c.args, { title: 'Ask about this project', what: 'the coordinator' });
      if (s) onSelect(s.id, s);
      return true;
    }
    const own = commands.some((x) => x.name === 'teams' && !x.local);
    const every = teamsUpdateCommand(v, own);
    if (every !== null) {
      await updatesProject(project.id, every);
      reload();
      return true;
    }
    const teams = teamsCommand(v, own);
    if (teams !== null) {
      await api(`/api/cprojects/${project.id}/teams`, { method: 'POST', body: { on: teams } });
      reload();
      return true;
    }
    if (c.name === 'model' && c.args && !/\s/.test(c.args)) {
      await api(`/api/cprojects/${project.id}`, { method: 'PATCH', body: { models: { coordinator: { model: c.args === 'default' ? '' : c.args } } } });
      reload();
      return true;
    }
    return false;
  };
  const send = async () => {
    const t = images.attach(text);
    if ((!t && !quotesHaveNote(quote)) || sending || uploading) return;
    slash.close();
    setSending(true);
    try {
      if (!quote.length && (await runLocal(text))) {
        saveDraft('');
        setSending(false);
        return;
      }
    } catch (e) {
      onError(e);
      setSending(false);
      return;
    }
    try {
      await post(withQuote(quote, t));
      setQuote([]);
      saveDraft('');
      images.clear();
      stick.current = true;
    } catch (e) {
      onError(e);
    }
    setSending(false);
  };
  // A thread's result shows once: when Claude relays it in the chat afterwards, the raw post is hidden.
  // An ack (Claude handing work to the thread) is labeled with the thread too, but relays nothing.
  const relayed = new Map();
  for (const e of project.feed) if (e.type === 'chat.post' && !e.body?.ack) for (const tid of aboutIds(e.body)) relayed.set(tid, e.ts);
  // A thread answering the user who is talking to it in that thread stays in the thread: the chat
  // would otherwise mirror the whole side conversation (the coordinator isn't told either).
  const items = project.feed.filter(
    (e) => !(e.type === 'decision.answered' || e.type === 'decision.withdrawn') && !(e.type === 'thread.post' && (e.body?.inThread || (e.body?.kind === 'result' && relayed.get(e.thread) >= e.ts)))
  );
  const cm = project.settings.models.coordinator;
  return (
    <div className="pj-chat">
      <div
        className="messages"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="messages-inner">
          {items.length === 0 && (
            <div className="pj-intro">
              <div className="pj-intro-title">{project.name}</div>
              <p className="muted">{project.goal || 'Tell Claude what you want done. Each piece of work gets its own thread, running in parallel in its own worktrees; follow-ups go to the thread that did the work.'}</p>
              <div className="pj-starters">
                {STARTERS.map(([label, prompt]) => (
                  <button key={label} className="pj-starter" onClick={() => (saveDraft(prompt), listRef.current?.closest('.pj-chat')?.querySelector('textarea')?.focus())}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {items.map((e) => (
            <FeedItem key={e.id} e={e} project={project} threads={threads} decisions={decisions} onSelect={openThread} onError={onError} openDoc={openDoc} shownDoc={shownDoc} />
          ))}
          {(project.coordinatorBusy || project.coordinator?.queued > 0) && (
            <div className="pj-typing">
              <Spinner /> {project.coordinatorBusy ? 'Working…' : project.paused ? (project.paused.auth ? 'Waits until you log in and resume' : 'Waits until you resume') : 'Will read this shortly…'}
            </div>
          )}
        </div>
      </div>
      <QuoteReply
        listRef={listRef}
        onSend={(t) => {
          stick.current = true;
          post(t).catch(onError);
        }}
        onQuote={(q) => {
          setQuote((qs) => [...qs, q]);
          taRef.current?.focus(); // inside the tap, so phones open the keyboard
        }}
      />
      <div className="pj-composer2">
        <div className="pj-composer-box">
          {slash.menu}
          <QuoteCards quotes={quote} onRemove={(i) => setQuote((qs) => qs.filter((_, j) => j !== i))} />
          <ImageThumbs images={images} />
          <textarea
            ref={taRef}
            rows={1}
            value={text}
            placeholder={commands.length > COORDINATOR_LOCAL_COMMANDS.length ? 'Ask Claude a question or start a task…  (/ for skills)' : 'Ask Claude a question or start a task…'}
            onChange={(e) => {
              saveDraft(e.target.value);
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
          <AttachImageButton images={images} />
          <button className="pjp-send" onClick={send} disabled={(!text.trim() && !images.pasted.length && !quotesHaveNote(quote)) || sending || uploading} aria-label="Send">
            ↵
          </button>
        </div>
        <div className="pj-composer-foot">
          <span className="muted small">
            {project.running} thread{project.running === 1 ? '' : 's'} running · ${project.usage.total.toFixed(2)}
          </span>
          <span className="spacer" />
          <ModelMenu
            className="pj-model-chip"
            align="right"
            value={cm.model}
            active={project.coordinator?.context?.model}
            title="Coordinator model"
            onPick={(id) => api(`/api/cprojects/${project.id}`, { method: 'PATCH', body: { models: { coordinator: { model: id } } } }).then(reload).catch(onError)}
            note={
              <>
                Applies from Claude's next turn, in the same conversation. The coordinator runs at {cm.effort ? `${EFFORT_NAME[cm.effort] || cm.effort} effort` : 'default effort'} to route requests and answer quickly.{' '}
                <button type="button" className="linklike" onClick={onModels}>
                  Project models
                </button>
              </>
            }
          />
          <ProjectUsageRing project={project} context={project.coordinator?.context} onOpenThread={openThread} onFullUsage={onFullUsage} />
        </div>
      </div>
    </div>
  );
}

/**
 * The project chat's / menu. The coordinator only directs work (no files, shell or session of the
 * repo), so it offers what makes sense there: asking why something went wrong, switching the
 * coordinator's model, and the user's, repo's and plugins' skills and commands, which Claude hands to
 * a thread that runs them for real. The CLI's own session commands (/compact, /context, /clear…) are
 * left out: their output would land in the coordinator's hidden work log, not in this chat.
 */
const COORDINATOR_LOCAL_COMMANDS = [
  { name: 'claude-ui:why', description: "Ask why something in this project didn't work as expected, in a read-only helper chat that sees claude-ui's code, logs and the coordinator's history", argumentHint: '<what went wrong>', local: true },
  { name: 'model', description: "Switch the coordinator's model (threads keep theirs)", argumentHint: '<model>', local: true },
  { ...TEAMS_COMMAND, description: "Follow the project chat in Teams: the coordinator's posts go to the project's Teams thread (/teams off stops)", local: true },
];
const HANDED_NOTE = 'Claude hands this to a thread, which runs it.';

// Fetched again each time a "/" opens the menu, so a plugin installed meanwhile shows.
function useCoordinatorCommands(projectId, threadCount, asking) {
  const [list, setList] = useState([]);
  // Counts each time the menu opens: fetched then, not when it closes.
  const [opened, setOpened] = useState(0);
  useEffect(() => {
    if (asking) setOpened((n) => n + 1);
  }, [asking]);
  useEffect(() => {
    let stop = false;
    api(`/api/cprojects/${projectId}/commands`)
      .then((r) => !stop && setList(r.commands || []))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [projectId, threadCount, opened]);
  return useMemo(() => {
    // A /teams skill of the user's own wins; ours is then /claude-ui:teams (as in a chat).
    const local = list.some((c) => c.name === 'teams') ? COORDINATOR_LOCAL_COMMANDS.map((l) => (l.name === 'teams' ? { ...l, name: 'claude-ui:teams' } : l)) : COORDINATOR_LOCAL_COMMANDS;
    return [...local, ...list.filter((c) => !local.some((l) => l.name === c.name)).map((c) => ({ ...c, note: HANDED_NOTE }))];
  }, [list]);
}

const STARTERS = [
  ['Explain this repo', 'What does this repo do?'],
  ['Make a plan', 'Make a plan for '],
  ['Pick up recent work', 'Look at the recent commits and open branches and tell me what is in progress.'],
];

const EFFORT_NAME = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max' };

const aboutIds = (b) => (b?.abouts?.length ? b.abouts : b?.about ? [b.about] : []);
const isWorking = (t) => t.status === 'working' || t.status === 'queued';

const WorkingDots = () => (
  <span className="pj-dots" aria-label="working">
    <i />
    <i />
    <i />
  </span>
);

// The thread(s) a post is about, under the post. One thread: its title, with animated dots while it works.
// Several: "N threads", and hovering or clicking lists each with its state; a row opens that thread.
function AboutLabel({ ids, threads, onSelect }) {
  const list = ids.map((id) => threads[id]).filter(Boolean);
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const hover = useRef(null);
  useDismiss(open, () => setOpen(false), root);
  if (!list.length) return null;
  if (list.length === 1) {
    const t = list[0];
    return (
      <button className={`pj-about${isWorking(t) ? ' working' : ''}`} onClick={() => onSelect(t.id)} title={isWorking(t) ? `${t.title} is working` : t.title}>
        <span className="hook">╰</span> {t.title}
        {isWorking(t) && <WorkingDots />}
      </button>
    );
  }
  const show = (v) => {
    clearTimeout(hover.current);
    hover.current = setTimeout(() => setOpen(v), v ? 120 : 250);
  };
  return (
    <div className="menu-wrap pj-about-wrap" ref={root} onMouseEnter={() => matchMedia('(hover: hover)').matches && show(true)} onMouseLeave={() => matchMedia('(hover: hover)').matches && show(false)}>
      <button className={`pj-about${list.some(isWorking) ? ' working' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => (clearTimeout(hover.current), setOpen((o) => !o))}>
        <span className="hook">╰</span> {list.length} threads
        {list.some(isWorking) && <WorkingDots />}
      </button>
      {open && (
        <Menu place="up" className="pj-about-pop">
          {list.map((t) => (
            <button key={t.id} role="menuitem" onClick={() => (setOpen(false), onSelect(t.id))} title={`${t.title} · ${t.statusLabel || STATUS_LABEL[t.status] || t.status}`}>
              <span className="pj-about-st">{isWorking(t) ? <WorkingDots /> : <StatusIcon status={t.status === 'idle' ? 'resolved' : t.status} />}</span>
              <span className="pj-about-title">{t.title}</span>
            </button>
          ))}
        </Menu>
      )}
    </div>
  );
}

function FeedItem({ e, project, threads, decisions, onSelect, onError, openDoc, shownDoc }) {
  const b = e.body || {};
  switch (e.type) {
    case 'artifact.published':
      // A page a thread (or Claude here) published: opens in the project's side panel.
      return (
        <div className={`pj-activity pj-activity-art`}>
          <AboutLabel ids={e.thread ? [e.thread] : []} threads={threads} onSelect={onSelect} />
          <PublishedCard body={b} by={e.thread ? null : 'Claude'} shown={shownDoc === publishedDoc(b).key} onOpen={openDoc} />
        </div>
      );
    case 'user.message': {
      return (
        <EditableUserMessage projectId={project.id} e={e} className="msg user" who="Claude" onError={onError}>
          {e.from?.kind === 'desktop' && <div className="from-label">From Claude Desktop</div>}
          <div className="bubble">
            <TextWithImages projectId={project.id} project={project} text={b.text} onOpen={shownDoc ? openDoc : undefined} />
          </div>
          <Reactions list={project.reactions[e.id]} />
        </EditableUserMessage>
      );
    }
    case 'chat.post':
      return (
        <div className="msg assistant pj-post">
          <Md text={b.text} onThread={(id) => threads[id] && onSelect(id)} />
          <Edited at={b.edited} />
          <PostAttachments project={project} attachments={b.attachments} onOpen={openDoc} />
          <AboutLabel ids={aboutIds(b)} threads={threads} onSelect={onSelect} />
        </div>
      );
    case 'thread.started': {
      const t = threads[e.thread];
      if (!t) return null;
      return (
        <button className="pj-started" onClick={() => onSelect(t.id)}>
          <StatusIcon status={t.status} />
          <span className="pj-started-what">{b.adopted ? 'Moved in' : e.from?.kind === 'user' ? 'You started' : t.sideOf ? 'Side question' : 'Started'}</span>
          <span className="pj-started-title">{t.title}</span>
          {threadPrs(t).map((pr, _, all) => (
            <PrChip key={pr.url} pr={pr} repo={repoLabels(all).get(pr.url)} />
          ))}
        </button>
      );
    }
    case 'thread.suggested': {
      const sg = project.suggestions?.find((x) => x.id === b.id);
      return <SuggestionCard projectId={project.id} suggestion={sg} threadTitle={sg?.answer?.thread ? threads[sg.answer.thread]?.title : ''} onError={onError} onOpenThread={onSelect} />;
    }
    case 'suggestion.answered':
      return null;
    case 'decision.requested':
      return <DecisionCard projectId={project.id} decision={decisions[b.id]} threadTitle={threads[e.thread]?.title} onError={onError} onOpenThread={onSelect} />;
    case 'thread.post':
      return (
        <div className={`pj-activity kind-${b.kind}`}>
          <AboutLabel ids={e.thread ? [e.thread] : []} threads={threads} onSelect={onSelect} />
          <div>
            {b.kind !== 'result' && <span className={`pk pk-${b.kind}`}>{b.kind}</span>} <ActivityText text={b.text} /> <Edited at={b.edited} />
          </div>
          <PostAttachments project={project} attachments={b.attachments} onOpen={openDoc} />
        </div>
      );
    case 'thread.resolved':
      return (
        <div className="pj-notice">
          ✓ {threads[e.thread]?.title || 'A thread'} resolved{b.auto ? ` (${b.auto})` : e.from?.kind === 'user' ? ' by you' : ''}
        </div>
      );
    case 'project.paused':
      return <div className="pj-notice warn">{b.reason}</div>;
    case 'project.resumed':
      return <div className="pj-notice">Resumed</div>;
    case 'turn.failed': {
      const who = b.session === project.coordinatorId ? 'Claude' : threads[b.session]?.title || 'A thread';
      return (
        <div className="pj-notice warn">
          {who} couldn't finish: {b.text}
        </div>
      );
    }
    case 'limit.hit':
      return <div className="pj-notice warn">Usage limit reached; work continues at {new Date(b.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>;
    case 'limit.reset':
      return <div className="pj-notice">Usage limit reset; continuing</div>;
    case 'policy.changed':
      return (
        <div className="pj-notice">
          Settings changed by the coordinator: {b.policy.proactivity} updates{b.reason ? ` (${b.reason})` : ''}
        </div>
      );
    case 'coordinator.rotated':
      // An automatic reset is housekeeping the user can't act on; only a restart they asked for shows.
      return b.manual ? <div className="pj-notice">Coordinator restarted</div> : null;
    case 'notice':
      return <div className="pj-notice">{b.text}</div>;
    case 'memory.changed':
      return <MemoryUpdate body={b} ts={e.ts} />;
    case 'pr.updated':
      if (b.quiet) return null;
      return (
        <div className={`pj-notice ${b.wake ? 'warn' : ''}`}>
          <button className="linklike" onClick={() => onSelect(e.thread)}>
            {threads[e.thread]?.title || 'Thread'}
          </button>
          : {b.summary}{' '}
          {b.pr?.url && (
            <a href={b.pr.url} target="_blank" rel="noreferrer">
              open
            </a>
          )}
        </div>
      );
    default:
      return null;
  }
}

function ActivityText({ text }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 220;
  if (open) return <Md text={text} />;
  return (
    <span className="pj-activity-text" onClick={() => long && setOpen(true)}>
      {long ? text.slice(0, 220) + '…' : text}
    </span>
  );
}

function Reactions({ list }) {
  if (!list?.length) return null;
  return (
    <div className="pj-reactions">
      {list.map((r, i) => (
        <span key={i} title={r.by?.kind}>
          {r.emoji}
        </span>
      ))}
    </div>
  );
}

function NewThreadDialog({ project, onClose, onError, onDone }) {
  const [title, setTitle] = useState('');
  const [brief, setBrief] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api(`/api/cprojects/${project.id}/threads`, { method: 'POST', body: { title, brief } });
      onDone?.(r?.thread?.id);
      onClose();
    } catch (err) {
      onError(err);
    }
    setBusy(false);
  };
  return (
    <Modal as="form" onSubmit={submit} onClose={onClose}>
      <ModalHead title="New thread" onClose={onClose} />
      <ModalBody className="fields">
        <label>
          Title
          <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Fix Safari export button" />
        </label>
        <label>
          Brief
          <Textarea rows={6} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="What should this thread do? Goal, what's known, what done looks like." />
        </label>
        <div className="muted small">Runs with {project.settings.models.thread.model || 'the default model'} in its own worktrees, made in each repo it edits. The coordinator hears about its results.</div>
      </ModalBody>
      <ModalFoot>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!title.trim() || !brief.trim() || busy}>
          Start thread
        </Button>
      </ModalFoot>
    </Modal>
  );
}

// ---------------------------------------------------------------- thread bar (above a thread's chat)
// Set by the bar's "decisions waiting" chip: the Conversation scrolls to that open card (or the first)
// instead of the bottom once its feed is on screen.
let focusDecisionNext = false; // false, true (the first open card) or a decision id
function focusOpenDecision(root = document) {
  const id = focusDecisionNext;
  focusDecisionNext = false; // one try: a stale flag must not hijack a later scroll to the bottom
  const card = (typeof id === 'string' && root.querySelector(`.pj-conversation .pj-decision[data-dec="${CSS.escape(id)}"]`)) || root.querySelector('.pj-conversation .pj-decision[data-open]');
  if (!card) return false;
  card.scrollIntoView({ block: 'start' });
  card.classList.add('flash');
  setTimeout(() => card.classList.remove('flash'), 1200);
  return true;
}
export function ThreadBar({ session, onSelect, onError, view = 'log', setView }) {
  const [project] = useProject(session.cproject, onError);
  const [open, setOpen] = useState(false);
  // Open decisions sit behind a compact chip: as full cards they filled the view above the log.
  const [decOpen, setDecOpen] = useState(!setView); // no Conversation to jump to: show the cards, collapsible
  // With a Conversation: the chip opens a list of every open card; picking one scrolls to it.
  const [decList, setDecList] = useState(false);
  const decRoot = useRef(null);
  useDismiss(decList, () => setDecList(false), decRoot);
  if (!project) return null;
  const isCoord = project.coordinatorId === session.id;
  const t = project.threads.find((x) => x.id === session.id);
  const decisions = project.decisions.filter((d) => d.thread === session.id && !d.answer);
  const back = () => (location.hash = `p=${project.id}${isCoord ? '' : `&t=${session.id}`}`);
  if (isCoord)
    return (
      <div className="pj-threadbar">
        <button className="linklike" onClick={back}>
          ◂ {project.name}
        </button>
        <span className="muted small">Coordinator work log: everything the coordinator did. Talk to it in the project chat.</span>
      </div>
    );
  if (!t) return null;
  // The cards live in the Conversation, where they were posted: go there and scroll to this one (true: the first open one).
  const goToDecision = (id) => {
    focusDecisionNext = id;
    if (view === 'conversation') focusOpenDecision();
    else setView('conversation');
  };
  return (
    <div className="pj-threadbar-wrap">
      <div className="pj-threadbar">
        <button className="linklike" onClick={back}>
          ◂ {project.name}
        </button>
        <StatusPill status={t.status} stuck={t.stuck} needsYou={t.needsYou} background={t.backgroundOnly ? t.background : 0} />
        {t.progress && (
          <button className="linklike small" onClick={() => setOpen((o) => !o)}>
            {t.checklist?.title || 'Checklist'} {t.progress.done}/{t.progress.total} {open ? '▾' : '▸'}
          </button>
        )}
        {decisions.length > 0 && (
          <span className="menu-wrap" ref={decRoot}>
            <button
              className="pj-dec-chip"
              aria-haspopup={setView && decisions.length > 1 ? 'menu' : undefined}
              aria-expanded={setView ? (decisions.length > 1 ? decList : undefined) : decOpen}
              title={setView ? (decisions.length > 1 ? 'See every open decision and go to one' : 'Go to the open decision in the Conversation') : decOpen ? 'Hide the open decisions' : 'Show the open decisions'}
              onClick={() => {
                if (!setView) return setDecOpen((o) => !o);
                if (decisions.length > 1) return setDecList((o) => !o);
                goToDecision(true);
              }}
            >
              {decisions.length === 1 ? '1 decision' : `${decisions.length} decisions`} waiting {setView ? (decisions.length > 1 ? (decList ? '▴' : '▾') : '›') : decOpen ? '▾' : '▸'}
            </button>
            {decList && setView && decisions.length > 1 && (
              <Menu place="down" className="pj-dec-pop" aria-label="Open decisions">
                {[...decisions]
                  .sort((a, b) => a.ts - b.ts)
                  .map((d) => (
                    <button key={d.id} type="button" role="menuitem" onClick={() => (setDecList(false), goToDecision(d.id))}>
                      <span className="menu-label">
                        {d.question}
                        <span className="desc">
                          Asked {timeAgo(d.ts)}
                          {d.irreversible ? " · can't be undone" : ''}
                        </span>
                      </span>
                    </button>
                  ))}
              </Menu>
            )}
          </span>
        )}
        <span className="spacer" />
        <Button size="sm" variant="ghost" title="Ask a quick question in a side thread that starts from this conversation, without interrupting it" onClick={async () => {
            const q = await promptDialog('Side question', '', { ok: 'Ask', placeholder: 'What do you want to know?' });
            if (!q?.trim()) return;
            try {
              const r = await api(`/api/cprojects/${project.id}/threads/${t.id}/side`, { method: 'POST', body: { question: q } });
              onSelect?.(r.thread.id);
            } catch (e) {
              onError(e);
            }
          }}>
          Side question
        </Button>
        {setView && (
          <Segmented
            value={view}
            onChange={setView}
            options={[
              ['conversation', 'Conversation'],
              ['log', 'Work log'],
            ]}
          />
        )}
        {t.status !== 'resolved' ? (
          <Button size="sm" variant="ghost" onClick={() => api(`/api/cprojects/${project.id}/threads/${t.id}/resolve`, { method: 'POST' }).catch(onError)}>
            Resolve
          </Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => api(`/api/cprojects/${project.id}/threads/${t.id}/reopen`, { method: 'POST' }).catch(onError)}>
            Reopen
          </Button>
        )}
      </div>
      {open && t.checklist && (
        <div className="pj-threadbar-cl">
          {t.checklist.steps.map((s, i) => (
            <div key={i} className={`cl-step ${s.status}${s.status === 'in_progress' && t.status !== 'working' ? ' still' : ''}`}>
              <span className="cl-mark">{s.status === 'completed' ? '✓' : s.status === 'in_progress' ? (t.status === 'working' ? '✱' : '◌') : '○'}</span>
              {s.step}
            </div>
          ))}
        </div>
      )}
      {!setView && decOpen && decisions.length > 0 && (
        <div className="pj-threadbar-dec">
          {decisions.map((d) => (
            <DecisionCard key={d.id} projectId={project.id} decision={d} threadTitle={t.title} onError={onError} />
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- sidebar list
/** A project's icon: its emoji or first letter on its color, like Desktop's project icons. */
export function ProjectIcon({ project, size = 'sm' }) {
  const icon = (project.icon || '').trim();
  // An emoji shows on its own (one of them); letters sit on the project's color.
  const emoji = /\p{Extended_Pictographic}/u.test(icon);
  const text = emoji ? [...new Intl.Segmenter().segment(icon)][0].segment : icon.slice(0, 2) || (project.name.trim()[0] || '◈').toUpperCase();
  return (
    <span className={`pj-ic c-${project.color || 'orange'} ${size} ${emoji ? 'emoji' : ''} ${text.length > 1 && !emoji ? 'two' : ''}`} aria-hidden="true">
      {text}
    </span>
  );
}

export function ProjectList({ projects, activeId, onOpen, onNew, onError, onDeleted }) {
  const [menu, setMenu] = useState(null);
  const ref = useRef(null);
  useDismiss(!!menu, () => setMenu(null), ref);
  const shown = projects.filter((p) => !p.archived).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.lastActivity - a.lastActivity);
  const patch = (p, body) => api(`/api/cprojects/${p.id}`, { method: 'PATCH', body }).catch(onError);
  const act = async (p, a) => {
    setMenu(null);
    if (a === 'window') window.open(`${location.pathname}#p=${p.id}`, '_blank', 'noopener');
    else if (a === 'pin') patch(p, { pinned: !p.pinned });
    else if (a === 'unread') patch(p, { unread: true });
    else if (a === 'teams') api(`/api/cprojects/${p.id}/teams`, { method: 'POST', body: { on: !p.teams } }).catch(onError);
    else if (a === 'teams-updates') {
      if (p.teamsEvery) return updatesProject(p.id, 0).catch(onError);
      const n = await askUpdateEvery(promptDialog).catch((e) => (onError(e), null));
      if (n) updatesProject(p.id, n).catch(onError);
    }
    else if (a === 'rename') {
      const name = await promptDialog('Rename project', p.name);
      if (name?.trim()) patch(p, { name: name.trim() });
    } else if (a === 'settings') onOpen(p.id, 'settings');
    else if (a === 'archive') patch(p, { archived: true });
    else if (a === 'delete') {
      if (!(await confirmDialog(`Delete "${p.name}"? Its threads stay as archived chats; the project chat, memory and library are deleted.`, { title: 'Delete project', ok: 'Delete', danger: true }))) return;
      api(`/api/cprojects/${p.id}`, { method: 'DELETE' })
        .then(() => p.id === activeId && onDeleted?.())
        .catch(onError);
    }
  };
  // Shortcut letters while a row's menu is open, like the desktop app.
  useEffect(() => {
    if (!menu) return;
    const p = projects.find((x) => x.id === menu);
    const onKey = (e) => {
      const a = { o: 'window', p: 'pin', u: 'unread', r: 'rename', s: 'settings', a: 'archive', d: 'delete' }[e.key.toLowerCase()];
      if (e.key === 'Escape') setMenu(null);
      else if (a && p && !e.metaKey && !e.ctrlKey && !e.altKey) (e.preventDefault(), act(p, a));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className="group pj-sidebar" ref={ref}>
      <div className="group-head">
        <span className="gname section-like">Projects</span>
        <IconButton title="New project" onClick={onNew}>
          +
        </IconButton>
      </div>
      {shown.map((p) => (
        <div
          key={p.id}
          role="button"
          tabIndex={0}
          className={`session-row ${p.id === activeId ? 'active' : ''} ${menu === p.id ? 'menu-open' : ''}`}
          onClick={() => onOpen(p.id)}
          onKeyDown={(e) => e.key === 'Enter' && onOpen(p.id)}
          onContextMenu={(e) => (e.preventDefault(), setMenu(p.id))}
          title={p.goal || p.name}
        >
          <ProjectIcon project={p} />
          <span className={`sname ${p.unread ? 'unread' : ''}`}>{p.name}</span>
          {p.attention > 0 ? <span className="count">{p.attention}</span> : p.unread ? <span className="dot attn" title="Unread" /> : p.coordinatorBusy || p.counts?.working ? <span className="dot busy" title={!p.coordinatorBusy && p.backgroundThreads && p.backgroundThreads === p.counts?.working ? 'Working in the background' : 'Working'} /> : <span className="when">{timeAgo(p.lastActivity)}</span>}
          <span className="menu-wrap row-menu" onClick={(e) => e.stopPropagation()}>
            <IconButton title="More" onClick={() => setMenu(menu === p.id ? null : p.id)}>
              ⋯
            </IconButton>
            {menu === p.id && (
              <Menu place="down">
                <button onClick={() => act(p, 'window')}>
                  Open in new window <kbd>O</kbd>
                </button>
                <div className="sep" />
                <button onClick={() => act(p, 'pin')}>
                  {p.pinned ? 'Unpin' : 'Pin'} <kbd>P</kbd>
                </button>
                <button onClick={() => act(p, 'unread')}>
                  Mark as unread <kbd>U</kbd>
                </button>
                <button onClick={() => act(p, 'rename')}>
                  Rename <kbd>R</kbd>
                </button>
                <button onClick={() => act(p, 'teams')}>{p.teams ? 'Stop following in Teams' : 'Follow in Teams'}</button>
                <button onClick={() => act(p, 'teams-updates')}>{p.teamsEvery ? `Stop Teams updates (every ${p.teamsEvery} min)` : 'Teams status updates…'}</button>
                <div className="sep" />
                <button onClick={() => act(p, 'settings')}>
                  Settings <kbd>S</kbd>
                </button>
                <div className="sep" />
                <button onClick={() => act(p, 'archive')}>
                  Archive <kbd>A</kbd>
                </button>
                <button className="danger" onClick={() => act(p, 'delete')}>
                  Delete <kbd>D</kbd>
                </button>
              </Menu>
            )}
          </span>
        </div>
      ))}
      {shown.length === 0 && (
        <button className="pj-new-row" onClick={onNew}>
          New project…
        </button>
      )}
    </div>
  );
}

export { STATUS_LABEL };
export { Pill };

// ---------------------------------------------------------------- a thread's Conversation (posts, not tool calls)
export function ThreadConversation({ session, onSelect, onError }) {
  const [project] = useProject(session.cproject, onError);
  const { openArtifact } = useContext(ChatCtx);
  const [feed, setFeed] = useState(null);
  const ref = useRef(null);
  useEffect(() => {
    if (!project) return;
    api(`/api/cprojects/${project.id}/threads/${session.id}/feed`)
      .then((r) => setFeed(r.feed))
      .catch(onError);
  }, [project?.lastActivity, session.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!ref.current) return;
    if (focusDecisionNext && feed && focusOpenDecision(ref.current)) return;
    ref.current.scrollTop = ref.current.scrollHeight;
  }, [feed?.length]);
  if (!project || !feed)
    return (
      <div className="messages">
        <div className="messages-inner">
          <Spinner />
        </div>
      </div>
    );
  const decisions = Object.fromEntries(project.decisions.map((d) => [d.id, d]));
  const t = project.threads.find((x) => x.id === session.id);
  return (
    <div className="messages pj-conversation" ref={ref}>
      <div className="messages-inner">
        <div className="muted small">Your messages, the thread's posts and its cards. Tool calls and edits are in the Work log.</div>
        {feed.map((e) => {
          const b = e.body || {};
          if (e.type === 'thread.started')
            return (
              <div key={e.id} className="msg user from-session">
                <div className="from-label">Brief from {e.from?.kind === 'user' ? 'you' : e.from?.kind === 'desktop' ? 'Claude Desktop' : 'the coordinator'}</div>
                <div className="bubble">{b.brief}</div>
              </div>
            );
          if (e.type === 'user.message')
            return (
              <EditableUserMessage key={e.id} projectId={project.id} e={e} className="msg user" who="the thread" onError={onError}>
                <div className="bubble">{b.text}</div>
              </EditableUserMessage>
            );
          if (e.type === 'session.message')
            return e.from?.id === session.id ? (
              <div key={e.id} className="msg assistant">
                <div className="pj-who">To the coordinator · {timeAgo(e.ts)}</div>
                <Md text={b.text} />
              </div>
            ) : (
              <div key={e.id} className="msg user from-session">
                <div className="from-label">From {e.from?.kind === 'desktop' ? 'Claude Desktop' : e.from?.kind === 'thread' ? project.threads.find((x) => x.id === e.from.id)?.title || 'a thread' : 'the coordinator'}</div>
                <div className="bubble">{b.text}</div>
              </div>
            );
          if (e.type === 'thread.post')
            return (
              <div key={e.id} className="msg assistant pj-post">
                <div className="pj-who">
                  <span className={`pk pk-${b.kind}`}>{b.kind}</span> {timeAgo(e.ts)}
                  {b.auto ? ' · from its final reply' : ''}
                </div>
                <Md text={b.text} />
              </div>
            );
          if (e.type === 'decision.requested') return <DecisionCard key={e.id} projectId={project.id} decision={decisions[b.id]} threadTitle={t?.title} onError={onError} />;
          if (e.type === 'pr.updated') return <div key={e.id} className="pj-notice">{b.summary}</div>;
          if (e.type === 'memory.changed') return <MemoryUpdate key={e.id} body={b} ts={e.ts} />;
          if (e.type === 'artifact.published') return <PublishedCard key={e.id} body={b} onOpen={(d) => openArtifact(d.path, d.title)} />;
          if (e.type === 'reminder.set') return <div key={e.id} className="pj-notice">⏰ Snoozed until {new Date(b.at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}{b.note ? `: ${b.note}` : ''}</div>;
          if (e.type === 'reminder.due') return <div key={e.id} className="pj-notice">⏰ Reminder due</div>;
          if (e.type === 'thread.resolved') return <div key={e.id} className="pj-notice">✓ Resolved{b.auto ? ` (${b.auto})` : ''}</div>;
          if (e.type === 'thread.reopened') return <div key={e.id} className="pj-notice">Reopened</div>;
          if (e.type === 'notice') return <div key={e.id} className="pj-notice">{b.text}</div>;
          return null;
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- move a regular chat into a project
export function MoveToProjectDialog({ session, onClose, onError, onMoved }) {
  const [list, setList] = useState(null);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/api/cprojects')
      .then((r) => {
        const open = r.projects.filter((p) => !p.archived);
        setList(open);
        setPick(open[0]?.id || '');
      })
      .catch(onError);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const move = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`/api/cprojects/${pick}/adopt`, { method: 'POST', body: { session: session.id } });
      onMoved?.(pick);
    } catch (err) {
      onError(err);
    }
    setBusy(false);
  };
  return (
    <Modal as="form" onSubmit={move} onClose={onClose}>
      <ModalHead title="Move into a project" onClose={onClose} />
      <ModalBody className="fields">
        {!list ? (
          <Spinner />
        ) : list.length === 0 ? (
          <div className="muted">No projects yet. Create one from the sidebar first.</div>
        ) : (
          <>
            <div className="muted small">"{session.name}" becomes a thread of the project. It keeps its folder, branch and history, and the project's coordinator is told about it.</div>
            {list.map((p) => (
              <label key={p.id} className="pj-move-row">
                <input type="radio" name="pj-move" checked={pick === p.id} onChange={() => setPick(p.id)} /> <b>{p.name}</b> {p.goal && <span className="muted small">{p.goal}</span>}
              </label>
            ))}
          </>
        )}
      </ModalBody>
      <ModalFoot>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" disabled={!pick || busy}>
          Move
        </Button>
      </ModalFoot>
    </Modal>
  );
}
