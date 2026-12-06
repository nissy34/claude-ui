// The project page's own side panel for the project's files and artifacts (Context tab): the same
// right-hand panel a chat opens its artifacts in, with a tab per opened item. It needs no thread,
// so it stands in for a thread's Changes panel while open. On a phone it covers the screen.
import React, { useCallback, useState } from 'react';
import ArtifactView from '../chat/ArtifactView.jsx';
import { IconButton } from '../ui/index.jsx';
import { useResizable } from '../ui/resizable.jsx';

/** Open items ({ key, title, path, url }), the shown one, and the wide toggle. */
export function useProjectDocs() {
  const [docs, setDocs] = useState({ items: [], tab: null, wide: false });
  // Opening an item already open just shows it; the panel keeps at most 6 tabs.
  const open = useCallback((item) => setDocs((d) => ({ ...d, items: d.items.some((x) => x.key === item.key) ? d.items : [...d.items, item].slice(-6), tab: item.key })), []);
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
  const toggleWide = useCallback(() => setDocs((d) => ({ ...d, wide: !d.wide })), []);
  return { ...docs, isOpen: docs.items.length > 0, open, closeItem, close, setTab, toggleWide };
}

export default function ProjectDocs({ ctl }) {
  const { items, tab, wide } = ctl;
  const resize = useResizable(wide ? 'panel-wide' : 'panel', { edge: 'left', min: 320, max: () => window.innerWidth - 420, label: 'Resize side panel' });
  const shown = items.find((x) => x.key === tab) || items[items.length - 1];
  if (!shown) return null;
  return (
    <aside className={`side-panel pj-docs ${wide ? 'wide' : ''}`} ref={resize.ref} style={resize.style} aria-label="Project files">
      {resize.handle}
      <div className="panel-head">
        <div className="panel-tabs">
          {items.map((x) => (
            <button key={x.key} className={`panel-tab ${x.key === shown.key ? 'on' : ''}`} onClick={() => ctl.setTab(x.key)} title={x.path}>
              {x.title}
              <span
                role="button"
                aria-label={`Close ${x.title}`}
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
        <IconButton className="hide-mobile" title={wide ? 'Narrower' : 'Wider'} onClick={ctl.toggleWide}>
          {wide ? '⇥' : '⇤'}
        </IconButton>
        <IconButton title="Close panel" onClick={ctl.close}>
          ✕
        </IconButton>
      </div>
      <div className="panel-body">
        <ArtifactView key={shown.key} url={shown.url} path={shown.path} refreshKey={0} />
      </div>
    </aside>
  );
}
