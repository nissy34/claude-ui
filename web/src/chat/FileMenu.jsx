import React, { useEffect, useRef, useState } from 'react';
import { Menu, MenuItem, MenuSeparator } from '../ui/index.jsx';

// Right-click menu for a file path anywhere in a chat (tool cards, Changes, the files list).
// Anyone opens it with openFileMenu(e, sessionId, path); the chat's FileMenu shows it.
export function openFileMenu(e, sessionId, path) {
  if (!path) return;
  e.preventDefault();
  e.stopPropagation();
  window.dispatchEvent(new CustomEvent('cw-file-menu', { detail: { sessionId, path, x: e.clientX, y: e.clientY } }));
}

const copy = (t) => navigator.clipboard?.writeText(t).catch(() => {});

export default function FileMenu({ sessionId, cwd, onOpen, onAttach }) {
  const [at, setAt] = useState(null);
  const ref = useRef(null);
  useEffect(() => {
    const on = (e) => e.detail?.sessionId === sessionId && setAt(e.detail);
    window.addEventListener('cw-file-menu', on);
    return () => window.removeEventListener('cw-file-menu', on);
  }, [sessionId]);
  useEffect(() => {
    if (!at) return;
    const close = (e) => (e.type === 'keydown' ? e.key === 'Escape' : !ref.current?.contains(e.target)) && setAt(null);
    document.addEventListener('mousedown', close);
    window.addEventListener('keydown', close);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', close);
      window.removeEventListener('blur', close);
    };
  }, [at]);
  if (!at) return null;
  const p = at.path.replace(/^root:[^:]+:/, '');
  const abs = /^([a-zA-Z]:)?[\\/]/.test(p) ? p : `${cwd}/${p}`;
  const rel = cwd && abs.startsWith(cwd + '/') ? abs.slice(cwd.length + 1) : p;
  const name = abs.split(/[\\/]/).pop();
  const run = (fn) => () => (setAt(null), fn());
  const x = Math.min(at.x, window.innerWidth - 230);
  const y = Math.min(at.y, window.innerHeight - 220);
  return (
    <div className="menu-wrap file-menu" ref={ref} style={{ position: 'fixed', left: x, top: y, zIndex: 1000 }}>
      <Menu style={{ position: 'static', minWidth: 210 }} aria-label={name}>
        <MenuItem onClick={run(() => onOpen(at.path))}>Open in Files pane</MenuItem>
        <MenuItem hint="Mention it in your message" onClick={run(() => onAttach(`@${rel} `))}>
          Attach as context
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={run(() => copy(abs))}>Copy path</MenuItem>
        <MenuItem onClick={run(() => copy(rel))}>Copy relative path</MenuItem>
        <MenuItem onClick={run(() => copy(name))}>Copy file name</MenuItem>
      </Menu>
    </div>
  );
}
