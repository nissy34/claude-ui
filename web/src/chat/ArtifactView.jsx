import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { renderMarkdown } from './markdown.js';
import { resolveDocLink } from './docLinks.js';
import { Button, IconButton } from '../ui/index.jsx';

const Markdown = ({ text }) => <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />;

const decodedPath = (u) => {
  const p = new URL(u, 'http://x').pathname;
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
};
const samePath = (a, b) => decodedPath(a) === decodedPath(b);

// GitHub-style heading anchors: "My Heading!" -> "my-heading", repeats get -1, -2, ...
function slug(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export function artifactKind(p) {
  const ext = (p.split('.').pop() || '').toLowerCase();
  if (['html', 'htm'].includes(ext)) return 'html';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'image';
  if (['md', 'markdown'].includes(ext)) return 'markdown';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'csv') return 'csv';
  return null;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\n') row.push(cell), rows.push(row), (row = []), (cell = '');
    else if (c !== '\r') cell += c;
    if (rows.length > 2000) break;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}

// Plain-text files shown as text when opened by URL (a project's library files).
const TEXT_RE = /\.(txt|log|json|ya?ml|toml|ini|cfg|conf|sh|bash|zsh|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|js|mjs|ts|tsx|jsx|vue|css|sql|xml|diff|patch|rst|tex)$/i;

