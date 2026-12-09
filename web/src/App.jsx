import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, wsUrl } from './api.js';
import Login from './Login.jsx';
import Sidebar, { HistoryDialog } from './Sidebar.jsx';
import NewChat from './NewChat.jsx';
import TerminalView from './TerminalView.jsx';
import ChatView from './chat/ChatView.jsx';
import Settings, { Shortcuts } from './Settings.jsx';
import { newChatDefaults } from './prefs.js';
import ArtifactsGallery from './ArtifactsGallery.jsx';
import SigninWindow from './SigninWindow.jsx';
import { setBrowserAvailable } from './chat/McpAuth.jsx';
import Scheduled from './Scheduled.jsx';
import ProjectView, { MoveToProjectDialog, ThreadBar, ThreadConversation } from './project/ProjectView.jsx';
import { NewProjectDialog } from './project/ProjectSettings.jsx';
import Palette, { rememberChat, themeActions } from './Palette.jsx';
import { IconButton } from './ui/index.jsx';

function readHash() {
  const m = location.hash.match(/s=([0-9a-f-]{36})/i);
  return m ? m[1] : null;
}
// #p=<project id>[&tab=overview|settings]: a Project (coordinator chat + threads).
function readProjectHash() {
  const m = location.hash.match(/p=(prj_[\w]+)/);
  const t = location.hash.match(/tab=(\w+)/);
  const th = location.hash.match(/[&#]t=([\w-]+)/);
  return m ? { id: m[1], tab: t ? t[1] : null, thread: th ? th[1] : null } : null;
}

export default function App() {
  const [authed, setAuthed] = useState(null);
  const [sessions, setSessions] = useState([]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const [projects, setProjects] = useState({ root: '', projects: [] });
  const [activeId, setActiveId] = useState(readHash);
  const [projectRoute, setProjectRoute] = useState(readProjectHash);
  const [cprojects, setCprojects] = useState([]);
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('cw.sidebar') === 'hidden';
    } catch {
      return false;
    }
  });
  const [signin, setSignin] = useState(null); // { open, active } for the sign-in window
  const [signinPages, setSigninPages] = useState([]);
  const [signinInfos, setSigninInfos] = useState({});
  const closeSignin = useCallback(() => setSignin(null), []);
  useEffect(() => {
    const show = () => {
      api('/api/signin-pages')
        .then((r) => setSigninPages(r.pages || []))
        .catch(() => {});
      setSignin((s) => ({ open: true, active: s?.active }));
    };
    window.addEventListener('cw-show-signin', show);
    return () => window.removeEventListener('cw-show-signin', show);
  }, []);
  const [dialog, setDialog] = useState(null); // {type:'new'} | {type:'history', path} | {type:'settings'} | {type:'keys'}
  const [toast, setToast] = useState('');
  // "Open Settings" buttons elsewhere (e.g. a chat's gateway error): detail = tab id.
  useEffect(() => {
    const open = (e) => setDialog({ type: 'settings', tab: e.detail || undefined });
    window.addEventListener('cw-open-settings', open);
    return () => window.removeEventListener('cw-open-settings', open);
  }, []);
  const [newKey, setNewKey] = useState(0); // bumps to focus the New chat composer
  const eventsRef = useRef(null);

  const showError = useCallback((e) => {
    if (e?.status === 401) return setAuthed(false);
    setToast(e?.message || String(e));
    setTimeout(() => setToast(''), 5000);
  }, []);

  useEffect(() => {
    api('/api/me').then((r) => setAuthed(r.authed)).catch(() => setAuthed(false));
  }, []);

  const loadProjects = useCallback(() => api('/api/projects').then(setProjects).catch(showError), [showError]);

  // Live session list over a websocket, with reconnect.
  useEffect(() => {
    if (!authed) return;
    loadProjects();
    let closed = false;
    let retry = 500;
    let timer;
    const connect = () => {
      const ws = new WebSocket(wsUrl('/ws/events'));
      eventsRef.current = ws;
      ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.t === 'sessions') setSessions(msg.sessions);
        else if (msg.t === 'cprojects') {
          setCprojects(msg.projects);
          if (msg.changed?.length) window.dispatchEvent(new CustomEvent('cw-cproject-changed', { detail: msg.changed }));
        } else if (msg.t === 'cproject-notify') notifyUser(msg.title, msg.body || '');
        else if (msg.t === 'signin-page') {
          setSigninInfos((m) => ({ ...m, [msg.id]: msg }));
          setSignin({ open: true, active: msg.id });
          notifyUser('Sign-in page opened', `${msg.server || msg.host}${msg.from ? ` · ${msg.from.name}` : ''}`);
        } else if (msg.t === 'signin-pages') setSigninPages(msg.pages || []);
        else if (msg.t === 'saved-logins') window.dispatchEvent(new Event('cw-saved-logins'));
        else if (msg.t === 'error') showError(new Error(msg.error));
        retry = 500;
      };
      ws.onclose = () => {
        if (closed) return;
        const again = () => {
          timer = setTimeout(connect, retry);
          retry = Math.min(retry * 2, 10000);
        };
        api('/api/me')
          .then((r) => (r.authed ? again() : setAuthed(false)))
          .catch(again);
      };
    };
    connect();
    // Presence: while this tab is visible and used, tell the server, so the Teams bridge holds
    // pings while you are at the screen.
    let lastInput = Date.now();
    const onInput = () => (lastInput = Date.now());
    const presence = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastInput < 120_000 && eventsRef.current?.readyState === WebSocket.OPEN) eventsRef.current.send(JSON.stringify({ t: 'presence', tz: Intl.DateTimeFormat().resolvedOptions().timeZone, hash: location.hash }));
    };
    const presenceTimer = setInterval(presence, 30_000);
    for (const e of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(e, onInput, { passive: true });
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        lastInput = Date.now();
        presence();
      }
      if (document.visibilityState === 'visible' && eventsRef.current?.readyState === WebSocket.CLOSED) {
        clearTimeout(timer);
        connect();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('hashchange', presence);
    window.addEventListener('cw-hash', presence);
    api('/api/config')
      .then((c) => setBrowserAvailable(!!c.browser))
      .catch(() => {});
    return () => {
      closed = true;
      clearTimeout(timer);
      clearInterval(presenceTimer);
      for (const e of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.removeEventListener(e, onInput);
      eventsRef.current?.close();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('hashchange', presence);
      window.removeEventListener('cw-hash', presence);
    };
  }, [authed, loadProjects]);

  useEffect(() => {
    const onHash = () => {
      setActiveId(readHash());
      setProjectRoute(readProjectHash());
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Split view: a second chat beside the active one (Alt+click in the sidebar, or the row menu).
  // Clicking a chat in the sidebar changes whichever pane has focus.
  const [split, setSplit] = useState(null); // second chat's id
  const [focusB, setFocusB] = useState(false);
  const splitRef = useRef({});
  splitRef.current = { split, focusB };
  const select = useCallback((id) => {
    // Pane B takes only plain chats; anything else (a terminal, a project thread) opens alone.
    const pick = id && sessionsRef.current.find((x) => x.id === id);
    if (id && splitRef.current.split && splitRef.current.focusB && pick?.kind === 'chat' && !pick.cproject) {
      setSplit(id);
      setDrawer(false);
      return;
    }
    location.hash = id ? `s=${id}` : '';
    setActiveId(id);
    setProjectRoute(null);
    setDrawer(false);
  }, []);
  const openProject = useCallback((id, tab) => {
    location.hash = `p=${id}${tab ? `&tab=${tab}` : ''}`;
    setProjectRoute({ id, tab: tab || null });
    setActiveId(null);
    setDrawer(false);
  }, []);

  const createSession = useCallback(
    async (opts, { navigate = true } = {}) => {
      try {
        const { session } = await api('/api/sessions', { method: 'POST', body: newChatDefaults(opts) });
        setSessions((list) => [session, ...list.filter((s) => s.id !== session.id)]);
        if (navigate) select(session.id);
        return session;
      } catch (e) {
        showError(e);
        return null;
      }
    },
    [select, showError]
  );

  // New chat is the home page (composer with the folder/environment picker under it).
  // A folder (the sidebar's + on a folder group) opens the page with that folder picked, like Desktop.
  const [newPreset, setNewPreset] = useState(null);
  const newChat = useCallback(
    (folder) => {
      setDialog(null);
      select(null);
      setNewPreset(typeof folder === 'string' ? { folder, at: Date.now() } : null);
      setNewKey((k) => k + 1);
    },
    [select]
  );

  const setSidebarHidden = (v) => {
    setCollapsed(v);
    try {
      localStorage.setItem('cw.sidebar', v ? 'hidden' : 'shown');
    } catch {}
  };

  // Ctrl/Cmd+K: search palette, Ctrl/Cmd+B: toggle sidebar, Ctrl/Cmd+,: settings, Ctrl/Cmd+/: shortcuts.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && dialog && (dialog.type === 'settings' || dialog.type === 'keys')) return setDialog(null);
      // Alt+↑/↓: previous or next chat in the sidebar order (Ctrl+Tab belongs to the browser).
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const list = sessions.filter((x) => !x.archived && x.kind !== 'shell' && !x.cproject);
        const i = list.findIndex((x) => x.id === activeId);
        const next = list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length];
        if (next) (e.preventDefault(), select(next.id));
        return;
      }
      // Alt+1…9: the nth chat in the sidebar order. Ctrl+Alt+N: new chat (Ctrl+N is the browser's).
      if (e.altKey && !e.ctrlKey && !e.metaKey && /^Digit[1-9]$/.test(e.code)) {
        const list = sessions.filter((x) => !x.archived && x.kind !== 'shell' && !x.cproject);
        const pick = list[Number(e.code.slice(5)) - 1];
        if (pick) (e.preventDefault(), select(pick.id));
        return;
      }
      if (e.ctrlKey && e.altKey && e.code === 'KeyN' && !e.getModifierState?.('AltGraph')) {
        e.preventDefault();
        newChat();
        return;
      }
      // Ctrl+Alt+W: take the focused chat out of split view.
      if (e.ctrlKey && e.altKey && e.code === 'KeyW' && splitRef.current.split) {
        e.preventDefault();
        const { split: b, focusB: fb } = splitRef.current;
        setSplit(null);
        setFocusB(false);
        if (!fb) select(b);
        return;
      }
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key === ',') {
        e.preventDefault();
        setDialog({ type: 'settings' });
      } else if (e.key === '/') {
        e.preventDefault();
        setDialog({ type: 'keys' });
      } else if (e.key === 'k') {
        e.preventDefault();
        setDialog((d) => (d?.type === 'palette' ? null : { type: 'palette' }));
      } else if (e.key === 'b') {
        e.preventDefault();
        setSidebarHidden(!collapsed);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [collapsed, dialog, sessions, activeId, select, newChat]);

  const active = sessions.find((s) => s.id === activeId) || null;
  const splitChat = split && active?.kind === 'chat' && !active.cproject ? sessions.find((s) => s.id === split && s.kind === 'chat' && s.id !== activeId) || null : null;
  const closeSplit = () => {
    setSplit(null);
    setFocusB(false);
  };
  useEffect(() => rememberChat(active?.id), [active?.id]);

  useEffect(() => {
    const waiting = sessions.filter((s) => !s.cproject && (s.state === 'waiting' || s.attention)).length + cprojects.reduce((n, p) => n + (p.attention || 0), 0);
    document.title = `${waiting ? `(${waiting}) ` : ''}${active ? active.name + ' · ' : ''}Claude Web`;
  }, [active, sessions, cprojects]);

  if (authed === null) return <div className="splash" />;
  if (!authed) return <Login onLogin={() => setAuthed(true)} />;

  const openMenu = () => (window.matchMedia('(max-width: 860px)').matches ? setDrawer(true) : setSidebarHidden(false));
  const common = { onMenu: openMenu, onError: showError, onDeleted: () => select(null) };

  return (
    <div className={`app ${drawer ? 'drawer-open' : ''} ${collapsed ? 'sidebar-collapsed' : ''}`}>
      <Sidebar
        sessions={sessions}
        activeId={activeId}
        splitId={splitChat?.id}
        onSplit={(id) => {
          if (id === activeId) return;
          setSplit(id);
          setFocusB(true);
        }}
        onSelect={select}
        onCreate={createSession}
        onNewChat={newChat}
        onHistory={(path) => setDialog({ type: 'history', path })}
        onSettings={() => (setDrawer(false), setDialog({ type: 'settings' }))}
        onCustomize={() => (setDrawer(false), setDialog({ type: 'settings', tab: 'plugins' }))}
        onArtifacts={() => (setDrawer(false), setDialog({ type: 'artifacts' }))}
        onScheduled={() => (setDrawer(false), setDialog({ type: 'scheduled' }))}
        onSearch={() => (setDrawer(false), setDialog({ type: 'palette' }))}
        cprojects={cprojects}
        activeProjectId={projectRoute?.id}
        onOpenProject={(id, tab) => openProject(id, tab)}
        onNewProject={() => (setDrawer(false), setDialog({ type: 'new-project' }))}
        onError={showError}
        onLogout={async () => {
          await api('/api/logout', { method: 'POST' }).catch(() => {});
          setAuthed(false);
        }}
        onClose={() => setDrawer(false)}
        onCollapse={() => setSidebarHidden(true)}
      />
      <div className="scrim" onClick={() => setDrawer(false)} />
      <main className="main">
        {projectRoute && !active ? (
          <ProjectView key={projectRoute.id} projectId={projectRoute.id} tab={projectRoute.tab} thread={projectRoute.thread} projects={projects} onReloadProjects={loadProjects} sessions={sessions} onSelect={select} onCreate={createSession} onMenu={openMenu} onError={showError} onDeleted={() => select(null)} />
        ) : active && active.kind === 'chat' && splitChat ? (
          <div className="split-chats">
            <div className={`split-pane ${focusB ? '' : 'focused'}`} onMouseDownCapture={() => setFocusB(false)} onFocusCapture={() => setFocusB(false)}>
              <ChatView key={active.id} session={active} sessions={sessions} onSelect={select} onCreate={createSession} onSettings={(tab) => setDialog({ type: 'settings', tab })} focused={!focusB} onMoveToProject={() => setDialog({ type: 'move-project', session: active })} {...common} />
            </div>
            <div className={`split-pane ${focusB ? 'focused' : ''}`} onMouseDownCapture={() => setFocusB(true)} onFocusCapture={() => setFocusB(true)}>
              <div className="split-bar">
                <span className="muted">Split view</span>
                <button
                  className="linklike"
                  title="Show this chat on its own"
                  onClick={() => {
                    const id = splitChat.id;
                    closeSplit();
                    select(id);
                  }}
                >
                  Open alone
                </button>
                <IconButton size="sm" title="Close split view (Ctrl+Alt+W)" aria-label="Close split view" onClick={closeSplit}>
                  ✕
                </IconButton>
              </div>
              <ChatView key={'b' + splitChat.id} session={splitChat} sessions={sessions} onSelect={select} onCreate={createSession} onSettings={(tab) => setDialog({ type: 'settings', tab })} focused={focusB} onMoveToProject={() => setDialog({ type: 'move-project', session: splitChat })} {...common} onDeleted={closeSplit} />
            </div>
          </div>
        ) : active && active.kind === 'chat' ? (
          <ChatView
            key={active.id}
            session={active}
            sessions={sessions}
            onSelect={select}
            onCreate={createSession}
            onSettings={(tab) => setDialog({ type: 'settings', tab })}
            projectBar={active.cproject ? ({ view, setView }) => <ThreadBar session={active} onSelect={select} onError={showError} view={view} setView={active.role === 'thread' ? setView : null} /> : null}
            projectConversation={active.cproject && active.role === 'thread' ? <ThreadConversation session={active} onSelect={select} onError={showError} /> : null}
            onMoveToProject={active.cproject ? null : () => setDialog({ type: 'move-project', session: active })}
            {...common}
          />
        ) : active ? (
          <TerminalView key={active.id} session={active} onCreate={createSession} onSelect={select} {...common} />
        ) : (
          <NewChat
            projects={projects}
            sessions={sessions}
            onCreate={createSession}
            onReloadProjects={loadProjects}
            onError={showError}
            onHistory={(path) => setDialog({ type: 'history', path })}
            onMenu={openMenu}
            missing={!!activeId && sessions.length > 0}
            focusKey={newKey}
            preset={newPreset}
            onManageEnvs={() => setDialog({ type: 'settings', tab: 'environments' })}
            onSettings={(tab) => setDialog({ type: 'settings', tab })}
          />
        )}
      </main>
      {signin?.open && (
        <SigninWindow pages={signinPages} active={signin.active} infos={signinInfos} onPick={(id) => setSignin({ open: true, active: id })} onClose={closeSignin} onError={showError} />
      )}
      {dialog?.type === 'history' && <HistoryDialog path={dialog.path} onCreate={createSession} onClose={() => setDialog(null)} onError={showError} />}
      {dialog?.type === 'settings' && <Settings initialTab={dialog.tab} projects={projects} activeCwd={active?.cwd} onClose={() => setDialog(null)} onError={showError} onKeys={() => setDialog({ type: 'keys' })} />}
      {dialog?.type === 'keys' && <Shortcuts onClose={() => setDialog(null)} />}
      {dialog?.type === 'move-project' && <MoveToProjectDialog session={dialog.session} onClose={() => setDialog(null)} onError={showError} onMoved={() => setDialog(null)} />}
      {dialog?.type === 'new-project' && (
        <NewProjectDialog
          projects={projects}
          onReloadProjects={loadProjects}
          defaultFolder={active?.project && !active.noFolder ? active.project : ''}
          onClose={() => setDialog(null)}
          onError={showError}
          onCreated={(p) => {
            setDialog(null);
            openProject(p.id);
          }}
        />
      )}
      {dialog?.type === 'artifacts' && (
        <ArtifactsGallery
          onClose={() => setDialog(null)}
          onError={showError}
          onOpen={(a) => {
            setDialog(null);
            location.hash = `s=${a.sessionId}&a=${encodeURIComponent(a.path)}`;
            setActiveId(a.sessionId);
          }}
          onOpenChat={(a) => {
            setDialog(null);
            select(a.sessionId);
          }}
        />
      )}
      {dialog?.type === 'palette' && (
        <Palette
          sessions={sessions}
          cprojects={cprojects}
          active={active}
          onClose={() => setDialog((d) => (d?.type === 'palette' ? null : d))}
          onSelect={select}
          onOpenProject={(id) => openProject(id)}
          onOpenArtifact={(a) => {
            location.hash = `s=${a.sessionId}&a=${encodeURIComponent(a.path)}`;
            setActiveId(a.sessionId);
          }}
          onOpenFile={(id, f) => {
            location.hash = `s=${id}&f=${encodeURIComponent(f)}`;
            setActiveId(id);
          }}
          actions={[
            { id: 'new', icon: '＋', label: 'New chat', keywords: 'start create', run: newChat },
            { id: 'new-project', icon: '▣', label: 'New project', keywords: 'create', run: () => setDialog({ type: 'new-project' }) },
            { id: 'artifacts', icon: '◇', label: 'Artifacts', keywords: 'gallery pages reports', run: () => setDialog({ type: 'artifacts' }) },
            { id: 'scheduled', icon: '◷', label: 'Scheduled tasks', keywords: 'cron routine', run: () => setDialog({ type: 'scheduled' }) },
            { id: 'settings', icon: '⚙', label: 'Settings', kbd: 'Ctrl ,', keywords: 'preferences', run: () => setDialog({ type: 'settings' }) },
            { id: 'customize', icon: '⚒', label: 'Customize: plugins, skills and MCP', keywords: 'plugins mcp servers skills', run: () => setDialog({ type: 'settings', tab: 'plugins' }) },
            { id: 'keys', icon: '⌨', label: 'Keyboard shortcuts', kbd: 'Ctrl /', run: () => setDialog({ type: 'keys' }) },
            { id: 'sidebar', icon: '⇤', label: collapsed ? 'Show sidebar' : 'Hide sidebar', kbd: 'Ctrl B', run: () => setSidebarHidden(!collapsed) },
            ...themeActions(),
          ]}
        />
      )}
      {dialog?.type === 'scheduled' && (
        <Scheduled
          projects={projects}
          defaultCwd={active?.project || active?.cwd}
          onClose={() => setDialog(null)}
          onError={showError}
          onOpen={(id) => {
            setDialog(null);
            select(id);
          }}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function notifyUser(title, body) {
  try {
    if ('Notification' in window && Notification.permission === 'granted' && document.hidden) new Notification(title, { body });
  } catch {}
}
