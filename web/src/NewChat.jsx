import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { folderMode, getPrefs, setPref } from './prefs.js';
import { Button, Checkbox, IconButton, Menu, Modal, ModalHead, useDismiss } from './ui/index.jsx';
import { promptDialog } from './ui/dialogs.jsx';
import BranchPicker from './BranchPicker.jsx';
import { useSlashMenu } from './chat/SlashMenu.jsx';
import ModelMenu from './chat/ModelMenu.jsx';
import { AttachChip, EFFORTS, MODES, SpeechRec, fmtSize, readFile, sendableImage } from './chat/Composer.jsx';
import { findModel, useModels } from './models.js';
import { EnvironmentDialog, ClonePanel, FolderIcon, EnvIcon, GitIcon, envSummary } from './Environments.jsx';

// What a new chat starts in: "No folder", a folder path, or "env:<id>". Remembered per browser.
export const NO_FOLDER = '__none__';
const ENV = 'env:';
const LAST_KEY = 'cw.lastFolder'; // older builds: the folder or "env:<id>"
const ENV_KEY = 'cw.lastEnv'; // the environment: '' for this server, or an environment id
const FOLDER_KEY = 'cw.lastServerFolder'; // the folder picked under "This server"
const WT_KEY = 'cw.worktree';
const DRAFT_KEY = 'cw.draft.new';
const SHOWN = 4; // entries in the Local group before "More"
// CLI commands that only act on a conversation that already has messages.
const NEEDS_HISTORY = new Set(['clear', 'compact', 'recap', 'rename', 'rewind', 'resume']);

// crypto.randomUUID needs a secure context (https or localhost); plain http on a LAN has none.
const uuid = () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));

const MAX_INLINE = 30 * 1024 * 1024; // base64 picture bytes sent with the first message

const read = (k) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k, v) => {
  try {
    v == null || v === '' ? localStorage.removeItem(k) : localStorage.setItem(k, v);
  } catch {}
};