// Shows an HTML page or dashboard, image, SVG, Markdown, PDF or CSV file Claude made.
// Give `url` (an already signed /raw or /lib URL) to skip looking one up for a session's file.
// onNavigate(path | null) hears when a link inside a document opens another file here (null: back at the first).
// A new resetKey (the same item opened again) goes back to the first document.
export default function ArtifactView({ sessionId, path: basePath, refreshKey, url: givenUrl, onNavigate, resetKey }) {
  const [baseUrl, setUrl] = useState(givenUrl || null);
  // Documents opened from links inside this one, newest last: { path, url, hash, scroll }.
  const [nav, setNav] = useState([]);
  const [text, setText] = useState(null);
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(true);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState('');
  const boxRef = useRef(null);
  const docRef = useRef(null);
  const baseScroll = useRef(null);
  // Where to put the reader once the next document renders ({ scroll } or { hash }), used once.
  const pending = useRef(null);
  const cur = nav[nav.length - 1];
  const url = cur ? cur.url : baseUrl;
  const path = cur ? cur.path : basePath;
  const firstReset = useRef(true);
  useEffect(() => {
    if (firstReset.current) return void (firstReset.current = false);
    // Opened again: fetch it afresh (it may have been republished), and leave any linked file.
    setReload((r) => r + 1);
    setError('');
    if (!nav.length) return;
    pending.current = null;
    setText(null);
    setNav([]);
  }, [resetKey]);
  const navPath = cur?.path || null;
  useEffect(() => onNavigate?.(navPath), [navPath]);
  const kind = artifactKind(path) || ((givenUrl || cur) && TEXT_RE.test(path) ? 'text' : null);
  const name = path.split(/[\\/]/).pop();

  useEffect(() => {
    setNav([]);
    setError('');
    setText(null);
    pending.current = null;
    if (givenUrl) return setUrl(givenUrl);
    setUrl(null);
    api(`/api/artifact-url?session=${sessionId}&path=${encodeURIComponent(basePath)}`)
      .then((r) => setUrl(r.url))
      .catch((e) => setError(e.message));
  }, [sessionId, basePath, givenUrl]);

  const stamp = `${refreshKey}-${reload}`;
  useEffect(() => {
    if (!url || !['markdown', 'csv', 'text'].includes(kind)) return;
    let live = true;
    fetch(`${url}?t=${stamp}`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`Can't open this file (${r.status})`))))
      .then((t) => live && setText(t))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [url, kind, stamp]);

  const scrollToAnchor = (id) => {
    const doc = docRef.current;
    if (!doc || !id) return false;
    const q = CSS.escape(id);
    const el = doc.querySelector(`[data-anchor="${q}"], [id="${q}"], a[name="${q}"]`) || doc.querySelector(`[data-anchor="${CSS.escape(slug(id))}"]`);
    el?.scrollIntoView({ block: 'start' });
    return !!el;
  };

  // After a Markdown document renders: give headings anchors, point relative links and images at
  // the signed URLs of the files they name (so a new-tab click opens the file, not the app), and
  // scroll to the #section a link asked for, or back to where the reader was.
  useLayoutEffect(() => {
    const doc = docRef.current;
    if (kind !== 'markdown' || text == null || !doc) return;
    const seen = new Map();
    doc.querySelectorAll('.md h1, .md h2, .md h3, .md h4, .md h5, .md h6').forEach((h) => {
      const base = slug(h.textContent || '');
      const n = seen.get(base) || 0;
      seen.set(base, n + 1);
      h.setAttribute('data-anchor', n ? `${base}-${n}` : base);
    });
    doc.querySelectorAll('.md a[href]').forEach((a) => {
      const href = a.getAttribute('href');
      if (href.startsWith('#')) return a.removeAttribute('target');
      const t = resolveDocLink(href, url);
      if (!t) return;
      a.setAttribute('data-href', href);
      a.setAttribute('href', t.url + (t.hash ? `#${encodeURIComponent(t.hash)}` : ''));
    });
    doc.querySelectorAll('.md img[src]').forEach((img) => {
      const t = resolveDocLink(img.getAttribute('src'), url);
      if (t) img.setAttribute('src', t.url);
    });
    const want = pending.current;
    pending.current = null;
    if (want?.scroll != null) doc.scrollTop = want.scroll;
    else if (want?.hash) scrollToAnchor(want.hash);
  }, [text, url, kind]);

  // Open a document named by a link in this viewer; Back returns to the one it was opened from,
  // at the place the reader left it.
  const go = (t) => {
    const scroll = docRef.current?.scrollTop ?? 0;
    if (!nav.length) baseScroll.current = scroll;
    setText(null);
    setError('');
    pending.current = t.hash ? { hash: t.hash } : null;
    setNav((n) => [...n.slice(0, -1), ...n.slice(-1).map((x) => ({ ...x, scroll })), { ...t, scroll: null }]);
  };
  const back = () => {
    pending.current = { scroll: nav.length > 1 ? nav[nav.length - 2].scroll : baseScroll.current };
    setText(null);
    setError('');
    setNav((n) => n.slice(0, -1));
  };

  const onDocClick = (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const href = a.getAttribute('data-href') || a.getAttribute('href');
    if (href.startsWith('#')) {
      e.preventDefault();
      let id = href.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {}
      scrollToAnchor(id);
      return;
    }
    const t = resolveDocLink(href, url);
    // A file the viewer can't show opens by its signed URL (the link's href) in a new tab.
    if (!t || (!artifactKind(t.path) && !TEXT_RE.test(t.path))) return;
    e.preventDefault();
    if (samePath(t.url, url)) return t.hash ? scrollToAnchor(t.hash) : (docRef.current.scrollTop = 0);
    go(t);
  };

  const src = url ? `${url}?t=${stamp}` : '';
  const scale = fit && kind === 'image' ? null : zoom;
  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : boxRef.current?.requestFullscreen?.());

  let body;
  if (error) body = <div className="panel-empty">{error}</div>;
  else if (!url) body = <div className="panel-empty">Loading…</div>;
  else if (kind === 'html')
    body = (
      <div className="art-frame-wrap">
        <iframe
          key={stamp}
          title={name}
          src={src}
          className="art-frame"
          sandbox="allow-scripts allow-popups allow-forms allow-modals allow-downloads"
          style={{ width: `${100 / zoom}%`, height: `${100 / zoom}%`, transform: `scale(${zoom})` }}
        />
      </div>
    );
  else if (kind === 'image')
    body = (
      <div className={`art-image ${fit ? 'fit' : ''}`}>
        <img src={src} alt={name} style={scale ? { width: `${scale * 100}%`, maxWidth: 'none' } : undefined} />
      </div>
    );
  else if (kind === 'pdf') body = <iframe key={stamp} title={name} src={src} className="art-frame" />;
  else if (kind === 'markdown')
    body = (
      <div className="art-doc" ref={docRef} onClick={onDocClick} style={{ fontSize: `${zoom * 100}%` }}>
        {text == null ? 'Loading…' : <Markdown text={text} />}
      </div>
    );
  else if (kind === 'text')
    body = (
      <div className="art-doc" style={{ fontSize: `${zoom * 100}%` }}>
        <pre className="art-text">{text == null ? 'Loading…' : text}</pre>
      </div>
    );
  else if (kind === 'csv') {
    const rows = text ? parseCsv(text) : [];
    body = (
      <div className="art-doc" style={{ fontSize: `${zoom * 13}px` }}>
        <table className="art-table">
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>{r.map((c, j) => (i === 0 ? <th key={j}>{c}</th> : <td key={j}>{c}</td>))}</tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  } else body = <div className="panel-empty">No preview for this file type.</div>;

  return (
    <div className="art" ref={boxRef}>
      <div className="art-bar">
        {nav.length > 0 && (
          <IconButton title={`Back to ${(nav.length > 1 ? nav[nav.length - 2].path : basePath).split(/[\\/]/).pop()}`} aria-label="Back" onClick={back}>
            ‹
          </IconButton>
        )}
        <span className="art-name" title={path}>
          {name} <span className="muted">· {(path.split('.').pop() || '').toUpperCase()}</span>
        </span>
        {kind === 'image' && (
          <Button variant="ghost" size="sm" className={`${fit ? 'on' : ''}`} onClick={() => setFit(!fit)} title="Fit to panel">
            Fit
          </Button>
        )}
        <select className="art-zoom" value={zoom} onChange={(e) => (setZoom(Number(e.target.value)), setFit(false))} title="Zoom">
          {ZOOMS.map((z) => (
            <option key={z} value={z}>
              {Math.round(z * 100)}%
            </option>
          ))}
        </select>
        <IconButton title="Reload" onClick={() => setReload((r) => r + 1)}>
          ↻
        </IconButton>
        {url && (
          <IconButton as="a"  title="Download" href={`${url}?download=1`} download={name}>
            ⤓
          </IconButton>
        )}
        {url && (
          <IconButton as="a"  title="Open in a new tab" href={url} target="_blank" rel="noreferrer">
            ↗
          </IconButton>
        )}
        <IconButton title="Full screen" onClick={fullscreen}>
          ⛶
        </IconButton>
      </div>
      {body}
    </div>
  );
}
