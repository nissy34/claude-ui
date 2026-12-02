#!/usr/bin/env node
// A project thread's built-in browser: the thread header shows a "Browser open" bar while its tab
// has a page, and the ◎ button shows the live page in place of the conversation, so the user can
// finish a sign-in there. Uses the fake CLI and a local sign-in page.
// Run: node scripts/test-thread-browser.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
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

  const brief = [call("post_message", { kind: "question", text: "The sign-in page needs your MFA. Open Browser in this thread and finish it." }), "@@sleep 300"].join("\n");
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Change requests", folders: [repo], prompt: `file the CR\n${call("start_thread", { title: "File the change request", brief, new: true })}\n${call("post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");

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
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: label === "phone", hasTouch: label === "phone" });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const btn = page.locator(".pjp-head .pjp-browser-btn");
    await btn.waitFor({ timeout: 15_000 });
    if (first) check((await page.locator(".pjp-browser-bar").count()) === 0, `${label}: no Browser bar before a page opens`);

    if (first) {
      // Claude opens the sign-in page (what mcp__browser__navigate does).
      await api(`/api/sessions/${t.id}/browser/navigate`, { method: "POST", body: { url: siteUrl } });
      first = false;
    }
    const bar = page.locator(".pjp-browser-bar");
    await bar.waitFor({ timeout: 12_000 });
    check((await bar.innerText()).includes("127.0.0.1"), `${label}: "Browser open" bar names the page`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-bar.png`) });

    await bar.click();
    const img = page.locator(".pjp-browser .browser-view img");
    await img.waitFor({ timeout: 15_000 });
    await until(() => img.evaluate((el) => el.naturalWidth > 0), 10_000, "frame");
    check(await page.locator(".pjp-thread").evaluate((el) => getComputedStyle(el).display === "none"), `${label}: the live page shows in place of the conversation`);
    check((await page.locator(".pjp-composer textarea").count()) === 1, `${label}: the composer stays, to tell the thread it's done`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-browser.png`) });

    await btn.click();
    await page.locator(".pjp-browser-bar").waitFor({ timeout: 5_000 });
    check(await page.locator(".pjp-thread").evaluate((el) => getComputedStyle(el).display !== "none"), `${label}: ◎ again goes back to the conversation`);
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
