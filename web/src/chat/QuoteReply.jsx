import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

// Select text in a message and reply to just that passage.
// A small "Reply" button appears by the selection (under it on touch, clear of the system copy menu).
// Pressing it puts the passage in the message box as a quote card; nothing is sent until the user sends.

const QUOTABLE = '.msg.assistant .md, .msg.user .bubble, .thinking-body';
const elOf = (n) => (n?.nodeType === 1 ? n : n?.parentElement);

function ReplyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6.5 3.5 2.5 7.5l4 4" />
      <path d="M2.5 7.5h7a4 4 0 0 1 4 4v1" />
    </svg>
  );
}

export function QuoteMark() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M3 9.5C3 6.5 4.6 4.4 7 3.6l.5 1C6 5.3 5.2 6.4 5.1 7.6c.2 0 .4-.1.6-.1 1.2 0 2.1.9 2.1 2.1S6.8 11.8 5.5 11.8C4 11.8 3 10.8 3 9.5zm6 0c0-3 1.6-5.1 4-5.9l.5 1c-1.5.7-2.3 1.8-2.4 3 .2 0 .4-.1.6-.1 1.2 0 2.1.9 2.1 2.1s-1 2.2-2.3 2.2C10 11.8 9 10.8 9 9.5z" />
    </svg>
  );
}

// The passage waiting in the message box, shown as a card like an attachment.
export function QuoteCard({ text, onRemove }) {
  return (
    <div className="quote-card" title={text}>
      <div className="qc-text">{text}</div>
      <span className="qc-tag">Reply</span>
      <button className="qc-x" onClick={onRemove} aria-label="Remove quote" title="Remove quote">
        ✕
      </button>
    </div>
  );
}

export default function QuoteReply({ listRef, onQuote, quotable = QUOTABLE }) {
  const [pop, setPop] = useState(null); // { text, range, touch }
  const [, setTick] = useState(0);
  const popRef = useRef(null);
  const mouseDown = useRef(false);
  const lastPointer = useRef('mouse');
  const engaged = useRef(false); // a press on the button is in progress
  const state = useRef({});
  state.current = { pop };

  const close = useCallback(() => setPop(null), []);

  const read = () => {
    const sel = window.getSelection();
    const list = listRef.current;
    if (!sel || sel.isCollapsed || !sel.rangeCount || !list) return null;
    const range = sel.getRangeAt(0);
    const a = elOf(range.startContainer)?.closest(quotable);
    const b = elOf(range.endContainer)?.closest(quotable);
    if (!a || !b || !list.contains(a) || !list.contains(b)) return null;
    const text = sel.toString().replace(/\n{3,}/g, '\n\n').trim();
    return text ? { text, range: range.cloneRange() } : null;
  };

  useEffect(() => {
    let timer;
    const evaluate = () => {
      if (mouseDown.current) return;
      const got = read();
      const { pop: cur } = state.current;
      if (got) {
        if (!cur || cur.text !== got.text) setPop({ ...got, touch: lastPointer.current !== 'mouse' });
        return;
      }
      if (!cur || engaged.current) return;
      close();
    };
    const onSel = () => {
      clearTimeout(timer);
      timer = setTimeout(evaluate, 120);
    };
    const onDown = (e) => {
      lastPointer.current = e.pointerType || 'mouse';
      if (popRef.current?.contains(e.target)) {
        engaged.current = true;
        return;
      }
      if (e.pointerType === 'mouse' && e.button === 0) mouseDown.current = true;
      // A press elsewhere dismisses the button; a new selection brings it back.
      if (state.current.pop) close();
    };
    const onUp = () => {
      mouseDown.current = false;
      setTimeout(() => (engaged.current = false), 400);
      onSel();
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && state.current.pop) close();
    };
    document.addEventListener('selectionchange', onSel);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', onSel);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [listRef, close, quotable]); // eslint-disable-line react-hooks/exhaustive-deps

  // Follow the passage as the chat scrolls or the window resizes.
  useEffect(() => {
    if (!pop) return;
    const list = listRef.current;
    const bump = () => setTick((t) => t + 1);
    list?.addEventListener('scroll', bump, { passive: true });
    window.addEventListener('resize', bump);
    window.visualViewport?.addEventListener('resize', bump);
    return () => {
      list?.removeEventListener('scroll', bump);
      window.removeEventListener('resize', bump);
      window.visualViewport?.removeEventListener('resize', bump);
    };
  }, [pop, listRef]);

  if (!pop || !listRef.current) return null;

  const rects = [...pop.range.getClientRects()].filter((r) => r.width || r.height);
  const box = pop.range.getBoundingClientRect();
  if (!rects.length && !box.width) return null;
  const first = rects[0] || box;
  const last = rects[rects.length - 1] || box;
  const lr = listRef.current.getBoundingClientRect();
  const vw = window.innerWidth;

  const toComposer = () => {
    onQuote(pop.text);
    window.getSelection()?.removeAllRanges();
    close();
  };

  let style;
  if (pop.touch) {
    // Under the selection: the system copy/paste menu sits above it.
    const w = 128;
    const top = Math.min(Math.max(last.bottom + 14, lr.top + 8), lr.bottom - 52);
    const left = Math.min(Math.max(last.right - w / 2, 8), vw - w - 8);
    style = { top, left };
  } else {
    // Above the start of the selection, or under its end when there is no room above.
    const w = popRef.current?.offsetWidth || 96;
    const h = popRef.current?.offsetHeight || 34;
    let top = first.top - h - 8;
    let left = first.left;
    if (top < lr.top + 4) {
      top = last.bottom + 8;
      left = last.right - w;
    }
    top = Math.min(Math.max(top, lr.top + 4), lr.bottom - h - 4);
    left = Math.min(Math.max(left, 8), vw - w - 8);
    style = { top, left };
  }

  return createPortal(
    <div className={'qr-pill' + (pop.touch ? '' : ' mouse')} ref={popRef} style={style}>
      <button onMouseDown={(e) => e.preventDefault()} onClick={toComposer} title="Quote this in the message box">
        <ReplyIcon /> Reply
      </button>
    </div>,
    document.body
  );
}
