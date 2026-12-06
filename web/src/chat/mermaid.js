// Draws ```mermaid blocks in rendered markdown (chat bubbles, threads, project chat, Markdown files).
// markdown.js emits the source inside .mermaid-block; this watches the page for such blocks and
// swaps in the diagram. The mermaid library is only downloaded once a diagram is on screen.
// A block inside a message that is still streaming waits until the message is complete, a source
// that does not parse keeps showing as code, and the drawing follows the light/dark theme.

let lib = null; // Promise<mermaid>
let queue = Promise.resolve(); // mermaid.render is not safe to run concurrently
let seq = 0;
const cache = new Map(); // `${theme}\n${src}` -> { svg } | { error }

const theme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

function load() {
  if (!lib) lib = import('mermaid').then((m) => m.default);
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

function draw(src, t) {
  const key = `${t}\n${src}`;
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  const job = queue.then(async () => {
    if (cache.has(key)) return cache.get(key);
    let out;
    try {
      const mermaid = await load();
      configure(mermaid, t);
      await mermaid.parse(src);
      const { svg } = await mermaid.render(`mermaid-svg-${++seq}`, src);
      out = { svg };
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
  if (res.svg) {
    view.innerHTML = res.svg;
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
    if (toggle) toggle.hidden = true;
  }
}

let timer = null;
function scan() {
  timer = null;
  for (const block of document.querySelectorAll('.mermaid-block')) {
    if (block.closest('.md.streaming')) continue; // half-written source: wait for the full message
    render(block);
  }
}
function schedule() {
  if (!timer) timer = setTimeout(scan, 60);
}

function start() {
  const watch = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes') {
        if (r.target.classList?.contains('md')) return schedule(); // a message finished streaming
        continue;
      }
      for (const n of r.addedNodes) {
        if (n.nodeType === 1 && (n.classList?.contains('mermaid-block') || n.querySelector?.('.mermaid-block'))) return schedule();
      }
    }
  });
  watch.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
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
