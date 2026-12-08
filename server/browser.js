// The built-in browser: one headless Chromium on the server, one tab per chat session.
// Claude drives it through the "browser" MCP server (mcp-browser.js -> /internal/browser/*),
// and the web UI shows the same tab live in the Browser panel and can click and type into it.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

const require = createRequire(import.meta.url);

function loadPlaywright() {
  for (const name of ['playwright', 'playwright-core']) {
    try {
      return require(name);
    } catch {}
  }
  return null;
}

let pw;
let browserPromise = null;
const tabs = new Map(); // sessionId -> { context, page, console: [], listeners:Set, version }

export function browserAvailable() {
  if (pw === undefined) pw = loadPlaywright();
  return !!pw && config.browser;
}

async function launch() {
  if (!browserAvailable()) throw new Error('The built-in browser needs Playwright on the server: run `npm install` and `npx playwright-core install chromium` in the claude-ui folder (or set CW_BROWSER_PATH to a Chrome/Edge binary).');
  const base = { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] };
  const attempts = config.browserPath ? [{ ...base, executablePath: config.browserPath }] : [base, { ...base, channel: 'chrome' }, { ...base, channel: 'msedge' }];
  let last;
  for (const opts of attempts) {
    try {
      const b = await pw.chromium.launch(opts);
      b.on('disconnected', () => {
        browserPromise = null;
        tabs.clear();
      });
      return b;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`Could not start Chromium: ${last?.message?.split('\n')[0]}. Run \`npx playwright install chromium\` on the server or set CW_BROWSER_PATH.`);
}

function getBrowser() {
  if (!browserPromise) browserPromise = launch().catch((e) => ((browserPromise = null), Promise.reject(e)));
  return browserPromise;
}

function bump(t) {
  t.version++;
  for (const fn of t.listeners) fn();
}

// Sign-in pages (opened by MCP servers and CLIs through the URL opener, or by Sign in) open as
// tabs of a separate browser whose profile is kept on disk, so SSO cookies survive restarts and
// later sign-ins finish by themselves. Claude's own tabs stay throwaway. A sign-in tab closes
// itself once it lands on its http://127.0.0.1:<port> callback.
export const isSigninId = (id) => /^signin-\d+$/.test(String(id));
let signinPromise = null;
let signinSeq = 0;
const signinListeners = new Set();
export function onSigninChange(fn) {
  signinListeners.add(fn);
  return () => signinListeners.delete(fn);
}
const signinChanged = () => signinListeners.forEach((fn) => fn(signinList()));

// Chromium locks a profile as "<hostname>-<pid>" and refuses one locked by another host. In Docker
// the hostname is the container id, so after a rebuild the old container's lock (left behind when it
// stopped) would keep the sign-in window from starting. Only this server uses the profile.
function clearStaleProfileLock(dir) {
  if (!config.inDocker) return;
  let lock;
  try {
    lock = fs.readlinkSync(path.join(dir, 'SingletonLock'));
  } catch {
    return;
  }
  if (lock.slice(0, lock.lastIndexOf('-')) === os.hostname()) return; // Chromium handles its own host
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) fs.rmSync(path.join(dir, f), { force: true });
}