const LaptopIcon = () => (
  <svg className="pl-ico" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M3 4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v6H3z M1.5 12.5h13" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" strokeLinecap="round" />
  </svg>
);
const GearIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M10.3 2.6h3.4l.5 2.6a7.6 7.6 0 0 1 1.9 1.1l2.5-.9 1.7 2.9-2 1.7a7.7 7.7 0 0 1 0 2.2l2 1.7-1.7 2.9-2.5-.9a7.6 7.6 0 0 1-1.9 1.1l-.5 2.6h-3.4l-.5-2.6a7.6 7.6 0 0 1-1.9-1.1l-2.5.9-1.7-2.9 2-1.7a7.7 7.7 0 0 1 0-2.2l-2-1.7 1.7-2.9 2.5.9a7.6 7.6 0 0 1 1.9-1.1z"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
    />
    <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
  </svg>
);
const BranchIcon = () => (
  <svg className="pl-ico" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
    <circle cx="4.5" cy="3.5" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <circle cx="4.5" cy="12.5" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <circle cx="11.5" cy="5" r="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <path d="M4.5 5v6M11.5 6.5c0 2.5-3.5 2.5-6.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
  </svg>
);
const StarIcon = ({ on }) => (
  <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
    <path d="m8 1.8 1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
  </svg>
);
const Chev = ({ dir = 'right' }) => (
  <svg className="np-chev" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    <path d={dir === 'down' ? 'M4 6l4 4 4-4' : dir === 'left' ? 'M10 3.5 5.5 8 10 12.5' : 'M6 3.5 10.5 8 6 12.5'} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const greeting = () => {
  const h = new Date().getHours();
  return h < 5 ? 'Up late?' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
};

/**
 * The New chat page, like Claude Desktop: type the first message, pick where Claude works under
 * the composer (folder or environment) and whether it gets its own git worktree.
 */
export default function NewChat({ projects, sessions, onCreate, onReloadProjects, onError, onHistory, onMenu, missing, focusKey, preset, onManageEnvs, onSettings }) {
  const all = projects.projects || [];
  const [envs, setEnvs] = useState(null);
  const [favorites, setFavorites] = useState([]);
  const [serverName, setServerName] = useState('');
  // Like Desktop: an environment chip (This server, or a named environment that brings its own
  // folders, variables, network access and setup script) and, on this server, a folder chip.
  const [envKey, setEnvKey] = useState(() => {
    const e = read(ENV_KEY);
    if (e != null) return e;
    const old = read(LAST_KEY);
    return old?.startsWith(ENV) ? old.slice(ENV.length) : '';
  });
  const [folder, setFolder] = useState(() => {
    const f = read(FOLDER_KEY);
    if (f) return f;
    const old = read(LAST_KEY);
    return old && !old.startsWith(ENV) ? old : NO_FOLDER;
  });
  const sel = envKey ? ENV + envKey : folder;
  const [worktree, setWorktree] = useState(() => read(WT_KEY) === '1');
  const [text, setText] = useState(() => read(DRAFT_KEY) || '');
  const [busy, setBusy] = useState(false);
  const [editEnv, setEditEnv] = useState(null); // { env } to edit, { folders, name } for a new one
  const [cloning, setCloning] = useState(false);
  const ta = useRef(null);

  const loadEnvs = () =>
    api('/api/environments')
      .then((r) => (setEnvs(r.environments), setFavorites(r.favorites || []), setServerName(r.serverName || '')))
      .catch(() => setEnvs([]));
  useEffect(() => {
    loadEnvs();
  }, []);
  useEffect(() => {
    ta.current?.focus();
  }, [focusKey]);
  useEffect(() => write(DRAFT_KEY, text), [text]);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 260) + 'px';
  }, [text]);

  // A remembered folder or environment that is gone falls back to No folder.
  const selEnv = sel.startsWith(ENV) ? envs?.find((e) => ENV + e.id === sel) : null;
  const selProject = all.find((p) => p.path === sel);
  const folderProject = all.find((p) => p.path === folder);
  useEffect(() => {
    if (!envs || !projects.root) return;
    if (envKey && !envs.some((e) => e.id === envKey)) setEnvKey('');
    if (folder !== NO_FOLDER && !folderProject && folder !== preset?.folder) setFolder(NO_FOLDER);
  }, [envs, projects.root]); // eslint-disable-line react-hooks/exhaustive-deps

  // key: "env:<id>" picks an environment; a folder path or NO_FOLDER picks a folder on this server.
  const pick = (key) => {
    if (key.startsWith(ENV)) {
      setEnvKey(key.slice(ENV.length));
      write(ENV_KEY, key.slice(ENV.length));
    } else {
      setEnvKey('');
      setFolder(key);
      try {
        localStorage.setItem(ENV_KEY, '');
      } catch {}
      write(FOLDER_KEY, key);
    }
    write(LAST_KEY, null);
    ta.current?.focus();
  };
  const pickServer = () => pick(folder);

  // The sidebar's + on a folder opens this page with that folder.
  useEffect(() => {
    if (!preset?.folder) return;
    pick(preset.folder === projects.scratch ? NO_FOLDER : preset.folder);
  }, [preset?.at]); // eslint-disable-line react-hooks/exhaustive-deps

  // Worktree applies to the first folder. An environment can already ask for one on that folder.
  const mainGit = selEnv ? !!selEnv.folderInfo?.[0]?.git : !!selProject?.git;
  const envForcesWt = !!selEnv?.folders?.[0]?.worktree;
  const wtOn = mainGit && (worktree || envForcesWt);
  // Where the worktree starts: '' is the remote's default branch (fetched first), or any branch.
  const mainPath = selEnv ? selEnv.folders[0]?.path : selProject?.path;
  const [branches, setBranches] = useState(null); // { current, defaultBranch, branches }
  const [baseBranch, setBaseBranch] = useState('');
  useEffect(() => {
    setBranches(null);
    setBaseBranch(selEnv?.folders?.[0]?.branch || '');
    if (!mainGit || !mainPath) return;
    let live = true;
    api(`/api/git/branches?path=${encodeURIComponent(mainPath)}`)
      .then((r) => live && setBranches(r))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [mainPath, mainGit]); // eslint-disable-line react-hooks/exhaustive-deps

  // Like a chat's composer: permission mode, model and effort apply from the first message.
  // Mode starts as the one last used in this folder (else the Settings default) until you pick one.
  const modeFolder = selEnv ? selEnv.folders[0]?.path : sel === NO_FOLDER ? projects.scratch : sel;
  const [modePicked, setModePicked] = useState(null);
  const mode = modePicked || folderMode(modeFolder) || getPrefs().newMode || 'auto';
  useEffect(() => setModePicked(null), [modeFolder]);
  const [model, setModel] = useState(() => getPrefs().newModel || '');
  const [effort, setEffort] = useState(() => getPrefs().newEffort || '');
  const models = useModels();
  const modelEfforts = findModel(models, model)?.efforts;
  const efforts = modelEfforts?.length ? EFFORTS.filter((x) => !x.id || modelEfforts.includes(x.id)) : EFFORTS;
  const [menu, setMenu] = useState(null); // 'plus' | 'skills' | 'mode' | 'model' | 'effort'
  const barRef = useRef(null);
  useDismiss(!!menu, () => setMenu(null), barRef);
  const choose = (fn) => (v) => (fn(v), setMenu(null), ta.current?.focus());
  // Picks here are remembered as the defaults for new chats (the same ones as in Settings).
  const pickModel = (id) => (setModel(id), setPref('newModel', id), ta.current?.focus());
  // An effort the picked model doesn't support goes back to its default.
  useEffect(() => {
    if (effort && modelEfforts?.length && !modelEfforts.includes(effort)) (setEffort(''), setPref('newEffort', ''));
  }, [effort, modelEfforts?.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickEffort = (id) => (setEffort(id), setPref('newEffort', id));

  // Pictures go to Claude inline; other files are uploaded now and moved into the chat's folder.
  const [images, setImages] = useState([]);
  const [attachments, setAttachments] = useState([]);
  const draftId = useRef(crypto.randomUUID?.() || uuid());
  const fileRef = useRef(null);
  const readyFiles = attachments.filter((a) => a.path);
  const uploading = attachments.some((a) => a.uploading);
  const upload = async (file) => {
    const tmp = { name: file.name, uploading: true, key: Math.random() };
    setAttachments((a) => [...a, tmp]);
    try {
      const res = await fetch(`/api/uploads/draft/${draftId.current}`, {
        method: 'POST',
        headers: {
          'x-filename': encodeURIComponent(file.name),
          'content-type': 'application/octet-stream',
        },
        body: file,
        credentials: 'same-origin',
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || `Upload failed (${res.status})`);
      setAttachments((a) => a.map((x) => (x === tmp ? { ...j, key: tmp.key } : x)));
    } catch (e) {
      setAttachments((a) => a.filter((x) => x !== tmp));
      onError(e);
    }
  };
  const addFiles = async (list) => {
    if (busy) return;
    const all = [...list];
    const ready = await Promise.all(all.map((f) => (f.type.startsWith('image/') ? sendableImage(f) : null)));
    const others = all.filter((f, i) => !ready[i]);
    if (others.some((f) => f.size > 50 * 1024 * 1024)) return onError(new Error('Files must be under 50 MB each'));
    others.forEach(upload);
    const imgs = ready.filter(Boolean);
    if (imgs.length) {
      const read = await Promise.all(imgs.map(readFile));
      // Pictures travel inside the start request (40 MB at most): past ~30 MB they go up as files.
      setImages((im) => {
        const next = [...im];
        let size = next.reduce((n, x) => n + x.data.length, 0);
        read.forEach((r, i) => {
          if (next.length < 10 && size + r.data.length <= MAX_INLINE) (next.push(r), (size += r.data.length));
          else upload(imgs[i]);
        });
        return next;
      });
    }
  };

  // Dictation, like a chat's composer.
  const [listening, setListening] = useState(false);
  const recRef = useRef(null);
  const toggleDictation = () => {
    if (listening) return recRef.current?.stop();
    const rec = new SpeechRec();
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = navigator.language || 'en-US';
    const base = text ? text.replace(/\s*$/, ' ') : '';
    let heard = '';
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) heard += e.results[i][0].transcript;
      setText(base + heard.trim());
    };
    rec.onend = () => setListening(false);
    rec.onerror = (e) => (e.error !== 'aborted' && e.error !== 'no-speech' ? onError(new Error(`Dictation: ${e.error}`)) : null);
    recRef.current = rec;
    rec.start();
    setListening(true);
  };

  const stopDictation = () => {
    const rec = recRef.current;
    if (!rec) return;
    rec.onresult = null;
    rec.abort();
    recRef.current = null;
  };
  useEffect(() => stopDictation, []);

  // Shift+Tab cycles the mode; Ctrl/Cmd+Shift+M, I and E open the mode, model and effort menus.
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
      const k = e.key.toLowerCase();
      const m = { m: 'mode', i: 'model', e: 'effort' }[k];
      if (m && !document.querySelector('[aria-modal="true"]')) (e.preventDefault(), setMenu((x) => (x === m ? null : m)));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const folderLabel = folder === NO_FOLDER ? 'No folder' : folderProject ? folderProject.name : folder.split(/[\\/]/).filter(Boolean).pop() || folder;

  const send = async () => {
    const prompt = text.trim();
    if ((!prompt && !images.length && !readyFiles.length) || busy || uploading || (sel.startsWith(ENV) && !envs)) return;
    setBusy(true);
    slash.close();
    stopDictation();
    // A folder from the sidebar's + can be outside the projects list; it still starts there.
    const target = selEnv ? { envId: selEnv.id } : sel === NO_FOLDER || sel.startsWith(ENV) ? { noFolder: true } : { cwd: sel };
    const s = await onCreate({
      ...target,
      kind: 'chat',
      worktree: mainGit && worktree,
      ...(wtOn && baseBranch ? { branch: baseBranch } : {}),
      prompt,
      permissionMode: mode,
      model: model || undefined,
      effort: effort || undefined,
      ...(images.length
        ? {
            images: images.map(({ media_type, data }) => ({
              media_type,
              data,
            })),
          }
        : {}),
      ...(readyFiles.length
        ? {
            uploadDraft: draftId.current,
            uploadNames: readyFiles.map((a) => a.name),
          }
        : {}),
    });
    setBusy(false);
    if (s) {
      setText('');
      setImages([]);
      setAttachments([]);
      draftId.current = crypto.randomUUID?.() || uuid();
    }
  };

  const onKey = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'u') return (e.preventDefault(), fileRef.current?.click());
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      const cycle = ['default', 'auto', 'acceptEdits', 'plan'];
      return setModePicked(cycle[(cycle.indexOf(mode) + 1) % cycle.length]);
    }
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    const touch = window.matchMedia('(pointer: coarse)').matches;
    const enterSends = getPrefs().sendOnEnter ? !e.shiftKey && !touch : e.ctrlKey || e.metaKey;
    if (enterSends) (e.preventDefault(), send());
  };

  const star = async (key, on) => {
    setFavorites((f) => (on ? [key, ...f.filter((k) => k !== key)] : f.filter((k) => k !== key)));
    try {
      setFavorites(
        (
          await api('/api/environments-favorites', {
            method: 'PUT',
            body: { key, on },
          })
        ).favorites,
      );
    } catch (e) {
      onError(e);
    }
  };

  const newFolder = async () => {
    const name = await promptDialog('New folder', '', {
      placeholder: 'new-project',
      ok: 'Create',
    });
    if (!name) return;
    try {
      const { path } = await api('/api/projects', {
        method: 'POST',
        body: { name },
      });
      await onReloadProjects();
      pick(path);
    } catch (e) {
      onError(e);
    }
  };

  const envSaved = (env) => {
    setEnvs((l) => [...(l || []).filter((e) => e.id !== env.id), env].sort((a, b) => a.name.localeCompare(b.name)));
    pick(ENV + env.id);
    setEditEnv(null);
  };

  // The / menu: the commands and skills for the folder the chat will start in, before it exists
  // (like Claude Code, which lists them as soon as a session's folder is known).
  const [commands, setCommands] = useState([]);
  const cmdQuery = envKey ? `envId=${encodeURIComponent(envKey)}` : folder === NO_FOLDER ? '' : `cwd=${encodeURIComponent(folder)}`;
  useEffect(() => {
    let live = true;
    api(`/api/commands${cmdQuery ? `?${cmdQuery}` : ''}`)
      .then((r) => live && setCommands((r.commands || []).filter((c) => !NEEDS_HISTORY.has(c.name))))
      .catch(() => live && setCommands([]));
    return () => {
      live = false;
    };
  }, [cmdQuery]);
  const slash = useSlashMenu({ commands, text, setText, taRef: ta });
  const openCommands = () => {
    // "/ " before a draft, so picking a command keeps every word of it.
    const next = text.startsWith('/') ? text : text ? '/ ' + text : '/';
    setText(next);
    ta.current?.focus();
    requestAnimationFrame(() => {
      ta.current?.setSelectionRange(1, 1);
      slash.onChange(next, 1);
    });
  };

  const modeInfo = MODES.find((m) => m.id === mode) || {
    label: mode,
    short: mode,
  };
  const touch = window.matchMedia('(pointer: coarse)').matches;

  const historyDir = sel === NO_FOLDER ? projects.scratch : selEnv ? selEnv.folders[0]?.path || projects.scratch : selProject ? sel : null;

  return (
    <div className="empty new-chat-page">
      <div className="topbar">
        <IconButton className="menu-btn" onClick={onMenu} aria-label="Menu">
          ☰
        </IconButton>
      </div>
      <div className="nc-body">
        <div className="nc-hero">
          <span className="mark">&gt;_</span>
          <h2>{missing ? 'That chat no longer exists' : greeting()}</h2>
        </div>
        <div className="nc-compose">
          <div
            className="composer"
            ref={barRef}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              addFiles(e.dataTransfer.files);
            }}
          >
            {slash.menu}
            {attachments.length > 0 && (
              <div className="attach-row">
                {attachments.map((a) => (
                  <AttachChip
                    key={a.key || a.path}
                    name={a.name}
                    detail={a.uploading ? 'uploading…' : a.size != null ? fmtSize(a.size) : ''}
                    title={a.path ? a.name : 'Uploading…'}
                    loading={a.uploading}
                    onRemove={() => setAttachments((x) => x.filter((y) => y !== a))}
                  />
                ))}
              </div>
            )}
            {images.length > 0 && (
              <div className="thumbs">
                {images.map((im, i) => (
                  <div key={i} className="thumb">
                    <img src={im.url} alt={im.name} />
                    <button type="button" onClick={() => setImages((x) => x.filter((_, j) => j !== i))} aria-label={`Remove ${im.name || 'image'}`} title="Remove">
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
            <textarea
              ref={ta}
              rows={2}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                slash.onChange(e.target.value, e.target.selectionStart);
              }}
              onKeyDown={(e) => slash.onKeyDown(e) || onKey(e)}
              onBlur={() => slash.close()}
              onPaste={(e) => {
                if (e.clipboardData?.files?.length) {
                  e.preventDefault();
                  addFiles(e.clipboardData.files);
                }
              }}
              placeholder={commands.length ? 'Describe a task or ask a question  (/ for commands and skills)' : 'Describe a task or ask a question'}
              aria-label="First message"
              disabled={busy}
            />
            <div className="composer-bar">
              <div className="menu-wrap">
                <button
                  className="chip icon"
                  title="Add files, skills and more"
                  aria-label="Add files, skills and more"
                  aria-haspopup="menu"
                  aria-expanded={menu === 'plus' || menu === 'skills'}
                  disabled={busy}
                  onClick={() => setMenu(menu === 'plus' || menu === 'skills' ? null : 'plus')}
                >
                  +
                </button>
                {(menu === 'plus' || menu === 'skills') && (
                  <Menu place="up" className="plus-pop">
                    <button onClick={() => (setMenu(null), fileRef.current?.click())}>
                      <span className="check">⎙</span> Upload or add files <kbd>Ctrl U</kbd>
                    </button>
                    <div className="sep" />
                    <button className={menu === 'skills' ? 'on' : ''} onMouseEnter={() => setMenu('skills')} onClick={() => setMenu(menu === 'skills' ? 'plus' : 'skills')}>
                      <span className="check">✦</span> Skills and commands <span className="chev-r">›</span>
                    </button>
                    {onSettings && (
                      <button onMouseEnter={() => setMenu('plus')} onClick={() => (setMenu(null), onSettings('mcp'))}>
                        <span className="check">⌗</span> Connectors
                      </button>
                    )}
                    {onSettings && (
                      <button onMouseEnter={() => setMenu('plus')} onClick={() => (setMenu(null), onSettings('plugins'))}>
                        <span className="check">⚒</span> Add plugins
                      </button>
                    )}
                    {menu === 'skills' && (
                      <Menu place="sub">
                        {commands.length === 0 && <span className="pad muted">Loading…</span>}
                        {commands.slice(0, 40).map(({ name: c, description }) => (
                          <button
                            key={c}
                            title={description || ''}
                            onClick={() => {
                              setMenu(null);
                              setText((t) => `/${c} ${t.startsWith('/') ? t.replace(/^\/\S*\s?/, '') : t}`);
                              requestAnimationFrame(() => ta.current?.focus());
                            }}
                          >
                            /{c}
                          </button>
                        ))}
                        {onSettings && (
                          <>
                            <div className="sep" />
                            <button onClick={() => (setMenu(null), onSettings('skills'))}>Manage skills…</button>
                          </>
                        )}
                      </Menu>
                    )}
                  </Menu>
                )}
              </div>
              <input ref={fileRef} type="file" multiple hidden onChange={(e) => (addFiles(e.target.files), (e.target.value = ''))} />
              <button className="chip icon" title="Commands and skills" aria-label="Commands and skills" disabled={busy || !commands.length} onMouseDown={(e) => e.preventDefault()} onClick={openCommands}>
                /
              </button>
              <div className="menu-wrap">
                <button className={`chip mode-${mode}`} onClick={() => setMenu(menu === 'mode' ? null : 'mode')} title="Permission mode (Shift+Tab)" aria-haspopup="menu" aria-expanded={menu === 'mode'}>
                  {touch ? modeInfo.short : modeInfo.label} <span className="chev">▾</span>
                </button>
                {menu === 'mode' && (
                  <Menu place="up">
                    {MODES.map((m) => (
                      <button key={m.id} className={m.id === mode ? 'on' : ''} onClick={() => choose(setModePicked)(m.id)}>
                        <span className="check">{m.id === mode ? '✓' : ''}</span>
                        <span>
                          {m.label}
                          <span className="desc">{m.desc}</span>
                        </span>
                      </button>
                    ))}
                  </Menu>
                )}
              </div>
              <ModelMenu value={model} onPick={pickModel} open={menu === 'model'} onOpen={(o) => setMenu(o ? 'model' : null)} align={touch ? 'right' : undefined} title="Model" />
              <div className="menu-wrap">
                <button className="chip" onClick={() => setMenu(menu === 'effort' ? null : 'effort')} title="Effort (how hard Claude thinks)" aria-haspopup="menu" aria-expanded={menu === 'effort'}>
                  {effort ? `${EFFORTS.find((x) => x.id === effort)?.label || effort}${touch ? '' : ' effort'}` : 'Effort'} <span className="chev">▾</span>
                </button>
                {menu === 'effort' && (
                  <Menu place="up">
                    {efforts.map((x) => (
                      <button key={x.id} className={x.id === effort ? 'on' : ''} onClick={() => choose(pickEffort)(x.id)}>
                        <span className="check">{x.id === effort ? '✓' : ''}</span>
                        {x.label}
                      </button>
                    ))}
                  </Menu>
                )}
              </div>
              <span className="spacer" />
              {/* Phones have dictation on the keyboard; the room goes to the effort chip. */}
              {SpeechRec && (
                <button className={`chip icon hide-mobile ${listening ? 'rec' : ''}`} title={listening ? 'Stop dictation' : 'Dictate'} onClick={toggleDictation} disabled={busy}>
                  {listening ? '●' : '🎙'}
                </button>
              )}
              <button className="send" disabled={(!text.trim() && !images.length && !readyFiles.length) || uploading || busy} onClick={send} title="Start chat (Enter)" aria-label="Start chat">
                {busy ? <span className="spinner" /> : '↑'}
              </button>
            </div>
          </div>
          <div className="nc-bar">
            <EnvChip envs={envs} envKey={envKey} serverName={serverName} onServer={pickServer} onPick={(id) => pick(ENV + id)} onEdit={(env) => setEditEnv({ env })} onNew={() => setEditEnv({})} onManage={onManageEnvs} />
            {!envKey && (
              <EnvPicker
                label={folderLabel}
                sel={folder}
                projects={all}
                sessions={sessions}
                favorites={favorites}
                onPick={pick}
                onStar={star}
                onFolderSettings={(p) =>
                  setEditEnv({
                    folders: [{ path: p.path, git: p.git, exists: true }],
                    name: p.name,
                  })
                }
                onNewFolder={newFolder}
                onClone={() => setCloning(true)}
              />
            )}
            <Checkbox
              checked={wtOn}
              disabled={!mainGit || envForcesWt}
              onChange={(v) => (setWorktree(v), write(WT_KEY, v ? '1' : ''))}
              title={
                !mainGit
                  ? 'Worktrees need a folder that is a git repository'
                  : envForcesWt
                    ? 'This environment always starts its main folder in a worktree'
                    : 'Claude works in its own copy of the repository on a new branch, so your checkout and other chats are not touched'
              }
            >
              Worktree
            </Checkbox>
            {wtOn && (
              <BranchPicker
                className="np-chip nc-branch"
                value={baseBranch}
                onChange={setBaseBranch}
                label="Branch the worktree starts from"
                title="The worktree's new branch starts from this branch, fetched from the remote first"
                options={[
                  {
                    value: '',
                    label: branches?.defaultBranch || 'Default branch',
                    hint: branches?.defaultBranch ? 'Default branch' : "The remote's default branch",
                  },
                  ...(baseBranch && !(branches?.branches || []).includes(baseBranch) ? [{ value: baseBranch, label: baseBranch }] : []),
                  ...(branches?.branches || [])
                    .filter((b) => b !== branches?.defaultBranch)
                    .map((b) => ({
                      value: b,
                      label: b,
                      hint: b === branches?.current ? 'Checked out' : undefined,
                    })),
                ]}
              >
                <BranchIcon />
                <span className="ellipsis">from {baseBranch || branches?.defaultBranch || 'main branch'}</span>
                <Chev dir="down" />
              </BranchPicker>
            )}
            <span className="spacer" />
            {historyDir && (
              <button type="button" className="link-btn nc-resume" onClick={() => onHistory(historyDir)}>
                Resume a past conversation
              </button>
            )}
          </div>
          {projects.rootCaseHint && (
            <div className="pl-warn">
              The projects folder is set as <code>{projects.root}</code>, but your home folder is spelled with different capitals. Set <code>CW_PROJECTS_ROOT={projects.rootCaseHint}</code> in <code>.env</code> and
              restart, so these chats line up with Claude on your computer.
            </div>
          )}
        </div>
      </div>
      {editEnv && (
        <EnvironmentDialog
          env={editEnv.env || null}
          initialFolders={editEnv.folders}
          initialName={editEnv.name}
          projects={projects}
          onSaved={envSaved}
          onDeleted={(id) => (setEnvs((l) => l.filter((e) => e.id !== id)), setFavorites((f) => f.filter((k) => k !== ENV + id)), setEditEnv(null), sel === ENV + id && pickServer())}
          onClose={() => setEditEnv(null)}
          onError={onError}
        />
      )}
      {cloning && (
        <Modal onClose={() => setCloning(false)} className="clone-modal">
          <ModalHead title="Clone from git" onClose={() => setCloning(false)} />
          <div className="modal-body">
            <ClonePanel
              root={projects.root}
              onCancel={() => setCloning(false)}
              onDone={async (path) => {
                await onReloadProjects();
                setCloning(false);
                pick(path);
              }}
            />
          </div>
        </Modal>
      )}
    </div>
  );
}

/** The environment chip: This server, or one of the named environments, plus New and Manage. */
function EnvChip({ envs, envKey, serverName, onServer, onPick, onEdit, onNew, onManage }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const close = () => setOpen(false);
  useDismiss(open, close, root);
  const cur = envKey ? envs?.find((e) => e.id === envKey) : null;
  const choose = (fn) => (fn(), close());
  return (
    <div className="menu-wrap np" ref={root}>
      <button type="button" className={`np-chip ${open ? 'open' : ''}`} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} title="Environment: where and how Claude runs">
        {cur ? <EnvIcon /> : <LaptopIcon />}
        <span className="ellipsis">{cur ? cur.name : envKey ? 'Environment' : serverName || 'This server'}</span>
        <Chev dir="down" />
      </button>
      {open && (
        <Menu place="up" className="np-pop env-pop" aria-label="Choose an environment">
          <div className="np-list">
            <div className={`np-row ${!envKey ? 'on' : ''}`}>
              <button type="button" role="menuitemradio" aria-checked={!envKey} className="np-main" onClick={() => choose(onServer)} title="Any folder on this server, with your usual settings">
                <LaptopIcon />
                <span className="menu-label ellipsis">
                  {serverName || 'This server'}
                  <span className="desc">{serverName ? 'This server: any folder on it, your usual settings' : 'Any folder on it, your usual settings'}</span>
                </span>
                {!envKey && <span className="check">✓</span>}
              </button>
            </div>
            {(envs || []).length > 0 && <div className="np-group">Environments</div>}
            {(envs || []).map((e) => (
              <div key={e.id} className={`np-row ${e.id === envKey ? 'on' : ''}`}>
                <button type="button" role="menuitemradio" aria-checked={e.id === envKey} className="np-main" onClick={() => choose(() => onPick(e.id))} title={envSummary(e)}>
                  <EnvIcon />
                  <span className="menu-label ellipsis">
                    {e.name}
                    <span className="desc">{envSummary(e)}</span>
                  </span>
                  {e.id === envKey && <span className="check">✓</span>}
                </button>
                <span className="np-acts">
                  <IconButton size="sm" type="button" title="Edit environment" aria-label={`Edit ${e.name}`} onClick={() => choose(() => onEdit(e))}>
                    <GearIcon />
                  </IconButton>
                </span>
              </div>
            ))}
          </div>
          <div className="sep" />
          <button type="button" onClick={() => choose(onNew)}>
            <span className="np-plus">＋</span>
            <span className="menu-label">New environment</span>
          </button>
          <button type="button" onClick={() => choose(onManage)}>
            <GearIcon />
            <span className="menu-label">Manage environments</span>
          </button>
        </Menu>
      )}
    </div>
  );
}

