import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import BrowserView from './chat/BrowserView.jsx';
import { Button, IconButton, Modal } from './ui/index.jsx';
import { SiteForm, UnlockForm, useSavedLogins } from './SavedLogins.jsx';

// The sign-in window: tabs of the server's sign-in browser, where MCP servers and CLIs open their
// sign-in pages (through the URL opener) and Sign in buttons open provider pages. It runs on the
// machine running Claude, so a redirect to http://127.0.0.1:<port> reaches the waiting process.
// A tab closes itself once it reaches that callback.
const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return u || 'page';
  }
};

export default function SigninWindow({ pages, active, infos, onPick, onClose, onError }) {
  const cur = pages.find((p) => p.id === active) || pages[0];
  const info = cur ? infos[cur.id] : null;
  useEffect(() => {
    if (pages.length) return;
    const t = setTimeout(onClose, 2500);
    return () => clearTimeout(t);
  }, [pages.length, onClose]);
  return (
    <Modal onClose={onClose} overlayClassName="signin-modal" className="signin-card">
      <div className="modal-head">
        <span className="mtitle">Sign in{info?.server ? ` to ${info.server}` : ''}</span>
        {info?.from && <span className="muted signin-from">from {info.from.name}</span>}
        <span className="spacer" />
        <IconButton title="Hide (pages stay open)" onClick={onClose}>
          ✕
        </IconButton>
      </div>
      {pages.length > 1 && (
        <div className="signin-tabs">
          {pages.map((p) => (
            <button key={p.id} className={`signin-tab ${p.id === cur?.id ? 'on' : ''}`} onClick={() => onPick(p.id)}>
              {p.done ? '✓ ' : ''}
              {infos[p.id]?.server || hostOf(infos[p.id]?.url || p.url)}
            </button>
          ))}
        </div>
      )}
      <div className="signin-body">
        {cur ? (
          <BrowserView key={cur.id} sessionId={cur.id} onError={onError} />
        ) : (
          <div className="empty-box signin-empty">All sign-ins finished.</div>
        )}
      </div>
      {cur && !cur.done && <SavedLoginBar key={cur.id} page={cur} onError={onError} />}
      <div className="signin-foot">
        <span className="muted">{cur?.done ? 'Signed in. This page closes by itself.' : 'Runs in the browser on the server. Your sign-in is kept there, so next time it may finish by itself.'}</span>
        {cur && !cur.done && (
          <Button variant="ghost" size="sm" onClick={() => api(`/api/signin-pages/${cur.id}/close`, { method: 'POST' }).catch(onError)}>
            Close this page
          </Button>
        )}
      </div>
    </Modal>
  );
}

// What saved sign-ins did on this page, with Unlock when they are locked and a way to save one.
const originOf = (u) => {
  try {
    const o = new URL(u);
    return /^https?:$/.test(o.protocol) && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(o.hostname) ? o.origin : null;
  } catch {
    return null;
  }
};
function SavedLoginBar({ page, onError }) {
  const [s, post] = useSavedLogins(onError);
  const [adding, setAdding] = useState(false);
  const f = page.fill;
  const origin = originOf(page.url);
  if (!s) return null;
  if (adding)
    return (
      <div className="signin-saved">
        {s.unlocked ? (
          <SiteForm initial={{ origin: origin || '', label: page.local?.command || '' }} tab={page.local ? page.id : undefined} post={post} onError={onError} onDone={() => setAdding(false)} />
        ) : (
          <UnlockForm s={s} post={post} onError={onError} compact />
        )}
      </div>
    );
  let text = null;
  if (f?.state === 'locked') text = `A password is saved for ${f.site}. Unlock saved sign-ins to fill it in:`;
  else if (f?.state === 'filled') text = `Filled in your saved sign-in for ${f.site}.`;
  else if (f?.state === 'failed') text = `${f.site} asked for the password again, so it was not sent twice. Finish here, and update the saved password in Settings > Sign-ins if it changed.`;
  else if (f?.state === 'error') text = `Couldn't fill in the saved sign-in for ${f.site}. Finish here.`;
  return (
    <div className="signin-saved">
      {text && <span className="muted">{text}</span>}
      {f?.state === 'locked' && !s.unlocked && <UnlockForm s={s} post={post} onError={onError} compact />}
      {!f && page.local && (
        <Button variant="ghost" size="sm" onClick={() => setAdding(true)}>
          Save a password for this MCP sign-in ({page.local.command})
        </Button>
      )}
      {!f && origin && (
        <Button variant="ghost" size="sm" onClick={() => setAdding(true)}>
          Save a password for {new URL(origin).host}
        </Button>
      )}
    </div>
  );
}
