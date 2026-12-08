#!/usr/bin/env node
// The regular-chat gaps vs Claude Code Desktop (Dec 8 report): steering a working turn, Try again
// after a failed reply, suggested-task cards, the code review card, find in a long chat, Files pane
// save with conflicts, CLAUDE.md / memory API, chat prefs, context breakdown, Add folder, split view,
// the file path menu and the Manual mode label. Uses the fake CLI.
// Run: npm run build && node scripts/test-chat-gaps.mjs   (SHOTS=<dir> saves screenshots)
import { spawn, execFileSync } from "node:child_process";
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-gaps-"));
const port = 24000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "app");
const extra = path.join(tmp, "projects", "docs");
fs.mkdirSync(repo, { recursive: true });
fs.mkdirSync(extra, { recursive: true });
const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
git("init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "README.md"), "# app\n");
fs.writeFileSync(path.join(repo, "notes.txt"), "one\ntwo\n");
fs.writeFileSync(path.join(repo, "CLAUDE.md"), "# Rules\nBe nice.\n");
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
const logLines = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
/** Open a chat's WebSocket like the UI; returns its snapshot (and sends `send` first, if given). */
function wsChat(id, send) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?id=${id}`, { headers: { cookie } });
    ws.once("message", (d) => {
      if (send) ws.send(JSON.stringify(send));
      setTimeout(() => ws.close(), send ? 300 : 0);
      resolve(JSON.parse(d));
    });
    ws.once("error", reject);
  });
}
const events = async (id) => (await wsChat(id)).events || [];
const idle = (id) => until(async () => (await api(`/api/sessions`)).sessions.find((s) => s.id === id)?.state === "idle", 20_000, "idle");

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  // ---- 1. Steering: a message sent mid-turn reaches Claude at its next tool call.
  console.log("steering");
  const { session: a } = await api("/api/sessions", { method: "POST", body: { cwd: repo, kind: "chat", name: "Steer" } });
  await wsChat(a.id, { t: "send", text: "@@bash echo one\n@@sleep 2500\n@@bash echo two\n@@say finished" });
  await until(async () => logLines().some((l) => l.prompt?.includes("@@bash echo one")), 10_000, "first turn started");
  await sleep(600);
  await wsChat(a.id, { t: "send", text: "STEER-ME please also check the tests" });
  await until(() => logLines().some((l) => l.hookContext && l.hookContext.includes("STEER-ME")), 15_000, "steer hook").then(
    () => check(true, "the mid-turn message went to Claude as hook context at its next tool call"),
    () => check(false, "the mid-turn message went to Claude as hook context at its next tool call", logLines().filter((l) => l.hookContext)),
  );
  await idle(a.id);
  const evA = await events(a.id);
  check(evA.some((e) => e.k === "user" && e.steered && e.text.includes("STEER-ME")), "the transcript shows it as a steered message");
  check(!logLines().some((l) => l.prompt?.startsWith("STEER-ME")), "it was not sent again as its own turn");

  // ---- 3. Try again after a failed reply.
  console.log("try again");
  await wsChat(a.id, { t: "send", text: "@@fail boom" });
  await until(async () => (await events(a.id)).some((e) => e.k === "result" && e.isError), 15_000, "failed result");
  await idle(a.id);
  await wsChat(a.id, { t: "retry" });
  await until(() => logLines().some((l) => l.prompt?.includes("Your last reply failed")), 15_000, "retry prompt").then(
    () => check(true, "Try again sends a retry turn"),
    () => check(false, "Try again sends a retry turn"),
  );
  await idle(a.id);
  check((await events(a.id)).some((e) => e.k === "user" && e.retry), "the retry shows as a Tried again row");

  // ---- 12. Context breakdown.
  console.log("context breakdown");
  const ctxRes = await api(`/api/sessions/${a.id}/context`);
  check(Array.isArray(ctxRes.categories) && ctxRes.categories.some((c) => c.name === "Messages"), "the context route returns the CLI's categories", ctxRes);

  // ---- 2/21. Chat prefs.
  console.log("chat prefs");
  const p1 = await api("/api/chat-prefs", { method: "PUT", body: { autoArchive: true, branchPrefix: "nissan/" } });
  check(p1.autoArchive === true && p1.branchPrefix === "nissan/", "chat prefs save", p1);
  check((await api("/api/chat-prefs")).branchPrefix === "nissan/", "chat prefs read back");
  await api("/api/chat-prefs", { method: "PUT", body: { autoArchive: false, branchPrefix: "claude/" } });

  // ---- 8. Files pane save, with a conflict.
  console.log("file save");
  const f0 = await api(`/api/file?session=${a.id}&path=notes.txt`).catch(() => null);
  const mt = f0?.mtimeMs;
  check(typeof mt === "number", "a file read gives its mtime", f0);
  const s1 = await api("/api/file", { method: "PUT", body: { session: a.id, path: "notes.txt", content: "one\ntwo\nthree\n", mtimeMs: mt } });
  check(s1.ok && fs.readFileSync(path.join(repo, "notes.txt"), "utf8").includes("three"), "saving writes the file", s1);
  const s2 = await api("/api/file", { method: "PUT", body: { session: a.id, path: "notes.txt", content: "stale\n", mtimeMs: mt - 5000 } });
  check(s2.conflict && s2.content.includes("three"), "saving over a newer file reports a conflict with the disk copy", s2);
  const s3 = await api("/api/file", { method: "PUT", body: { session: a.id, path: ".mcp.json", content: "{}" } }).catch((e) => ({ error: e.message }));
  check(!!s3.error, ".mcp.json is view-only", s3);
  fs.symlinkSync(path.join(tmp, "outside-target.txt"), path.join(repo, "dangling.txt"));
  const s4 = await api("/api/file", { method: "PUT", body: { session: a.id, path: "dangling.txt", content: "x" } }).catch((e) => ({ error: e.message }));
  check(!!s4.error && !fs.existsSync(path.join(tmp, "outside-target.txt")), "a dangling symlink is not written through to its target", s4);
  fs.writeFileSync(path.join(repo, "appeared.txt"), "theirs\n");
  const s5 = await api("/api/file", { method: "PUT", body: { session: a.id, path: "appeared.txt", content: "mine\n", isNew: true } });
  check(s5.conflict && fs.readFileSync(path.join(repo, "appeared.txt"), "utf8") === "theirs\n", "saving a file opened as new over one that appeared since is a conflict", s5);

  // ---- 5. Instructions and memory.
  console.log("instructions and memory");
  const ins = await api(`/api/sessions/${a.id}/instructions`);
  const cm = ins.instructions.find((x) => x.name === "CLAUDE.md");
  check(cm?.content?.includes("Be nice"), "CLAUDE.md is listed with its text", ins);
  const w = await api(`/api/sessions/${a.id}/instructions`, { method: "PUT", body: { kind: "instructions", name: "CLAUDE.md", content: "# Rules\nBe kind.\n", mtimeMs: cm.mtimeMs } });
  check(w.ok && fs.readFileSync(path.join(repo, "CLAUDE.md"), "utf8").includes("kind"), "CLAUDE.md saves", w);
  const wm = await api(`/api/sessions/${a.id}/instructions`, { method: "PUT", body: { kind: "memory", name: "MEMORY.md", content: "- likes tests\n" } });
  check(wm.ok, "a memory file saves", wm);
  check((await api(`/api/sessions/${a.id}/instructions`)).memory.files.some((f) => f.name === "MEMORY.md"), "the memory list shows it");
  const bad = await api(`/api/sessions/${a.id}/instructions`, { method: "PUT", body: { kind: "instructions", name: "../x.md", content: "x" } }).catch((e) => ({ error: e.message }));
  check(!!bad.error, "other file names are refused");

  // ---- 17. Add folder mid-chat.
  console.log("add folder");
  const af = await api(`/api/sessions/${a.id}/folders`, { method: "POST", body: { add: extra } });
  check(af.folders.includes(extra), "the folder is added", af);
  await wsChat(a.id, { t: "send", text: "@@say ok" });
  await idle(a.id);
  const launches = logLines().filter((l) => Array.isArray(l.argv));
  if (launches.length) check(launches.at(-1).argv.join(" ").includes(extra), "the next launch passes it with --add-dir", launches.at(-1).argv);
  const rf = await api(`/api/sessions/${a.id}/folders`, { method: "POST", body: { remove: extra } });
  check(!rf.folders.includes(extra), "the folder can be removed");

  // ---- UI: suggested tasks, review card, find, Try again button, file menu, split view, Manual label.
  const { session: b } = await api("/api/sessions", { method: "POST", body: { cwd: repo, kind: "chat", name: "Cards" } });
  const sug = { tasks: [{ title: "Add tests", prompt: "Write tests for notes.txt" }, { title: "Fix README", prompt: "Expand the README" }] };
  const rev = { summary: "Two things.", findings: [{ file: "notes.txt", line: 2, severity: "high", title: "Typo here", detail: "two should be 2" }, { file: "README.md", line: 1, severity: "low", title: "Short title", detail: "say more" }] };
  const filler = Array.from({ length: 30 }, (_, i) => `@@say filler line ${i} NEEDLE${i === 3 ? "-EARLY" : ""}`).join("\n");
  await wsChat(b.id, { t: "send", text: `${filler}\n@@call ui__suggest_tasks ${JSON.stringify(sug)}\n@@call ui__report_review ${JSON.stringify(rev)}\n@@writetool notes.txt one\n@@say done` });
  await idle(b.id);

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: shots ? 2 : 1 });
  await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  const page = await ctx.newPage();
  await page.goto(`${base}/#s=${b.id}`);
  await page.locator(".composer [contenteditable]").first().waitFor({ timeout: 15_000 });

  console.log("suggested tasks");
  const card = page.locator(".suggested");
  await card.waitFor({ timeout: 10_000 });
  check((await card.locator(".suggested-task").count()) === 2, "the card lists both tasks");
  const before = (await api("/api/sessions")).sessions.length;
  await card.locator(".suggested-task").first().getByRole("button", { name: "Start session" }).click();
  await until(async () => (await api("/api/sessions")).sessions.length > before, 10_000, "child chat").then(
    () => check(true, "Start session starts a new chat"),
    () => check(false, "Start session starts a new chat"),
  );
  await card.locator(".suggested-done").first().waitFor({ timeout: 5_000 }).then(
    () => check(true, "the task shows as started"),
    () => check(false, "the task shows as started"),
  );
  if (shots) await card.screenshot({ path: path.join(shots, "suggested.png") });

  console.log("review card");
  const rc = page.locator(".review");
  await rc.waitFor({ timeout: 10_000 });
  check((await rc.textContent()).includes("Typo here") && (await rc.textContent()).includes("notes.txt"), "the review card shows findings by file");
  await rc.getByRole("button", { name: /Walk through/ }).click();
  await page.locator(".review-walk").waitFor({ timeout: 3_000 }).then(
    () => check(true, "Walk through steps through findings"),
    () => check(false, "Walk through steps through findings"),
  );
  if (shots) await rc.screenshot({ path: path.join(shots, "review.png") });

  console.log("find in chat");
  await page.locator(".composer [contenteditable]").first().blur();
  await page.keyboard.press("Control+f");
  const fb = page.locator(".find-bar input");
  await fb.waitFor({ timeout: 3_000 });
  await fb.fill("NEEDLE-EARLY");
  await until(async () => /1\s*of\s*2/.test(await page.locator(".find-bar").textContent()), 5_000, "find count").then(
    () => check(true, "find counts both matches (the message and the early reply outside the drawn window)"),
    async () => check(false, "find counts the match", await page.locator(".find-bar").textContent()),
  );
  await page.keyboard.press("Escape");

  console.log("file path menu");
  const link = page.locator(".tool .tsum.link").first();
  if (await link.count()) {
    await link.click({ button: "right" });
    const fm = page.locator(".file-menu");
    await fm.waitFor({ timeout: 3_000 });
    await fm.getByRole("menuitem", { name: /Attach as context/ }).click();
    await until(async () => (await page.locator(".composer [contenteditable]").first().textContent()).includes("notes.txt"), 3_000, "attach").then(
      () => check(true, "Attach as context puts @path in the message box"),
      async () => check(false, "Attach as context puts @path in the message box", await page.locator(".composer [contenteditable]").first().textContent()),
    );
  } else check(false, "a tool card with a file link is shown");

  console.log("manual mode label");
  await page.locator('.composer button[title^="Permission mode"]').click();
  check((await page.locator(".pop button", { hasText: "Manual" }).count()) > 0, "the ask-first mode is called Manual");
  await page.keyboard.press("Escape");

  console.log("try again button");
  await wsChat(b.id, { t: "send", text: "@@fail nope" });
  await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 10_000 }).then(
    () => check(true, "a failed reply shows Try again"),
    () => check(false, "a failed reply shows Try again"),
  );

  console.log("split view");
  await page.locator(".session-row", { hasText: "Steer" }).first().click({ modifiers: ["Alt"] });
  await page.locator(".split-chats").waitFor({ timeout: 5_000 }).then(
    () => check(true, "Alt+click in the sidebar opens split view"),
    () => check(false, "Alt+click in the sidebar opens split view"),
  );
  check((await page.locator(".split-chats .chat").count()) >= 2 || (await page.locator(".split-chats .composer").count()) === 2, "both chats show side by side");
  if (shots) await page.screenshot({ path: path.join(shots, "split.png") });
  await ctx.close();
} catch (e) {
  failures++;
  console.log("  FAIL", e.stack || e.message);
} finally {
  await browser?.close();
  server.kill();
  await sleep(300);
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
