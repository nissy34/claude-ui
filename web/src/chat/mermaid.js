// Draws ```mermaid blocks in rendered markdown (chat bubbles, threads, project chat, Markdown files).
// markdown.js emits the source inside .mermaid-block; this watches the page for such blocks and
// swaps in the diagram. The mermaid library is only downloaded once a diagram is on screen.
// A block inside a message that is still streaming waits until the message is complete, a source
// that does not parse keeps showing as code, and the drawing follows the light/dark theme.
import DOMPurify from 'dompurify';

let lib = null; // Promise<mermaid>
let queue = Promise.resolve(); // mermaid.render is not safe to run concurrently
let seq = 0;
let uses = 0; // makes each inserted SVG's ids unique, so two copies of one diagram don't share markers
const cache = new Map(); // `${theme}\n${src}` -> { svg } | { error }

const theme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

function load() {
  if (!lib)
    lib = import('mermaid').then(
      (m) => m.default,
      (e) => {
        lib = null; // a failed download (network blip, redeploy) is retried next time
        throw Object.assign(e, { loadFailed: true });
      },
    );
  return lib;
}

function configure(mermaid, t) {
  const css = getComputedStyle(document.documentElement);
  const v = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: t === 'dark' ? 'dark' : 'default',
    fontFamily: v('--sans', 'sans-serif'),
    themeVariables: { background: 'transparent', fontFamily: v('--sans', 'sans-serif') },
  });
}

// In a sequence diagram a ";" ends the statement, so "A->>B: x; y" doesn't parse, but Claude often
// writes one inside a message or note. When the source fails as written, try again with the ";" after
// a line's first ":" written as mermaid's entity #59; (drawn as ";"); entities already there stay.
function lenient(src) {
  if (!/^\s*sequenceDiagram\b/.test(src)) return null;
  const out = src
    .split('\n')
    .map((line) => {
      const i = line.indexOf(':');
      return i < 0 ? line : line.slice(0, i + 1) + line.slice(i + 1).replace(/(?<!#\w+);/g, '#59;');
    })
    .join('\n');
  return out === src ? null : out;
}

async function parseable(mermaid, src) {
  try {
    await mermaid.parse(src);
    return src;
  } catch (e) {
    const alt = lenient(src);
    if (alt) {
      try {
        await mermaid.parse(alt);
        return alt;
      } catch {}
    }
    throw e;
  }
}

function draw(src, t) {
  const key = `${t}\n${src}`;
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  const job = queue.then(async () => {
    if (cache.has(key)) return cache.get(key);
    let out;
    let mermaid;
    try {
      mermaid = await load();
    } catch {
      return { error: "Couldn't load the diagram library", retry: true }; // not cached
    }
    try {
      configure(mermaid, t);
      const ok = await parseable(mermaid, src);
      const id = `mermaid-svg-${++seq}`;
      const { svg } = await mermaid.render(id, ok);
      // Sanitized like the rest of rendered markdown; flowchart labels are HTML inside <foreignObject>.
      out = { svg: DOMPurify.sanitize(svg, { ADD_TAGS: ['foreignObject'], HTML_INTEGRATION_POINTS: { foreignobject: true } }), id };
    } catch (e) {
      out = { error: String(e?.message || e).split('\n')[0] };
    }
    document.getElementById(`dmermaid-svg-${seq}`)?.remove(); // render's scratch node, if left behind
    if (cache.size > 200) cache.delete(cache.keys().next().value);
    cache.set(key, out);
    return out;
  });
  queue = job.catch(() => {});
  return job;
}

async function render(block) {
  const code = block.querySelector('.mermaid-src');
  const view = block.querySelector('.mermaid-view');
  if (!code || !view) return;
  const src = code.textContent.trim();
  const t = theme();
  const key = `${t}\n${src}`;
  if (!src || block.dataset.mermaidKey === key) return;
  block.dataset.mermaidKey = key;
  const res = await draw(src, t);
  if (block.dataset.mermaidKey !== key) return; // re-rendered meanwhile
  const toggle = block.querySelector('.mermaid-toggle');
  block.querySelector('.mermaid-error')?.remove();
  if (res.retry) {
    delete block.dataset.mermaidKey; // try again shortly
    setTimeout(schedule, 5000);
    return;
  }
  if (res.svg) {
    const re = new RegExp(`${res.id}(?!\\d)`, 'g');
    view.innerHTML = res.svg.replace(re, `${res.id}-${++uses}`);
    block.removeAttribute('title');
    block.classList.add('drawn');
    block.classList.remove('failed');
    if (toggle) {
      toggle.hidden = false;
      toggle.textContent = block.classList.contains('show-code') ? 'Diagram' : 'Code';
    }
  } else {
    view.innerHTML = '';
    block.classList.remove('drawn');
    block.classList.add('failed');
    block.title = `Couldn't draw this diagram: ${res.error}`;
    // Said on the block too: a tooltip alone is easy to miss and never shows on a phone.
    const note = document.createElement('div');
    note.className = 'mermaid-error';
    note.textContent = `Couldn't draw this diagram: ${res.error}`;
    view.after(note);
    if (toggle) toggle.hidden = true;
  }
}

let timer = null;
let waiting = null;
function scan() {
  timer = null;
  let streaming = false;
  for (const block of document.querySelectorAll('.mermaid-block')) {
    if (block.closest('.md.streaming')) {
      streaming = true; // half-written source: wait for the full message
      continue;
    }
    render(block);
  }
  // A message finishing only changes a class, which isn't watched (that would see every class
  // change in the app); look again shortly while a block waits.
  clearTimeout(waiting);
  if (streaming) waiting = setTimeout(schedule, 400);
}
function schedule() {
  if (!timer) timer = setTimeout(scan, 60);
}

function start() {
  const watch = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType === 1 && (n.classList?.contains('mermaid-block') || n.querySelector?.('.mermaid-block'))) return schedule();
      }
    }
  });
  watch.observe(document.body, { childList: true, subtree: true });
  new MutationObserver(schedule).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  schedule();
}

// "Code" / "Diagram" switch on each drawn block.
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('.mermaid-toggle');
  if (!btn) return;
  const block = btn.closest('.mermaid-block');
  const code = block.classList.toggle('show-code');
  btn.textContent = code ? 'Diagram' : 'Code';
});

if (document.body) start();
else document.addEventListener('DOMContentLoaded', start);
