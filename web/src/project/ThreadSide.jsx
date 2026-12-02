// A project thread's side panel: the same right-hand panel a normal chat has (Changes with the diff,
// opened files, Browser, Terminal), shown next to the thread on the project page so its work can be
// reviewed without opening it as a full chat. On a phone it covers the screen, like a chat's panel.
import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import SidePanel from '../chat/SidePanel.jsx';
import TerminalView from '../TerminalView.jsx';

/**
 * Panel state for the open thread. `side` is null when closed, else { tab, files, split, wide }.
 * Switching threads keeps the panel on Changes or Browser and drops the other thread's file tabs.
 */
export function useThreadSide(threadId) {
  const [side, setSide] = useState(null);
  useEffect(() => {
    setSide((s) => (!s || !threadId ? null : { ...s, tab: s.tab === 'browser' ? 'browser' : 'changes', files: [], split: null }));
  }, [threadId]);
  const open = useCallback((tab) => setSide((s) => ({ files: [], split: null, wide: false, ...s, tab })), []);
  const toggle = useCallback((tab) => setSide((s) => (s?.tab === tab ? null : { files: [], split: null, wide: false, ...s, tab })), []);
  const close = useCallback(() => setSide(null), []);
  const patch = useCallback((p) => setSide((s) => (s ? { ...s, ...(typeof p === 'function' ? p(s) : p) } : s)), []);
  return { side, open, toggle, close, patch };
}

export default function ThreadSide({ project, thread, ctl, sessions = [], onCreate, onError }) {
  const { side, patch, close } = ctl;
  const [sending, setSending] = useState(false);
  if (!side || !thread) return null;
  const tid = thread.id;
  const cwd = thread.cwd || sessions.find((s) => s.id === tid)?.cwd;
  const shell = sessions.find((s) => s.parentId === tid && s.kind === 'shell');
  const termShown = side.tab === 'terminal' || side.split === 'terminal';

  // Commit, Create PR and diff review comments go to the thread as a message from you.
  const onPrompt = async (text) => {
    setSending(true);
    try {
      await api(`/api/cprojects/${project.id}/threads/${tid}/message`, { method: 'POST', body: { text } });
    } catch (e) {
      onError(e);
    }
    setSending(false);
  };
  const openFile = (p) => {
    const rel = cwd && p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p;
    patch((s) => ({ files: s.files.includes(rel) ? s.files : [...s.files, rel].slice(-6), tab: rel }));
  };
  const startTerminal = async () => {
    if (!shell) await onCreate({ cwd, kind: 'shell', parentId: tid, name: `${thread.title} terminal` }, { navigate: false });
  };
  const dropTerminal = () => patch((s) => ({ split: s.split === 'terminal' ? null : s.split, tab: s.tab === 'terminal' ? 'changes' : s.tab }));

  return (
    <SidePanel
      key={tid}
      sessionId={tid}
      tab={side.tab}
      files={side.files}
      onTab={(tab) => patch({ tab })}
      onCloseFile={(f) => patch((s) => ({ files: s.files.filter((x) => x !== f), tab: s.tab === f ? 'changes' : s.tab, split: s.split === f ? null : s.split }))}
      onClose={close}
      refreshKey={thread.lastActivity}
      onOpenFile={openFile}
      onPrompt={onPrompt}
      busy={sending}
      onError={onError}
      wide={side.wide}
      onWide={() => patch((s) => ({ wide: !s.wide }))}
      split={side.split}
      onSplit={(split) => patch({ split })}
      terminal={shell && termShown ? <TerminalView key={shell.id} session={shell} onMenu={() => {}} onError={onError} onDeleted={dropTerminal} /> : null}
      onStartTerminal={cwd ? startTerminal : undefined}
      // The thread's PR bar above its composer already shows the PR.
      prCard={false}
    />
  );
}
