#!/usr/bin/env node
// Select-to-reply in a project thread and in the project chat: select part of Claude's message and a
// popover (mouse) or a Reply pill (touch) quotes it; the message reaches Claude with the passage as a
// Markdown blockquote and the sent bubble shows it set apart. Uses the fake CLI.
// Run: npm run build && node scripts/test-thread-quote.mjs   (SHOTS=<dir> saves screenshots)
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
if (!fs.existsSync(path.join(here, "..", "dist", "index.html"))) {
  console.error("dist/ is missing: run `npm run build` first");
  process.exit(1);
}
const { chromium } = await import("playwright-core");
const exe = process.env.CHROMIUM_PATH || (fs.existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);

let failures = 0;
const check = (cond, msg, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}`, !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 400) : "");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-tquote-"));
const port = 22000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "app");
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
git("init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "README.md"), "# app\n");
git("add", ".");
git("commit", "-qm", "init");
const log = path.join(tmp, "fake.log");

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: "pw",
  CW_DATA_DIR: path.join(tmp, "data"),
  CW_PROJECTS_ROOT: path.join(tmp, "projects"),
  CW_CLAUDE_BIN: path.join(here, "fake-claude.mjs"),
  CW_GH_BIN: path.join(here, "fake-gh.mjs"),
  FAKE_GH_MODE: "none",
  FAKE_CLAUDE_LOG: log,
  CW_AUTO_TITLES: "0",
  CW_PROJECT_BATCH_QUIET_MS: "300",
  CW_PROJECT_BATCH_MAX_MS: "1500",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
};
for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CW_BROWSER"]) delete env[k];

let cookie = "";
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || "GET", headers: { "content-type": "application/json", cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${p}: ${j.error || res.status}`);
  return j;
}
async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const call = (tool, input) => `@@call project__${tool} ${JSON.stringify(input)}`;
const prompts = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.prompt !== undefined) : []);


