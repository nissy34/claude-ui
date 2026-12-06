#!/usr/bin/env node
// A project thread's side panel: the thread header's ± / globe / ›_ buttons open the normal chat's
// right panel (Changes with the diff, Browser, Terminal) next to the thread, full screen on a phone.
// The header shows a "Browser open" bar while the thread's browser tab has a page, so the user can
// finish a sign-in there. Uses the fake CLI, a local sign-in page and an uncommitted change.
// Run: node scripts/test-thread-panels.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { threadPrompt } from "../server/cproject-prompts.js";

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

console.log("The thread prompt tells Claude about the Browser button");
const prompt = threadPrompt({ name: "P" }, { title: "T" });
check(/Browser button \(globe icon\)/.test(prompt) && /MFA/.test(prompt), "threadPrompt mentions the Browser button and sign-in hand-off");

// A local "sign-in" page standing in for an SSO screen.
const site = http.createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end(`<!doctype html><title>Sign in</title><body style="font-family:sans-serif;padding:40px;background:#f3f2f1">
<div style="background:#fff;max-width:380px;margin:auto;padding:36px;box-shadow:0 2px 6px #0003"><h2>Sign in</h2>
<p>Approve the sign-in request on your phone.</p><input placeholder="Code" style="width:100%;padding:8px"><br><br><button>Verify</button></div></body>`);
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const siteUrl = `http://127.0.0.1:${site.address().port}/login`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-tbrowser-"));
const port = 21000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "app");
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo });
git("init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "README.md"), "# app\n");
git("add", ".");
git("commit", "-qm", "init");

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
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const call = (tool, input) => `@@call project__${tool} ${JSON.stringify(input)}`;

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  // Its first edit in the repo gets it a worktree there (the edit hook); the fake CLI redoes the write in it.
  const brief = [`@@write ${repo}/README.md # app\n`, call("post_message", { kind: "question", text: "The sign-in page needs your MFA. Open Browser in this thread and finish it." }), "@@sleep 300"].join("\n");
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Change requests", folders: [repo], prompt: `file the CR\n${call("start_thread", { title: "File the change request", brief, new: true })}\n${call("post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");

  // Something for the Changes tab to show: an uncommitted edit in the thread's folder.
  const wtRoot = path.join(repo, ".claude", "worktrees");
  const cwd = await until(async () => fs.existsSync(wtRoot) && fs.readdirSync(wtRoot).length && path.join(wtRoot, fs.readdirSync(wtRoot)[0]), 15_000, "the thread's worktree");
  fs.writeFileSync(path.join(cwd, "README.md"), "# app\n\nFiled the change request.\n");
  fs.writeFileSync(path.join(cwd, "cr.md"), "CR-1042: rotate the signing key\n");

  console.log("No page open yet");
  const st0 = await api(`/api/sessions/${t.id}/browser`);
  check(st0.available && !st0.open, "reading the state does not open a tab", st0);

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  let first = true;
  for (const [label, vp, scheme] of [
    ["desktop-light", { width: 1400, height: 860 }, "light"],
    ["desktop-dark", { width: 1400, height: 860 }, "dark"],
    ["wide", { width: 2200, height: 1000 }, "light"],
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    const phone = label === "phone";
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const head = page.locator(".pjp-head");
    const btn = head.locator(".pjp-browser-btn");
    await btn.waitFor({ timeout: 15_000 });
    if (first) check((await page.locator(".pjp-browser-bar").count()) === 0, `${label}: no Browser bar before a page opens`);

    // Changes: the diff of the thread's work, next to the thread.
    await head.locator('button[title^="Changes"]').click();
    const panel = page.locator(".side-panel");
    await panel.locator(".change-file").first().waitFor({ timeout: 10_000 });
    const names = await panel.locator(".change-head .cpath").allInnerTexts();
    check(names.includes("README.md") && names.includes("cr.md"), `${label}: Changes lists the thread's changed files`, names);
    check((await page.locator(".pjp-thread").count()) === 1 && (await page.locator(".pjp-composer textarea").isVisible()), `${label}: the thread and its composer stay visible`);
    const chatShown = await page.locator(".pj-left").count();
    if (phone) check(await panel.evaluate((el) => el.getBoundingClientRect().width >= 389), `${label}: the panel covers the screen`);
    else check(chatShown === (label === "wide" ? 1 : 0), `${label}: project chat ${label === "wide" ? "stays" : "steps aside"} with three columns`, chatShown);
    await panel.locator(".change-head", { hasText: "README.md" }).click();
    await panel.locator(".diff").first().waitFor({ timeout: 5_000 });
    check((await panel.locator(".diff").first().innerText()).includes("Filed the change request"), `${label}: a file opens to its diff`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-changes.png`) });

    // Terminal tab: starts a shell in the thread's folder.
    await panel.locator(".panel-tab", { hasText: "Terminal" }).click();
    const startBtn = panel.locator(".pane-empty button");
    if (await startBtn.count()) await startBtn.click();
    await panel.locator(".term-view").waitFor({ timeout: 10_000 });
    check(true, `${label}: Terminal tab starts a shell for the thread`);

    // Close: back to the thread (and the project chat on a laptop).
    await panel.locator('button[title="Close panel"]').click();
    await page.waitForTimeout(200);
    check((await page.locator(".side-panel").count()) === 0, `${label}: ✕ closes the panel`);
    if (!phone) check((await page.locator(".pj-left").count()) === 1, `${label}: the project chat comes back`);

    if (first) {
      // Claude opens the sign-in page (what mcp__browser__navigate does).
      await api(`/api/sessions/${t.id}/browser/navigate`, { method: "POST", body: { url: siteUrl } });
      first = false;
    }
    const bar = page.locator(".pjp-browser-bar");
    await bar.waitFor({ timeout: 12_000 });
    check((await bar.innerText()).includes("127.0.0.1"), `${label}: "Browser open" bar names the page`);
    if (shots && label === "desktop-light") await page.screenshot({ path: path.join(shots, `${label}-bar.png`) });

    await bar.click();
    const img = page.locator(".side-panel .browser-view img");
    await img.waitFor({ timeout: 15_000 });
    await until(() => img.evaluate((el) => el.naturalWidth > 0), 10_000, "frame");
    check((await page.locator(".side-panel .panel-tab.on").innerText()).includes("Browser"), `${label}: the live page opens in the panel's Browser tab`);
    check((await page.locator(".pjp-composer textarea").isVisible()) || phone, `${label}: the composer stays, to tell the thread it's done`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-browser.png`) });

    if (phone) await page.locator('.side-panel button[title="Close panel"]').click();
    else await btn.click();
    await page.waitForTimeout(200);
    check((await page.locator(".side-panel").count()) === 0, `${label}: ${phone ? "✕" : "the globe again"} goes back to the conversation`);
    await ctx.close();
  }
} catch (e) {
  failures++;
  console.log("  FAIL", e.message);
} finally {
  await browser?.close();
  server.kill();
  site.close();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