async function launchSignin() {
  if (!browserAvailable()) throw new Error('The built-in browser is not available on this server.');
  const dir = path.join(config.dataDir, 'browser-profile');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  clearStaleProfileLock(dir);
  const base = { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'], viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true };
  const attempts = config.browserPath ? [{ ...base, executablePath: config.browserPath }] : [base, { ...base, channel: 'chrome' }, { ...base, channel: 'msedge' }];
  let last;
  for (const opts of attempts) {
    try {
      const ctx = await pw.chromium.launchPersistentContext(dir, opts);
      // The window shows pictures of the page, where a thin blinking caret is easy to miss: mark the
      // focused field clearly.
      await ctx
        .addInitScript(() => {
          const add = () => {
            const st = document.createElement('style');
            st.textContent = 'input:focus,textarea:focus,select:focus,[contenteditable]:focus{outline:2px solid #2f7de1 !important;outline-offset:1px !important;caret-color:#2f7de1 !important}';
            (document.head || document.documentElement).appendChild(st);
          };
          if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add);
          else add();
        })
        .catch(() => {});
      ctx.on('close', () => {
        signinPromise = null;
        for (const id of [...tabs.keys()]) if (isSigninId(id)) tabs.delete(id);
        signinChanged();
      });
      // A popup from a sign-in page replaces it in the same tab.
      ctx.on('page', async (p) => {
        const opener = await p.opener().catch(() => null);
        if (!opener) return;
        const owner = [...tabs.values()].find((t) => t.page === opener);
        if (!owner) return;
        // Popups start on about:blank; wait for the page it is really opening.
        if (p.url() === 'about:blank') await p.waitForURL((u) => u.href !== 'about:blank', { timeout: 15_000 }).catch(() => {});
        const url = p.url();
        await p.close().catch(() => {});
        if (url && url !== 'about:blank') owner.page.goto(url).catch(() => {});
      });
      for (const p of ctx.pages()) await p.close().catch(() => {});
      return ctx;
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`Could not start the sign-in browser: ${last?.message?.split('\n')[0]}`);
}

// ---- autofill of saved sign-ins (vault.js) in sign-in tabs only ----
// Claude's own tabs never get a saved password: Claude can read and script those pages. Sign-in tabs
// are driven only by the user (the web UI's sign-in window), and evaluate is refused there.
// A field is filled only in a frame whose own origin is the saved one, only when empty, and the form is
// submitted once per step: if the site asks for the password again, it stops instead of retrying
// (a wrong saved password must not lock the account).
let autofillLookup = null; // async (url) => { state, site, username, password }
let localIdentify = null; // (url) => { key, command } | null, for pages on this machine
export function setAutofill(fn, identify) {
  autofillLookup = fn;
  localIdentify = identify || null;
}

// Runs in the page: marks the username and password fields to fill. Returns what it found.
function markLoginFields() {
  document.querySelectorAll('[data-cw-fill]').forEach((el) => el.removeAttribute('data-cw-fill'));
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && st.visibility !== 'hidden' && st.display !== 'none' && !el.disabled && !el.readOnly;
  };
  const inputs = [...document.querySelectorAll('input')].filter(visible);
  const pass = inputs.find((el) => el.type === 'password' && !/new-password/i.test(el.autocomplete || ''));
  const texty = (el) => ['text', 'email', 'tel', ''].includes((el.getAttribute('type') || '').toLowerCase());
  const named = (el) => /user|e-?mail|login|ident|account|upn|loginfmt|j_username|signin|logon/i.test(`${el.autocomplete} ${el.name} ${el.id} ${el.getAttribute('aria-label') || ''} ${el.placeholder || ''}`);
  let user = null;
  if (pass) {
    const before = inputs.filter((el) => texty(el) && el.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING);
    user = before.filter(named).pop() || (pass.form ? before.filter((el) => el.form === pass.form).pop() : null) || null;
  } else {
    const cands = inputs.filter((el) => texty(el) && named(el) && !/search|otp|code|captcha/i.test(`${el.name} ${el.id} ${el.autocomplete}`));
    if (cands.length === 1) user = cands[0];
  }
  if (user) user.setAttribute('data-cw-fill', 'user');
  if (pass) pass.setAttribute('data-cw-fill', 'pass');
  const inputCount = [...document.querySelectorAll('input, textarea, select')].filter((el) => visible(el) && !['hidden', 'submit', 'button', 'reset', 'image'].includes((el.getAttribute('type') || '').toLowerCase())).length;
  return { doc: performance.timeOrigin, inputs: inputCount, user: !!user, userEmpty: !!user && !user.value, pass: !!pass, passEmpty: !!pass && !pass.value };
}

