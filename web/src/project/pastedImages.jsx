// Pictures added to a project message (pasted, dropped, or picked with the attach button), in the
// project chat and in a thread. Each is saved to the project's library as soon as it is added; the
// message ends with an "Attached images:" list of their paths. The engine hands the pictures to
// Claude inline when it delivers the message (cprojects pastedImages), and a thread can also open
// the paths, so a message that reaches a busy thread mid-turn still carries them.
import React, { useRef, useState } from 'react';
import { api } from '../api.js';
import { IconButton } from '../ui/index.jsx';
import { ImageLightbox } from '../chat/ToolCard.jsx';
import { splitQuote } from '../chat/quote.js';
import { sendableImage } from '../chat/Composer.jsx';

const toBase64 = (f) =>
  new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(f);
  });

/** The image files in a paste, drop or file pick. */
export const imageFiles = (list) => [...(list || [])].filter((f) => f.type.startsWith('image/'));

/** Pictures waiting to go with the next message: add(files) uploads them, attach(text) appends their paths. */
export function usePastedImages(projectId, onError) {
  const [pasted, setPasted] = useState([]); // {key, url, abs?}
  const add = async (files) => {
    for (const raw of files) {
      const f = (await sendableImage(raw)) || raw; // scaled down when too big for Claude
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
  return {
    pasted,
    add,
    remove: (p) => setPasted((l) => l.filter((x) => x !== p)),
    clear: () => setPasted([]),
    uploading: pasted.some((p) => !p.abs),
    /** The message text with the ready pictures' paths appended ('' when there is neither). */
    attach: (text) => {
      const t = text.trim();
      return t + (ready.length ? `${t ? '\n\n' : ''}Attached images:\n${ready.map((p) => `- ${p.abs}`).join('\n')}` : '');
    },
    /** Paste / drag-and-drop handlers for a textarea. */
    handlers: {
      onPaste: (e) => {
        const imgs = imageFiles(e.clipboardData?.files);
        if (!imgs.length) return;
        e.preventDefault();
        add(imgs);
      },
      onDragOver: (e) => e.dataTransfer?.types?.includes('Files') && e.preventDefault(),
      onDrop: (e) => {
        const imgs = imageFiles(e.dataTransfer?.files);
        if (!imgs.length) return;
        e.preventDefault();
        add(imgs);
      },
    },
  };
}

/** Thumbnails of the pictures waiting to be sent, each with a remove button. */
export function ImageThumbs({ images, className = '' }) {
  if (!images.pasted.length) return null;
  return (
    <div className={`thumbs pj-thumbs ${className}`}>
      {images.pasted.map((p) => (
        <div key={p.key} className={`thumb ${p.abs ? '' : 'uploading'}`}>
          <img src={p.url} alt="Pasted image" />
          <button onClick={() => images.remove(p)} aria-label="Remove">
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

/** Opens the file picker (on a phone: photo library or camera) for pictures to attach. */
export function AttachImageButton({ images }) {
  const ref = useRef(null);
  return (
    <>
      <IconButton size="sm" className="pj-attach" title="Attach images" aria-label="Attach images" onClick={() => ref.current?.click()}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
        </svg>
      </IconButton>
      <input ref={ref} type="file" accept="image/*" multiple hidden onChange={(e) => (images.add(imageFiles(e.target.files)), (e.target.value = ''))} />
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

/** A user's message text, with its attached pictures as thumbnails above it. */
export function TextWithImages({ projectId, project, text, onOpen }) {
  const [rest, imgs] = splitImages(text);
  const [quoted, body] = splitQuote(rest); // a select-to-reply passage leads the message
  return (
    <>
      {quoted && <div className="bubble-quote">{quoted}</div>}
      {imgs.length > 0 && <PastedImages projectId={projectId} project={project} rels={imgs} onOpen={onOpen} />}
      {body}
    </>
  );
}
