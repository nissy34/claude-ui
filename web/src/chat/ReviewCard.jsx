import React, { useState } from 'react';
import { Button, IconButton } from '../ui/index.jsx';

// A code review's findings (the ui MCP's report_review) as a card, like Desktop's Code review card:
// grouped by file; Walk through in changes steps through them and jumps to each line in the
// Changes diff; Fix this one / Dismiss per finding; Apply fixes sends the open ones. What was
// dismissed or sent is remembered in this browser.
const KEY = (id) => `cw.review.${id}`;
const SEV = { high: 'High', medium: 'Medium', low: 'Low' };

function load(id) {
  try {
    return JSON.parse(localStorage.getItem(KEY(id)) || '{}');
  } catch {
    return {};
  }
}

const where = (f) => `${f.file}${f.line ? `:${f.line}` : ''}`;
const fixPrompt = (list) =>
  list.length === 1
    ? `Fix this code review finding: ${list[0].title} (${where(list[0])}).${list[0].detail ? `\n\n${list[0].detail}` : ''}`
    : `Fix these code review findings:\n\n${list.map((f, i) => `${i + 1}. ${f.title} (${where(f)})${f.detail ? `: ${f.detail}` : ''}`).join('\n')}`;

export function focusDiff(f, openChanges) {
  openChanges?.();
  setTimeout(() => window.dispatchEvent(new CustomEvent('cw-diff-focus', { detail: { path: f.file, line: f.line || null } })), 120);
}

export default function ReviewCard({ item, busy, onSend, onOpenChanges }) {
  const findings = (Array.isArray(item.input?.findings) ? item.input.findings : []).filter((f) => f?.file && f?.title).map((f, i) => ({ ...f, i }));
  const [state, setState] = useState(() => load(item.id)); // { [i]: 'dismissed' | 'sent' }
  const [walk, setWalk] = useState(null); // index into open findings
  const mark = (ids, v) =>
    setState((s) => {
      const next = { ...s };
      for (const i of ids) next[i] = v;
      try {
        localStorage.setItem(KEY(item.id), JSON.stringify(next));
      } catch {}
      return next;
    });
  const open = findings.filter((f) => !state[f.i]);
  const byFile = new Map();
  for (const f of findings) byFile.set(f.file, [...(byFile.get(f.file) || []), f]);
  const fix = (list) => {
    if (onSend(fixPrompt(list))) mark(list.map((f) => f.i), 'sent');
  };
  const cur = walk != null ? open[Math.min(walk, open.length - 1)] : null;
  const go = (k) => {
    const n = (k + open.length) % open.length;
    setWalk(n);
    focusDiff(open[n], onOpenChanges);
  };
  return (
    <div className="review card">
      <div className="review-head">
        <span className="review-title">Code review</span>
        <span className="muted">{findings.length ? `${findings.length} finding${findings.length > 1 ? 's' : ''}${open.length !== findings.length ? ` · ${open.length} open` : ''}` : 'No findings'}</span>
      </div>
      {item.input?.summary && <div className="review-summary">{item.input.summary}</div>}
      {open.length > 0 && (
        <div className="review-actions">
          <Button size="sm" onClick={() => go(walk ?? 0)}>
            Walk through in changes
          </Button>
          <Button size="sm" variant="primary" disabled={busy} title={busy ? 'Claude is working: wait for it to finish' : 'Ask Claude to fix every open finding'} onClick={() => fix(open)}>
            Apply fixes
          </Button>
        </div>
      )}
      {cur && (
        <div className="review-walk" role="group" aria-label="Walk through findings">
          <span className="muted">
            {open.indexOf(cur) + 1} of {open.length}
          </span>
          <span className="review-walk-title">{cur.title}</span>
          <IconButton size="sm" title="Previous finding" aria-label="Previous finding" onClick={() => go(open.indexOf(cur) - 1)}>
            ↑
          </IconButton>
          <IconButton size="sm" title="Next finding" aria-label="Next finding" onClick={() => go(open.indexOf(cur) + 1)}>
            ↓
          </IconButton>
          <IconButton size="sm" title="Stop walking through" aria-label="Stop walking through" onClick={() => setWalk(null)}>
            ✕
          </IconButton>
        </div>
      )}
      {[...byFile.entries()].map(([file, list]) => (
        <div key={file} className="review-file">
          <div className="review-file-name mono">{file}</div>
          {list.map((f) => (
            <div key={f.i} className={`review-item ${state[f.i] ? 'settled' : ''} ${cur === f ? 'cur' : ''}`}>
              <div className="review-line">
                {f.severity && <span className={`pill review-sev ${f.severity}`}>{SEV[f.severity] || f.severity}</span>}
                <button className="linklike review-loc mono" title="Show it in Changes" onClick={() => focusDiff(f, onOpenChanges)}>
                  {f.line ? `L${f.line}` : 'file'}
                </button>
                <span className="review-item-title">{f.title}</span>
              </div>
              {f.detail && <div className="review-detail muted">{f.detail}</div>}
              {state[f.i] ? (
                <div className="review-settled muted">{state[f.i] === 'sent' ? 'Sent to Claude' : 'Dismissed'}</div>
              ) : (
                <div className="review-item-actions">
                  <Button size="sm" disabled={busy} onClick={() => fix([f])}>
                    Fix this one
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => mark([f.i], 'dismissed')}>
                    Dismiss
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
