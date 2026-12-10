import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import { Button, Checkbox, Input } from './ui/index.jsx';

// Saved SSO sign-ins (server/vault.js): a username and password per sign-in site, filled into the
// sign-in window's pages. Passwords go to the server and never come back.
export function useSavedLogins(onError) {
  const [s, setS] = useState(null);
  const load = () =>
    api('/api/saved-logins')
      .then(setS)
      .catch((e) => onError?.(e));
  useEffect(() => {
    load();
    const on = () => load();
    window.addEventListener('cw-saved-logins', on);
    return () => window.removeEventListener('cw-saved-logins', on);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const post = async (action, body) => {
    const next = await api(`/api/saved-logins/${action}`, { method: 'POST', body });
    setS(next);
    return next;
  };
  return [s, post];
}

/** Passphrase box that unlocks (or first sets up) saved sign-ins. */
export function UnlockForm({ s, post, onError, compact }) {
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const setup = !s.setUp;
  const go = async (e) => {
    e.preventDefault();
    if (setup && pass !== pass2) return onError?.(new Error("The passphrases don't match"));
    setBusy(true);
    try {
      await post(setup ? 'setup' : 'unlock', { passphrase: pass, remember });
      setPass('');
      setPass2('');
    } catch (err) {
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className={`saved-unlock ${compact ? 'compact' : ''}`} onSubmit={go}>
      <Input type="password" size={compact ? 'sm' : undefined} value={pass} placeholder={setup ? 'New passphrase (8+ characters)' : 'Passphrase'} onChange={(e) => setPass(e.target.value)} autoComplete={setup ? 'new-password' : 'current-password'} />
      {setup && <Input type="password" size={compact ? 'sm' : undefined} value={pass2} placeholder="Passphrase again" onChange={(e) => setPass2(e.target.value)} autoComplete="new-password" />}
      {setup && !compact && (
        <Checkbox checked={remember} onChange={setRemember}>
          Stay unlocked after restarts
        </Checkbox>
      )}
      <Button type="submit" size="sm" variant="primary" disabled={busy || !pass}>
        {busy ? '…' : setup ? 'Set up' : 'Unlock'}
      </Button>
    </form>
  );
}

const blank = { id: null, origin: '', label: '', username: '', password: '' };

/** Add/edit form. origin may be prefilled from an open sign-in page. */
export function SiteForm({ initial, tab, post, onError, onDone }) {
  const [f, setF] = useState({ ...blank, ...initial });
  // A local MCP page (tab, or a saved "mcp:" entry): the server knows which MCP server it is, no address to type.
  const local = !!tab || /^mcp:/.test(f.origin || '');
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const go = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await post('save', tab ? { tab, local: true, label: f.label, username: f.username, password: f.password } : f);
      onDone?.();
    } catch (err) {
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="saved-form" onSubmit={go}>
      {!local && <Input mono value={f.origin} placeholder="Sign-in page, e.g. https://login.microsoftonline.com" onChange={set('origin')} spellCheck={false} />}
      <Input value={f.label} placeholder="Name (optional), e.g. Work SSO" onChange={set('label')} />
      <Input value={f.username} placeholder="Username or email" onChange={set('username')} autoComplete="off" spellCheck={false} />
      <Input type="password" value={f.password} placeholder={f.id ? 'Password (leave empty to keep it)' : 'Password'} onChange={set('password')} autoComplete="new-password" />
      <div className="saved-form-btns">
        <Button type="submit" size="sm" variant="primary" disabled={busy || (!local && !f.origin) || !f.username || (!f.id && !f.password)}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
        {onDone && (
          <Button type="button" size="sm" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

const hostOf = (o) => {
  if (/^mcp:server\//.test(o)) return 'MCP server';
  if (/^mcp:/.test(o)) return 'local MCP page';
  try {
    return new URL(o).host;
  } catch {
    return o;
  }
};

export default function SavedLogins({ onError }) {
  const [s, post] = useSavedLogins(onError);
  const [edit, setEdit] = useState(null);
  const act = (a, b) => post(a, b).catch(onError);
  if (!s) return null;
  const unused = s.sites.filter((x) => x.mcp?.unused).length;
  return (
    <div className="saved-logins">
      <div className="set-row">
        <div className="set-label">
          Saved passwords for sign-in pages
          <div className="desc">
            When a company sign-in page (SSO) opens in the sign-in window, its saved username and password are filled in and sent, only on the exact site you saved them for. An MCP server's own sign-in page on this machine (127.0.0.1) is matched by the MCP server that serves it instead, by its name in your MCP settings, so it keeps working when the server's version changes. Save those from the sign-in window. MFA stays with you. Passwords are encrypted on the server, never shown again, and never given to Claude; Claude's own browser tabs never get them.
          </div>
        </div>
        <div className="set-ctl fields sm">
          {s.setUp && s.unlocked && (
            <Button size="sm" variant="ghost" onClick={() => act('lock')}>
              Lock
            </Button>
          )}
        </div>
      </div>
      {(!s.setUp || !s.unlocked) && (
        <div className="set-row">
          <div className="set-label">
            <div className="desc">{s.setUp ? 'Locked. Unlock to fill sign-ins and edit them (needed again after the server restarts).' : 'Choose a passphrase that encrypts them. It is not saved anywhere; after a server restart you type it once to unlock.'}</div>
          </div>
          <div className="set-ctl">
            <UnlockForm s={s} post={post} onError={onError} />
          </div>
        </div>
      )}
      {s.setUp && s.unlocked && (
        <div className="set-row">
          <div className="set-label">
            Stay unlocked after restarts
            <div className="desc">Keeps the key in a file on the server so autofill works right after a restart or update. Anything that can read the server's files, including a chat's shell commands, could then read the passwords.</div>
          </div>
          <div className="set-ctl fields sm">
            <Checkbox checked={s.remember} onChange={(v) => act('remember', { remember: v })} />
          </div>
        </div>
      )}
      <div className="item-list">
        {s.sites.map((site) =>
          edit?.id === site.id ? (
            <div key={site.id} className="item card">
              <SiteForm initial={{ ...site, password: '' }} post={post} onError={onError} onDone={() => setEdit(null)} />
            </div>
          ) : (
            <div key={site.id} className="item card">
              <span className={`dot ${s.unlocked ? 'on' : 'off'}`} />
              <div className="item-main">
                <div className="item-title">
                  {site.label} <span className="tag">{hostOf(site.origin)}</span>
                </div>
                <div className="item-sub full">{s.unlocked ? `${site.username} · password saved` : 'Locked'}</div>
                {site.mcp?.unused && <div className="item-sub full warn">{site.mcp.name ? `No MCP server named ${site.mcp.name} is set up anymore.` : 'Saved for one exact version of an MCP server command, and no configured MCP server runs it now.'}</div>}
                {site.mcp?.exact && !site.mcp.unused && <div className="item-sub full">Saved for this exact command. It moves to the server's name the next time its sign-in page opens.</div>}
              </div>
              {s.unlocked && (
                <Button size="sm" variant="ghost" onClick={() => setEdit(site)}>
                  Edit
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => act('remove', { id: site.id })}>
                Remove
              </Button>
            </div>
          )
        )}
      </div>
      {unused > 0 && (
        <div className="saved-prune">
          <Button size="sm" variant="ghost" onClick={() => act('prune')}>
            Remove {unused} unused MCP {unused === 1 ? 'entry' : 'entries'}
          </Button>
        </div>
      )}
      {s.setUp && s.unlocked && (edit === 'new' ? <SiteForm post={post} onError={onError} onDone={() => setEdit(null)} /> : <Button size="sm" onClick={() => setEdit('new')}>Add a sign-in</Button>)}
    </div>
  );
}