// Select a passage inside the first element matching `sel` that holds it, as the user would.
async function selectIn(page, sel, words, touch) {
  const el = page.locator(sel).filter({ hasText: words }).first();
  await el.scrollIntoViewIfNeeded();
  const b = await el.boundingBox();
  // A press first, so the popover knows mouse from finger (a tap on a phone, a click on desktop).
  if (touch) await page.touchscreen.tap(b.x + 4, b.y + 4);
  else await page.mouse.click(b.x + 4, b.y + 4);
  await el.evaluate((node, words) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = walker.nextNode())) {
      const i = t.data.indexOf(words);
      if (i >= 0) {
        const r = document.createRange();
        r.setStart(t, i);
        r.setEnd(t, i + words.length);
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
        return;
      }
    }
    throw new Error("words not found: " + words);
  }, words);
}

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
const PASSAGE = "The PR also adds time limits so a stuck check can't hang";
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const brief = call("post_message", { kind: "result", text: `Settings > Server will then show the update.\n\n${PASSAGE}, and stops git from waiting on a password prompt. The tests pass.` });
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Quotes", folders: [repo], prompt: `fix the updater\n${call("start_thread", { title: "Fix the updater", brief, new: true })}\n${call("post_message", { text: `Started a thread. ${PASSAGE} once it lands.` })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  await until(async () => !(await api(`/api/cprojects/${project.id}`)).project.threads[0].busy && prompts().length >= 2, 30_000, "thread's first turn");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const quoted = (p) => p.prompt.includes(`> ${PASSAGE}`);

  for (const [label, vp, scheme] of [
    ["desktop", { width: 1400, height: 860 }, "light"],
    ["desktop-dark", { width: 1400, height: 860 }, "dark"],
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    console.log(`thread, ${label}`);
    const phone = label === "phone";
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    await page.locator(".pjp-thread .pjp-msg .md").first().waitFor({ timeout: 15_000 });
    const before = prompts().length;
    await selectIn(page, ".pjp-thread .pjp-msg .md", PASSAGE, phone);

    if (!phone) {
      // Mouse: the popover by the selection, with a reply box that sends straight away.
      const pop = page.locator(".qr-pop");
      await pop.waitFor({ timeout: 5_000 });
      check((await pop.locator(".qr-quote").innerText()).includes(PASSAGE), "the popover shows the selected passage");
      await page.keyboard.type("why a time limit?");
      if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-popover.png`) });
      await page.keyboard.press("Enter");
      await pop.waitFor({ state: "detached", timeout: 5_000 });
      const p = await until(() => prompts().slice(before).find((x) => x.sessionId && x.prompt.includes("why a time limit?")), 20_000, "thread gets the reply");
      check(quoted(p), "the thread's Claude gets the passage as a blockquote", p.prompt.slice(0, 400));
    } else {
      // Touch: a Reply pill under the selection moves the passage above the message box.
      const pill = page.locator(".qr-pill button");
      await pill.waitFor({ timeout: 5_000 });
      if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-pill.png`) });
      await pill.tap();
      const chip = page.locator(".pjp-composer .quote-chip");
      await chip.waitFor({ timeout: 5_000 });
      check((await chip.innerText()).includes(PASSAGE), "the quote chip sits above the thread's message box");
      check(await page.locator(".pjp-composer textarea").evaluate((el) => el === document.activeElement), "the message box has focus (keyboard opens)");
      await page.locator(".pjp-composer textarea").fill("why a time limit?");
      if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-chip.png`) });
      await page.locator(".pjp-composer .pjp-send").tap();
      await chip.waitFor({ state: "detached", timeout: 5_000 });
      const p = await until(() => prompts().slice(before).find((x) => x.sessionId && x.prompt.includes("why a time limit?")), 20_000, "thread gets the reply");
      check(quoted(p), "the thread's Claude gets the passage as a blockquote", p.prompt.slice(0, 400));
    }
    const bq = page.locator(".pjp-thread .pjp-msg.user .bubble-quote").last();
    await bq.waitFor({ timeout: 10_000 });
    check((await bq.innerText()).includes(PASSAGE), "the sent bubble shows the quote set apart, not raw '>' lines");
    await sleep(500);
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-sent.png`) });
    await ctx.close();
  }

  console.log("thread, desktop: quote into the message box instead");
  {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    await page.locator(".pjp-thread .pjp-msg .md").first().waitFor({ timeout: 15_000 });
    await selectIn(page, ".pjp-thread .pjp-msg .md", PASSAGE, false);
    await page.locator(".qr-pop .qr-btn").first().click();
    const chip = page.locator(".pjp-composer .quote-chip");
    await chip.waitFor({ timeout: 5_000 });
    check(true, "the quote button puts the passage above the thread's message box");
    await chip.locator("button").click();
    await chip.waitFor({ state: "detached", timeout: 5_000 });
    check(true, "✕ removes the quote");
    await ctx.close();
  }

  for (const [label, vp, phone] of [
    ["desktop", { width: 1400, height: 860 }, false],
    ["phone", { width: 390, height: 844 }, true],
  ]) {
    console.log(`project chat, ${label}`);
    const ctx = await browser.newContext({ viewport: vp, isMobile: phone, hasTouch: phone, deviceScaleFactor: shots ? 2 : 1 });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}`);
    const sel = ".pj-chat .msg.assistant .md";
    await page.locator(sel).first().waitFor({ timeout: 15_000 });
    const before = prompts().length;
    await selectIn(page, sel, PASSAGE, phone);
    if (phone) await page.locator(".qr-pill button").tap();
    else await page.locator(".qr-pop .qr-btn").first().click();
    const chip = page.locator(".pj-composer2 .quote-chip");
    await chip.waitFor({ timeout: 5_000 });
    check(true, "the quote chip sits above the project chat box");
    await page.locator(".pj-composer-box textarea").fill("when does it land?");
    if (shots) await page.screenshot({ path: path.join(shots, `chat-${label}-chip.png`) });
    await page.locator(".pj-composer-box .pjp-send").click();
    const p = await until(() => prompts().slice(before).find((x) => x.prompt.includes("when does it land?")), 20_000, "coordinator gets the message");
    check(quoted(p), "the coordinator gets the passage as a blockquote", p.prompt.slice(0, 400));
    const bq = page.locator(".pj-chat .msg.user .bubble-quote").last();
    await bq.waitFor({ timeout: 10_000 });
    check((await bq.innerText()).includes(PASSAGE), "the sent bubble shows the quote");
    await ctx.close();
  }
} catch (e) {
  failures++;
  console.log("  FAIL", e.message);
} finally {
  await browser?.close();
  server.kill();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