/** Try again on open sign-in pages (after saved sign-ins are unlocked or changed). */
export function refillSignins() {
  for (const [id, t] of tabs) {
    if (!isSigninId(id) || t.done) continue;
    if (t.fill?.state === 'locked') setFill(t, null);
    autofill(t).catch(() => {});
  }
}

function setFill(t, fill) {
  if (JSON.stringify(t.fill) === JSON.stringify(fill)) return;
  t.fill = fill;
  signinChanged();
}

// One run per tab at a time; a navigation during a run asks it to keep going a while longer.
async function autofill(t) {
  if (!autofillLookup) return;
  t.fillUntil = Date.now() + 20_000; // single-page sign-ins draw their fields after load
  if (t.filling) return;
  t.filling = true;
  try {
    while (!t.done && !t.page.isClosed() && Date.now() < t.fillUntil) {
      if ((await fillStep(t)) === 'stop') return;
      await new Promise((r) => setTimeout(r, 700));
    }
  } finally {
    t.filling = false;
  }
}

// Fills through element handles: a handle belongs to one document, so if the frame navigates (say,
// to another site) between the origin check and the fill, Playwright fails instead of typing into the
// new page. Each field is filled at most once per origin per tab.
async function fillStep(t) {
  for (const frame of t.page.frames()) {
    let cred;
    try {
      cred = await autofillLookup(frame.url());
    } catch {
      cred = null;
    }
    let origin;
    try {
      origin = new URL(frame.url()).origin;
    } catch {
      continue;
    }
    // After we sent a password to a local page, keep watching it even if its server stopped listening.
    const after = t.submitted?.[origin]?.passDoc && LOOPBACK_PAGE.test(frame.url()) && frame === t.page.mainFrame();
    if ((!cred || cred.state === 'none') && !after) continue;
    if (cred?.state === 'locked') {
      setFill(t, { state: 'locked', site: cred.site });
      continue;
    }
    const seen = await frame.evaluate(markLoginFields).catch(() => null);
    if (!seen) continue;
    t.submitted ||= {};
    const sent = (t.submitted[origin] ||= {});
    // A local MCP page (no redirect to a callback to tell us) that answers our password with a page
    // asking for nothing at all (no field of any kind, so not an MFA code page): signed in, so the
    // tab closes like a finished sign-in.
    if (after && seen.doc !== sent.passDoc && seen.inputs === 0) {
      t.done = true;
      signinChanged();
      setTimeout(() => closeSignin(t.id), 4000);
      return 'stop';
    }
    if (!cred || cred.state !== 'ok' || (!seen.user && !seen.pass)) continue;
    if (sent.passDoc && seen.pass && seen.passEmpty && seen.doc !== sent.passDoc) {
      // A new page asks for the password again after we sent it: leave it to the user.
      setFill(t, { state: 'failed', site: cred.site });
      return 'stop';
    }
    const fields = [];
    if (seen.user && seen.userEmpty && !sent.user) fields.push(['user', cred.username]);
    if (seen.pass && seen.passEmpty && !sent.pass) fields.push(['pass', cred.password]);
    if (!fields.length) continue;
    let h = null;
    try {
      for (const [kind, value] of fields) {
        h = await frame.$(`[data-cw-fill="${kind}"]`);
        if (!h || (await h.evaluate((el) => el.ownerDocument.location.origin)) !== origin) return 'again';
        sent[kind] = true; // before filling: never twice, even if this fails half way
        if (kind === 'pass') sent.passDoc = seen.doc;
        await h.fill(value, { timeout: 3000 });
      }
      setFill(t, { state: 'filled', site: cred.site });
      await h.press('Enter', { timeout: 3000 });
    } catch {
      // The page moved on under us (element gone): look again. Otherwise leave it to the user.
      // Never pass Playwright's message on.
      if (h && (await h.evaluate(() => 1).catch(() => null)) === null) return 'again';
      setFill(t, { state: 'error', site: cred.site });
      return 'stop';
    }
  }
  return 'again';
}

