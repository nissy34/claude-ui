// Files added to a project message (pasted, dropped, or picked with the attach button), in the
// project chat and in a thread. Each is saved to the project's library as soon as it is added.
// Pictures: the message ends with an "Attached images:" list of their paths, and the engine hands
// them to Claude inline when it delivers the message (cprojects pastedImages). Any other file keeps
// its name under library/uploads/ and is listed under "Attached files:" (before the pictures), for a
// thread to open with its own tools; the coordinator gets the text of small text files with its wake
// (cprojects attachedTexts). A message that reaches a busy thread mid-turn still carries them.
import React, { useRef, useState } from 'react';
import { api } from '../api.js';
import { IconButton } from '../ui/index.jsx';
import { ImageLightbox } from '../chat/ToolCard.jsx';
import { splitQuote } from '../chat/quote.js';
import { BubbleQuotes } from '../chat/QuoteReply.jsx';
import { sendableImage, AttachChip } from '../chat/Composer.jsx';

const MAX_FILE = 50 * 1024 * 1024;

const toBase64 = (f) =>
  new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(f);
  });

const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** The image files in a paste, drop or file pick. */
export const imageFiles = (list) => [...(list || [])].filter((f) => f.type.startsWith('image/'));

/** Files waiting to go with the next message: add(files) uploads them, attach(text) appends their paths. */
export function usePastedImages(projectId, onError) {
  const [pasted, setPasted] = useState([]); // {key, url, abs?} for a picture, {key, file: true, name, size, abs?} for any other file
  const addFile = (f) => {
    const key = Math.random();
    setPasted((l) => [...l, { key, file: true, name: f.name || 'file', size: f.size }]);
    fetch(`/api/cprojects/${projectId}/library/upload`, {
      method: 'POST',
      headers: { 'x-filename': encodeURIComponent(f.name || 'file'), 'content-type': 'application/octet-stream' },
      body: f,
      credentials: 'same-origin',
    })
      .then(async (res) => {
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error || `Upload failed (${res.status})`);
        setPasted((l) => l.map((x) => (x.key === key ? { ...x, abs: j.abs, name: j.name || x.name } : x)));
      })
      .catch((e) => (setPasted((l) => l.filter((x) => x.key !== key)), onError(e)));
  };
  const add = async (files) => {
    for (const raw of files) {
      if (!raw.type.startsWith('image/') || /svg/.test(raw.type)) {
        if (raw.size > MAX_FILE) onError(new Error(`${raw.name} is over 50 MB`));
        else addFile(raw);
        continue;
      }
      // Scaled down when too big for Claude. One the browser can't read (HEIC, TIFF…) or the engine
      // can't send inline goes as a plain file instead, so it isn't lost.
      const f = await sendableImage(raw).catch(() => null);
      if (!f || !/^image\/(png|jpeg|gif|webp)$/.test(f.type)) {
        if (raw.size > MAX_FILE) onError(new Error(`${raw.name} is over 50 MB`));
        else addFile(raw);
        continue;
      }
      const key = Math.random();
      const url = URL.createObjectURL(f);
      setPasted((l) => [...l, { key, url }]);
      const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^\w]/g, '');
      const name = `pasted-${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.floor(key * 1e4)}.${ext}`;
      toBase64(f)
        .then((data) => api(`/api/cprojects/${projectId}/library`, { method: 'POST', body: { name, data } }))
        .then((j) => setPasted((l) => l.map((x) => (x.key === key ? { ...x, abs: j.abs } : x))))
        .catch((e) => (setPasted((l) => l.filter((x) => x.key !== key)), onError(e)));
    }
  };
  const ready = pasted.filter((p) => p.abs);
  const list = (title, items) => (items.length ? `${title}:\n${items.map((p) => `- ${p.abs}`).join('\n')}` : '');
  const take = (e) => {
    const files = [...(e.clipboardData || e.dataTransfer)?.files || []];
    if (!files.length) return;
    e.preventDefault();
    add(files);
  };
  return {
    pasted,
    add,
    remove: (p) => setPasted((l) => l.filter((x) => x !== p)),
    clear: () => setPasted([]),
    uploading: pasted.some((p) => !p.abs),
    /** The message text with the ready files' paths appended ('' when there is neither). */
    attach: (text) => [text.trim(), list('Attached files', ready.filter((p) => p.file)), list('Attached images', ready.filter((p) => !p.file))].filter(Boolean).join('\n\n'),
    /** Paste / drag-and-drop handlers for a textarea. */
    handlers: {
      onPaste: take,
      onDragOver: (e) => e.dataTransfer?.types?.includes('Files') && e.preventDefault(),
      onDrop: take,
    },
  };
}

