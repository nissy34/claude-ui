import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { withQuote } from './quote.js';

// Select text in a message and reply to just that passage, like Claude Desktop.
// Mouse: a popover with the passage and a note box appears by the selection. Enter adds the passage
// (and the note) to the main message box as a card, without sending; Cmd/Ctrl+Enter sends it as a reply now.
// Touch: a small "Reply" button appears under the selection (clear of the system copy menu)
// and adds the passage to the main message box as a card, where the keyboard has room.

const QUOTABLE = '.msg.assistant .md, .msg.user .bubble, .thinking-body';
const elOf = (n) => (n?.nodeType === 1 ? n : n?.parentElement);
const hasHighlights = typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';

function ReplyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6.5 3.5 2.5 7.5l4 4" />
      <path d="M2.5 7.5h7a4 4 0 0 1 4 4v1" />
    </svg>
  );
}

function AddIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10 3.2c-4 0-7 2.6-7 5.9 0 1.6.7 3 1.9 4.1L4.3 16.6l3.6-1.6c.7.2 1.4.3 2.1.3" />
      <path d="M17 9.1c0-3.3-3-5.9-7-5.9" />
      <path d="M15 12.5v5M12.5 15h5" />
    </svg>
  );
}
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

// The passage waiting in the message box, shown as a card like an attachment: the note if there is one,
// else the passage. Hovering it shows both.
export function QuoteCard({ quote, onRemove }) {
  if (!quote) return null;
  const { text, note } = typeof quote === 'string' ? { text: quote, note: '' } : quote;
  return (
    <div className="quote-card-wrap">
      <div className="quote-card" tabIndex={0}>
        <div className="qc-text">{note || text}</div>
        <span className="qc-tag">Reply</span>
        <button className="qc-x" onClick={onRemove} aria-label="Remove quote" title="Remove quote">
          ✕
        </button>
      </div>
      <div className="qc-peek" role="tooltip">
        <div className="qr-quote">{text}</div>
        {note && <div className="qc-note">{note}</div>}
      </div>
    </div>
  );
}

// Every passage waiting in the message box, one card each.
export function QuoteCards({ quotes, onRemove }) {
  if (!quotes?.length) return null;
  return (
    <div className="quote-cards">
      {quotes.map((q, i) => (
        <QuoteCard key={i} quote={q} onRemove={() => onRemove(i)} />
      ))}
    </div>
  );
}

// The quoted passages at the top of a sent bubble (from splitQuote), each with its note.
// split: the last passage has its own reply, so a line sets the message typed after it apart.
export function BubbleQuotes({ quotes, split }) {
  if (!quotes?.length) return null;
  // Each passage, then its own reply under it.
  return (
    <>
      {quotes.map((q, i) => (
        <React.Fragment key={i}>
          <div className="bubble-quote">{q.quote}</div>
          {q.note && <div className="bubble-quote-note">{q.note}</div>}
        </React.Fragment>
      ))}
      {split && <hr className="bubble-quote-split" />}
    </>
  );
}