const LOOPBACK_PAGE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i;
const isCallback = (u) => LOOPBACK_PAGE.test(u) && /[?&](code|error)=/i.test(u) && /[?&]state=/i.test(u);

/** Open a sign-in page in a new tab of the sign-in browser. Returns its tab id. */
export async function openSignin(url) {
  if (!signinPromise) signinPromise = launchSignin().catch((e) => ((signinPromise = null), Promise.reject(e)));
  const context = await signinPromise;
  const page = await context.newPage();
  const id = `signin-${++signinSeq}`;
  const t = { id, context, page, console: [], listeners: new Set(), version: 0, signin: true, opened: Date.now(), done: false, start: normalizeUrl(url) };
  tabs.set(id, t);
  page.on('framenavigated', (f) => {
    autofill(t).catch(() => {});
    if (f !== page.mainFrame()) return;
    bump(t);
    signinChanged();
  });
  // Any main-frame navigation to a non-local address (even one answered by an instant redirect).
  page.on('request', (rq) => {
    if (rq.isNavigationRequest() && rq.frame() === page.mainFrame() && !LOOPBACK_PAGE.test(rq.url())) t.leftLocal = true;
  });
  page.on('load', () => {
    bump(t);
    const local = LOOPBACK_PAGE.test(page.url());
    // Which MCP server serves this local page (so its password can be saved for it).
    const at = page.url();
    Promise.resolve(local && localIdentify ? localIdentify(at) : null)
      .catch(() => null)
      .then((who) => {
        if (page.isClosed() || page.url() !== at) return;
        const label = who ? { command: who.name || who.command, name: who.name || null } : null;
        if (JSON.stringify(label) !== JSON.stringify(t.local || null)) {
          t.local = label;
          signinChanged();
        }
      });
    if (!local) t.leftLocal = true;
    // Back on a local page after the identity provider: that's the callback, and the waiting
    // process has its answer. (A CLI may also start on its own local page, so only after leaving.)
    else if (!t.done && (t.leftLocal || (isCallback(page.url()) && page.url() !== t.start))) {
      t.done = true;
      signinChanged();
      setTimeout(() => closeSignin(id), 4000);
    }
  });
  page.on('close', () => {
    tabs.delete(id);
    signinChanged();
  });
  signinChanged();
  setTimeout(() => closeSignin(id), 20 * 60_000).unref?.(); // a sign-in nobody finished
  page.goto(normalizeUrl(url), { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
  return id;
}

/** Resolves true if the sign-in tab finishes (or closes) within ms, false if it still waits for the user. */
export function signinSettled(id, ms) {
  return new Promise((resolve) => {
    const check = () => {
      const t = tabs.get(id);
      return !t || t.done;
    };
    if (check()) return resolve(true);
    const off = onSigninChange(() => check() && (off(), clearTimeout(timer), resolve(true)));
    const timer = setTimeout(() => (off(), resolve(check())), ms);
  });
}

export function signinList() {
  return [...tabs.entries()]
    .filter(([id]) => isSigninId(id))
    .map(([id, t]) => ({ id, url: t.page.url(), done: t.done, opened: t.opened, fill: t.fill || null, local: t.local || null }));
}

/** The current address of a sign-in tab (for saving its local MCP sign-in). */
export function signinUrl(id) {
  const t = isSigninId(id) ? tabs.get(id) : null;
  return t && !t.page.isClosed() ? t.page.url() : null;
}

export async function closeSignin(id) {
  const t = tabs.get(id);
  if (!t?.signin) return;
  await t.page.close().catch(() => {});
}

async function tab(sessionId, create = true) {
  let t = tabs.get(sessionId);
  if (t && !t.page.isClosed()) return t;
  if (t && t.pages?.some((p) => !p.isClosed())) {
    t.page = t.pages.find((p) => !p.isClosed());
    return t;
  }
  if (!create) return null;
  if (isSigninId(sessionId)) throw new Error('This sign-in page was closed');
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  t = { context, page, pages: [], console: [], listeners: new Set(), version: 0 };
  watchPage(t, page);
  // Popups (target=_blank links, OAuth windows) open as tabs of their own and take the view, like
  // a browser; Claude and the panel both follow the active tab.
  context.on('page', (p) => {
    if (t.pages.includes(p)) return;
    watchPage(t, p);
    t.page = p;
    bump(t);
  });
  tabs.set(sessionId, t);
  return t;
}

/** Tabs of one chat's browser: console, navigation and close listeners for each page. */
function watchPage(t, page) {
  t.pages.push(page);
  page.on('console', (m) => {
    t.console.push({ type: m.type(), text: m.text().slice(0, 2000), ts: Date.now() });
    if (t.console.length > 300) t.console.shift();
  });
  page.on('pageerror', (e) => {
    t.console.push({ type: 'pageerror', text: String(e.message || e).slice(0, 2000), ts: Date.now() });
    if (t.console.length > 300) t.console.shift();
  });
  page.on('framenavigated', (f) => f === page.mainFrame() && bump(t));
  page.on('load', () => bump(t));
  page.on('close', () => {
    t.pages = t.pages.filter((p) => p !== page);
    if (t.page === page && t.pages.length) t.page = t.pages[t.pages.length - 1];
    bump(t);
  });
}

async function tabList(t) {
  return Promise.all(t.pages.map(async (p, i) => ({ index: i, url: p.url(), title: await p.title().catch(() => ''), active: p === t.page })));
}

function normalizeUrl(u) {
  u = String(u || '').trim();
  if (!u) throw new Error('url is required');
  if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(u)) return 'http://' + u;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) return (/^[\w-]+(\.[\w-]+)+/.test(u) ? 'https://' : 'http://') + u;
  return u;
}

