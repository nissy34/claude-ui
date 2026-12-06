#!/usr/bin/env node
// publish_artifact when nobody is looking: the panel can only be opened by a browser showing the
// chat, so (1) the tool's reply says what really happens instead of "it is open", (2) a chat or a
// project thread opened later opens what was published meanwhile (once), and (3) a project thread's
// artifact shows as a card in its feed and in the project chat, opening in the project side panel.
// Run: node scripts/test-published-open.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pubopen-"));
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
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const newPage = async (label) => {
    const phone = label.startsWith("phone");
    const ctx = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1400, height: 860 }, deviceScaleFactor: shots ? 2 : 1, colorScheme: label.includes("dark") ? "dark" : "light", isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    return [ctx, await ctx.newPage()];
  };

  // ---------------------------------------------------------------- a normal chat
  console.log("Normal chat, published while closed");
  const { session: chat } = await api("/api/sessions", { method: "POST", body: { cwd: repo, kind: "chat", prompt: md("Nightly report", "All **9** jobs green.") } });
  const note = await until(() => publishNote(chat.id), 20_000, "publish result");
  check(!/it is open/i.test(note) && /doesn't have this chat open/.test(note), "the reply says the chat isn't open, not that it is", note);
  check((await meta(chat.id)).published?.[0]?.seen === false, "the artifact is recorded as not yet shown");

  {
    const [ctx, page] = await newPage("desktop");
    await page.goto(`${base}/#s=${chat.id}`);
    const panel = page.locator(".side-panel");
    await panel.locator(".art-doc .md h1").waitFor({ timeout: 15_000 });
    check((await panel.innerText()).includes("jobs green"), "desktop: opening the chat opens the artifact in its side panel");
    if (shots) await page.screenshot({ path: path.join(shots, "chat-desktop-opened.png") });
    await until(async () => (await meta(chat.id)).published[0].seen === true, 5_000, "seen");
    check(true, "the artifact is then recorded as shown");
    await page.reload();
    await page.locator(".composer, textarea").first().waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1200);
    check((await page.locator(".side-panel .art-doc").count()) === 0, "desktop: it doesn't open again on the next visit");
    await ctx.close();
  }
  {
    // Another publish while closed, then opened on a phone.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${chat.id}`, { headers: { cookie } });
    await new Promise((r) => ws.once("message", r));
    ws.send(JSON.stringify({ t: "send", text: md("Morning report", "Two **flaky** tests.") }));
    await sleep(200);
    ws.close();
    const n2 = await until(() => publishNote(chat.id, 2), 20_000, "second publish result");
    check(/doesn.t have this chat open|is open in a browser, so it should open/.test(n2), "second publish: an honest note", n2);
    await until(async () => (await meta(chat.id)).published.find((x) => x.title === "Morning report"), 5_000, "second artifact");
    const [ctx, page] = await newPage("phone");
    const unseen = (await meta(chat.id)).published.find((x) => x.title === "Morning report").seen === false;
    await page.goto(`${base}/#s=${chat.id}`);
    if (unseen) {
      const panel = page.locator(".side-panel");
      await panel.locator(".art-doc .md h1").waitFor({ timeout: 15_000 });
      check((await panel.innerText()).includes("flaky"), "phone: opening the chat opens the new artifact");
      check(await panel.evaluate((el) => el.getBoundingClientRect().width >= 389), "phone: full screen");
      if (shots) await page.screenshot({ path: path.join(shots, "chat-phone-opened.png") });
    } else check(false, "second artifact was recorded as unseen");
    await ctx.close();
  }

  // ---------------------------------------------------------------- a project thread
  console.log("Project thread, published while you're on the project chat");
  const brief = [md("Phase 1 test plan", "The harness covers **14** TC flows."), call("project__post_message", { text: "Published the plan." }), "@@sleep 300"].join("\n");
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "ATP", folders: [repo], prompt: `brainstorm\n${call("project__start_thread", { title: "Brainstorm ATP", brief, new: true })}\n${call("project__post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  const tnote = await until(() => publishNote(t.id), 30_000, "thread publish result");
  check(!/it is open/i.test(tnote) && /card for it appears in this thread on the project page/.test(tnote), "thread: the reply points at the card on the project page", tnote);
  const feed = (await api(`/api/cprojects/${project.id}/threads/${t.id}/feed`)).feed;
  const ev = feed.find((e) => e.type === "artifact.published");
  check(ev?.body.unseen === true && ev.body.url?.startsWith(`/raw/${t.id}/`), "thread feed has an artifact.published event, marked unseen, with a URL", ev);
  const pj = (await api(`/api/cprojects/${project.id}`)).project;
  check(pj.feed.some((e) => e.type === "artifact.published" && e.thread === t.id), "project chat feed lists it too");

  for (const label of ["desktop-dark", "phone"]) {
    const phone = label === "phone";
    const [ctx, page] = await newPage(label);
    // The project chat: a card for it, which opens in the project's side panel.
    await page.goto(`${base}/#p=${project.id}`);
    const card = page.locator(".pj-left .pj-published", { hasText: "Phase 1 test plan" });
    await card.waitFor({ timeout: 15_000 });
    check(true, `${label}: the project chat shows a card for the published plan`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-project-chat-card.png`) });
    await card.click();
    const docs = page.locator(".side-panel.pj-docs");
    await docs.locator(".art-doc .md h1").waitFor({ timeout: 10_000 });
    check((await docs.innerText()).includes("14 TC flows"), `${label}: clicking the card opens it in the project side panel`);
    if (phone) check(await docs.evaluate((el) => el.getBoundingClientRect().width >= 389), `${label}: full screen`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-project-chat-opened.png`) });
    await docs.locator('button[title="Close panel"]').click();
    await ctx.close();
  }

  {
    // Opening the thread on the project page opens what it published while you weren't looking.
    // (Still unseen: clicking the card in the project chat doesn't count for the thread.)
    const [ctx, page] = await newPage("desktop");
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const docs = page.locator(".side-panel.pj-docs");
    await docs.locator(".art-doc .md h1").waitFor({ timeout: 15_000 });
    check((await docs.innerText()).includes("14 TC flows"), "desktop: opening the thread opens the unseen plan in the side panel");
    check((await page.locator(".pjp-thread .pj-published.on", { hasText: "Phase 1 test plan" }).count()) === 1, "desktop: the thread feed's card shows it open");
    if (shots) await page.screenshot({ path: path.join(shots, "thread-desktop-auto-open.png") });
    await until(async () => (await meta(t.id)).published[0].seen === true, 5_000, "thread artifact seen");
    check(true, "the thread's artifact is then recorded as shown");
    await page.reload();
    await page.locator(".pjp-thread .pj-published").waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1000);
    check((await page.locator(".side-panel.pj-docs").count()) === 0, "desktop: it doesn't open again on the next visit");

    // Live: with the thread open on the project page, a new publish opens straight away.
    await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: `one more\n${md("Phase 2 test plan", "Covers **3** more flows.")}\n${call("project__post_message", { text: "Published phase 2." })}` } });
    await docs.locator(".art-doc .md h1", { hasText: "Phase 2" }).waitFor({ timeout: 20_000 });
    check(true, "desktop: a publish while the thread is open on the project page opens it there");
    const n3 = await publishNote(t.id, 2);
    check(/card for it appears/.test(n3 || ""), "second thread publish: honest note", n3);
    if (shots) await page.screenshot({ path: path.join(shots, "thread-desktop-live.png") });

    // With the thread's own panel open (Changes), a publish doesn't replace it; it opens once closed.
    await page.locator(".pjp-head button[title^='Changes']").click();
    await page.locator(".side-panel:not(.pj-docs)").waitFor({ timeout: 5_000 });
    await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: `quiet\n${md("Side notes", "Kept for later.")}\n${call("project__post_message", { text: "Published side notes." })}` } });
    await page.locator(".pjp-thread .pj-published", { hasText: "Side notes" }).waitFor({ timeout: 20_000 });
    await page.waitForTimeout(800);
    check((await page.locator(".side-panel.pj-docs").count()) === 0 && (await page.locator(".side-panel").count()) === 1, "desktop: a publish doesn't close the thread's Changes panel");
    check((await meta(t.id)).published.find((x) => x.title === "Side notes")?.seen === false, "it stays unseen meanwhile");
    await page.locator(".pjp-head button[title^='Changes']").click();
    await docs.locator(".art-doc .md h1", { hasText: "Side notes" }).waitFor({ timeout: 10_000 });
    check(true, "desktop: closing the Changes panel opens it");

    // Publishing the same file again: one card, not two.
    await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: `again\n${md("Phase 2 test plan", "Covers **4** more flows.")}\n${call("project__post_message", { text: "Updated phase 2." })}` } });
    await until(async () => (await publishNote(t.id, 4)), 20_000, "republish");
    const f2 = (await api(`/api/cprojects/${project.id}/threads/${t.id}/feed`)).feed.filter((e) => e.type === "artifact.published" && e.body.title === "Phase 2 test plan");
    check(f2.length === 1, "republishing a file keeps one card", f2.length);
    await ctx.close();
  }
  {
    // Phone: the thread opened from the Threads list opens the unseen artifact full screen.
    await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: `and another\n${md("Phase 4 test plan", "Soak **tests**.")}\n${md("Phase 3 test plan", "Load **tests**.")}\n${call("project__post_message", { text: "Published phases 3 and 4." })}` } });
    await until(async () => (await meta(t.id)).published.find((x) => x.title === "Phase 3 test plan" && x.seen === false), 20_000, "phase 3 unseen");
    const [ctx, page] = await newPage("phone");
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const docs = page.locator(".side-panel.pj-docs");
    await docs.locator(".art-doc .md h1", { hasText: "Phase 3" }).waitFor({ timeout: 15_000 });
    check(await docs.evaluate((el) => el.getBoundingClientRect().width >= 389), "phone: opening the thread opens the unseen artifact full screen");
    check((await docs.locator(".panel-tab", { hasText: "Phase 4 test plan" }).count()) === 1, "phone: every unseen artifact opens (a tab each), not only the last");
    await until(async () => (await meta(t.id)).published.every((x) => x.seen !== false), 5_000, "all shown");
    check(true, "both are then recorded as shown");
    if (shots) await page.screenshot({ path: path.join(shots, "thread-phone-auto-open.png") });
    await docs.locator('button[title="Close panel"]').click();
    await page.locator(".pjp-thread .pj-published").first().waitFor({ timeout: 5_000 });
    check((await page.locator(".pjp-thread .pj-published").count()) === 5, "phone: the thread feed shows a card per published page", await page.locator(".pjp-thread .pj-published").count());
    if (shots) await page.screenshot({ path: path.join(shots, "thread-phone-cards.png") });
    await ctx.close();
  }

  console.log("Coordinator");
  {
    const pj2 = (await api(`/api/cprojects/${project.id}`)).project;
    await api(`/api/cprojects/${project.id}/messages`, { method: "POST", body: { text: `summary please\n${md("Project summary", "Two threads, **5** pages.")}\n${call("project__post_message", { text: "Here is the summary." })}` } });
    const cn = await until(() => publishNote(pj2.coordinatorId), 30_000, "coordinator publish");
    check(/card for it appears in the project chat; the user opens it from there/.test(cn), "coordinator: the note says a card is in the project chat, not that it opens", cn);
    check((await meta(pj2.coordinatorId)).published?.[0]?.seen === true, "coordinator: nothing is left pending to pop open later");
    const ce = (await api(`/api/cprojects/${project.id}`)).project.feed.find((e) => e.type === "artifact.published" && e.body.title === "Project summary");
    check(ce && !ce.thread && ce.body.url?.startsWith(`/raw/${pj2.coordinatorId}/`), "coordinator: a project chat card with a URL", ce);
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
