import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IconButton } from '../ui/index.jsx';

// Find in this chat (Ctrl/Cmd+F): searches the whole conversation, also the older messages a long
// chat doesn't draw yet, scrolls to each match and highlights it (CSS Custom Highlight API).
function rowText(it) {
  switch (it.type) {
    case 'user':
    case 'text':
    case 'thinking':
    case 'notice':
    case 'error':
    case 'result':
      return it.text || '';
    case 'tool':
      return [it.name, JSON.stringify(it.input || {}).slice(0, 4000), it.result?.text?.slice(0, 4000) || ''].join('\n');
    case 'group':
      return (it.tools || []).map(rowText).join('\n');
    default:
      return '';
  }
}

export default function FindBar({ rows, listRef, start, reveal, onClose }) {
  const [q, setQ] = useState('');
  const [cur, setCur] = useState(0);
  const input = useRef(null);
  useEffect(() => input.current?.focus(), []);
  const needle = q.trim().toLowerCase();
  const texts = useMemo(() => rows.map((r) => rowText(r).toLowerCase()), [rows]);
  const matches = useMemo(() => (needle ? texts.map((t, i) => (t.includes(needle) ? i : -1)).filter((i) => i >= 0) : []), [texts, needle]);
  useEffect(() => setCur(matches.length ? matches.length - 1 : 0), [needle]); // eslint-disable-line react-hooks/exhaustive-deps
  const row = matches[cur];

  // Bring the row into the drawn part of the chat, scroll to it and highlight the words.
  useEffect(() => {
    if (row == null) return clear();
    if (row < start) return reveal(row);
    const t = setTimeout(() => {
      const box = listRef.current?.querySelector(`[data-row="${row}"]`);
      (box?.firstElementChild || box)?.scrollIntoView({ block: 'center' });
      paint(listRef.current, needle, box);
    }, 30);
    return () => clearTimeout(t);
  }, [row, start, needle]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => clear, []);

  const step = (d) => matches.length && setCur((c) => (c + d + matches.length) % matches.length);
  return (
    <div className="find-bar" role="search">
      <input
        ref={input}
        value={q}
        placeholder="Find in this chat"
        aria-label="Find in this chat"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.preventDefault(), step(e.shiftKey ? 1 : -1));
          else if (e.key === 'Escape') (e.preventDefault(), onClose());
        }}
      />
      <span className="find-count muted" aria-live="polite">
        {needle ? (matches.length ? `${matches.length - cur} of ${matches.length}` : 'No matches') : ''}
      </span>
      <IconButton size="sm" title="Previous match (Enter)" aria-label="Previous match" disabled={!matches.length} onClick={() => step(-1)}>
        ↑
      </IconButton>
      <IconButton size="sm" title="Next match (Shift+Enter)" aria-label="Next match" disabled={!matches.length} onClick={() => step(1)}>
        ↓
      </IconButton>
      <IconButton size="sm" title="Close (Esc)" aria-label="Close find" onClick={onClose}>
        ✕
      </IconButton>
    </div>
  );
}

function clear() {
  if (typeof CSS === 'undefined' || !CSS.highlights) return;
  CSS.highlights.delete('cw-find');
  CSS.highlights.delete('cw-find-cur');
}

function paint(root, needle, curBox) {
  if (!root || !needle || typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined') return;
  const all = [];
  const cur = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n && all.length < 2000; n = walker.nextNode()) {
    const t = n.nodeValue.toLowerCase();
    for (let i = t.indexOf(needle); i >= 0; i = t.indexOf(needle, i + needle.length)) {
      const r = new Range();
      r.setStart(n, i);
      r.setEnd(n, i + needle.length);
      (curBox && curBox.contains(n) ? cur : all).push(r);
    }
  }
  CSS.highlights.set('cw-find', new Highlight(...all));
  CSS.highlights.set('cw-find-cur', new Highlight(...cur));
}
