#!/usr/bin/env node
// Editing your own message in a project thread and in the project chat. Not read yet: Claude gets the
// new text instead. Already read: the bubble shows the new text, marked edited, and Claude gets the edit
// as a correction (old and new text). Uses the fake CLI.
// Run: npm run build && node scripts/test-message-edit.mjs   (SHOTS=<dir> saves screenshots)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-medit-"));
const port = 23000 + Math.floor(Math.random() * 1000);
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




const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
const detail = async (id) => (await api(`/api/cprojects/${id}`)).project;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const brief = call("post_message", { kind: "result", text: "Added the settings page. Tests pass." });
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Edits", folders: [repo], prompt: `add a settings page\n${call("start_thread", { title: "Add a settings page", brief, new: true })}\n${call("post_message", { text: "Started a thread for the settings page." })}` },
  });
  const t = await until(async () => (await detail(project.id)).threads[0], 30_000, "thread");
  await until(async () => (await detail(project.id)).threads[0].status !== "working" && prompts().length >= 2, 30_000, "thread's first turn");
  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const ready = async (pid, tid) => until(async () => { const d = await detail(pid); const th = d.threads.find((x) => x.id === tid); return th.status !== "working" && !th.queuedWakes && d; }, 20_000, "thread idle");

  for (const [label, vp, phone] of [
    ["desktop", { width: 1400, height: 860 }, false],
    ["phone", { width: 390, height: 844 }, true],
  ]) {
    console.log(`thread, ${label}`);
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    const tap = (loc) => (phone ? loc.tap() : loc.click());
    // A message it has read: the edit goes to it as a correction.
    const OLD = `Please use a dark theme by default (${label})`;
    await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: OLD } });
    await until(() => prompts().some((x) => x.prompt.includes(OLD)), 15_000, "message read");
    await ready(project.id, t.id);
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const bubble = page.locator(".pjp-thread .pjp-msg.user").filter({ hasText: OLD });
    await bubble.waitFor({ timeout: 15_000 });
    if (!phone) await bubble.hover();
    const editBtn = bubble.locator('button[aria-label="Edit"]');
    check(await editBtn.isVisible(), "your message in a thread has an Edit button");
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-hover.png`) });
    await tap(editBtn);
    const box = page.locator(".pjp-thread .pj-editing textarea");
    await box.waitFor({ timeout: 5_000 });
    check((await box.inputValue()) === OLD, "the editor holds the message text");
    check(/The thread already read it: your edit goes to it as a correction/.test(await page.locator(".pjp-thread .pj-edit-hint").innerText()), "the hint says it goes as a correction");
    const NEW = `Please follow the system theme instead (${label})`;
    await box.fill(NEW);
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-editing.png`) });
    await tap(page.locator(".pjp-thread .pj-editing button", { hasText: "Save" }));
    const edited = page.locator(".pjp-thread .pjp-msg.user").filter({ hasText: NEW });
    await edited.waitFor({ timeout: 10_000 });
    check(await edited.locator(".pj-edited").waitFor({ timeout: 5_000 }).then(() => true, () => false), "the bubble shows the new text, marked (edited)");
    const corr = await until(() => prompts().find((x) => x.prompt.includes("message.edited") && x.prompt.includes(NEW)), 15_000, "correction");
    check(corr.prompt.includes(OLD) && corr.prompt.includes("It used to read:"), "the thread gets the edit as a correction with the old text", corr.prompt.slice(0, 600));
    await ready(project.id, t.id);
    await sleep(600);
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-edited.png`) });

    // A message still waiting (the thread is busy): it gets the new text instead.
    await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: "Working on it\n@@sleep 6000\n@@say done" } });
    await until(async () => (await detail(project.id)).threads[0].status === "working", 10_000, "thread busy");
    const Q_OLD = `Also add a reset button (${label})`;
    await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: Q_OLD } });
    const qb = page.locator(".pjp-thread .pjp-msg.user").filter({ hasText: Q_OLD });
    await qb.waitFor({ timeout: 10_000 });
    if (!phone) await qb.hover();
    await tap(qb.locator('button[aria-label="Edit"]'));
    check(/Not read yet: the thread gets the new text instead/.test(await page.locator(".pjp-thread .pj-edit-hint").innerText()), "a message it has not read yet says the thread gets the new text");
    const Q_NEW = `Also add a Restore defaults button (${label})`;
    await box.fill(Q_NEW);
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-queued-editing.png`) });
    await tap(page.locator(".pjp-thread .pj-editing button", { hasText: "Save" }));
    await page.locator(".pjp-thread .pjp-msg.user").filter({ hasText: Q_NEW }).waitFor({ timeout: 10_000 });
    const got = await until(() => prompts().find((x) => x.prompt.includes(Q_NEW)), 20_000, "edited text delivered");
    check(!got.prompt.includes(Q_OLD) && !got.prompt.includes("message.edited"), "the thread gets only the new text, not a correction", got.prompt.slice(0, 600));
    await ready(project.id, t.id);
    await ctx.close();
  }

  for (const [label, vp, phone] of [
    ["desktop", { width: 1400, height: 860 }, false],
    ["phone", { width: 390, height: 844 }, true],
  ]) {
    console.log(`project chat, ${label}`);
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    const tap = (loc) => (phone ? loc.tap() : loc.click());
    const OLD = `How is the settings page going? (${label})`;
    await api(`/api/cprojects/${project.id}/messages`, { method: "POST", body: { text: OLD } });
    await until(() => prompts().some((x) => x.prompt.includes(OLD)), 15_000, "chat message read");
    await until(async () => !(await detail(project.id)).coordinator.busy, 15_000, "coordinator idle");
    await page.goto(`${base}/#p=${project.id}`);
    const bubble = page.locator(".pj-chat .msg.user").filter({ hasText: OLD });
    await bubble.waitFor({ timeout: 15_000 });
    if (!phone) await bubble.hover();
    await tap(bubble.locator('button[aria-label="Edit"]'));
    const box = page.locator(".pj-chat .pj-editing textarea");
    await box.waitFor({ timeout: 5_000 });
    const NEW = `How is the settings page going, and is the PR open? (${label})`;
    await box.fill(NEW);
    if (shots) await page.screenshot({ path: path.join(shots, `chat-${label}-editing.png`) });
    await tap(page.locator(".pj-chat .pj-editing button", { hasText: "Save" }));
    const edited = page.locator(".pj-chat .msg.user").filter({ hasText: NEW });
    await edited.waitFor({ timeout: 10_000 });
    check(await edited.locator(".pj-edited").waitFor({ timeout: 5_000 }).then(() => true, () => false), "the project chat shows the edited message, marked (edited)");
    const corr = await until(() => prompts().find((x) => x.prompt.includes("message.edited") && x.prompt.includes(NEW)), 15_000, "coordinator correction");
    check(corr.prompt.includes("in the project chat"), "the coordinator gets the edit as a correction", corr.prompt.slice(0, 400));
    await sleep(800);
    if (shots) await page.screenshot({ path: path.join(shots, `chat-${label}-edited.png`) });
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
