// The project page's reader for files and artifacts: published pages, library files, the Context tab.
// On a desktop it is a large popup window floating over the project chat (like the native Claude app),
// and the thread or panel on the right stays usable beside it, so the person keeps reading and talking
// at once. Clicking outside it (over the chat) or Esc closes it. On a phone it covers the screen.
// A tab per opened item; an item opened from a thread's artifact list also steps through that list
// ("1 of 3"), in place.
import React, { useCallback, useEffect, useState } from 'react';
import ArtifactView from '../chat/ArtifactView.jsx';
import { IconButton } from '../ui/index.jsx';

/** Open items ({ key, title, path, url, group? }), the shown one, and where it was opened from. */
export function useProjectDocs() {
  const [docs, setDocs] = useState({ items: [], tab: null, from: 'panel' });
  // Opening an item already open just shows it; the reader keeps at most 6 tabs.
  // from: 'chat' (the project chat) or 'panel' (a thread, the Threads or Context panel).
  const open = useCallback(
    (item, from = 'panel') =>
      setDocs((d) => {
        const at = d.items.findIndex((x) => x.key === item.key);
        // Opened again: `n` takes the reader back to the item itself if it followed links.
        const items = at >= 0 ? d.items.map((x, i) => (i === at ? { ...x, ...item, group: item.group || x.group, n: (x.n || 0) + 1 } : x)) : [...d.items, item].slice(-6);
        return { ...d, items, tab: item.key, from };
      }),
    []
  );
  // Step to another item of the shown item's list: it replaces that tab rather than adding one.
  const replace = useCallback(
    (key, item) =>
      setDocs((d) => {
        const rest = d.items.filter((x) => x.key !== item.key);
        const at = rest.findIndex((x) => x.key === key);
        const items = at >= 0 ? rest.map((x, i) => (i === at ? item : x)) : [...rest, item].slice(-6);
        return { ...d, items, tab: item.key };
      }),
    []
  );
  const closeItem = useCallback(
    (key) =>
      setDocs((d) => {
        const items = d.items.filter((x) => x.key !== key);
        return { ...d, items, tab: d.tab === key ? items[items.length - 1]?.key || null : d.tab };
      }),
    []
  );
  const close = useCallback(() => setDocs((d) => (d.items.length ? { ...d, items: [], tab: null } : d)), []);
  const setTab = useCallback((tab) => setDocs((d) => ({ ...d, tab })), []);
  const setFrom = useCallback((from) => setDocs((d) => (d.from === from ? d : { ...d, from })), []);
  return { ...docs, isOpen: docs.items.length > 0, open, replace, closeItem, close, setTab, setFrom };
}

export default function ProjectDocs({ ctl, popup = false }) {
  const { items, tab } = ctl;
  // Esc closes the popup, unless the person is typing somewhere (the thread's composer stays live).
  useEffect(() => {
    if (!popup) return;
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.fullscreenElement) return;
      const el = document.activeElement;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      // An open dialog, picture, menu or quote popover takes Esc first.
      if (document.querySelector('.modal, .lightbox, .menu, [role="menu"], .qr-pop')) return;
      ctl.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [popup, ctl.close]);
  // A file opened from a link inside a document: the tab shows its name instead (by item key).
  const [linked, setLinked] = useState({});
  // Only the shown tab: a tab switched away from reopens at its own item.
  const titleOf = (x) => (x.key === shown.key && linked[x.key] ? linked[x.key].split(/[\\/]/).pop() : x.title);
  const shown = items.find((x) => x.key === tab) || items[items.length - 1];
  if (!shown) return null;
  const group = shown.group?.length > 1 ? shown.group : null;
  const at = group ? group.findIndex((x) => x.key === shown.key) : -1;
  const step = (d) => {
    const next = group[(at + d + group.length) % group.length];
    ctl.replace(shown.key, { ...next, group });
  };
  const reader = (
    <aside className={`side-panel pj-docs from-${ctl.from}`} aria-label="Project files" role={popup ? 'dialog' : undefined}>
      <div className="panel-head pj-docs-head">
        {items.length > 1 ? (
          <div className="panel-tabs">
            {items.map((x) => (
              <button key={x.key} className={`panel-tab ${x.key === shown.key ? 'on' : ''}`} onClick={() => ctl.setTab(x.key)} title={(x.key === shown.key && linked[x.key]) || x.path}>
                {titleOf(x)}
                <span
                  role="button"
                  aria-label={`Close ${titleOf(x)}`}
                  style={{ marginLeft: 6, opacity: 0.6 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    ctl.closeItem(x.key);
                  }}
                >
                  ×
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="pj-docs-title" title={shown.path}>
            <span className="pj-docs-ico" aria-hidden="true">
              ▤
            </span>
            <span className="pj-docs-name">{titleOf(shown)}</span>
          </div>
        )}
        {group && at >= 0 && (
          <div className="pj-docs-nav" aria-label="This thread's artifacts">
            <span className="muted small">
              {at + 1} of {group.length}
            </span>
            <IconButton title="Previous" aria-label="Previous artifact" onClick={() => step(-1)}>
              ‹
            </IconButton>
            <IconButton title="Next" aria-label="Next artifact" onClick={() => step(1)}>
              ›
            </IconButton>
          </div>
        )}
        <IconButton title="Close panel" aria-label="Close reader" onClick={ctl.close}>
          ✕
        </IconButton>
      </div>
      <div className="panel-body">
        <ArtifactView
          key={shown.key}
          resetKey={shown.n || 0}
          url={shown.url}
          path={shown.path}
          refreshKey={0}
          onNavigate={(p) => setLinked((m) => (m[shown.key] === (p || undefined) ? m : { ...m, [shown.key]: p || undefined }))}
        />
      </div>
    </aside>
  );
  if (!popup) return reader;
  return (
    <div className="pj-docs-pop">
      <div className="pj-docs-scrim" onClick={ctl.close} aria-hidden="true" />
      {reader}
    </div>
  );
}
