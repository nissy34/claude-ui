#!/usr/bin/env node
// A message sent to a working project thread, in its Conversation: "Sent. It reads it after its current
// step" while it waits, "Seen 2:33 AM, still working" once handed over mid-turn, plain "Seen" after the
// thread answers, and the answer marked as answering it. A reminder set while it works keeps the status
// Working. Desktop and phone. Uses the fake CLI.
// Run: npm run build && node scripts/test-thread-seen.mjs   (SHOTS=<dir> saves screenshots)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-tseen-"));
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



const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];
  const { project } = await api("/api/cprojects", { method: "POST", body: { name: "Seen", folders: [repo] } });
  const brief = ["Write the flow runner", "@@sleep 9000", call("board", {}), "@@sleep 6000", call("post_message", { kind: "progress", text: "Still on the flow runner: P2 compiles, now checking it against the real TC. Result in about 10 minutes." }), "@@sleep 9000", call("board", {}), "@@say Flow runner done."].join("\n");
  const t = (await api(`/api/cprojects/${project.id}/threads`, { method: "POST", body: { title: "Build the flow runner", brief } })).thread;
  const statusOf = async () => (await api(`/api/cprojects/${project.id}`)).project.threads.find((x) => x.id === t.id);
  await until(async () => (await statusOf()).status === "working", 10_000, "working");
  await api(`/api/cprojects/${project.id}/threads/${t.id}/remind`, { method: "POST", body: { minutes: 120 } });
  check((await statusOf()).status === "working", "a working thread with a reminder shows Working");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const pages = [];
  for (const [label, vp] of [["desktop", { width: 1400, height: 860 }], ["phone", { width: 390, height: 844 }]]) {
    const phone = label === "phone";
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    await page.locator(".pjp-thread .pjp-msg").first().waitFor({ timeout: 15_000 });
    pages.push([label, page]);
  }
  await api(`/api/cprojects/${project.id}/threads/${t.id}/message`, { method: "POST", body: { text: "why aren't you answering me?" } });
  const seenLine = (page) => page.locator(".pjp-thread .pjp-msg.user").filter({ hasText: "why aren't you answering" }).locator(".pjp-seen");
  const shot = async (name) => {
    for (const [label, page] of pages) if (shots) await page.screenshot({ path: path.join(shots, `${label}-${name}.png`) });
  };
  for (const [label, page] of pages) {
    await until(async () => /after its current step/.test(await seenLine(page).innerText()), 8000, `${label} queued line`);
    check(true, `${label}: while it waits, the message says it reaches the thread after its current step`);
  }
  await shot("queued");
  for (const [label, page] of pages) {
    await until(async () => /^Seen .*, still working$/.test(await seenLine(page).innerText()), 12_000, `${label} seen line`);
    check(true, `${label}: once handed over mid-turn it says Seen <time>, still working`);
  }
  await shot("seen-working");
  for (const [label, page] of pages) {
    await page.locator(".pjp-thread .pjp-msg").filter({ hasText: "Answering your message" }).waitFor({ timeout: 15_000 });
    await until(async () => /^Seen [^,]*$/.test(await seenLine(page).innerText()), 8000, `${label} replied`);
    check(true, `${label}: the thread's post shows as answering the message, which now just says Seen`);
  }
  await sleep(400);
  await shot("answered");
} catch (e) {
  failures++;
  console.log("  FAIL", e.message);
} finally {
  await browser?.close();
  server.kill();
  await sleep(500);
  if (!process.env.KEEP) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
