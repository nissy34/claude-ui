#!/usr/bin/env node
// What a project thread made, and reading it while talking to the thread: (1) the thread feed lists
// the pages it published and the files it left in its library folder, (2) a chip above the thread's
// composer opens the newest and a menu the rest, (3) the reader opens beside the thread (the thread
// and its composer stay on the right, the project chat steps aside) and steps through the thread's
// artifacts ("2 of 3"), (4) opened from the project chat it sits beside the chat, (5) on a phone it
// covers the screen and closes back to the thread.
// Run: node scripts/test-thread-artifacts.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-threadarts-"));
const port = 23000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "app");
fs.mkdirSync(repo, { recursive: true });

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: "pw",
  CW_DATA_DIR: path.join(tmp, "data"),
  CW_PROJECTS_ROOT: path.join(tmp, "projects"),
  CW_CLAUDE_BIN: path.join(here, "fake-claude.mjs"),
  CW_GH_BIN: path.join(here, "fake-gh.mjs"),
  FAKE_GH_MODE: "none",
  CW_AUTO_TITLES: "0",
  CW_PROJECT_BATCH_QUIET_MS: "300",
  CW_PROJECT_BATCH_MAX_MS: "1500",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
};
if (exe) env.CW_BROWSER_PATH = exe;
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
    const v = await fn().catch((e) => (process.env.DBG && console.log("err", e.message), null));
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const call = (tool, input) => `@@call ${tool} ${JSON.stringify(input)}`;
const md = (title, words) => call("ui__publish_artifact", { content: `# ${title}\n\n${words}\n`, format: "markdown", title });
// A chat's transcript, read over its WebSocket (connects for a moment, like the UI).
function transcript(id) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${id}`, { headers: { cookie } });
    ws.once("message", (d) => (ws.close(), resolve(JSON.parse(d))));
    ws.once("error", reject);
  });
}
const publishNote = async (id, n = 1) => {
  const tr = await transcript(id); if (process.env.DBG) console.log(tr.t, JSON.stringify((tr.events || []).slice(-4)).slice(0, 1500));
  const evs = tr.events.filter((e) => e.k === "tool_result" && /"published":\s*true/.test(e.text || ""));
  return evs.length >= n ? JSON.parse(evs[n - 1].text).note : null;
};
const meta = async (id) => (await api("/api/sessions")).sessions.find((s) => s.id === id);


const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
const box = (loc) => loc.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, w: r.width, right: r.right, visible: r.width > 0 && r.height > 0 }; });
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const newPage = async (label) => {
    const phone = label.startsWith("phone");
    const ctx = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1600, height: 900 }, deviceScaleFactor: shots ? 2 : 1, colorScheme: label.includes("dark") ? "dark" : "light", isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    return [ctx, await ctx.newPage()];
  };

  console.log("A thread that publishes two pages and leaves a file");
  const brief = [md("Design notes", "The reader opens **beside** the thread."), md("Test plan", "Covers **7** flows."), call("project__post_message", { text: "Published the notes and the plan." }), "@@sleep 300"].join("\n");
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Docs", folders: [repo], prompt: `go\n${call("project__start_thread", { title: "Write the design", brief, new: true })}\n${call("project__post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  await until(() => publishNote(t.id, 2), 30_000, "two publishes");
  // A deliverable in the thread's library folder (library/<thread title>), written after the pages.
  const libDir = path.join(tmp, "data", "cprojects", project.id, "library", "write-the-design");
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, "summary.md"), "# Summary\n\nThree **findings**.\n");
  fs.mkdirSync(path.join(tmp, "data", "cprojects", project.id, "library", "uploads"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "data", "cprojects", project.id, "library", "uploads", "pasted.md"), "not the thread's\n");
  const r = await api(`/api/cprojects/${project.id}/threads/${t.id}/feed`);
  check(r.feed.filter((e) => e.type === "artifact.published").length === 2, "feed: two published pages");
  check(r.files?.length === 1 && r.files[0].path === "write-the-design/summary.md" && r.files[0].url?.startsWith(`/lib/${project.id}/`), "feed: the thread's library file, with a URL, and not other folders' files", r.files);
  // Mark the pages seen so opening the thread doesn't pop them open (this test is about the chip).
  await api(`/api/sessions/${t.id}/artifacts/seen`, { method: "POST", body: { paths: (await meta(t.id)).published.map((x) => x.path) } });

  for (const label of ["desktop", "desktop-dark"]) {
    const [ctx, page] = await newPage(label);
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const chip = page.locator(".pjp-arts .pjp-art-chip");
    await chip.waitFor({ timeout: 15_000 });
    check((await chip.innerText()).includes("summary.md"), `${label}: the chip above the composer names the newest artifact`, await chip.innerText());
    check((await page.locator(".pjp-art-more").innerText()).includes("3 artifacts"), `${label}: and says there are 3`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-thread-chip.png`) });
    await page.locator(".pjp-art-more").click();
    const items = page.locator(".pjp-art-menu [role=menuitem]");
    check((await items.count()) === 3, `${label}: the menu lists all three, newest first`, await items.count());
    check((await items.first().innerText()).includes("summary.md") && (await items.last().innerText()).includes("Design notes"), `${label}: newest first`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-thread-menu.png`) });
    await items.filter({ hasText: "Test plan" }).click();
    const docs = page.locator(".side-panel.pj-docs");
    await docs.locator(".art-doc .md h1", { hasText: "Test plan" }).waitFor({ timeout: 10_000 });
    check(true, `${label}: picking one opens it in the reader`);
    // Layout: one big popup over the whole app, the file on the left and the thread inside it on the right.
    await page.waitForTimeout(250); // the popup's open animation
    const pop = await box(page.locator(".pj-pop-card")), d = await box(docs), th = await box(page.locator(".pj-right"));
    check((await page.locator(".pj-pop-card > .pj-docs").count()) === 1 && (await page.locator(".pj-pop-card > .pj-right").count()) === 1, `${label}: the reader and the thread are both inside the popup`);
    check(pop.w > 1400 * 0.9 && pop.x < 60, `${label}: the popup covers most of the window, sidebar included`, pop);
    check(d.right <= th.x + 1 && d.w > th.w, `${label}: the file on the left (larger), the thread on the right`, { d, th });
    check(await page.locator(".pj-right .pjp-composer textarea").isVisible(), `${label}: the thread's composer stays visible`);
    await page.locator(".pj-right .pjp-composer textarea").fill("still usable");
    check((await page.locator(".pj-right .pjp-composer textarea").inputValue()) === "still usable" && (await docs.count()) === 1, `${label}: the thread can be typed in with the popup open`);
    await page.keyboard.press("Escape");
    check((await docs.count()) === 1, `${label}: Esc while typing doesn't close the popup`);
    await page.locator(".pj-right .pjp-composer textarea").fill("");
    check((await docs.locator(".pj-docs-nav").innerText()).includes("2 of 3"), `${label}: the reader says "2 of 3"`, await docs.locator(".pj-docs-nav").innerText().catch(() => ""));
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-reader-beside-thread.png`) });
    await docs.locator('button[aria-label="Next artifact"]').click();
    await docs.locator(".art-doc .md h1", { hasText: "Summary" }).waitFor({ timeout: 10_000 });
    check((await docs.locator(".pj-docs-nav").innerText()).includes("3 of 3") && (await docs.locator(".panel-tab").count()) === 0, `${label}: next steps to the file in place (no extra tab)`);
    await docs.locator('button[aria-label="Next artifact"]').click();
    await docs.locator(".art-doc .md h1", { hasText: "Design notes" }).waitFor({ timeout: 10_000 });
    check(true, `${label}: and wraps around to the first`);
    check((await page.locator(".pjp-art-chip.on").count()) === 0, `${label}: the chip isn't marked open when another artifact shows`);
    if (label === "desktop") {
      // Talking to the thread while reading.
      await page.locator(".pj-right .pjp-composer textarea").fill("looks good, add a diagram");
      await page.locator(".pj-right .pjp-composer textarea").press("Enter");
      await until(async () => (await api(`/api/cprojects/${project.id}/threads/${t.id}/feed`)).feed.some((e) => e.type === "user.message" && /add a diagram/.test(e.body.text)), 10_000, "message reached the thread");
      check(await docs.isVisible(), "desktop: a message sent to the thread while reading leaves the reader open");
      // A picture in a message opens in the reader too (with the message's other pictures), not a lightbox.
      const lib = path.join(tmp, "data", "cprojects", project.id, "library", "uploads");
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
      fs.writeFileSync(path.join(lib, "shot-a.png"), png);
      fs.writeFileSync(path.join(lib, "shot-b.png"), png);
      await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: `see these\n\nAttached images:\n- ${path.join(lib, "shot-a.png")}\n- ${path.join(lib, "shot-b.png")}` } });
      const shot = page.locator(".pjp-thread .sent-image").nth(1);
      await shot.waitFor({ timeout: 15_000 });
      // Reader closed: the picture just enlarges.
      await docs.locator('button[title="Close panel"]').click();
      await shot.click();
      const lb = page.locator(".lightbox");
      await lb.waitFor({ timeout: 5_000 });
      check((await page.locator(".side-panel.pj-docs").count()) === 0, "desktop: with the reader closed, a picture enlarges in a lightbox");
      if (shots) await page.screenshot({ path: path.join(shots, "desktop-image-lightbox.png") });
      await lb.click({ position: { x: 5, y: 300 } });
      await lb.waitFor({ state: "detached", timeout: 5_000 });
      // Reader open: the picture opens in it, beside the thread.
      await page.locator(".pjp-arts .pjp-art-chip").click();
      await docs.waitFor({ timeout: 5_000 });
      await shot.click();
      await docs.locator(".art-image img").waitFor({ timeout: 10_000 });
      check((await docs.locator(".pj-docs-name, .panel-tab.on").first().innerText()).includes("shot-b.png") && (await docs.locator(".pj-docs-nav").innerText()).includes("2 of 2"), "desktop: a picture in a thread message opens in the reader, with its message's pictures");
      check((await page.locator(".lightbox, .img-lightbox").count()) === 0 && (await page.locator(".pj-right .pjp-composer textarea").isVisible()), "desktop: no lightbox covers the thread");
      check(await docs.locator(".art-image img").evaluate((im) => im.complete && im.naturalWidth > 0), "desktop: the picture loads");
      if (shots) await page.screenshot({ path: path.join(shots, "desktop-image-in-reader.png") });
      // The thread's card in the feed opens with the same list.
      await page.locator(".pjp-thread .pj-published", { hasText: "Test plan" }).click();
      await docs.locator(".art-doc .md h1", { hasText: "Test plan" }).waitFor({ timeout: 10_000 });
      check((await docs.locator(".pj-docs-nav").innerText()).includes("2 of 3"), "desktop: the feed's card opens it with the thread's list too");
      await docs.locator('button[title="Close panel"]').click();
      await page.waitForTimeout(150);
      check((await page.locator(".side-panel.pj-docs").count()) === 0, "desktop: ✕ closes the popup");
      // From the project chat: the same popup over the chat, the thread stays on the right.
      await page.locator(".pj-left .pj-published", { hasText: "Design notes" }).click();
      await docs.locator(".art-doc .md h1", { hasText: "Design notes" }).waitFor({ timeout: 10_000 });
      check((await page.locator(".pj-pop-card > .pj-docs").count()) === 1 && (await page.locator(".pj-pop-card > .pj-right").count()) === 1, "desktop: opened from the project chat, the same popup with the panel inside it");
      if (shots) await page.screenshot({ path: path.join(shots, `desktop-reader-beside-chat.png`) });
      await page.locator(".pj-pop-scrim").click({ position: { x: 6, y: 6 } });
      await page.waitForTimeout(150);
      check((await docs.count()) === 0, "desktop: clicking outside the popup closes it");
      await page.locator(".pj-left .pj-published", { hasText: "Design notes" }).click();
      await docs.locator(".art-doc .md h1", { hasText: "Design notes" }).waitFor({ timeout: 10_000 });
      await docs.locator(".art-bar").click();
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      check((await docs.count()) === 0, "desktop: Esc closes it");
    }
    await ctx.close();
  }

  {
    const [ctx, page] = await newPage("phone");
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const chip = page.locator(".pjp-arts .pjp-art-chip");
    await chip.waitFor({ timeout: 15_000 });
    check(await chip.isVisible(), "phone: the chip shows above the composer");
    if (shots) await page.screenshot({ path: path.join(shots, "phone-thread-chip.png") });
    await chip.click();
    const docs = page.locator(".side-panel.pj-docs");
    await docs.locator(".art-doc .md h1", { hasText: "Summary" }).waitFor({ timeout: 10_000 });
    check(await docs.evaluate((el) => el.getBoundingClientRect().width >= 389), "phone: the reader covers the screen");
    check((await docs.locator(".pj-docs-nav").innerText()).includes("3 of 3"), "phone: with the thread's list");
    if (shots) await page.screenshot({ path: path.join(shots, "phone-reader.png") });
    await docs.locator('button[aria-label="Previous artifact"]').click();
    await docs.locator(".art-doc .md h1", { hasText: "Test plan" }).waitFor({ timeout: 10_000 });
    check(true, "phone: previous steps back");
    await docs.locator('button[title="Close panel"]').click();
    await page.locator(".pj-right .pjp-composer textarea").waitFor({ timeout: 5_000 });
    check(await page.locator(".pj-right .pjp-composer textarea").isVisible(), "phone: closing returns to the thread");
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
