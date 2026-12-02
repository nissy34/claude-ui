#!/usr/bin/env node
// Permission cards in a project thread's Conversation: a waiting card shows right there with
// Allow / Always allow / Deny (no trip to the work log), and answers the same request as the work log.
// "Always allow" on a network card keeps the domain in the project's list and only gives the CLI a
// session rule: the CLI's default destination (the user's settings.json) would allow the host in
// every chat and project. Also: the project chat doesn't mirror a thread's answers to the user
// talking in that thread. Uses the fake CLI.
// Run: node scripts/test-thread-perms.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-tperms-"));
const port = 22000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "app");
const log = path.join(tmp, "fake.log");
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
  FAKE_CLAUDE_LOG: log,
  FAKE_PERM_DEST: "userSettings",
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
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const answers = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x) => x.asked) : []);

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const { project } = await api("/api/cprojects", { method: "POST", body: { name: "Perms", folders: [repo] } });
  // Limited network (the fake CLI doesn't need the sandbox), so Always allow on a network card counts.
  await api(`/api/cprojects/${project.id}`, { method: "PATCH", body: { network: { access: "limited", allowedDomains: "github.com" } } });
  // Started from the Threads panel: the brief asks for a command, then for a network host.
  const brief = ['@@ask Bash {"command":"npm test"}', '@@ask SandboxNetworkAccess {"host":"docs.example.com"}', "@@say all done"].join("\n");
  const { thread } = await api(`/api/cprojects/${project.id}/threads`, { method: "POST", body: { title: "Run the tests", brief } });

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 }, deviceScaleFactor: shots ? 2 : 1 });
  await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
  const page = await ctx.newPage();
  await page.goto(`${base}/#p=${project.id}&t=${thread.id}`);

  console.log("A waiting command shows its card in the thread's Conversation");
  const card = page.locator(".pjp-thread .pjp-perm .perm");
  await card.first().waitFor({ timeout: 20_000 });
  check((await card.first().innerText()).includes("Bash"), "the card names the tool", await card.first().innerText());
  check((await page.locator(".pjp-thread .pjp-note", { hasText: "work log" }).count()) === 0, "no 'Answer in the work log' note for it");
  if (shots) await page.screenshot({ path: path.join(shots, "thread-perm-bash.png") });
  await card.first().locator("button", { hasText: /^Allow$/ }).click();
  const a1 = await until(() => answers().find((x) => x.asked === "Bash"), 10_000, "Bash answer");
  check(a1.answer?.behavior === "allow" && !a1.answer.updatedPermissions, "Allow answers that request once", a1.answer);

  console.log("A network card: Always allow keeps the domain in the project, with only a session rule for the CLI");
  await until(async () => (await card.first().innerText()).includes("docs.example.com"), 10_000, "network card");
  if (shots) await page.screenshot({ path: path.join(shots, "thread-perm-network.png") });
  await card.first().locator("button", { hasText: /^Always allow docs\.example\.com/ }).click();
  const a2 = await until(() => answers().find((x) => x.asked === "SandboxNetworkAccess"), 10_000, "network answer");
  const ups = a2.answer?.updatedPermissions || [];
  check(a2.answer?.behavior === "allow" && ups.length > 0 && ups.every((u) => u.destination === "session"), "the CLI gets the rule for this session only (not the user's settings.json)", ups);
  const net = await until(async () => {
    const n = (await api(`/api/cprojects/${project.id}`)).project.settings.network;
    return n.allowedDomains.includes("docs.example.com") && n;
  }, 5_000, "project domains");
  check(true, "docs.example.com joins the project's allowed domains", net);
  await page.locator(".pjp-thread", { hasText: "all done" }).waitFor({ timeout: 10_000 });
  check((await card.count()) === 0, "no card is left once both are answered");

  console.log("An answered request can't be answered again");
  const again = await api(`/api/cprojects/${project.id}/threads/${thread.id}/permissions/req_nope`, { method: "POST", body: { behavior: "allow" } }).then(() => "ok", (e) => e.message);
  check(/already answered/.test(again), "a stale request id is refused", again);

  console.log("Talking to the thread stays in the thread");
  await page.locator(".pjp-composer textarea").fill("@@say just for you");
  await page.keyboard.press("Enter");
  await page.locator(".pjp-thread", { hasText: "just for you" }).waitFor({ timeout: 15_000 });
  const chatText = await page.locator(".pj-chat").innerText().catch(() => "");
  check(!chatText.includes("just for you"), "the project chat doesn't mirror the thread's answer");
  await ctx.close();
} catch (e) {
  failures++;
  console.log("  FAIL", e.message);
} finally {
  await browser?.close();
  server.kill();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
