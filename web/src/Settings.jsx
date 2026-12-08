import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import { getThemePref, setThemePref } from './theme.js';
import { getPrefs, setPref } from './prefs.js';
import { MODES } from './chat/Composer.jsx';
import { useModels } from './models.js';
import { McpTab, PluginsTab, SkillsTab } from './Customize.jsx';
import DesktopTab from './DesktopTab.jsx';
import TeamsTab from './TeamsTab.jsx';
import ServerTab from './ServerTab.jsx';
import SignInsTab from './SignIns.jsx';
import { GatewaySettings } from './Gateway.jsx';
import { ClaudeTokenSettings } from './ClaudeToken.jsx';
import { GitIdentitySettings } from './GitIdentity.jsx';
import { EnvironmentsTab } from './Environments.jsx';
import { Button, IconButton, Modal, ModalHead, Segmented, Toggle } from './ui/index.jsx';

const TABS = [
  ['general', 'General'],
  ['chats', 'Chats'],
  ['environments', 'Environments'],
  ['permissions', 'Permissions'],
  ['mcp', 'MCP servers'],
  ['signins', 'Sign-ins'],
  ['plugins', 'Plugins'],
  ['skills', 'Skills'],
  ['desktop', 'Claude Desktop'],
  ['teams', 'Teams'],
  ['account', 'Account'],
  ['server', 'Server'],
  ['about', 'About'],
];

function Row({ label, desc, children }) {
  return (
    <div className="set-row">
      <div className="set-label">
        {label}
        {desc && <div className="desc">{desc}</div>}
      </div>
      <div className="set-ctl fields sm">{children}</div>
    </div>
  );
}

function General({ prefs, set, onKeys }) {
  const [theme, setTheme] = useState(getThemePref);
  const [perm, setPerm] = useState(() => ('Notification' in window ? Notification.permission : 'unsupported'));
  return (
    <>
      <Row label="Theme">
        <Segmented
          value={theme}
          options={[
            ['system', 'System'],
            ['light', 'Light'],
            ['dark', 'Dark'],
          ]}
          onChange={(t) => (setThemePref(t), setTheme(t))}
        />
      </Row>
      <Row label="Chat text size">
        <Segmented
          value={prefs.fontSize}
          options={[
            ['small', 'S'],
            ['medium', 'M'],
            ['large', 'L'],
            ['xlarge', 'XL'],
          ]}
          onChange={(v) => set('fontSize', v)}
        />
      </Row>
      <Row label="Enter sends the message" desc="When off, use Ctrl+Enter to send. On phones the send button is always used.">
        <Toggle value={prefs.sendOnEnter} onChange={(v) => set('sendOnEnter', v)} />
      </Row>
      <Row label="Suggested next message" desc="After Claude replies, show a likely next message in gray in the empty box. Press Tab (or tap Use) to take it.">
        <Toggle value={prefs.suggestions} onChange={(v) => set('suggestions', v)} />
      </Row>
      <Row label="Desktop notifications" desc={perm === 'denied' ? 'Blocked in this browser. Allow them in the site settings.' : 'Notify when Claude finishes or needs approval while this tab is in the background.'}>
        {perm === 'default' ? (
          <Button size="sm" onClick={() => Notification.requestPermission().then(setPerm)}>
            Allow
          </Button>
        ) : (
          <Toggle value={prefs.notifications && perm === 'granted'} onChange={(v) => set('notifications', v)} />
        )}
      </Row>
      <Row label="Keyboard shortcuts">
        <Button size="sm" onClick={onKeys}>
          Show
        </Button>
      </Row>
    </>
  );
}

