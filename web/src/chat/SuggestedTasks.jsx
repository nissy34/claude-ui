import React, { useState } from 'react';
import { Button, Checkbox } from '../ui/index.jsx';
import { MODES } from './Composer.jsx';

// Cards for work Claude suggested (the ui MCP's suggest_tasks), like Desktop's suggested tasks:
// Start session (a child chat in the same folder), Options (worktree, permission mode), Start all,
// and Do it here (sent as your message). What was started is remembered in this browser.
const KEY = (id) => `cw.suggested.${id}`;
const load = (id) => {
  try {
    return JSON.parse(localStorage.getItem(KEY(id)) || '{}');
  } catch {
    return {};
  }
};

export default function SuggestedTasks({ item, meta, busy, onCreate, onSend, onOpen }) {
  const tasks = (Array.isArray(item.input?.tasks) ? item.input.tasks : []).filter((t) => t?.title && t?.prompt).slice(0, 5);
  const [done, setDone] = useState(() => load(item.id));
  const [opts, setOpts] = useState(null); // index whose Options are open
  const [worktree, setWorktree] = useState(false);
  const [mode, setMode] = useState(meta.permissionMode || 'default');
  const [starting, setStarting] = useState(null);
  if (!tasks.length) return null;
  const mark = (i, v) =>
    setDone((d) => {
      const next = { ...d, [i]: v };
      try {
        localStorage.setItem(KEY(item.id), JSON.stringify(next));
      } catch {}
      return next;
    });
  const start = async (i) => {
    setStarting(i);
    const t = tasks[i];
    const body = meta.envId
      ? { envId: meta.envId, parentId: meta.id, prompt: t.prompt, name: t.title, worktree, permissionMode: mode, model: meta.model || undefined }
      : { cwd: meta.noFolder ? undefined : worktree ? meta.project || meta.cwd : meta.cwd, noFolder: meta.noFolder || undefined, parentId: meta.id, prompt: t.prompt, name: t.title, worktree, permissionMode: mode, model: meta.model || undefined };
    const s = await onCreate?.(body, { navigate: false });
    setStarting(null);
    if (s) mark(i, s.id);
    setOpts(null);
  };
  const here = (i) => {
    if (onSend(tasks[i].prompt)) mark(i, 'here');
  };
  const open = tasks.map((_, i) => i).filter((i) => !done[i]);
  return (
    <div className="suggested card">
      <div className="suggested-head">
        <span>Suggested {tasks.length > 1 ? 'tasks' : 'task'}</span>
        {open.length > 1 && (
          <Button size="sm" disabled={starting != null} onClick={async () => { for (const i of open) await start(i); }}>
            Start all
          </Button>
        )}
      </div>
      {tasks.map((t, i) => (
        <div key={i} className="suggested-task">
          <div className="suggested-title">{t.title}</div>
          <div className="suggested-prompt muted">{t.prompt}</div>
          {done[i] ? (
            <div className="suggested-done muted">
              {done[i] === 'here' ? (
                'Sent here'
              ) : (
                <>
                  Started ·{' '}
                  <button className="linklike" onClick={() => onOpen?.(done[i])}>
                    open the chat
                  </button>
                </>
              )}
            </div>
          ) : (
            <>
              <div className="suggested-actions">
                <Button size="sm" variant="primary" disabled={starting != null} onClick={() => start(i)}>
                  {starting === i ? 'Starting…' : 'Start session'}
                </Button>
                <Button size="sm" on={opts === i} onClick={() => setOpts(opts === i ? null : i)} aria-expanded={opts === i}>
                  Options
                </Button>
                <Button size="sm" disabled={busy} title={busy ? 'Claude is working: wait for it to finish' : 'Send this to Claude in this chat'} onClick={() => here(i)}>
                  Do it here
                </Button>
              </div>
              {opts === i && (
                <div className="suggested-opts">
                  {!meta.noFolder && (
                    <Checkbox checked={worktree} onChange={setWorktree}>
                      Own worktree
                    </Checkbox>
                  )}
                  <label>
                    Mode{' '}
                    <select value={mode} onChange={(e) => setMode(e.target.value)}>
                      {MODES.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </>
          )}
        </div>
      ))}
    </div>
  );
}