/** The folder chip and its popover: search, Local group (starred, then recent, then More), actions. */
function EnvPicker({ label, sel, projects, envs, sessions, favorites, onPick, onStar, onEditEnv, onFolderSettings, onNewEnv, onNewFolder, onClone }) {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [q, setQ] = useState('');
  const root = useRef(null);
  const close = () => (setOpen(false), setMore(false), setQ(''));
  useDismiss(open, close, root);

  // Every choice as one list. Environments count as used when a chat started in them.
  const items = useMemo(() => {
    const envUsed = {};
    for (const s of sessions || []) if (s.envId) envUsed[s.envId] = Math.max(envUsed[s.envId] || 0, s.lastActivity || s.createdAt || 0);
    const list = [
      ...(envs || []).map((e) => ({
        key: ENV + e.id,
        kind: 'env',
        name: e.name,
        sub: envSummary(e),
        env: e,
        used: envUsed[e.id] || e.updatedAt || e.createdAt || 0,
      })),
      ...projects.map((p) => ({
        key: p.path,
        kind: 'folder',
        name: p.name,
        git: p.git,
        project: p,
        used: p.lastUsed || 0,
      })),
    ];
    const fav = (k) => favorites.indexOf(k);
    return list.sort((a, b) => {
      const fa = fav(a.key);
      const fb = fav(b.key);
      if (fa >= 0 || fb >= 0) return fa < 0 ? 1 : fb < 0 ? -1 : fa - fb;
      return b.used - a.used || a.name.localeCompare(b.name);
    });
  }, [envs, projects, sessions, favorites]);

  const needle = q.trim().toLowerCase();
  const matches = needle ? items.filter((i) => i.name.toLowerCase().includes(needle)) : items;
  const top = items.slice(0, SHOWN);
  // Keep the current choice visible even when it isn't among the first few.
  const cur = items.find((i) => i.key === sel);
  if (cur && !top.includes(cur)) top[top.length ? top.length - 1 : 0] = cur;
  const rest = items.filter((i) => !top.includes(i));
  const showNone = !needle || 'no folder'.includes(needle);

  const choose = (key) => (onPick(key), close());
  const row = (i) => {
    const on = i.key === sel;
    const starred = favorites.includes(i.key);
    return (
      <div key={i.key} className={`np-row ${on ? 'on' : ''}`}>
        <button type="button" role="menuitemradio" aria-checked={on} className="np-main" onClick={() => choose(i.key)} title={i.kind === 'folder' ? i.project.path : i.sub}>
          {i.kind === 'env' ? <EnvIcon /> : <FolderIcon />}
          <span className="menu-label ellipsis">
            {i.name}
            {i.kind === 'env' && <span className="desc">{i.sub}</span>}
          </span>
          {i.git && <span className="tag">git</span>}
          {on && <span className="check">✓</span>}
        </button>
        <span className="np-acts">
          <IconButton
            size="sm"
            type="button"
            title={i.kind === 'env' ? 'Edit environment' : 'Make an environment from this folder'}
            aria-label={`Settings for ${i.name}`}
            onClick={() => (close(), i.kind === 'env' ? onEditEnv(i.env) : onFolderSettings(i.project))}
          >
            <GearIcon />
          </IconButton>
          <IconButton
            size="sm"
            type="button"
            on={starred}
            className={starred ? 'starred' : ''}
            title={starred ? 'Unstar' : 'Star, to keep it at the top'}
            aria-label={starred ? `Unstar ${i.name}` : `Star ${i.name}`}
            aria-pressed={starred}
            onClick={() => onStar(i.key, !starred)}
          >
            <StarIcon on={starred} />
          </IconButton>
        </span>
      </div>
    );
  };

  const none = (
    <div className={`np-row ${sel === NO_FOLDER ? 'on' : ''}`}>
      <button type="button" role="menuitemradio" aria-checked={sel === NO_FOLDER} className="np-main" onClick={() => choose(NO_FOLDER)} title="Just chat. Claude works in a scratch folder.">
        <LaptopIcon />
        <span className="menu-label">No folder</span>
        {sel === NO_FOLDER && <span className="check">✓</span>}
      </button>
    </div>
  );

  return (
    <div className="menu-wrap np" ref={root}>
      <button type="button" className={`np-chip ${open ? 'open' : ''}`} onClick={() => (open ? close() : setOpen(true))} aria-haspopup="menu" aria-expanded={open} title="Folder Claude works in">
        {sel.startsWith(ENV) ? <EnvIcon /> : sel === NO_FOLDER ? <LaptopIcon /> : <FolderIcon />}
        <span className="ellipsis">{label}</span>
        <Chev dir="down" />
      </button>
      {open && (
        <Menu place="up" className="np-pop" aria-label="Choose a folder">
          <input
            className="np-search"
            autoFocus={!window.matchMedia('(pointer: coarse)').matches}
            placeholder="Search folders"
            value={q}
            onChange={(e) => (setQ(e.target.value), setMore(false))}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (matches[0]) choose(matches[0].key);
                else if (needle && showNone) choose(NO_FOLDER);
              }
            }}
            aria-label="Search folders"
          />
          <div className="np-list">
            {needle ? (
              <>
                {showNone && none}
                {matches.map(row)}
                {!matches.length && !showNone && <div className="pad muted">Nothing matches</div>}
              </>
            ) : more ? (
              <>
                <button type="button" className="np-back" onClick={() => setMore(false)}>
                  <Chev dir="left" />
                  <span className="menu-label">All folders</span>
                </button>
                {rest.map(row)}
              </>
            ) : (
              <>
                <div className="np-group">Local</div>
                {none}
                {top.map(row)}
                {rest.length > 0 && (
                  <button type="button" className="np-more" onClick={() => setMore(true)}>
                    <LaptopIcon />
                    <span className="menu-label">More</span>
                    <span className="muted">{rest.length}</span>
                    <Chev />
                  </button>
                )}
              </>
            )}
          </div>
          <div className="sep" />
          <button type="button" onClick={() => (close(), onNewFolder())}>
            <FolderIcon />
            <span className="menu-label">New folder</span>
          </button>
          <button type="button" onClick={() => (close(), onClone())}>
            <GitIcon />
            <span className="menu-label">Clone from git</span>
          </button>
          {onNewEnv && (
            <button type="button" onClick={() => (close(), onNewEnv())}>
              <span className="np-plus">＋</span>
              <span className="menu-label">New environment</span>
            </button>
          )}
        </Menu>
      )}
    </div>
  );
}