function Chats({ prefs, set }) {
  const models = useModels();
  const list = models.length ? models : [{ id: '', displayName: 'Default' }];
  return (
    <>
      <p className="muted set-note">Used for each new chat. You can still change them from the composer.</p>
      <Row label="Model">
        <select value={prefs.newModel} onChange={(e) => set('newModel', e.target.value)}>
          {list.map((m) => (
            <option key={m.id} value={m.id}>
              {m.displayName}
            </option>
          ))}
          {prefs.newModel && !list.some((m) => m.id === prefs.newModel) && <option value={prefs.newModel}>{prefs.newModel}</option>}
        </select>
      </Row>
      <Row label="Permission mode" desc="For a folder you haven't used yet. A new chat in a folder starts in the mode you last picked there.">
        <select value={prefs.newMode} onChange={(e) => set('newMode', e.target.value)}>
          {MODES.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </Row>
      <Row label="Effort">
        <select value={prefs.newEffort} onChange={(e) => set('newEffort', e.target.value)}>
          <option value="">Default</option>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
          <option value="xhigh">Extra high</option>
          <option value="max">Max</option>
        </select>
      </Row>
      <ServerChatPrefs />
    </>
  );
}

// Chat settings kept on the server (background work needs them): auto-archive and worktrees.
function ServerChatPrefs() {
  const [p, setP] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api('/api/chat-prefs').then(setP).catch((e) => setErr(e.message));
  }, []);
  const save = async (patch) => {
    setErr('');
    try {
      setP(await api('/api/chat-prefs', { method: 'PUT', body: patch }));
    } catch (e) {
      setErr(e.message);
    }
  };
  if (!p) return err ? <p className="set-err">{err}</p> : null;
  return (
    <>
      <h4 className="set-sub">Pull requests and worktrees</h4>
      <Row label="Auto-archive after PR merge or close" desc="A chat whose pull request merged or closed moves to Archived once it is idle. Pinned chats stay.">
        <Toggle value={p.autoArchive} onChange={(v) => save({ autoArchive: v })} label="Auto-archive after PR merge or close" />
      </Row>
      <Row label="Worktree folder" desc="Where new worktrees go, one subfolder per repository. Empty: inside each repository, in .claude/worktrees.">
        <input defaultValue={p.worktreeDir} placeholder="Inside the repository" onBlur={(e) => e.target.value !== p.worktreeDir && save({ worktreeDir: e.target.value })} />
      </Row>
      <Row label="Branch prefix" desc="Put before every new worktree branch name.">
        <input defaultValue={p.branchPrefix} placeholder="claude/" onBlur={(e) => e.target.value !== p.branchPrefix && save({ branchPrefix: e.target.value })} />
      </Row>
      <p className="muted set-note">A <code>.worktreeinclude</code> file in a repository (gitignore syntax) copies matching ignored files, such as <code>.env</code>, into each new worktree.</p>
      {err && <p className="set-err">{err}</p>}
    </>
  );
}