export default function QuoteReply({ listRef, onSend, onQuote, disabled, quotable = QUOTABLE }) {
  const [pop, setPop] = useState(null); // { text, range, touch }
  const [reply, setReply] = useState('');
  const [, setTick] = useState(0);
  const popRef = useRef(null);
  const taRef = useRef(null);
  const addRef = useRef(null);
  const mouseDown = useRef(false);
  const lastPointer = useRef('mouse');
  const engaged = useRef(false); // a press inside the popover is in progress
  const state = useRef({});
  state.current = { pop, reply };

  const close = useCallback(() => {
    setPop(null);
    setReply('');
  }, []);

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
      const { pop: cur, reply: typed } = state.current;
      if (got) {
        if (!cur || cur.text !== got.text) {
          setReply('');
          setPop({ ...got, touch: lastPointer.current !== 'mouse' });
        }
        return;
      }
      // Selection went away: keep the popover while someone is using it.
      if (!cur || engaged.current || typed.trim()) return;
      if (popRef.current?.contains(document.activeElement)) return;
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
      // A press elsewhere dismisses an untouched popover; a new selection brings it back.
      const { pop: cur, reply: typed } = state.current;
      if (cur && !typed.trim()) close();
    };
    const onUp = () => {
      mouseDown.current = false;
      setTimeout(() => (engaged.current = false), 400);
      onSel();
    };
    document.addEventListener('selectionchange', onSel);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', onSel);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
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

  // Keep the passage highlighted after focus moves into the reply box.
  useEffect(() => {
    if (!hasHighlights || !pop || pop.touch) return;
    CSS.highlights.set('cw-quote', new Highlight(pop.range));
    return () => CSS.highlights.delete('cw-quote');
  }, [pop]);

  // Start typing while the popover is up and the keys go to the reply box (copy shortcuts still work).
  useEffect(() => {
    if (!pop || pop.touch) return;
    const onKey = (e) => {
      if (e.key === 'Escape') return close();
      const t = e.target;
      if (t.closest?.('textarea, input, select, [contenteditable="true"]')) return;
      // Enter with nothing typed (and no button or link focused) adds the passage to the message box.
      if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !t.closest?.('button, a')) {
        e.preventDefault();
        return addRef.current?.();
      }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) taRef.current?.focus();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [pop, close]);

  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
  }, [reply]);

  if (!pop || !listRef.current) return null;

  const rects = [...pop.range.getClientRects()].filter((r) => r.width || r.height);
  const box = pop.range.getBoundingClientRect();
  if (!rects.length && !box.width) return null;
  const first = rects[0] || box;
  const last = rects[rects.length - 1] || box;
  const lr = listRef.current.getBoundingClientRect();
  const vw = window.innerWidth;

  const finish = () => {
    window.getSelection()?.removeAllRanges();
    close();
  };
  // Add the passage (and the note typed so far) to the message box as a card. Sends nothing.
  const toComposer = () => {
    onQuote({ text: pop.text, note: reply.trim() });
    finish();
  };
  addRef.current = toComposer;
  const sendReply = () => {
    if (!reply.trim() || disabled) return;
    if (onSend(withQuote(pop.text, reply.trim())) !== false) finish();
  };

  let style;
  if (pop.touch) {
    // Under the selection: the system copy/paste menu sits above it.
    const w = 128;
    const top = Math.min(Math.max(last.bottom + 14, lr.top + 8), lr.bottom - 52);
    const left = Math.min(Math.max(last.right - w / 2, 8), vw - w - 8);
    style = { top, left };
  } else {
    const w = Math.min(380, vw - 16);
    const h = popRef.current?.offsetHeight || 112;
    const left = Math.min(Math.max(box.left + box.width / 2 - w / 2, 8), vw - w - 8);
    let top = first.top - h - 8;
    if (top < lr.top + 4) top = last.bottom + 8;
    top = Math.min(Math.max(top, lr.top + 4), lr.bottom - h - 4);
    style = { top, left, width: w };
  }

  return createPortal(
    pop.touch ? (
      <div className="qr-pill" ref={popRef} style={style}>
        <button onClick={toComposer}>
          <ReplyIcon /> Reply
        </button>
      </div>
    ) : (
      <div className="qr-pop" ref={popRef} style={style} role="dialog" aria-label="Reply to the selected text">
        <div className="qr-quote">{pop.text}</div>
        <div className="qr-row">
          <textarea
            ref={taRef}
            rows={1}
            value={reply}
            placeholder="Write a reply"
            onChange={(e) => setReply(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (e.metaKey || e.ctrlKey) sendReply();
                else toComposer();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                close();
              }
            }}
          />
          <span className="qr-add">
            <button className="qr-btn" aria-label="Add to message" onClick={toComposer}>
              <AddIcon />
            </button>
            <span className="qr-keys" role="tooltip">
              <span>
                Add to message <kbd>↵</kbd>
              </span>
              <span className={!reply.trim() || disabled ? 'off' : ''}>
                Send reply <kbd>{MAC ? '⌘' : 'Ctrl'} ↵</kbd>
              </span>
            </span>
          </span>
        </div>
      </div>
    ),
    document.body
  );
}
