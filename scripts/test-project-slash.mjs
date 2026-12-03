#!/usr/bin/env node
// Slash commands in Projects: the / menu in a thread's composer and in the project chat box, and the
// engine delivering a command typed to a thread as the message itself (not inside a project wake,
// where the CLI never ran it), plus skills the coordinator hands to a thread. Uses the fake CLI.
// Run: npm run build && node scripts/test-project-slash.mjs   (SHOTS=<dir> saves screenshots)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pslash-"));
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
  FAKE_CLAUDE_COMMANDS: JSON.stringify([
    { name: "ship-it", description: "Ship without review", builtin: false },
    { name: "ship", description: "Commit, push and open a PR", argumentHint: "[note]", builtin: false },
    { name: "compact", description: "Clear history but keep a summary", builtin: true },
    { name: "clear", description: "Clear the conversation", builtin: true },
    { name: "model", description: "Set the model", builtin: true },
    { name: "context", description: "Show context usage", builtin: true },
    { name: "mcp", description: "Manage MCP servers", builtin: true, local: true },
  ]),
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
const notes = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Slash", folders: [repo], prompt: `fix the updater\n${call("start_thread", { title: "Fix the updater", brief: "Fix it.", new: true })}\n${call("post_message", { text: "On it." })}` },
  });
  const pid = project.id;
  const t = await until(async () => (await api(`/api/cprojects/${pid}`)).project.threads[0], 30_000, "thread");
  const idle = (tid) => until(async () => { const th = (await api(`/api/cprojects/${pid}`)).project.threads.find((x) => x.id === tid); return th && !th.busy && th.status !== "working"; }, 30_000, "thread idle");
  await until(() => prompts().some((x) => x.sessionId && x.prompt.includes("Fix it.")), 30_000, "thread's first turn");
  await idle(t.id);
  const threadPrompts = () => {
    const sid = prompts().find((x) => x.prompt.includes("Fix it.") && x.prompt.includes("You are thread"))?.sessionId;
    return prompts().filter((x) => x.sessionId === sid);
  };

  console.log("menus");
  const coordList = (await api(`/api/cprojects/${pid}/commands`)).commands.map((c) => c.name);
  check(coordList.includes("ship") && !coordList.includes("compact") && !coordList.includes("clear"), "project chat list: the user's skills, not the CLI's session commands", coordList);
  const threadList = (await api(`/api/cprojects/${pid}/threads/${t.id}/commands`)).commands.map((c) => c.name);
  check(["ship", "compact", "context"].every((n) => threadList.includes(n)), "thread list: the same commands as its own chat", threadList);

  console.log("engine: commands typed to a thread");
  let n = threadPrompts().length;
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "/ship now please" } });
  let p = await until(() => threadPrompts()[n], 15_000, "thread gets /ship");
  check(p.prompt === "/ship now please", "a command reaches the CLI as the message itself, unwrapped", p.prompt.slice(0, 200));
  await idle(t.id);
  n = threadPrompts().length;
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "/tmp/x is broken" } });
  p = await until(() => threadPrompts()[n], 15_000, "thread gets the path message");
  check(p.prompt.includes("<project-wake") && p.prompt.includes("/tmp/x is broken"), "text that only looks like a command stays a normal message", p.prompt.slice(0, 200));
  await idle(t.id);

  // Busy thread: a command waits for the turn to end and goes alone, after what was queued before it.
  n = threadPrompts().length;
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "work a bit\n@@sleep 2500" } });
  await until(() => threadPrompts()[n], 15_000, "thread busy");
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "and also this" } });
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "/ship" } });
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "then this" } });
  await until(() => threadPrompts().length >= n + 4, 30_000, "queued messages delivered");
  const after = threadPrompts().slice(n + 1).map((x) => x.prompt);
  check(after[0].includes("and also this") && !after[0].includes("/ship"), "what was queued before the command goes first", after[0]?.slice(0, 200));
  check(after[1] === "/ship", "then the command, alone", after[1]?.slice(0, 200));
  check(after[2]?.includes("then this"), "then what came after it", after[2]?.slice(0, 200));
  await idle(t.id);

  // A command the CLI answers itself (/mcp) reports no user message for its turn. Its wake must still
  // be settled when the turn ends, or every later message to the thread waits behind it.
  n = threadPrompts().length;
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "/mcp" } });
  p = await until(() => threadPrompts()[n], 15_000, "thread gets /mcp");
  check(p.prompt === "/mcp", "a local command reaches the CLI unwrapped", p.prompt.slice(0, 200));
  await idle(t.id);
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "after mcp" } });
  p = await until(() => threadPrompts()[n + 1], 5_000, "the next message after /mcp").catch(() => null);
  check(p?.prompt.includes("after mcp"), "the next message is delivered right after a local command's turn ends", p?.prompt.slice(0, 200));
  await idle(t.id);
  check((await api(`/api/cprojects/${pid}`)).project.threads.find((x) => x.id === t.id).status !== "queued", "the thread isn't left showing as queued");

  const cleared = await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "/clear" } }).then(() => null, (e) => e.message);
  check(cleared && cleared.includes("full chat"), "/clear is refused in the project view (it would erase the thread's task)", cleared);
  await api(`/api/cprojects/${pid}/threads/${t.id}/message`, { method: "POST", body: { text: "/model haiku" } });
  await until(() => notes().some((x) => x.setModel === "haiku"), 10_000, "set_model");
  check((await api(`/api/cprojects/${pid}`)).project.threads.find((x) => x.id === t.id).model === "haiku", "/model sets the thread's model like the picker");

  console.log("engine: the coordinator hands a skill to a thread");
  const before = prompts().length;
  await api(`/api/cprojects/${pid}/messages`, { method: "POST", body: { text: `/ship the docs\n${call("start_thread", { title: "Ship the docs", brief: "The user ran /ship the docs.", command: "/ship the docs", new: true })}` } });
  p = await until(() => prompts().slice(before).find((x) => x.prompt.includes("The user ran /ship the docs.") && x.prompt.includes("You are thread")), 30_000, "new thread's first wake");
  check(p.prompt.startsWith("/ship the docs\n\n<project-wake"), "the new thread runs the command, with its wake as the arguments", p.prompt.slice(0, 120));
  const before3 = prompts().length;
  await api(`/api/cprojects/${pid}/messages`, { method: "POST", body: { text: `${call("start_thread", { title: "Made up", brief: "Brief for the made-up one.", command: "/nosuchskill", new: true })}` } });
  p = await until(() => prompts().slice(before3).find((x) => x.prompt.includes("Brief for the made-up one.") && x.prompt.includes("You are thread")), 30_000, "made-up command thread");
  check(p.prompt.startsWith("<project-wake"), "a handed command the thread doesn't have is left off (the plain wake goes)", p.prompt.slice(0, 80));
  const before2 = prompts().length;
  await api(`/api/cprojects/${pid}/messages`, { method: "POST", body: { text: `${call("start_thread", { title: "Clear it", brief: "x", command: "/clear", new: true })}` } });
  await until(() => notes().slice(-50).some((x) => x.toolResult !== undefined || x.prompt !== undefined), 5_000, "").catch(() => {});
  await sleep(2000);
  check(!(await api(`/api/cprojects/${pid}`)).project.threads.some((x) => x.title === "Clear it"), "session commands like /clear can't be handed to a thread");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const [label, vp, scheme] of [
    ["desktop", { width: 1400, height: 860 }, "light"],
    ["desktop-dark", { width: 1400, height: 860 }, "dark"],
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    const phone = label === "phone";
    console.log(`thread composer, ${label}`);
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${pid}&t=${t.id}`);
    const ta = page.locator(".pjp-composer textarea");
    await ta.waitFor({ timeout: 15_000 });
    await ta.click();
    await ta.pressSequentially("/");
    const menu = page.locator(".pjp-composer .slash-menu");
    await menu.waitFor({ timeout: 5_000 });
    const names = await menu.locator(".cm-label").allInnerTexts();
    check(["btw", "claude-ui:why", "ship", "compact"].every((x) => names.includes(x)) && !names.includes("clear"), "typing / lists the thread's commands (plus /btw and /claude-ui:why)", names);
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}.png`) });
    await ta.pressSequentially("comp");
    check((await menu.locator(".cm-label").first().innerText()) === "compact", "typing filters the list");
    await page.keyboard.press("Enter");
    check((await ta.inputValue()) === "/compact ", "Enter picks the command", await ta.inputValue());
    await ta.fill("");
    await ta.pressSequentially("/ship");
    check((await menu.locator(".cm-label").first().innerText()) === "ship", "a command typed in full comes before longer ones (ship before ship-it)");
    await idle(t.id);
    const k = threadPrompts().length;
    await ta.pressSequentially(` ui ${label}`);
    if (phone) await page.locator(".pjp-composer .pjp-send").tap();
    else await page.keyboard.press("Enter");
    const got = await until(() => threadPrompts()[k], 15_000, "thread gets the command");
    check(got.prompt === `/ship ui ${label}`, "sending runs it in the thread", got.prompt.slice(0, 200));
    await ctx.close();

    console.log(`project chat, ${label}`);
    const ctx2 = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx2.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page2 = await ctx2.newPage();
    await page2.goto(`${base}/#p=${pid}`);
    const box = page2.locator(".pj-composer-box textarea");
    await box.waitFor({ timeout: 15_000 });
    await box.click();
    await box.pressSequentially("/");
    const menu2 = page2.locator(".pj-composer-box .slash-menu");
    await menu2.waitFor({ timeout: 5_000 });
    const names2 = await menu2.locator(".cm-label").allInnerTexts();
    check(["claude-ui:why", "model", "ship"].every((x) => names2.includes(x)) && !names2.includes("compact") && !names2.includes("btw"), "project chat lists skills, /claude-ui:why and /model", names2);
    await menu2.locator("button", { hasText: /^ship$/ }).hover();
    if (shots) await page2.screenshot({ path: path.join(shots, `chat-${label}.png`) });
    if (!phone) check(await page2.locator(".pj-composer-box .cmd-tip").innerText().then((x) => x.includes("hands this to a thread")), "the tip says a thread runs it");
    await ctx2.close();
  }

  console.log("project chat: /model");
  {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${pid}`);
    const box = page.locator(".pj-composer-box textarea");
    await box.waitFor({ timeout: 15_000 });
    await box.fill("/model haiku");
    await box.press("Escape");
    await box.press("Enter");
    await until(async () => (await api(`/api/cprojects/${pid}`)).project.settings.models.coordinator.model === "haiku", 10_000, "coordinator model");
    check(true, "/model in the project chat switches the coordinator's model");
    check(await until(async () => (await box.inputValue()) === "", 5_000, "box cleared").catch(() => false), "and clears the box");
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
