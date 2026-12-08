import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Button, IconButton } from '../ui/index.jsx';

/** The browser icon (a globe), used wherever the built-in browser is opened. */
export const BrowserIcon = ({ size = 14 }) => (
  <svg className="browser-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true" style={{ verticalAlign: '-2px' }}>
    <circle cx="8" cy="8" r="6.25" />
    <path d="M1.75 8h12.5M8 1.75c-1.9 1.8-2.75 3.9-2.75 6.25S6.1 12.45 8 14.25M8 1.75c1.9 1.8 2.75 3.9 2.75 6.25S9.9 12.45 8 14.25" />
  </svg>
);

// Live view of the chat's built-in browser tab (the same one Claude drives). Click, type and
// scroll on the picture to use the page yourself.
export default function BrowserView({ sessionId, onError }) {
  const [st, setSt] = useState(null);
  const [url, setUrl] = useState('');
  const [editing, setEditing] = useState(false);
  const [frame, setFrame] = useState(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState(null);
  const imgRef = useRef(null);
  const base = `/api/sessions/${sessionId}/browser`;
  const visible = useRef(true);

  const refreshState = useCallback(
    () =>
      api(base)
        .then((s) => {
          setSt(s);
          if (!editing && s.url) setUrl(s.url === 'about:blank' ? '' : s.url);
          return s;
        })
        .catch(() => null),
    [base, editing]
  );

  // Poll the picture while the panel is open and the tab is visible. Pictures load one at a time
  // (as fast as the server makes them, at most ~4 a second); the page state is checked less often.
  const kick = useRef(null);
  useEffect(() => {
    let stop = false;
    let timer;
    let n = 0;
    let open = false;
    const tick = async () => {
      clearTimeout(timer);
      if (stop) return;
      if (!document.hidden) {
        if (n++ % 4 === 0 || !open) open = !!(await refreshState())?.open;
        if (open) {
          const img = new Image();
          const next = `${base}/frame?t=${Date.now()}`;
          await new Promise((r) => {
            img.onload = img.onerror = r;
            img.src = next;
          });
          if (!stop && img.naturalWidth) setFrame(next);
        }
      }
      if (!stop) timer = setTimeout(tick, document.hidden ? 3000 : open ? 250 : 900);
    };
    // After an action, show its result right away instead of waiting for the next tick.
    kick.current = () => {
      clearTimeout(timer);
      timer = setTimeout(tick, 60);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [base, refreshState]);

  // Actions run in order (typed keys must not overtake each other); runs of typed characters go
  // as one request.
  const queue = useRef(Promise.resolve());
  const pendingText = useRef('');
  const post = async (op, body) => {
    try {
      const r = await api(`${base}/${op}`, { method: 'POST', body });
      if (r.state) setSt(r.state);
      if (r.url) setUrl(r.url);
    } catch (e) {
      onError(e);
    }
    kick.current?.();
  };
  const send = (op, body) => (queue.current = queue.current.then(() => post(op, body)));
  const typeChar = (ch) => {
    const first = !pendingText.current;
    pendingText.current += ch;
    if (first)
      queue.current = queue.current.then(() => {
        const text = pendingText.current;
        pendingText.current = '';
        return text ? post('type', { text }) : null;
      });
  };
  const act = async (op, body = {}) => {
    setBusy(true);
    try {
      await send(op, body);
    } finally {
      setBusy(false);
    }
  };

  const go = (e) => {
    e?.preventDefault();
    setEditing(false);
    if (url.trim()) act('navigate', { url: url.trim() });
  };

  // Select element: the next click on the picture describes the element under it instead of
  // clicking it, and puts that description in this chat's message box.
  const pick = async (e) => {
    setPicking(false);
    try {
      const r = await api(`${base}/inspect`, { method: 'POST', body: point(e) });
      const el = r.element;
      if (!el) return onError(new Error('No element there'));
      setPicked(el);
      const text = [
        `Element on ${r.url || st?.url || 'the page'}:`,
        '```html',
        (el.html || '').slice(0, 1200),
        '```',
        `Selector: \`${el.selector}\`${el.box ? ` · ${Math.round(el.box.width)}×${Math.round(el.box.height)} at ${Math.round(el.box.x)},${Math.round(el.box.y)}` : ''}`,
        el.style && Object.keys(el.style).length ? `Styles: ${Object.entries(el.style).map(([k, v]) => `${k}: ${v}`).join('; ')}` : '',
      ].filter(Boolean).join('\n');
      window.dispatchEvent(new CustomEvent('cw-composer-insert', { detail: { sessionId, text } }));
    } catch (err) {
      onError(err);
    }
  };

  const point = (e) => {
    const img = imgRef.current;
    const r = img.getBoundingClientRect();
    return { x: Math.round(((e.clientX - r.left) / r.width) * img.naturalWidth), y: Math.round(((e.clientY - r.top) / r.height) * img.naturalHeight) };
  };

  const onKey = (e) => {
    if (e.metaKey || (e.ctrlKey && !['a', 'c', 'v', 'x', 'z'].includes(e.key.toLowerCase()))) return;
    e.preventDefault();
    if (e.key.length === 1 && !e.ctrlKey) typeChar(e.key);
    else {
      const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && e.key.length > 1 && 'Shift'].filter(Boolean);
      send('press', { key: [...mods, e.key === ' ' ? 'Space' : e.key].join('+') });
    }
  };

  const wheel = useRef(0);
  const onWheel = (e) => {
    wheel.current += e.deltaY;
    clearTimeout(wheel.t);
    wheel.t = setTimeout(() => {
      const dy = wheel.current;
      wheel.current = 0;
      send('scroll', { dy });
    }, 120);
  };

  if (st && !st.available)
    return (
      <div className="panel-empty">
        The built-in browser needs Playwright on the server. In the claude-ui folder run <code>npm install</code> and <code>npx playwright-core install chromium</code>, then restart. You can also point <code>CW_BROWSER_PATH</code> at an installed Chrome or Edge.
      </div>
    );

  return (
    <div className="browser">
      <form className="browser-bar" onSubmit={go}>
        <IconButton type="button"  title="Back" disabled={!st?.open} onClick={() => act('back')}>
          ←
        </IconButton>
        <IconButton type="button"  title="Forward" disabled={!st?.open} onClick={() => act('forward')}>
          →
        </IconButton>
        <IconButton type="button"  title="Reload" disabled={!st?.open} onClick={() => act('reload')}>
          {busy ? <span className="spinner" /> : '↻'}
        </IconButton>
        <input
          className="browser-url"
          value={url}
          placeholder="Enter a URL, e.g. localhost:3000"
          onFocus={(e) => (setEditing(true), e.target.select())}
          onBlur={() => setEditing(false)}
          onChange={(e) => setUrl(e.target.value)}
        />
        <select
          className="art-zoom"
          title="Viewport"
          disabled={!st?.open}
          value={st?.width && st.width < 600 ? 'phone' : st?.width && st.width < 1000 ? 'tablet' : 'desktop'}
          onChange={(e) => act('resize', { desktop: { width: 1280, height: 800 }, tablet: { width: 820, height: 1180 }, phone: { width: 390, height: 844 } }[e.target.value])}
        >
          <option value="desktop">Desktop</option>
          <option value="tablet">Tablet</option>
          <option value="phone">Phone</option>
        </select>
      </form>
      {st?.open && (
        <div className="browser-tabs" role="tablist">
          {(st.tabs || []).map((t) => (
            <div key={t.index} role="tab" aria-selected={t.active} className={`browser-tab${t.active ? ' on' : ''}`} title={t.url} onClick={() => !t.active && act('switch_tab', { index: t.index })}>
              <span className="browser-tab-title">{t.title || t.url || 'New tab'}</span>
              <button type="button" className="browser-tab-x" title="Close tab" aria-label="Close tab" onClick={(e) => (e.stopPropagation(), act('close_tab', { index: t.index }))}>
                ✕
              </button>
            </div>
          ))}
          <IconButton type="button" title="New tab" aria-label="New tab" onClick={() => act('new_tab', {})}>
            +
          </IconButton>
          <span style={{ flex: 1 }} />
          <Button size="sm" variant={picking ? 'primary' : 'ghost'} title="Click an element on the page to describe it in your message" onClick={() => setPicking((v) => !v)}>
            {picking ? 'Click an element…' : 'Select element'}
          </Button>
        </div>
      )}
      {st?.open && frame ? (
        <div className={`browser-view${picking ? ' picking' : ''}`} tabIndex={0} onKeyDown={(e) => (picking && e.key === 'Escape' ? setPicking(false) : onKey(e))} onWheel={onWheel}>
          <img ref={imgRef} src={frame} alt={st.title || 'Browser'} draggable={false} onClick={(e) => (e.currentTarget.parentElement.focus(), picking ? pick(e) : send('click', point(e)))} />
        </div>
      ) : (
        <div className="panel-empty">
          <div className="empty-icon"><BrowserIcon size={28} /></div>
          This chat's browser runs on the server, so it can open your dev servers on localhost. Claude can use it too: ask it to open your app and test it, and you'll see it here.
          <div style={{ marginTop: 12 }}>
            <Button variant="primary" size="sm" onClick={() => act('navigate', { url: url.trim() || 'about:blank' })}>
              Open browser
            </Button>
          </div>
        </div>
      )}
      {st?.open && <div className="browser-foot muted">{picked && !picking ? `Added <${picked.tag}> to your message` : picking ? 'Click the element you mean · Esc to cancel' : `${st.title || st.url} · click, type and scroll on the page to use it`}</div>}
    </div>
  );
}