async function settle(page) {
  await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(300);
}

// Numbered list of visible interactive elements; the numbers are refs for click/type.
async function annotate(page) {
  return page.evaluate(() => {
    document.querySelectorAll('[data-cw-ref]').forEach((el) => el.removeAttribute('data-cw-ref'));
    const sel = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=menuitem], [contenteditable=""], [contenteditable=true], [onclick]';
    const out = [];
    let n = 0;
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      if (r.width < 2 || r.height < 2 || st.visibility === 'hidden' || st.display === 'none') continue;
      n++;
      el.setAttribute('data-cw-ref', String(n));
      const label = (el.getAttribute('aria-label') || el.innerText || (el.type === 'password' ? '' : el.value) || el.placeholder || el.title || el.name || el.getAttribute('href') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute('type');
      out.push(`[${n}] ${tag}${type ? `(${type})` : ''} ${label}${r.top > innerHeight || r.bottom < 0 ? ' (offscreen)' : ''}`);
      if (n >= 250) break;
    }
    return out;
  });
}

function target(page, a) {
  if (a.ref != null) return page.locator(`[data-cw-ref="${Number(a.ref)}"]`).first();
  if (a.selector) return page.locator(a.selector).first();
  if (a.text) return page.getByText(a.text, { exact: false }).first();
  return null;
}

async function snapshot(page) {
  const elements = await annotate(page).catch(() => []);
  const text = await page
    .evaluate(() => document.body?.innerText || '')
    .catch(() => '');
  return { url: page.url(), title: await page.title().catch(() => ''), text: text.replace(/\n{3,}/g, '\n\n').slice(0, 12_000), elements };
}

// ---- operations used by both the MCP tools and the UI ----
const SIGNIN_OPS = new Set(['navigate', 'back', 'forward', 'reload', 'click', 'type', 'press', 'scroll', 'resize']);