function Permissions({ projects, activeCwd, onError }) {
  const [cwd, setCwd] = useState(activeCwd || '');
  const [rules, setRules] = useState(null);
  const load = () =>
    api(`/api/claude/permissions${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`)
      .then((r) => setRules(r.rules))
      .catch((e) => (setRules([]), onError(e)));
  useEffect(() => {
    setRules(null);
    load();
  }, [cwd]); // eslint-disable-line react-hooks/exhaustive-deps
  const remove = (r) =>
    api('/api/claude/permissions/remove', { method: 'POST', body: { cwd, scope: r.scope, behavior: r.behavior, rule: r.rule } })
      .then(load)
      .catch(onError);
  const options = [...new Set([activeCwd, ...projects.projects.map((p) => p.path)].filter(Boolean))];
  return (
    <>
      <p className="muted set-note">Rules saved with "Always allow" and rules from your Claude Code settings files. Removing one takes effect in new chats.</p>
      <Row label="Folder">
        <select value={cwd} onChange={(e) => setCwd(e.target.value)}>
          <option value="">User settings only</option>
          {options.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </Row>
      {!rules && <div className="muted">Loading…</div>}
      {rules?.length === 0 && <div className="muted">No saved rules.</div>}
      {rules?.length > 0 && (
        <div className="rule-list">
          {rules.map((r, i) => (
            <div key={i} className="rule card">
              <span className={`pill rbadge ${r.behavior === 'allow' ? 'green' : r.behavior === 'deny' ? 'red' : ''}`}>{r.behavior === 'defaultMode' ? 'mode' : r.behavior}</span>
              <code title={r.file}>{r.rule}</code>
              <span className="muted rscope">{r.scope}</span>
              {r.behavior !== 'defaultMode' && (
                <IconButton title="Remove" onClick={() => remove(r)}>
                  ✕
                </IconButton>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function TextTab({ url, note }) {
  const [data, setData] = useState(null);
  const load = () => {
    setData(null);
    api(url)
      .then(setData)
      .catch((e) => setData({ text: e.message }));
  };
  useEffect(load, [url]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <p className="muted set-note">
        {note}{' '}
        <button className="link-btn" onClick={load}>
          Refresh
        </button>
      </p>
      <pre className="set-pre">{data ? data.text || 'Nothing configured.' : 'Checking… (this can take a few seconds)'}</pre>
    </>
  );
}

function Account({ onError }) {
  const [s, setS] = useState(null);
  const [gw, setGw] = useState(null);
  const [tk, setTk] = useState(null);
  const load = () =>
    api('/api/claude/status')
      .then(setS)
      .catch((e) => setS({ error: e.message }));
  useEffect(() => {
    load();
  }, []);
  // After a gateway change, ask Claude Code again how it signs in.
  const onChange = (r) => {
    if (gw && (gw.active !== r.active || gw.mode?.baseUrl !== r.mode?.baseUrl)) load();
    setGw(r);
  };
  const onToken = (r) => {
    if (tk && (tk.active !== r.active || tk.tokenHint !== r.tokenHint || tk.use !== r.use)) load();
    setTk(r);
  };
  const a = s?.auth || {};
  const fields = Object.entries(a).filter(([, v]) => v != null && typeof v !== 'object');
  return (
    <>
      <h4 className="set-h" style={{ marginTop: 0 }}>
        Claude login
      </h4>
      <ClaudeTokenSettings onError={onError} onChange={onToken} gateway={gw} />
      <h4 className="set-h">AI gateway</h4>
      <GatewaySettings onError={onError} onChange={onChange} />
      <h4 className="set-h">Git identity</h4>
      <GitIdentitySettings onError={onError} />
      <h4 className="set-h">How Claude Code signs in</h4>
      <p className="muted set-note">
        {gw?.mode
          ? 'Claude Code uses the gateway key, so a Claude login on the server is not needed. This is what Claude Code reports:'
          : tk?.mode
            ? 'Claude Code uses the OAuth token, so the Claude login on the server is not used. This is what Claude Code reports:'
            : 'The Claude Code login on the server. Use "Log in again" in a chat\'s menu to change it.'}
      </p>
      {!s ? (
        <div className="muted">Checking…</div>
      ) : s.error ? (
        <div className="muted">{s.error}</div>
      ) : a.raw ? (
        <pre className="set-pre">{a.raw}</pre>
      ) : (
        <div className="kv">
          {fields.map(([k, v]) => (
            <React.Fragment key={k}>
              <span className="k">{k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase())}</span>
              <span className="v">{String(v)}</span>
            </React.Fragment>
          ))}
        </div>
      )}
    </>
  );
}

function About() {
  const [s, setS] = useState(null);
  useEffect(() => {
    api('/api/claude/status')
      .then(setS)
      .catch(() => setS({}));
  }, []);
  return (
    <div className="kv">
      <span className="k">Claude Code</span>
      <span className="v">{s?.version || '…'}</span>
      <span className="k">Server</span>
      <span className="v">
        {s ? `Node ${s.node} on ${s.platform}` : '…'}
      </span>
      <span className="k">Folders root</span>
      <span className="v">{s?.projectsRoot || '…'}</span>
      <span className="k">Data folder</span>
      <span className="v">{s?.dataDir || '…'}</span>
    </div>
  );
}

export default function Settings({ projects, activeCwd, onClose, onError, onKeys, initialTab }) {
  const [tab, setTab] = useState(initialTab || 'general');
  const [prefs, setPrefs] = useState(getPrefs);
  const set = (k, v) => setPrefs(setPref(k, v));
  return (
    <Modal onClose={onClose} size="wide" className="settings">
      <nav className="set-nav">
        <div className="set-title">Settings</div>
        {TABS.map(([id, label]) => (
          <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>
      <div className="set-main">
        <ModalHead title={TABS.find((t) => t[0] === tab)[1]} onClose={onClose} />
        <div className="modal-body">
          {tab === 'general' && <General prefs={prefs} set={set} onKeys={onKeys} />}
          {tab === 'chats' && <Chats prefs={prefs} set={set} />}
          {tab === 'environments' && <EnvironmentsTab projects={projects} onError={onError} />}
          {tab === 'permissions' && <Permissions projects={projects} activeCwd={activeCwd} onError={onError} />}
          {tab === 'mcp' && <McpTab projects={projects} activeCwd={activeCwd} onError={onError} />}
          {tab === 'signins' && <SignInsTab onError={onError} />}
          {tab === 'plugins' && <PluginsTab onError={onError} />}
          {tab === 'skills' && <SkillsTab projects={projects} activeCwd={activeCwd} onError={onError} />}
          {tab === 'desktop' && <DesktopTab onError={onError} projects={projects} activeCwd={activeCwd} />}
          {tab === 'teams' && <TeamsTab onError={onError} />}
          {tab === 'account' && <Account onError={onError} />}
          {tab === 'server' && <ServerTab onError={onError} />}
          {tab === 'about' && <About />}
        </div>
      </div>
    </Modal>
  );
}

const KEYS = [
  ['Ctrl/⌘ K', 'Search chats, files and actions'],
  ['Ctrl/⌘ B', 'Show or hide the sidebar'],
  ['Ctrl/⌘ ,', 'Settings'],
  ['Ctrl/⌘ /', 'Keyboard shortcuts'],
  ['Enter', 'Send (Shift+Enter for a new line)'],
  ['Shift Tab', 'Cycle permission mode'],
  ['Esc', 'Stop Claude while it works'],
  ['Alt ↑ ↓', 'Previous or next chat'],
  ['Alt 1…9', 'Go to the chat at that place in the sidebar'],
  ['Ctrl Alt N', 'New chat'],
  ['Alt click', 'Open a chat in split view (from the sidebar)'],
  ['Ctrl Alt W', 'Leave split view'],
  ['Ctrl/⌘ F', 'Find in this chat'],
  ['Ctrl ;', 'Side chat'],
  ['Ctrl O', 'Cycle view: normal, thinking, verbose'],
  ['Ctrl `', 'Terminal'],
  ['Ctrl/⌘ Shift D', 'Changes and diff'],
  ['Ctrl/⌘ Shift B', 'Browser'],
  ['Ctrl/⌘ Shift M', 'Permission mode menu'],
  ['Ctrl/⌘ Shift E', 'Effort menu'],
  ['Ctrl/⌘ Shift I', 'Model menu (where the browser lets it through)'],
  ['!', 'Run a shell command at the start of a message'],
  ['/', 'Slash commands at the start of a message'],
  ['@', 'Mention a file'],
  ['↑ ↓ Tab', 'Move through and pick a suggestion'],
];

export function Shortcuts({ onClose }) {
  return (
    <Modal onClose={onClose}>
      <ModalHead title="Keyboard shortcuts" onClose={onClose} />
      <div className="modal-body">
        <div className="kv keys">
          {KEYS.map(([k, d]) => (
            <React.Fragment key={k}>
              <span className="k">
                {k.split(' ').map((p) => (
                  <kbd key={p}>{p}</kbd>
                ))}
              </span>
              <span className="v">{d}</span>
            </React.Fragment>
          ))}
        </div>
      </div>
    </Modal>
  );
}