/** The files waiting to be sent: pictures as thumbnails, other files as chips, each with a remove button. */
export function ImageThumbs({ images, className = '' }) {
  if (!images.pasted.length) return null;
  const pics = images.pasted.filter((p) => !p.file);
  const files = images.pasted.filter((p) => p.file);
  return (
    <>
      {files.length > 0 && (
        <div className={`attach-row pj-files ${className}`}>
          {files.map((p) => (
            <AttachChip key={p.key} name={p.name} detail={p.abs ? fmtSize(p.size) : 'uploading…'} title={p.abs || 'Uploading…'} loading={!p.abs} onRemove={() => images.remove(p)} />
          ))}
        </div>
      )}
      {pics.length > 0 && (
        <div className={`thumbs pj-thumbs ${className}`}>
          {pics.map((p) => (
            <div key={p.key} className={`thumb ${p.abs ? '' : 'uploading'}`}>
              <img src={p.url} alt="Pasted image" />
              <button type="button" onClick={() => images.remove(p)} aria-label="Remove image" title="Remove">
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Opens the file picker (on a phone: files, photo library or camera) for files to attach. */
export function AttachImageButton({ images }) {
  const ref = useRef(null);
  return (
    <>
      <IconButton size="sm" className="pj-attach" title="Attach files" aria-label="Attach files" onClick={() => ref.current?.click()}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
        </svg>
      </IconButton>
      <input ref={ref} type="file" multiple hidden onChange={(e) => (images.add([...e.target.files]), (e.target.value = ''))} />
    </>
  );
}

// A sent message's "Attached images:" list, split off so it shows as thumbnails.
const ATTACHED_IMAGES = /\n*Attached images:\n((?:- .+(?:\n|$))+)$/;
export function splitImages(text) {
  const m = ATTACHED_IMAGES.exec(text || '');
  if (!m) return [text, []];
  const rels = m[1].trim().split('\n').map((l) => l.replace(/^- /, '')).map((p) => p.slice(p.lastIndexOf('/library/') + '/library/'.length));
  return [text.slice(0, m.index), rels];
}

/** A library file as a reader item (ProjectDocs), opened inline from its signed URL. */
export const libraryDoc = (project, rel) => ({
  key: 'lib:' + rel,
  title: rel.split('/').pop(),
  path: rel,
  url: project.libraryBase ? project.libraryBase.replace(/\/$/, '') + '/' + rel.split('/').map(encodeURIComponent).join('/') : `/api/cprojects/${project.id}/library/file?path=${encodeURIComponent(rel)}`,
});

// onOpen (given while the project's reader is open): a picture opens there, with the message's other
// pictures to step through, beside the conversation. Otherwise it enlarges in a lightbox.
export function PastedImages({ projectId, project, rels, onOpen }) {
  const [big, setBig] = useState(null);
  const href = (p) => `/api/cprojects/${projectId}/library/file?path=${encodeURIComponent(p)}`;
  const group = project ? rels.map((p) => libraryDoc(project, p)) : [];
  return (
    <div className="sent-images">
      {rels.map((p, i) => (
        <button key={p} type="button" className="sent-image" title={onOpen ? 'Click to open' : 'Click to enlarge'} onClick={() => (onOpen && project ? onOpen({ ...group[i], group }) : setBig(href(p)))}>
          <img src={href(p)} alt={p.split('/').pop()} loading="lazy" />
        </button>
      ))}
      {big && <ImageLightbox src={big} alt="Pasted image" onClose={() => setBig(null)} />}
    </div>
  );
}

// A sent message's "Attached files:" list (what is left once the pictures are split off), shown as chips.
const ATTACHED_FILES = /(?:^|\n\n)Attached files:\n((?:- .+(?:\n|$))+)$/;
export function splitFiles(text) {
  const m = ATTACHED_FILES.exec(text || '');
  if (!m) return [text, []];
  return [text.slice(0, m.index), m[1].trim().split('\n').map((l) => l.replace(/^- /, '').trim())];
}

/** Chips for the files a message carried; each downloads the file, or opens it in the reader while that is open. */
export function SentFiles({ projectId, project, files, onOpen }) {
  const rel = (p) => (p.includes('/library/') ? p.slice(p.lastIndexOf('/library/') + '/library/'.length) : null);
  return (
    <div className="attach-row in-bubble">
      {files.map((p) => {
        const name = p.split(/[\\/]/).pop();
        const r = rel(p);
        return r ? (
          <a key={p} className="attach" title={p} href={`/api/cprojects/${projectId}/library/file?path=${encodeURIComponent(r)}`} download={name} onClick={(e) => onOpen && project && (e.preventDefault(), onOpen(libraryDoc(project, r)))}>
            📄 {name}
          </a>
        ) : (
          <span key={p} className="attach" title={p}>
            📄 {name}
          </span>
        );
      })}
    </div>
  );
}

/** A user's message text, with its attached pictures as thumbnails above it and other files as chips below. */
export function TextWithImages({ projectId, project, text, onOpen }) {
  const [noImgs, imgs] = splitImages(text);
  const [rest, files] = splitFiles(noImgs);
  const [quoted, body, split] = splitQuote(rest); // a select-to-reply passage leads the message
  return (
    <>
      <BubbleQuotes quotes={quoted} split={split} />
      {imgs.length > 0 && <PastedImages projectId={projectId} project={project} rels={imgs} onOpen={onOpen} />}
      {body}
      {files.length > 0 && <SentFiles projectId={projectId} project={project} files={files} onOpen={onOpen} />}
    </>
  );
}

/** Files and links a post delivered (post_message attachments): library files open in the reader, links in a new tab. */
export function PostAttachments({ project, attachments, onOpen }) {
  if (!attachments?.length) return null;
  return (
    <div className="attach-row in-bubble">
      {attachments.map((x, i) => {
        if (x.url)
          return (
            <a key={i} className="attach" href={x.url} target="_blank" rel="noopener noreferrer" title={x.url}>
              🔗 {x.title || x.url.replace(/^https?:\/\//, '').slice(0, 60)}
            </a>
          );
        const doc = libraryDoc(project, x.path);
        const name = x.title || doc.title;
        return (
          <a key={i} className="attach" title={x.path} href={`/api/cprojects/${project.id}/library/file?path=${encodeURIComponent(x.path)}`} download={doc.title} onClick={(e) => onOpen && (e.preventDefault(), onOpen({ ...doc, title: name }))}>
            📄 {name}
          </a>
        );
      })}
    </div>
  );
}
