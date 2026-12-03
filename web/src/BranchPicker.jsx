import React, { useLayoutEffect, useRef, useState } from 'react';
import { Menu, useDismiss, cx } from './ui/index.jsx';

const GAP = 6;
const EDGE = 16; // keep the popover this far from the window's edges

/**
 * A branch picker with type-to-filter. The chip (children) opens a popover with a search box and
 * the branches; repositories can have hundreds, which a native <select> can't search.
 *
 * value: the picked value ('' for the default entry). options: [{ value, label, hint? }], the
 * default entry first. The popover is position: fixed so a dialog's scrolling body doesn't clip
 * it, and opens above or below the chip, whichever has more room.
 */
export default function BranchPicker({ value, options, onChange, className, title, label = 'Branch', children }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState(null);
  const root = useRef(null);
  const chip = useRef(null);
  const list = useRef(null);
  const close = () => (setOpen(false), setQ(''), setPos(null));
  useDismiss(open, close, root);

  const needle = q.trim().toLowerCase();
  // Every word must appear, so "28304 slots" finds hsdev-28304-dev-4-slots-3.
  const words = needle.split(/\s+/).filter(Boolean);
  const matches = words.length ? options.filter((o) => words.every((w) => o.value.toLowerCase().includes(w) || o.label.toLowerCase().includes(w))) : options;

  const place = () => {
    const r = chip.current?.getBoundingClientRect();
    if (!r) return;
    const vh = window.visualViewport?.height || window.innerHeight;
    const vw = window.innerWidth;
    const width = Math.min(360, vw - 2 * EDGE);
    const left = Math.max(EDGE, Math.min(r.left, vw - EDGE - width));
    const below = vh - r.bottom - GAP - EDGE;
    const above = r.top - GAP - EDGE;
    const up = above > below;
    setPos({ left, width, maxH: Math.max(160, up ? above : below), ...(up ? { bottom: vh - r.top + GAP } : { top: r.bottom + GAP }) });
  };

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const i = options.findIndex((o) => o.value === value);
    setActive(i < 0 ? 0 : i);
    const onMove = () => place();
    window.addEventListener('resize', onMove);
    window.visualViewport?.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('resize', onMove);
      window.visualViewport?.removeEventListener('resize', onMove);
    };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the highlighted row in view while arrowing through the list.
  useLayoutEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active, open, pos]);

  const choose = (v) => (onChange(v), close(), chip.current?.focus());

  const onKey = (e) => {
    if (e.key === 'Escape') {
      // Handled here, before a surrounding dialog's own Escape closes the whole dialog.
      e.preventDefault();
      close();
      chip.current?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = matches.length;
      if (n) setActive((a) => (e.key === 'ArrowDown' ? (a + 1) % n : (a - 1 + n) % n));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const m = matches[Math.min(active, matches.length - 1)];
      if (m) choose(m.value);
    }
  };

  return (
    <div className="menu-wrap bp" ref={root}>
      <button
        type="button"
        ref={chip}
        className={cx(className, open && 'open')}
        onClick={() => (open ? close() : setOpen(true))}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        title={title}
      >
        {children}
      </button>
      {open && pos && (
        <Menu
          className="bp-pop"
          style={{ position: 'fixed', left: pos.left, width: pos.width, top: pos.top ?? 'auto', bottom: pos.bottom ?? 'auto', right: 'auto', maxHeight: pos.maxH }}
          aria-label={label}
        >
          <input
            className="np-search"
            type="search"
            autoFocus={!window.matchMedia('(pointer: coarse)').matches}
            placeholder={`Search ${options.length - 1 > 0 ? options.length - 1 + ' ' : ''}branches`}
            value={q}
            onChange={(e) => (setQ(e.target.value), setActive(0))}
            onKeyDown={onKey}
            aria-label="Search branches"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
          />
          <div className="bp-list" ref={list} role="listbox">
            {matches.map((o, i) => {
              const on = o.value === value;
              return (
                <button
                  key={o.value || '\u0000default'}
                  type="button"
                  role="option"
                  aria-selected={on}
                  data-active={i === active}
                  className={cx('bp-row', on && 'on', i === active && 'active')}
                  onClick={() => choose(o.value)}
                  onMouseMove={() => i !== active && setActive(i)}
                  title={o.label}
                >
                  <span className="menu-label">
                    <span className="bp-name">{o.label}</span>
                    {o.hint && <span className="desc">{o.hint}</span>}
                  </span>
                  {on && <span className="check">✓</span>}
                </button>
              );
            })}
            {!matches.length && <div className="pad muted">No branch matches “{q.trim()}”</div>}
          </div>
        </Menu>
      )}
    </div>
  );
}
