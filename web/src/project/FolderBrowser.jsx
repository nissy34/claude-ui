import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { Button, Checkbox, IconButton, Input, Modal, ModalBody, ModalFoot, ModalHead, Spinner } from '../ui/index.jsx';
import { ClonePanel, FolderIcon, GitIcon } from '../Environments.jsx';

const sep = (p) => (p.includes('\\') && !p.includes('/') ? '\\' : '/');

/** "/a/b/c" -> [{ name: '/', path: '/' }, { name: 'a', path: '/a' }, ...] (Windows drive paths too). */
export function crumbs(p) {
  if (!p) return [];
  const s = sep(p);
  const lead = p.startsWith('/') || p.startsWith('\\') ? s : '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  const out = lead ? [{ name: s, path: s }] : [];
  parts.forEach((name, i) => {
    const path = lead + parts.slice(0, i + 1).join(s);
    out.push({ name, path: i === 0 && /^[A-Za-z]:$/.test(name) ? path + s : path });
  });
  return out;
}

/**
 * Modals render into document.body: the Folders field also sits inside the New project <form>, and a
 * form inside a form breaks. React still bubbles submit through the portal, so stop it here.
 */
function Layer({ children }) {
  return createPortal(<div onSubmit={(e) => e.stopPropagation()}>{children}</div>, document.body);
}

/** Browse the server's folders (the folders root first) and pick one. */
export function FolderBrowser({ start, recent = [], taken = [], onPick, onClose }) {
  const [dir, setDir] = useState(null); // the browse answer for the folder on screen
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState('');
  const [typed, setTyped] = useState(null); // the path box while editing
  const filterRef = useRef(null);
  const seq = useRef(0);

  const go = async (p, opts = {}) => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const r = await api(`/api/folders/browse?path=${encodeURIComponent(p || '')}${(opts.hidden ?? hidden) ? '&hidden=1' : ''}`);
      if (n !== seq.current) return;
      setDir(r);
      if (!opts.keepErr) setErr('');
      setFilter('');
      setTyped(null);
    } catch (e) {
      if (n !== seq.current) return;
      setErr(e.message);
      if (!dir && p) return go('', { keepErr: true }); // a folder that's gone: start at the root instead
    }
    if (n === seq.current) setLoading(false);
  };
  useEffect(() => {
    go(start || '');
  }, []);

  const q = filter.trim().toLowerCase();
  const list = (dir?.dirs || []).filter((d) => !q || d.name.toLowerCase().includes(q));
  const atRoot = dir && dir.path === dir.root;
  const recentShown = atRoot && !q ? recent.filter((r) => !taken.includes(r.path) && !(dir.dirs || []).some((d) => d.path === r.path)).slice(0, 5) : [];
  const isTaken = dir && taken.includes(dir.path);

  const onFilterKey = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (list.length === 1) go(list[0].path);
    } else if (e.key === 'Backspace' && !filter && dir?.parent) {
      e.preventDefault();
      go(dir.parent);
    }
  };

  return (
    <Layer>
      <Modal size="wide" className="fb" onClose={onClose} aria-label="Choose a folder">
        <ModalHead title="Choose a folder" onClose={onClose} />
        <ModalBody className="fb-body">
          <div className="fb-bar">
            <IconButton type="button" onClick={() => dir?.parent && go(dir.parent)} disabled={!dir?.parent} aria-label="Up one folder" title="Up one folder">
              ↑
            </IconButton>
            {typed == null ? (
              <div className="fb-crumbs" role="navigation" aria-label="Folder path" onDoubleClick={() => setTyped(dir?.path || '')} ref={(el) => el && (el.scrollLeft = el.scrollWidth)}>
                {crumbs(dir?.path).map((c, i, a) => (
                  <React.Fragment key={c.path}>
                    {i > 0 && a[i - 1].name !== '/' && a[i - 1].name !== '\\' && <span className="fb-sep">{sep(dir.path)}</span>}
                    <button type="button" className={i === a.length - 1 ? 'on' : ''} onClick={() => go(c.path)}>
                      {c.name}
                    </button>
                  </React.Fragment>
                ))}
              </div>
            ) : (
              <Input
                mono
                size="sm"
                className="fb-path"
                autoFocus
                value={typed}
                aria-label="Go to path"
                onChange={(e) => setTyped(e.target.value)}
                onBlur={() => setTyped(null)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') (e.preventDefault(), go(typed.trim()));
                  if (e.key === 'Escape') (e.preventDefault(), e.stopPropagation(), setTyped(null));
                }}
              />
            )}
            <Button type="button" size="sm" variant="ghost" onClick={() => setTyped(dir?.path || '')} title="Type a path">
              Path…
            </Button>
          </div>
          <div className="fb-quick">
            <Button type="button" size="sm" variant="ghost" on={atRoot} onClick={() => go('')} title={dir?.root}>
              Folders root
            </Button>
            {dir?.home && dir.home !== dir.root && (
              <Button type="button" size="sm" variant="ghost" on={dir.path === dir.home} onClick={() => go(dir.home)} title={dir.home}>
                Home
              </Button>
            )}
            <Input size="sm" ref={filterRef} className="fb-filter" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={onFilterKey} aria-label="Filter folders" />
          </div>
          {err && <div className="pl-warn err">{err}</div>}
          <div className="fb-list" role="listbox" aria-label="Folders">
            {recentShown.length > 0 && (
              <>
                <div className="fb-group">Recently used</div>
                {recentShown.map((r) => (
                  <button type="button" role="option" key={'r' + r.path} className="fb-row" onClick={() => go(r.path)} title={r.path}>
                    {r.git ? <GitIcon /> : <FolderIcon />}
                    <span className="fb-name">{r.name}</span>
                    <span className="fb-sub">{r.path}</span>
                  </button>
                ))}
                <div className="fb-group">In {dir.root}</div>
              </>
            )}
            {list.map((d) => (
              <button type="button" role="option" key={d.path} className="fb-row" onClick={() => go(d.path)} title={d.path}>
                {d.git ? <GitIcon /> : <FolderIcon />}
                <span className="fb-name">{d.name}</span>
                {d.git && <span className="fb-tag">git</span>}
                <span className="fb-go" aria-hidden="true">
                  ›
                </span>
              </button>
            ))}
            {dir && !list.length && <div className="fb-empty muted">{q ? `No folder matches “${filter}”` : 'No folders inside'}</div>}
            {!dir && loading && (
              <div className="fb-empty muted">
                <Spinner /> Loading…
              </div>
            )}
            {dir?.more > 0 && <div className="fb-empty muted">{dir.more} more not shown: filter or type a path</div>}
          </div>
        </ModalBody>
        <ModalFoot className="fb-foot">
          <Checkbox checked={hidden} onChange={(v) => (setHidden(v), dir && go(dir.path, { hidden: v }))}>
            Hidden folders
          </Checkbox>
          <span className="spacer" />
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" variant="primary" disabled={!dir || isTaken} onClick={() => onPick(dir.path)} title={isTaken ? 'Already one of the project folders' : dir?.path}>
            {isTaken ? 'Already added' : 'Use this folder'}
          </Button>
        </ModalFoot>
      </Modal>
    </Layer>
  );
}

/** Clone a git repository into the folders root (same flow as New chat > Clone from git). */
export function CloneDialog({ root, onDone, onClose }) {
  return (
    <Layer>
      <Modal onClose={onClose} className="clone-modal">
        <ModalHead title="Add a git repository" onClose={onClose} />
        <div className="modal-body">
          <ClonePanel root={root} onCancel={onClose} onDone={onDone} />
        </div>
      </Modal>
    </Layer>
  );
}
