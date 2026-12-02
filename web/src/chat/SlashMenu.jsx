// The / command menu for the project chat box and a thread's composer (plain textareas). The chat
// Composer has its own copy built into its @-mention suggestions; both use matchCommands.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Commands whose name (or alias) starts with q first, then ones that contain it. */
export function matchCommands(commands, q) {
  q = (q || '').toLowerCase();
  const exact = (c) => !!q && (c.name.toLowerCase() === q || (c.aliases || []).some((a) => a.toLowerCase() === q));
  const starts = (c) => !exact(c) && (c.name.toLowerCase().startsWith(q) || (c.aliases || []).some((a) => a.toLowerCase().startsWith(q)));
  // A command typed in full comes first, so Enter sends it rather than picking a longer one.
  return [...commands.filter(exact), ...commands.filter(starts), ...commands.filter((c) => !exact(c) && !starts(c) && `${c.name} ${(c.aliases || []).join(' ')}`.toLowerCase().includes(q))];
}

/** The slash command a message starts with ("/ship fix it" -> {name: 'ship', args: 'fix it'}), or null. */
export function parseSlash(text) {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec((text || '').trim());
  return m ? { name: m[1], args: (m[2] || '').trim() } : null;
}

const CmdIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" className="cm-ico" aria-hidden="true">
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1" strokeLinecap="round" />
  </svg>
);

/**
 * Slash menu for a textarea: typing / at the start of the box lists `commands` ({name, description,
 * argumentHint, aliases, note}). Call onChange(value, caret) from the textarea's change handler and
 * onKeyDown(e) first in its key handler (true = it used the key). Render `menu` inside a
 * position: relative box that holds the textarea; the menu opens above it.
 */
export function useSlashMenu({ commands, text, setText, taRef }) {
  const [suggest, setSuggest] = useState(null); // {items, end}
  const [sel, setSel] = useState(0);
  const menuRef = useRef(null);
  const caretRef = useRef(null);
  const [tipTop, setTipTop] = useState(null);

  const update = (value, caret) => {
    const m = /^\/([^\s]*)$/.exec(value.slice(0, caret ?? value.length));
    const items = m && commands?.length ? matchCommands(commands, m[1]).slice(0, 80) : [];
    setSuggest(items.length ? { items, end: caret ?? value.length } : null);
    setSel(0);
  };
  // The list arrives after the box was typed in: show it if a / is already waiting.
  useEffect(() => {
    if (suggest || !commands?.length || !text.startsWith('/') || document.activeElement !== taRef.current) return;
    update(text, taRef.current?.selectionStart);
  }, [commands]); // eslint-disable-line react-hooks/exhaustive-deps

  const apply = (c) => {
    const ins = `/${c.name} `;
    setText(ins + text.slice(suggest.end).replace(/^\S*\s?/, ''));
    setSuggest(null);
    caretRef.current = ins.length;
  };
  useLayoutEffect(() => {
    if (caretRef.current == null) return;
    const pos = caretRef.current;
    caretRef.current = null;
    taRef.current?.focus();
    taRef.current?.setSelectionRange(pos, pos);
  }, [text, taRef]);

  // Line the description bubble up with the highlighted command.
  const placeTip = () => {
    const m = menuRef.current;
    const el = m?.children[sel];
    if (!m || !el) return setTipTop(null);
    setTipTop(el.offsetTop + el.offsetHeight - m.scrollTop - m.clientHeight);
  };
  useLayoutEffect(placeTip, [sel, suggest]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    menuRef.current?.children[sel]?.scrollIntoView({ block: 'nearest' });
  }, [sel, suggest]);

  const onKeyDown = (e) => {
    if (!suggest) return false;
    const n = suggest.items.length;
    if (e.key === 'ArrowDown') return e.preventDefault(), setSel((i) => (i + 1) % n), true;
    if (e.key === 'ArrowUp') return e.preventDefault(), setSel((i) => (i - 1 + n) % n), true;
    if (e.key === 'Escape') return e.preventDefault(), setSuggest(null), true;
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing)) {
      const c = suggest.items[sel];
      // Enter on a command already typed in full sends it.
      if (c && text.trim() !== `/${c.name}`) {
        e.preventDefault();
        apply(c);
        return true;
      }
      setSuggest(null);
    }
    return false;
  };

  const cur = suggest?.items[sel];
  const tip = cur && (cur.description || cur.note);
  const menu = suggest && (
    <>
      <div role="listbox" className="pop cmd-menu cmds slash-menu" ref={menuRef} onScroll={placeTip}>
        {suggest.items.map((c, i) => (
          <button
            key={c.name}
            role="option"
            aria-selected={i === sel}
            className={i === sel ? 'on' : ''}
            onMouseEnter={() => setSel(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              apply(c);
            }}
          >
            <CmdIcon />
            <span className="cm-label">{c.name}</span>
            <span className="cm-hint">{c.badge || ''}</span>
          </button>
        ))}
      </div>
      {tip && tipTop != null && (
        <div className="cmd-tip" style={{ bottom: 'calc(100% + 6px)', transform: `translateY(${tipTop}px)` }}>
          {cur.argumentHint && <code>{cur.argumentHint}</code>} {cur.description}
          {cur.note && <div className="cmd-tip-note">{cur.note}</div>}
        </div>
      )}
    </>
  );
  return { menu, onKeyDown, onChange: update, close: () => setSuggest(null), open: !!suggest };
}
