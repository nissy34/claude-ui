import React, { useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { McpLogins, PasteCallback } from './chat/McpAuth.jsx';
import { Button, IconButton, Segmented, Toggle } from './ui/index.jsx';
import { confirmDialog } from './ui/dialogs.jsx';


export function ProjectPicker({ projects, value, onChange, allowNone = true }) {
  const options = [...new Set([value, ...projects.projects.map((p) => p.path)].filter(Boolean))];
  return (
    <select className="field sm proj-pick" value={value || ''} onChange={(e) => onChange(e.target.value)}>
      {allowNone && <option value="">No folder (user settings)</option>}
      {options.map((p) => (
        <option key={p} value={p}>
          {p.split(/[\\/]/).filter(Boolean).pop()} — {p}
        </option>
      ))}
    </select>
  );
}

function useAction(onError, reload) {
  const [busy, setBusy] = useState('');
  const run = async (key, fn) => {
    setBusy(key);
    try {
      await fn();
      await reload?.();
      return true;
    } catch (e) {
      onError(e);
      return false;
    } finally {
      setBusy('');
    }
  };
  return [busy, run];
}

// ---------- MCP servers ----------
function serverSummary(c) {
  if (c.url) return `${c.type || 'http'} · ${c.url}`;
  return [c.command, ...(c.args || [])].join(' ');
}

const SECRET_KEY = /pass|secret|token|key|auth|cred|pwd|pin/i;
const toRows = (obj) => Object.entries(obj || {}).map(([k, v]) => ({ k, v: String(v ?? '') }));
const fromRows = (rows) => Object.fromEntries(rows.filter((r) => r.k.trim()).map((r) => [r.k.trim(), r.v]));
const quoteArg = (a) => (/[\s"']/.test(a) ? (a.includes('"') ? `'${a}'` : `"${a}"`) : a);
const b64 = (txt) => btoa(String.fromCharCode(...new TextEncoder().encode(txt)));
const unb64 = (txt) => {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(txt), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
};

// Pull a "Authorization: Basic/Bearer" header out into the sign-in fields so it can be edited as a username + password.
function splitAuth(headers) {
  const rows = toRows(headers);
  const i = rows.findIndex((r) => r.k.toLowerCase() === 'authorization');
  if (i < 0) return { rows, auth: { kind: 'none', user: '', pass: '', token: '' } };
  const v = rows[i].v.trim();
  const basic = /^basic\s+(.+)$/i.exec(v);
  const bearer = /^bearer\s+(.+)$/i.exec(v);
  const dec = basic && unb64(basic[1]);
  if (dec != null && dec.includes(':')) {
    rows.splice(i, 1);
    return {
      rows,
      auth: {
        kind: 'basic',
        user: dec.slice(0, dec.indexOf(':')),
        pass: dec.slice(dec.indexOf(':') + 1),
        token: '',
      },
    };
  }
  if (bearer) {
    rows.splice(i, 1);
    return {
      rows,
      auth: { kind: 'bearer', user: '', pass: '', token: bearer[1] },
    };
  }
  return { rows, auth: { kind: 'none', user: '', pass: '', token: '' } };
}

function SecretInput({ value, onChange, placeholder, secret = true, autoComplete }) {
  const [show, setShow] = useState(false);
  return (
    <span className="secret-in">
      <input type={secret && !show ? 'password' : 'text'} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoComplete={autoComplete || 'off'} spellCheck={false} />
      <IconButton type="button"  title={show ? 'Hide' : 'Show'} onClick={() => setShow(!show)} style={secret ? undefined : { visibility: 'hidden' }} tabIndex={secret ? 0 : -1}>
        {show ? '🙈' : '👁'}
      </IconButton>
    </span>
  );
}

function KeyValueRows({ rows, onChange, keyPlaceholder, addLabel }) {
  const upd = (i, patch) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="kv-rows">
      {rows.map((r, i) => (
        <div className="kv-row" key={i}>
          <input value={r.k} onChange={(e) => upd(i, { k: e.target.value })} placeholder={keyPlaceholder} spellCheck={false} />
          <SecretInput value={r.v} onChange={(v) => upd(i, { v })} placeholder="value" secret={SECRET_KEY.test(r.k)} />
          <IconButton type="button" danger title="Remove" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            ✕
          </IconButton>
        </div>
      ))}
      <Button type="button" size="sm" className="kv-add" onClick={() => onChange([...rows, { k: '', v: '' }])}>
        + {addLabel}
      </Button>
    </div>
  );
}

function initForm(cwd, edit) {
  const c = edit?.config || {};
  const remote = !!c.url;
  const { rows, auth } = splitAuth(c.headers);
  return {
    name: edit?.name || '',
    transport: remote ? c.type || 'http' : 'stdio',
    command: remote ? '' : [c.command, ...(c.args || [])].filter(Boolean).map(quoteArg).join(' '),
    url: c.url || '',
    env: toRows(c.env),
    headers: rows,
    auth,
    scope: edit?.scope || (cwd ? 'local' : 'user'),
  };
}

function ServerForm({ cwd, edit, onDone, onError }) {
  const [f, setF] = useState(() => initForm(cwd, edit));
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const put = (k, v) => setF({ ...f, [k]: v });
  const setAuth = (patch) => setF({ ...f, auth: { ...f.auth, ...patch } });
  const submit = async (e) => {
    e.preventDefault();
    // Keep settings this form doesn't show (timeouts, oauth, …) when editing.
    const { command, args, env, url, headers, type, ...rest } = edit?.config || {};
    let server;
    if (f.transport === 'stdio') {
      const parts = f.command.match(/"[^"]*"|'[^']*'|\S+/g) || [];
      if (!parts.length) return onError(new Error('Enter the command to run'));
      server = {
        ...rest,
        type: 'stdio',
        command: parts[0].replace(/^["']|["']$/g, ''),
        args: parts.slice(1).map((a) => a.replace(/^["']|["']$/g, '')),
      };
      const envObj = fromRows(f.env);
      if (Object.keys(envObj).length) server.env = envObj;
    } else {
      if (!f.url.trim()) return onError(new Error('Enter the server URL'));
      server = { ...rest, type: f.transport, url: f.url.trim() };
      const h = fromRows(f.headers.filter((r) => !(f.auth.kind !== 'none' && r.k.trim().toLowerCase() === 'authorization')));
      if (f.auth.kind === 'basic') {
        if (!f.auth.user) return onError(new Error('Enter the username'));
        h.Authorization = `Basic ${b64(`${f.auth.user}:${f.auth.pass}`)}`;
      } else if (f.auth.kind === 'bearer') {
        if (!f.auth.token.trim()) return onError(new Error('Enter the token'));
        h.Authorization = `Bearer ${f.auth.token.trim()}`;
      }
      if (Object.keys(h).length) server.headers = h;
    }
    setBusy(true);
    try {
      const r = await api(`/api/claude/mcp-servers/${edit ? 'update' : 'add'}`, {
        method: 'POST',
        body: { cwd, name: f.name.trim(), scope: f.scope, server },
      });
      onDone(r);
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="add-form card sunken fields sm" onSubmit={submit} autoComplete="off">
      {edit && <div className="item-title">Edit {edit.name}</div>}
      <div className="form-grid">
        <label>Name</label>
        <input value={f.name} onChange={set('name')} placeholder="github" required disabled={!!edit} />
        <label>Type</label>
        <select value={f.transport} onChange={set('transport')}>
          <option value="stdio">Local command (stdio)</option>
          <option value="http">Remote (HTTP)</option>
          <option value="sse">Remote (SSE)</option>
        </select>
        {f.transport === 'stdio' ? (
          <>
            <label>Command</label>
            <input value={f.command} onChange={set('command')} placeholder="npx -y @modelcontextprotocol/server-filesystem /path" spellCheck={false} />
            <label className="top">Environment</label>
            <div>
              <KeyValueRows rows={f.env} onChange={(v) => put('env', v)} keyPlaceholder="USERNAME" addLabel="Add variable" />
              <div className="muted form-hint">Usernames, passwords and API keys the server reads from its environment. Values for names like PASSWORD or TOKEN are hidden.</div>
            </div>
          </>
        ) : (
          <>
            <label>URL</label>
            <input value={f.url} onChange={set('url')} placeholder="https://mcp.example.com/mcp" spellCheck={false} />
            <label>Sign-in</label>
            <select value={f.auth.kind} onChange={(e) => setAuth({ kind: e.target.value })}>
              <option value="none">None, or OAuth in a browser</option>
              <option value="basic">Username and password</option>
              <option value="bearer">API key / bearer token</option>
            </select>
            {f.auth.kind === 'basic' && (
              <>
                <label>Username</label>
                <input value={f.auth.user} onChange={(e) => setAuth({ user: e.target.value })} autoComplete="off" spellCheck={false} />
                <label>Password</label>
                <SecretInput value={f.auth.pass} onChange={(pass) => setAuth({ pass })} autoComplete="new-password" />
              </>
            )}
            {f.auth.kind === 'bearer' && (
              <>
                <label>Token</label>
                <SecretInput value={f.auth.token} onChange={(token) => setAuth({ token })} />
              </>
            )}
            <label className="top">Headers</label>
            <KeyValueRows rows={f.headers} onChange={(v) => put('headers', v)} keyPlaceholder="X-Api-Key" addLabel="Add header" />
          </>
        )}
        <label>Available in</label>
        <select value={f.scope} onChange={set('scope')} disabled={!!edit}>
          <option value="user">All folders (user)</option>
          <option value="local" disabled={!cwd}>
            This folder, just me (local)
          </option>
          <option value="project" disabled={!cwd}>
            This folder, shared in .mcp.json (project)
          </option>
        </select>
      </div>
      <div className="row end">
        <Button type="button" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" disabled={busy}>
          {busy ? 'Saving…' : edit ? 'Save' : 'Add server'}
        </Button>
      </div>
      <p className="muted set-note">
        Saved in Claude Code’s own config ({f.scope === 'project' ? '.mcp.json in the folder, which may be committed' : '~/.claude.json'}
        ), the same place `claude mcp add` writes. Servers that need a browser sign-in (OAuth) can be signed in under Logins below, or from a chat’s + menu under Connectors.
      </p>
    </form>
  );
}

/** One line on what a save or reload did to the chats that are open. */
function appliedText(a, action) {
  if (!a || typeof a.chats !== 'number') return '';
  const n = (k) => `${k} open chat${k === 1 ? '' : 's'}`;
  const parts = [];
  if (a.chats) parts.push(`${action === 'reload' ? 'Reloaded' : 'Applied'} in ${n(a.chats)}`);
  if (a.deferred) parts.push(`${n(a.deferred)} will pick it up when ${a.deferred === 1 ? 'its turn ends' : 'their turns end'}`);
  if (a.failed) parts.push(`${n(a.failed)} could not reload (see the chat)`);
  if (!parts.length) return action === 'reload' ? 'No chats are running right now. New chats load the current servers.' : '';
  return parts.join('. ') + '.';
}

export function McpTab({ projects, activeCwd, onError }) {
  const [cwd, setCwd] = useState(activeCwd || '');
  const [data, setData] = useState(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);
  const load = () =>
    api(`/api/claude/mcp-servers${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`)
      .then(setData)
      .catch((e) => (setData({ servers: [] }), onError(e)));
  useEffect(() => {
    setData(null);
    load();
  }, [cwd]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, run] = useAction(onError, load);
  // What the last save or reload did to open chats ("Reloaded in 3 open chats").
  const [applied, setApplied] = useState('');
  const post = (action, body) =>
    api(`/api/claude/mcp-servers/${action}`, {
      method: 'POST',
      body: { cwd, ...body },
    }).then((r) => (setApplied(appliedText(r?.applied || r, action)), r));
  const reload = (name) => run(name ? `reload:${name}` : 'reload', () => post('reload', { name }));
  return (
    <>
      <div className="tab-top">
        <ProjectPicker projects={projects} value={cwd} onChange={setCwd} />
        <Button size="sm" disabled={busy === 'reload' || !data?.servers.length} title="Reload every MCP server in open chats and threads, without restarting them" onClick={() => reload()}>
          {busy === 'reload' ? 'Reloading…' : '↻ Reload all'}
        </Button>
        {!adding && !editing && (
          <Button variant="primary" size="sm" onClick={() => setAdding(true)}>
            + Add server
          </Button>
        )}
      </div>
      {(adding || editing) && (
        <ServerForm
          key={editing ? editing.scope + editing.name : 'new'}
          cwd={cwd}
          edit={editing}
          onError={onError}
          onDone={(r) => {
            setAdding(false);
            setEditing(null);
            if (r && 'applied' in r) setApplied(appliedText(r.applied, editing ? 'update' : 'add'));
            load();
          }}
        />
      )}
      <p className="muted set-note">Changes apply to new chats, and to open chats and threads right away: they reload their MCP servers and the conversation goes on. Every chat also gets the built-in sessions and browser servers.</p>
      {applied && (
        <p className="muted set-note" role="status" data-testid="mcp-applied">
          {applied}
        </p>
      )}
      {!data && <div className="muted">Checking servers… (they are health-checked, which can take a few seconds)</div>}
      {data?.servers.length === 0 && <div className="empty-box">No MCP servers yet.</div>}
      <div className="item-list">
        {data?.servers.map((s) => (
          <div key={s.scope + s.name} className="item card">
            <span className={`dot ${/connected|✓/i.test(s.status) ? 'on' : /disabled/.test(s.status) ? 'off' : /pending|needs/i.test(s.status) ? 'busy' : 'err'}`} />
            <div className="item-main">
              <div className="item-title">
                {s.name} <span className="tag">{s.scope}</span>
              </div>
              <div className="item-sub" title={serverSummary(s.config)}>
                {serverSummary(s.config)}
              </div>
              <div className="item-sub">{s.status}</div>
            </div>
            <Toggle value={s.enabled} disabled={!cwd || busy === s.name} onChange={(v) => run(s.name, () => post('toggle', { name: s.name, enabled: v }))} />
            <IconButton title={`Reload ${s.name} in open chats and threads (picks up its current settings without restarting them)`} aria-label={`Reload ${s.name}`} disabled={busy === `reload:${s.name}` || s.enabled === false} onClick={() => reload(s.name)}>
              ↻
            </IconButton>
            <IconButton
              
              title="Edit: command, URL, username and password, environment, headers"
              disabled={busy === s.name || (s.scope !== 'user' && !cwd)}
              onClick={() => {
                setAdding(false);
                setEditing(s);
                window.scrollTo?.({ top: 0, behavior: 'smooth' });
              }}
            >
              ✎
            </IconButton>
            <IconButton title="Remove" disabled={busy === s.name} onClick={async () => (await confirmDialog(`Remove the MCP server "${s.name}" (${s.scope})?`, { ok: 'Remove', danger: true })) && run(s.name, () => post('remove', { name: s.name, scope: s.scope }))}>
              🗑
            </IconButton>
          </div>
        ))}
      </div>
      {!cwd && data?.servers.length > 0 && <p className="muted set-note">Pick a folder to turn servers on or off for it.</p>}
      <McpLogins cwd={cwd} onError={onError} onChange={load} />
      <PasteCallback onError={onError} />
    </>
  );
}

// ---------- plugin options (userConfig: usernames, passwords, … a plugin's MCP servers use) ----------
function PluginConfig({ id, onDone, onError }) {
  const [cfg, setCfg] = useState(null);
  const [vals, setVals] = useState({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/api/claude/plugins/config', { method: 'POST', body: { id } })
      .then((c) => (setCfg(c), setVals({ ...(c.inputs || {}) })))
      .catch((e) => (onError(e), onDone()));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!cfg) return <div className="muted set-note">Loading options…</div>;
  const configured = new Set(cfg.configured || []);
  const save = async (e) => {
    e.preventDefault();
    const changed = {};
    for (const [k, def] of Object.entries(cfg.schema || {})) {
      const v = vals[k] ?? '';
      // Saved secrets are never shown, so an empty secret box means "keep it".
      if (def.sensitive ? v !== '' : v !== (cfg.inputs?.[k] ?? '')) changed[k] = v;
    }
    setBusy(true);
    try {
      await api('/api/claude/plugins/config/save', {
        method: 'POST',
        body: { id, values: changed },
      });
      onDone(true);
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="add-form plugin-config card sunken fields sm" onSubmit={save} autoComplete="off">
      <div className="item-title">Options for {cfg.displayName || id}</div>
      <div className="form-grid">
        {Object.entries(cfg.schema || {}).map(([k, def]) => {
          const v = vals[k] ?? '';
          const set = (x) => setVals({ ...vals, [k]: x });
          const choices = cfg.choices?.[k];
          let input;
          if (def.type === 'boolean') input = <input type="checkbox" checked={v === 'true' || v === true} onChange={(e) => set(String(e.target.checked))} style={{ justifySelf: 'start' }} />;
          else if (Array.isArray(choices) && choices.length)
            input = (
              <select value={v} onChange={(e) => set(e.target.value)}>
                <option value="">{def.default != null ? `Default (${def.default})` : 'Not set'}</option>
                {choices.map((c) => {
                  const val = typeof c === 'object' ? c.value : c;
                  return (
                    <option key={val} value={val}>
                      {typeof c === 'object' ? c.label || val : c}
                    </option>
                  );
                })}
              </select>
            );
          else if (def.sensitive) input = <SecretInput value={v} onChange={set} autoComplete="new-password" placeholder={configured.has(k) ? 'Saved. Type to replace' : 'Not set'} />;
          else
            input = (
              <input
                type={def.type === 'number' ? 'number' : 'text'}
                value={v}
                onChange={(e) => set(e.target.value)}
                placeholder={def.default != null ? `Default: ${def.default}` : def.type === 'directory' ? 'Folder path' : def.type === 'file' ? 'File path' : ''}
                spellCheck={false}
              />
            );
          return (
            <React.Fragment key={k}>
              <label className="top" title={k}>
                {def.title || k}
                {def.required && !configured.has(k) && <span className="req"> *</span>}
              </label>
              <div>
                {input}
                {def.description && <div className="muted form-hint">{def.description}</div>}
              </div>
            </React.Fragment>
          );
        })}
      </div>
      <div className="row end">
        <Button type="button" size="sm" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </div>
      <p className="muted set-note">Saved by Claude Code itself: passwords and other secret options go to its secure storage, the rest to your user settings. The plugin’s MCP servers pick them up in new chats, or after a chat restarts.</p>
    </form>
  );
}

// ---------- plugins ----------
export function PluginsTab({ onError }) {
  const [data, setData] = useState(null);
  const [q, setQ] = useState('');
  const [view, setView] = useState('installed');
  const [mkt, setMkt] = useState('');
  const [configuring, setConfiguring] = useState('');
  const load = () =>
    api('/api/claude/plugins-full')
      .then(setData)
      .catch((e) => (setData({ installed: [], available: [], marketplaces: [] }), onError(e)));
  useEffect(() => {
    load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, run] = useAction(onError, load);
  const act = (action, id, scope) =>
    run(id, () =>
      api('/api/claude/plugins/action', {
        method: 'POST',
        body: { action, id, scope },
      })
    );
  const installedIds = new Set((data?.installed || []).map((p) => p.pluginId || p.id || p.name));
  const shown = useMemo(() => {
    const list = view === 'installed' ? data?.installed || [] : (data?.available || []).filter((p) => !installedIds.has(p.pluginId));
    const n = q.toLowerCase();
    return list.filter((p) => !n || `${p.name} ${p.pluginId || p.id} ${p.description || ''}`.toLowerCase().includes(n)).slice(0, 80);
  }, [data, q, view]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <div className="tab-top">
        <Segmented
          value={view}
          onChange={setView}
          options={[
            ['installed', `Installed${data ? ` (${data.installed.length})` : ''}`],
            ['browse', 'Browse'],
            ['marketplaces', 'Marketplaces'],
          ]}
        />
        {view !== 'marketplaces' && <input className="field sm search-in" placeholder="Search plugins" value={q} onChange={(e) => setQ(e.target.value)} />}
      </div>
      <p className="muted set-note">Changes apply to new chats, and to open chats and threads right away: they reload their plugins, the plugin's skills show in their / menu, and the conversation goes on.</p>
      {!data && <div className="muted">Loading plugins…</div>}
      {data?.error && <pre className="set-pre">{data.error}</pre>}
      {view === 'marketplaces' ? (
        <>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              run('mkt', () =>
                api('/api/claude/marketplaces/action', {
                  method: 'POST',
                  body: { action: 'add', source: mkt },
                })
              ).then((ok) => ok && setMkt(''));
            }}
          >
            <input className="field sm search-in" style={{ flex: 1 }} value={mkt} onChange={(e) => setMkt(e.target.value)} placeholder="owner/repo, git URL or local path" />
            <Button variant="primary" size="sm" disabled={!mkt.trim() || busy === 'mkt'}>
              {busy === 'mkt' ? 'Adding…' : 'Add marketplace'}
            </Button>
          </form>
          <div className="item-list">
            {(data?.marketplaces || []).map((m) => {
              const name = m.name || m.id || String(m);
              return (
                <div key={name} className="item card">
                  <div className="item-main">
                    <div className="item-title">{name}</div>
                    <div className="item-sub">{m.source ? JSON.stringify(m.source) : m.url || m.path || ''}</div>
                  </div>
                  <Button
                    size="sm"
                    disabled={!!busy}
                    onClick={() =>
                      run(name, () =>
                        api('/api/claude/marketplaces/action', {
                          method: 'POST',
                          body: { action: 'update', name },
                        })
                      )
                    }
                  >
                    Update
                  </Button>
                  <IconButton
                    
                    title="Remove"
                    onClick={async () =>
                      (await confirmDialog(`Remove marketplace ${name}?`, { ok: 'Remove', danger: true })) &&
                      run(name, () =>
                        api('/api/claude/marketplaces/action', {
                          method: 'POST',
                          body: { action: 'remove', name },
                        })
                      )
                    }
                  >
                    🗑
                  </IconButton>
                </div>
              );
            })}
            {data && !data.marketplaces?.length && <div className="empty-box">No extra marketplaces. The built-in plugin directory is always available under Browse.</div>}
          </div>
        </>
      ) : (
        <div className="item-list">
          {data && shown.length === 0 && <div className="empty-box">{view === 'installed' ? 'No plugins installed yet. Find some under Browse.' : 'No matches.'}</div>}
          {shown.map((p) => {
            const id = p.pluginId || p.id || p.name;
            const enabled = p.enabled !== false;
            const unset = p.unconfigured?.length || 0;
            return (
              <React.Fragment key={id + (p.scope || '')}>
                <div className="item card">
                  <div className="item-main">
                    <div className="item-title">
                      {p.name || id} {p.version && <span className="tag">v{p.version}</span>} {p.scope && <span className="tag">{p.scope}</span>}
                      {view === 'installed' && unset > 0 && <span className="tag warn">{unset === 1 ? '1 option not set' : `${unset} options not set`}</span>}
                    </div>
                    <div className="item-sub wrap">{p.description || id}</div>
                  </div>
                  {view === 'installed' ? (
                    <>
                      {p.hasUserConfig && (
                        <Button size="sm" className={`${unset ? 'primary' : ''}`} disabled={busy === id} onClick={() => setConfiguring(configuring === id ? '' : id)}>
                          Configure
                        </Button>
                      )}
                      <Toggle value={enabled} disabled={busy === id} onChange={(v) => act(v ? 'enable' : 'disable', id, p.scope)} />
                      <Button size="sm" disabled={busy === id} onClick={() => act('update', id)}>
                        Update
                      </Button>
                      <IconButton title="Uninstall" disabled={busy === id} onClick={async () => (await confirmDialog(`Uninstall ${p.name || id}?`, { ok: 'Uninstall', danger: true })) && act('uninstall', id, p.scope)}>
                        🗑
                      </IconButton>
                    </>
                  ) : (
                    <Button variant="primary" size="sm" disabled={busy === id} onClick={() => act('install', id, 'user')}>
                      {busy === id ? 'Installing…' : 'Install'}
                    </Button>
                  )}
                </div>
                {view === 'installed' && configuring === id && (
                  <PluginConfig
                    id={id}
                    onError={onError}
                    onDone={(saved) => {
                      setConfiguring('');
                      if (saved) load();
                    }}
                  />
                )}
              </React.Fragment>
            );
          })}
        </div>
      )}
    </>
  );
}

// ---------- skills ----------
const TEMPLATE = (name) => `---
name: ${name}
description: One line on when Claude should use this skill.
---

# ${name}

Steps Claude should follow…
`;

export function SkillsTab({ projects, activeCwd, onError }) {
  const [cwd, setCwd] = useState(activeCwd || '');
  const [list, setList] = useState(null);
  const [edit, setEdit] = useState(null); // {scope,id,content,create}
  const load = () =>
    api(`/api/claude/skills${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`)
      .then((r) => setList(r.skills))
      .catch((e) => (setList([]), onError(e)));
  useEffect(() => {
    load();
  }, [cwd]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, run] = useAction(onError, load);
  const post = (action, body) =>
    api(`/api/claude/skills/${action}`, {
      method: 'POST',
      body: { cwd, ...body },
    });

  if (edit)
    return (
      <div className="skill-edit">
        <div className="tab-top">
          {edit.create ? (
            <>
              <input
                className="field sm search-in"
                value={edit.id}
                placeholder="skill-name"
                onChange={(e) =>
                  setEdit({
                    ...edit,
                    id: e.target.value.replace(/[^\w.-]/g, '-'),
                  })
                }
              />
              <select className="field sm proj-pick" value={edit.scope} onChange={(e) => setEdit({ ...edit, scope: e.target.value })}>
                <option value="user">All folders</option>
                <option value="project" disabled={!cwd}>
                  This folder
                </option>
              </select>
            </>
          ) : (
            <b className="grow">
              {edit.id} <span className="tag">{edit.scope}</span>
            </b>
          )}
        </div>
        <textarea className="skill-text" value={edit.content} onChange={(e) => setEdit({ ...edit, content: e.target.value })} spellCheck={false} />
        <div className="row end">
          <Button size="sm" onClick={() => setEdit(null)}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!edit.id || busy === 'save'} onClick={() => run('save', () => post('save', edit)).then((ok) => ok && setEdit(null))}>
            Save skill
          </Button>
        </div>
      </div>
    );

  return (
    <>
      <div className="tab-top">
        <ProjectPicker projects={projects} value={cwd} onChange={setCwd} />
        <Button
          variant="primary" size="sm"
          onClick={() =>
            setEdit({
              scope: 'user',
              id: '',
              content: TEMPLATE('my-skill'),
              create: true,
            })
          }
        >
          + New skill
        </Button>
      </div>
      <p className="muted set-note">Skills are folders with a SKILL.md in ~/.claude/skills (all projects) or .claude/skills (one project). Plugin skills are managed under Plugins. Open chats pick up added, changed or removed skills on their own; /reload-mcp reloads plugins and skills by hand.</p>
      {!list && <div className="muted">Loading…</div>}
      {list?.length === 0 && <div className="empty-box">No skills yet.</div>}
      <div className="item-list">
        {list?.map((s) => (
          <div key={s.scope + s.id} className="item card">
            <div className="item-main">
              <div className="item-title">
                {s.name} <span className="tag">{s.scope}</span>
              </div>
              <div className="item-sub wrap">{s.description}</div>
            </div>
            <Toggle value={s.enabled} disabled={busy === s.id} onChange={(v) => run(s.id, () => post('toggle', { scope: s.scope, id: s.id, enabled: v }))} />
            <Button
              size="sm"
              onClick={() =>
                post('get', { scope: s.scope, id: s.id })
                  .then((r) => setEdit({ scope: s.scope, id: s.id, content: r.content }))
                  .catch(onError)
              }
            >
              Edit
            </Button>
            <IconButton title="Delete" onClick={async () => (await confirmDialog(`Delete the skill "${s.name}"? It's moved to a .trash folder next to it.`, { ok: 'Delete', danger: true })) && run(s.id, () => post('delete', { scope: s.scope, id: s.id }))}>
              🗑
            </IconButton>
          </div>
        ))}
      </div>
    </>
  );
}
