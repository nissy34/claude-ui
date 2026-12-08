// Editing your own message in the project chat or a thread. While Claude hasn't read it yet (it waits
// in the queue), the message goes out with the new text. Once read, the edit reaches it as a correction:
// the bubble shows the new text, and Claude is told what changed so it can adjust.
import React, { useState } from 'react';
import { api } from '../api.js';
import { Button, IconButton } from '../ui/index.jsx';
import { splitFiles, splitImages } from './pastedImages.jsx';

/** What the user wrote, without the attachment lists at the end (those stay as they were). */
export function editableText(text) {
  const [noImgs] = splitImages(text || '');
  const [rest] = splitFiles(noImgs);
  return rest.trim();
}

const EditedMark = ({ at, correction }) =>
  at ? (
    <span className="muted small pj-edited" title={`Edited ${new Date(at).toLocaleString()}${correction ? '. Sent to Claude as a correction.' : ''}`}>
      (edited)
    </span>
  ) : null;

/**
 * A user bubble with an Edit action. `className` is the wrapper's class (msg user / pjp-msg user);
 * `children` is the bubble. `who` names who reads it, for the hint under the editor.
 */
export function EditableUserMessage({ projectId, e, className, who = 'Claude', onSaved, onError, children }) {
  const b = e.body || {};
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const mine = e.from?.kind === 'user';
  const hasFiles = editableText(b.text) !== (b.text || '').trim();
  const canSave = !saving && (draft.trim() || hasFiles) && draft.trim() !== editableText(b.text);
  const save = async () => {
    setSaving(true);
    try {
      const r = await api(`/api/cprojects/${projectId}/messages/${e.id}`, { method: 'PATCH', body: { text: draft } });
      setEditing(false);
      // It was read between opening the editor and saving: say that it went as a correction.
      if (r?.correction && b.queued) onError?.(new Error(`${who[0].toUpperCase()}${who.slice(1)} had read it by the time you saved, so your edit went to it as a correction.`));
      onSaved?.();
    } catch (err) {
      onError?.(err);
    } finally {
      setSaving(false);
    }
  };
  if (editing)
    return (
      <div className={`${className} pj-editing`}>
        <textarea
          className="pj-edit-bubble"
          autoFocus
          aria-label="Edit your message"
          value={draft}
          onChange={(ev) => setDraft(ev.target.value)}
          onKeyDown={(ev) => {
            if (ev.key === 'Escape') setEditing(false);
            if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey) && canSave) save();
          }}
        />
        <div className="pj-edit-actions">
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
          <Button variant="dark" size="sm" disabled={!canSave} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
        <div className="muted small pj-edit-hint">{b.queued ? `Not read yet: ${who} gets the new text instead.` : `${who[0].toUpperCase()}${who.slice(1)} already read it: your edit goes to it as a correction.`}</div>
      </div>
    );
  return (
    <div className={className}>
      {children}
      {mine && (
        <div className="pj-user-meta">
          <div className="msg-actions">
            <IconButton
              title="Edit your message"
              aria-label="Edit"
              onClick={() => {
                setDraft(editableText(b.text));
                setEditing(true);
              }}
            >
              ✎ <span className="lbl">Edit</span>
            </IconButton>
          </div>
          <EditedMark at={b.edited} correction={b.correction} />
        </div>
      )}
    </div>
  );
}