export async function run(sessionId, op, a = {}) {
  // Sign-in tabs may hold saved passwords: only the actions a person uses in the window.
  if (isSigninId(sessionId) && !SIGNIN_OPS.has(op)) throw new Error(`${op} is not available on sign-in pages`);
  const t = await tab(sessionId);
  const { page } = t;
  try {
    switch (op) {
      case 'tabs':
        return { tabs: await tabList(t) };
      case 'new_tab': {
        const p = await t.context.newPage(); // watchPage runs from the context's 'page' event
        t.page = p;
        if (a.url) {
          await p.goto(normalizeUrl(a.url), { waitUntil: 'domcontentloaded', timeout: 30_000 });
          await settle(p);
        }
        return a.quiet ? { ok: true } : { ...(await snapshot(p)), tabs: await tabList(t) };
      }
      case 'switch_tab': {
        const p = t.pages[Number(a.index)];
        if (!p) throw new Error(`No tab ${a.index}`);
        t.page = p;
        await p.bringToFront().catch(() => {});
        return a.quiet ? { ok: true } : { ...(await snapshot(p)), tabs: await tabList(t) };
      }
      case 'close_tab': {
        const p = t.pages[a.index == null ? t.pages.indexOf(page) : Number(a.index)];
        if (!p) throw new Error(`No tab ${a.index}`);
        if (t.pages.length === 1) {
          await p.goto('about:blank').catch(() => {});
          return { ok: true, tabs: await tabList(t) };
        }
        await p.close().catch(() => {});
        return { ok: true, tabs: await tabList(t) };
      }
      case 'inspect': {
        // The element under a point (the user picking one in the Browser panel), described for Claude.
        const info = await page.evaluate(
          ({ x, y }) => {
            const el = document.elementFromPoint(x, y);
            if (!el) return null;
            const sel = (e) => {
              if (e.id) return `#${CSS.escape(e.id)}`;
              const parts = [];
              for (let n = e; n && n.nodeType === 1 && parts.length < 5; n = n.parentElement) {
                if (n.id) {
                  parts.unshift(`#${CSS.escape(n.id)}`);
                  break;
                }
                let p = n.tagName.toLowerCase();
                const cls = [...n.classList].filter((c) => !/^(css|sc|jsx)-/.test(c)).slice(0, 2);
                if (cls.length) p += '.' + cls.map((c) => CSS.escape(c)).join('.');
                const sib = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
                if (sib.length > 1) p += `:nth-of-type(${sib.indexOf(n) + 1})`;
                parts.unshift(p);
              }
              return parts.join(' > ');
            };
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              selector: sel(el),
              tag: el.tagName.toLowerCase(),
              text: (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 200),
              html: el.outerHTML.replace(/ data-cw-ref="[^"]*"/g, '').replace(/\s+/g, ' ').slice(0, 600),
              box: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
              style: { color: cs.color, background: cs.backgroundColor, font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily.split(',')[0]}`, display: cs.display },
            };
          },
          { x: Number(a.x), y: Number(a.y) }
        );
        if (!info) throw new Error('Nothing there');
        return { element: info, url: page.url(), title: await page.title().catch(() => '') };
      }
      case 'navigate':
        await page.goto(normalizeUrl(a.url), { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await settle(page);
        return snapshot(page);
      case 'back':
        await page.goBack({ timeout: 10_000 }).catch(() => {});
        await settle(page);
        return snapshot(page);
      case 'forward':
        await page.goForward({ timeout: 10_000 }).catch(() => {});
        await settle(page);
        return snapshot(page);
      case 'reload':
        await page.reload({ timeout: 30_000 });
        await settle(page);
        return snapshot(page);
      case 'snapshot':
        return snapshot(page);
      case 'click': {
        if (a.x != null && a.y != null) await page.mouse.click(Number(a.x), Number(a.y));
        else {
          const loc = target(page, a);
          if (!loc) throw new Error('Give ref, selector, text, or x and y');
          await loc.click({ timeout: 10_000 });
        }
        if (a.quiet) return { ok: true }; // the UI's picture follows by itself
        await settle(page);
        return snapshot(page);
      }
      case 'type': {
        const loc = target(page, { ref: a.ref, selector: a.selector, text: a.findText });
        if (loc) await loc.fill(String(a.text ?? ''), { timeout: 10_000 });
        else await page.keyboard.type(String(a.text ?? ''));
        if (a.submit) await page.keyboard.press('Enter');
        if (a.quiet) return { ok: true };
        await settle(page);
        return snapshot(page);
      }
      case 'press':
        await page.keyboard.press(String(a.key || 'Enter'));
        if (a.quiet) return { ok: true };
        await settle(page);
        return snapshot(page);
      case 'scroll':
        await page.mouse.wheel(Number(a.dx) || 0, Number(a.dy) || 600);
        if (a.quiet) return { ok: true };
        await page.waitForTimeout(200);
        return snapshot(page);
      case 'evaluate': {
        const v = await page.evaluate(`(async () => { ${/\breturn\b/.test(a.script || '') ? a.script : `return (${a.script})`} })()`);
        return { result: v === undefined ? null : v };
      }
      case 'console': {
        const list = t.console.slice(-(Number(a.limit) || 50));
        if (a.clear) t.console.length = 0;
        return { messages: list };
      }
      case 'resize':
        await page.setViewportSize({ width: Math.max(320, Math.min(2560, Number(a.width) || 1280)), height: Math.max(320, Math.min(2000, Number(a.height) || 800)) });
        return { ok: true };
      case 'wait':
        if (a.text) await page.getByText(a.text).first().waitFor({ timeout: Math.min(Number(a.timeout) || 10, 60) * 1000 });
        else await page.waitForTimeout(Math.min(Number(a.seconds) || 1, 30) * 1000);
        return snapshot(page);
      default:
        throw new Error(`Unknown browser action ${op}`);
    }
  } catch (e) {
    throw new Error(cleanError(e));
  } finally {
    bump(t);
  }
}

// Playwright errors carry a colored "Call log" and the API name ("page.goto: net::ERR_NAME_NOT_RESOLVED at http://a/ Call log: …").
// Keep the first line, without color codes or the "page.goto:" prefix.
export function cleanError(e) {
  const msg = String(e?.message || e)
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split(/\n|\s+Call log:/)[0]
    .replace(/^(page|locator|frame|keyboard|mouse|elementHandle)\.\w+:\s*/, '')
    .trim();
  const net = msg.match(/^net::(ERR_[A-Z_]+) at (\S+)/);
  if (net) return `Couldn't open ${net[2]} (${net[1]})`;
  return msg || 'Browser action failed';
}

export async function screenshot(sessionId, { type = 'png', quality, fullPage = false } = {}) {
  const t = await tab(sessionId);
  // caret: 'initial' keeps the text cursor in the picture, so a focused field shows it.
  return t.page.screenshot({ type, quality: type === 'jpeg' ? quality || 70 : undefined, fullPage, caret: 'initial', animations: 'allow', timeout: 15_000 });
}

export async function state(sessionId) {
  const t = await tab(sessionId, false);
  if (!t) return { open: false, available: browserAvailable() };
  const vp = t.page.viewportSize();
  return { open: true, available: true, url: t.page.url(), title: await t.page.title().catch(() => ''), version: t.version, width: vp?.width, height: vp?.height, tabs: t.pages ? await tabList(t) : undefined };
}

export function onChange(sessionId, fn) {
  const t = tabs.get(sessionId);
  if (!t) return () => {};
  t.listeners.add(fn);
  return () => t.listeners.delete(fn);
}

export async function closeTab(sessionId) {
  if (isSigninId(sessionId)) return closeSignin(sessionId);
  const t = tabs.get(sessionId);
  tabs.delete(sessionId);
  await t?.context.close().catch(() => {});
}

export async function shutdown() {
  const ctx = await signinPromise?.catch(() => null);
  await ctx?.close().catch(() => {});
}
