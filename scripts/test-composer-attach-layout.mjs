#!/usr/bin/env node
// With a file attached, the text you type keeps the composer's full width: the file chips sit in a row
// of their own above it, never beside it (the project chat box used to put the chip and the textarea
// side by side, squeezing the text into a column one or two words wide). Checks the normal chat
// composer, a project thread's composer and the project chat box, desktop and phone. Uses the fake CLI.
// Run: node scripts/test-composer-attach-layout.mjs   (SHOTS=<dir> saves screenshots)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-attlay-"));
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

const FILES = [
  { name: "uis-direct-media-design.md", mimeType: "text/markdown", buffer: Buffer.from("# Design\n" + "x".repeat(45000)) },
];
const TEXT = "in a new thread evaluate this vs the current plan and tell me which one is better";

// Text box: the textarea (or the chat composer's contenteditable). Its width against the composer's.
const measure = (page, scope, input) =>
  page.evaluate(
    ([scope, input]) => {
      const box = document.querySelector(scope);
      const ta = box.querySelector(input);
      const row = box.querySelector(".attach-row");
      const b = box.getBoundingClientRect();
      const t = ta.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      return { box: Math.round(b.width), text: Math.round(t.width), textTop: Math.round(t.top), rowBottom: Math.round(r.bottom), lines: Math.round(t.height / parseFloat(getComputedStyle(ta).lineHeight || "20")) };
    },
    [scope, input],
  );

async function checkLayout(page, scope, input, label, shots) {
  await until(async () => (await page.locator(`${scope} .attach:not(.loading)`).count()) === 1, 10_000, "chip");
  const ta = page.locator(`${scope} ${input}`).first();
  await ta.click();
  await page.keyboard.type(TEXT);
  await sleep(200);
  const m = await measure(page, scope, input);
  check(m.text >= m.box * 0.7, `${label}: the text box keeps most of the composer's width with a file attached`, m);
  check(m.textTop >= m.rowBottom - 1, `${label}: the file chip sits in its own row above the text`, m);
  if (shots) await page.locator(scope).screenshot({ path: path.join(shots, `${label.replace(/\W+/g, "-")}.png`) });
}

async function attach(page, scope) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator(`${scope} .pj-attach`).click()]);
  await chooser.setFiles(FILES);
}

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const { session } = await api("/api/sessions", { method: "POST", body: { cwd: repo, kind: "chat", name: "Layout" } });
  const brief = call("post_message", { kind: "result", text: "Ready." });
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Files", folders: [repo], prompt: `go\n${call("start_thread", { title: "Files", brief, new: true })}\n${call("post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  await until(async () => !(await api(`/api/cprojects/${project.id}`)).project.threads[0].busy && prompts().length >= 2, 30_000, "thread's first turn");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const [label, vp] of [
    ["desktop", { width: 1400, height: 860 }],
    ["phone", { width: 390, height: 844 }],
  ]) {
    const phone = label === "phone";
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: "dark", isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    let page = await ctx.newPage();

    console.log(`chat composer (${label})`);
    await page.goto(`${base}/#s=${session.id}`);
    await page.locator(".composer [contenteditable]").first().waitFor({ timeout: 15_000 });
    await page.locator('.composer button[title^="Add files"]').click();
    const item = page.locator(".plus-pop button", { hasText: "Upload or add files" });
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), item.click()]);
    await chooser.setFiles(FILES);
    await checkLayout(page, ".composer", "[contenteditable]", `chat ${label}`, shots);

    console.log(`thread composer (${label})`);
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    await page.locator(".pjp-composer textarea").waitFor({ timeout: 15_000 });
    await attach(page, ".pjp-composer");
    await checkLayout(page, ".pjp-composer", "textarea", `thread ${label}`, shots);

    console.log(`project chat box (${label})`);
    await page.close();
    page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}`);
    await page.locator(".pj-composer-box textarea").waitFor({ timeout: 15_000 });
    await attach(page, ".pj-composer-box");
    await checkLayout(page, ".pj-composer-box", "textarea", `project chat ${label}`, shots);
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
