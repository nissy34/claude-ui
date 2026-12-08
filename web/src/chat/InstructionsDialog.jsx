import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Button, Modal, ModalHead } from '../ui/index.jsx';
import { confirmDialog } from '../ui/dialogs.jsx';

// The folder's CLAUDE.md / CLAUDE.local.md (Instructions) and Claude Code's auto memory for it
// (Memory), viewed and edited from the chat, like Desktop's Environment card. Draft for me runs
// /init in the chat, which writes a first CLAUDE.md from the folder's files.
export default function InstructionsDialog({ sessionId, initial = 'instructions', busy, onPrompt, onClose, onError }) {
  const [data, setData] = useState(null);
  const [pick, setPick] = useState(null); // { kind: 'instructions'|'memory', name }
  const [doc, setDoc] = useState(null); // { content, mtimeMs, exists }
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');

  const load = () =>
    api(`/api/sessions/${sessionId}/instructions`)
      .then((d) => {
        setData(d);
        setPick((p) => p || (initial === 'memory' ? (d.memory.files[0] ? { kind: 'memory', name: d.memory.files[0].name } : { kind: 'memory', name: 'MEMORY.md' }) : { kind: 'instructions', name: 'CLAUDE.md' }));
      })
      .catch(onError);
  useEffect(() => {
    load();
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!pick || !data) return;
    setNote('');
    if (pick.kind === 'instructions') {
      const f = data.instructions.find((x) => x.name === pick.name);
      setDoc(f);
      setText(f?.content || '');
    } else {
      api(`/api/sessions/${sessionId}/memory-file?name=${encodeURIComponent(pick.name)}`)
        .then((f) => {
          setDoc(f);
          setText(f.content || '');
        })
        .catch(onError);
    }
  }, [pick, data]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = doc && text !== (doc.content || '');
  const save = async (force = false) => {
    setSaving(true);
    try {
      const r = await api(`/api/sessions/${sessionId}/instructions`, { method: 'PUT', body: { kind: pick.kind, name: pick.name, content: text, mtimeMs: doc?.mtimeMs || 0, isNew: !doc?.exists, force } });
      if (r.conflict) {
        const over = await confirmDialog(`${pick.name} changed on disk since you opened it (Claude may have edited it). Save your version over it?`, { ok: 'Save mine', cancel: 'Keep the file' });
        if (over) return save(true);
        setDoc({ ...doc, content: r.content, mtimeMs: r.mtimeMs, exists: true });
        setText(r.content);
        return;
      }
      setDoc({ ...doc, content: text, mtimeMs: r.mtimeMs, exists: true });
      setNote('Saved. Claude reads it from its next start or message.');
      load();
    } catch (e) {
      onError?.(e);
    } finally {
      setSaving(false);
    }
  };
  const switchTo = async (p) => {
    if (dirty && !(await confirmDialog('Discard your changes to this file?', { ok: 'Discard', danger: true }))) return;
    setPick(p);
  };

  const claudeMd = data?.instructions.find((x) => x.name === 'CLAUDE.md');
  return (
    <Modal onClose={onClose} size="lg" className="instr-modal">
      <ModalHead title="Instructions and memory" onClose={onClose} />
      {!data ? (
        <div className="muted instr-empty">Loading…</div>
      ) : (
        <div className="instr-body">
          <nav className="instr-list" aria-label="Files">
            <div className="instr-group">Instructions</div>
            {data.instructions.map((f) => (
              <button key={f.name} className={pick?.kind === 'instructions' && pick.name === f.name ? 'on' : ''} onClick={() => switchTo({ kind: 'instructions', name: f.name })}>
                {f.name}
                {!f.exists && <span className="muted"> · new</span>}
              </button>
            ))}
            <div className="instr-group">Memory</div>
            {data.memory.files.length === 0 && <div className="muted instr-none">Nothing remembered yet</div>}
            {data.memory.files.map((f) => (
              <button key={f.name} className={pick?.kind === 'memory' && pick.name === f.name ? 'on' : ''} onClick={() => switchTo({ kind: 'memory', name: f.name })}>
                {f.name}
              </button>
            ))}
          </nav>
          <div className="instr-edit">
            <div className="instr-where muted" title={pick?.kind === 'memory' ? data.memory.dir : data.folder}>
              {pick?.kind === 'memory' ? 'Auto memory: Claude reads MEMORY.md at the start of each session and the notes when they are relevant.' : pick?.name === 'CLAUDE.local.md' ? 'Your own instructions for this folder, usually not committed.' : 'Instructions Claude reads at the start of every session in this folder.'}
            </div>
            {pick?.kind === 'instructions' && pick.name === 'CLAUDE.md' && !claudeMd?.content?.trim() && !dirty && (
              <div className="instr-draft">
                <span>No instructions yet.</span>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !onPrompt}
                  title={busy ? 'Claude is working: wait for it to finish' : 'Claude looks at the folder and writes a first CLAUDE.md (/init)'}
                  onClick={() => {
                    onPrompt('/init');
                    onClose();
                  }}
                >
                  Draft for me
                </Button>
              </div>
            )}
            <textarea className="instr-text" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label={pick?.name || 'File'} placeholder={pick?.kind === 'memory' ? '' : '# Project notes for Claude\n\n- How to run the tests\n- Conventions to follow'} />
            <div className="instr-actions">
              {note && <span className="muted">{note}</span>}
              <Button size="sm" disabled={!dirty || saving} onClick={() => setText(doc?.content || '')}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" disabled={!dirty || saving} onClick={() => save()}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
