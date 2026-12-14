import React, { useEffect, useRef, useState } from 'react';
import { ToolBody, toolSummary } from './ToolCard.jsx';
import { Button } from '../ui/index.jsx';

function alwaysLabel(suggestions) {
  if (!Array.isArray(suggestions) || !suggestions.length) return null;
  const s = suggestions[0];
  if (s.type === 'setMode' && s.mode === 'acceptEdits') return 'Allow all edits this session';
  if (s.type === 'addRules') {
    const r = s.rules?.[0];
    if (r?.toolName === 'WebFetch' && r.ruleContent?.startsWith('domain:')) return `Always allow ${r.ruleContent.slice(7)}`.slice(0, 60);
    const rule = r ? (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName) : '';
    return `Always allow ${rule}`.slice(0, 60);
  }
  if (s.type === 'addDirectories') return 'Always allow this folder';
  return 'Always allow';
}

// One question at a time, like Claude Code: "Question 2 of 4", tabs to jump between them, a review
// step at the end, and every answer sent together. A single question stays on one screen.
function Questions({ input, onAnswer }) {
  const qs = input.questions || [];
  const many = qs.length > 1;
  const [answers, setAnswers] = useState({});
  const [other, setOther] = useState({});
  const [step, setStep] = useState(0); // qs.length = the review step
  const advance = useRef(null);
  const tabs = useRef(null);
  useEffect(() => () => clearTimeout(advance.current), []);
  // Keep the current tab in view when the tabs scroll sideways (phones).
  useEffect(() => {
    const el = tabs.current?.querySelector('.qtab.on');
    if (el && tabs.current) tabs.current.scrollLeft = Math.max(0, el.offsetLeft - (tabs.current.clientWidth - el.offsetWidth) / 2);
  }, [step]);
  const answered = (q) => !!((answers[q.question] || []).length || other[q.question]?.trim());
  const ready = qs.every(answered);
  const answerOf = (q) => {
    const picked = [...(answers[q.question] || [])];
    if (other[q.question]?.trim()) picked.push(other[q.question].trim());
    return picked.join(', ');
  };
  const go = (i) => {
    clearTimeout(advance.current);
    setStep(Math.max(0, Math.min(i, qs.length)));
  };
  const toggle = (q, label) => {
    if (q.multiSelect) {
      setAnswers((a) => {
        const cur = a[q.question] || [];
        return { ...a, [q.question]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      });
      return;
    }
    setAnswers((a) => ({ ...a, [q.question]: [label] }));
    setOther((x) => ({ ...x, [q.question]: '' })); // one answer: the option replaces typed words
    // A single pick moves on, as in Claude Code (a beat later, so the pick shows first). When every
    // other question is answered already (a change made from the review), it goes back to the review.
    if (many) {
      const rest = qs.every((x) => x === q || answered(x));
      clearTimeout(advance.current);
      advance.current = setTimeout(() => setStep((s) => (rest ? qs.length : Math.min(s + 1, qs.length))), 220);
    }
  };
  const typeOther = (q, v) => {
    setOther((x) => ({ ...x, [q.question]: v }));
    if (!q.multiSelect && v.trim()) setAnswers((a) => ({ ...a, [q.question]: [] }));
  };
  const submit = () => {
    const out = {};
    for (const q of qs) out[q.question] = answerOf(q);
    onAnswer(out);
  };

  const one = (q, i) => (
    <div key={q.question} className="question" data-q={i}>
      {q.header && !many && <div className="qheader">{q.header}</div>}
      <div className="qtext">{q.question}</div>
      {q.multiSelect && <div className="qhint">Pick one or more</div>}
      <div className="qopts">
        {(q.options || []).map((o, n) => {
          const on = (answers[q.question] || []).includes(o.label);
          return (
            <button key={o.label} className={`qopt ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => toggle(q, o.label)}>
              <span className="qlabel">
                {many && <span className="qnum">{n + 1}</span>}
                {o.label}
              </span>
              {o.description && <span className="qdesc">{o.description}</span>}
            </button>
          );
        })}
        <input
          className="field qother"
          placeholder="Other…"
          value={other[q.question] || ''}
          onChange={(e) => typeOther(q, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && many && other[q.question]?.trim()) {
              e.preventDefault();
              go(i + 1);
            }
          }}
        />
      </div>
    </div>
  );

  if (!many) {
    return (
      <div className="questions">
        {qs.map(one)}
        <div className="perm-actions">
          <Button variant="primary" disabled={!ready} onClick={submit}>
            Submit answers
          </Button>
        </div>
      </div>
    );
  }

  const review = step >= qs.length;
  const q = qs[step];
  const left = qs.filter((x) => !answered(x)).length;
  return (
    <div className="questions qstepper">
      <div className="qtabs" role="tablist" ref={tabs}>
        {qs.map((x, i) => (
          <button key={x.question} role="tab" aria-selected={i === step} className={`qtab ${i === step ? 'on' : ''} ${answered(x) ? 'done' : ''}`} onClick={() => go(i)} title={x.question}>
            <span className="qtick" aria-hidden>{answered(x) ? '✓' : i + 1}</span>
            <span className="qtab-label">{x.header || `Question ${i + 1}`}</span>
          </button>
        ))}
        <button role="tab" aria-selected={review} className={`qtab qtab-submit ${review ? 'on' : ''} ${ready ? 'done' : ''}`} onClick={() => go(qs.length)}>
          <span className="qtick" aria-hidden>✓</span>
          <span className="qtab-label">Submit</span>
        </button>
      </div>
      {review ? (
        <div className="qreview">
          <div className="qcount">Review your answers</div>
          {qs.map((x, i) => (
            <button key={x.question} className={`qreview-row ${answered(x) ? '' : 'missing'}`} onClick={() => go(i)}>
              <span className="qreview-q">{x.question}</span>
              <span className="qreview-a">{answered(x) ? answerOf(x) : 'Not answered yet'}</span>
            </button>
          ))}
        </div>
      ) : (
        <>
          <div className="qcount">
            Question {step + 1} of {qs.length}
          </div>
          {one(q, step)}
        </>
      )}
      <div className="perm-actions qnav">
        <Button disabled={step === 0} onClick={() => go(step - 1)}>
          Back
        </Button>
        {review ? (
          <Button variant="primary" disabled={!ready} onClick={submit} title={ready ? '' : `${left} still to answer`}>
            Submit answers
          </Button>
        ) : (
          <Button variant={answered(q) ? 'primary' : undefined} onClick={() => go(step + 1)}>
            {step === qs.length - 1 ? 'Review' : 'Next'}
          </Button>
        )}
      </div>
    </div>
  );
}

export default function Permission({ perm, cwd, onAnswer, onMode, showBody = true }) {
  const [denyMsg, setDenyMsg] = useState('');
  const [denying, setDenying] = useState(false);
  if (perm.done) {
    const label = { allow: 'Allowed', deny: 'Denied', cancelled: 'Cancelled' }[perm.done] || perm.done;
    return <div className={`perm-done ${perm.done}`}>{label}{perm.tool === 'AskUserQuestion' && perm.done === 'allow' ? ' (answered)' : ''}</div>;
  }
  const answer = (behavior, extra = {}) => onAnswer({ reqId: perm.reqId, behavior, ...extra });

  if (perm.tool === 'AskUserQuestion') {
    return (
      <div className="perm ask">
        <div className="perm-title">{(perm.input?.questions || []).length > 1 ? `Claude has ${perm.input.questions.length} questions` : 'Claude has a question'}</div>
        <Questions input={perm.input} onAnswer={(answers) => answer('allow', { updatedInput: { ...perm.input, answers } })} />
        <button className="link-btn" onClick={() => answer('deny', { message: 'The user declined to answer.' })}>
          Skip
        </button>
      </div>
    );
  }

  if (perm.tool === 'ExitPlanMode') {
    return (
      <div className="perm plan">
        <div className="perm-title">Ready to code?</div>
        {showBody && perm.tool !== 'SandboxNetworkAccess' && <ToolBody name={perm.tool} input={perm.input} cwd={cwd} />}
        <div className="perm-actions">
          <Button
            variant="primary"
            onClick={() => {
              onMode('acceptEdits');
              answer('allow');
            }}
          >
            Yes, auto-accept edits
          </Button>
          <Button onClick={() => {
            onMode('default');
            answer('allow');
          }}>
            Yes, ask before edits
          </Button>
          <Button onClick={() => setDenying(true)}>
            Keep planning
          </Button>
        </div>
        {denying && (
          <form className="deny-form fields" onSubmit={(e) => (e.preventDefault(), answer('deny', { message: denyMsg || 'Keep planning.' }))}>
            <input autoFocus placeholder="What should change in the plan?" value={denyMsg} onChange={(e) => setDenyMsg(e.target.value)} />
            <Button size="sm">Send</Button>
          </form>
        )}
      </div>
    );
  }

  // Self-update: one approval for one commit, so there is no "Always allow" (the server ignores it).
  if (perm.tool === 'mcp__server__update_server') {
    const { to_commit, restart_runner, reason } = perm.input || {};
    return (
      <div className="perm">
        <div className="perm-title">
          Update the server to <code>{to_commit}</code> from main{restart_runner ? ' and restart the runner' : ''}?
        </div>
        {reason && <div className="perm-reason">{reason}</div>}
        <div className="perm-reason muted">
          Rebuilds and restarts the web server; chats keep running.
          {restart_runner ? ' Restarting the runner waits until no chat is working.' : ''} It rolls back if the new server fails its health check.
        </div>
        <div className="perm-actions">
          <Button variant="primary" onClick={() => answer('allow')}>
            Update
          </Button>
          <Button onClick={() => setDenying((d) => !d)}>Deny</Button>
        </div>
        {denying && (
          <form className="deny-form fields" onSubmit={(e) => (e.preventDefault(), answer('deny', { message: denyMsg || undefined }))}>
            <input autoFocus placeholder="Tell Claude why (optional)" value={denyMsg} onChange={(e) => setDenyMsg(e.target.value)} />
            <Button size="sm">Deny</Button>
          </form>
        )}
      </div>
    );
  }

  const always = perm.tool === 'SandboxNetworkAccess' && perm.input?.host ? `Always allow ${perm.input.host}`.slice(0, 60) : alwaysLabel(perm.suggestions);
  return (
    <div className="perm">
      {perm.tool === 'SandboxNetworkAccess' ? (
        <div className="perm-title">
          Allow network access to <b>{perm.input?.host}</b>?
        </div>
      ) : (
        <div className="perm-title">
          Allow <b>{perm.tool}</b>
          {!showBody && <span className="muted"> · {toolSummary(perm.tool, perm.input, cwd)}</span>}?
        </div>
      )}
      {perm.reason && typeof perm.reason === 'string' && <div className="perm-reason muted">{perm.reason}</div>}
      {showBody && perm.tool !== 'SandboxNetworkAccess' && <ToolBody name={perm.tool} input={perm.input} cwd={cwd} />}
      <div className="perm-actions">
        <Button variant="primary" onClick={() => answer('allow')}>
          Allow
        </Button>
        {always && (
          <Button onClick={() => answer('allow', { always: true })}>
            {always}
          </Button>
        )}
        <Button onClick={() => setDenying((d) => !d)}>
          Deny
        </Button>
      </div>
      {denying && (
        <form className="deny-form fields" onSubmit={(e) => (e.preventDefault(), answer('deny', { message: denyMsg || undefined }))}>
          <input autoFocus placeholder="Tell Claude what to do instead (optional)" value={denyMsg} onChange={(e) => setDenyMsg(e.target.value)} />
          <Button size="sm">Deny</Button>
        </form>
      )}
    </div>
  );
}
