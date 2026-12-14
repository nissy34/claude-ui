#!/usr/bin/env node
// Several questions at once (AskUserQuestion with 2–4 questions), like Claude Code: one question at a
// time ("Question 2 of 3"), tabs to jump back, a single pick moves on, a review step, and every answer
// goes back to Claude together in one reply. A single question stays one screen with Submit.
// Covers a regular chat (desktop and phone) and a project thread. Uses the fake CLI.
// Run: node scripts/test-questions.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-questions-"));
const port = 23000 + Math.floor(Math.random() * 1000);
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
const asked = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.asked === "AskUserQuestion") : []);

const QS = {
  questions: [
    { question: "Which database should the app use?", header: "Database", multiSelect: false, options: [
      { label: "Postgres", description: "Relational, what the team already runs" },
      { label: "SQLite", description: "A file, no server" },
      { label: "MongoDB", description: "Documents" },
    ] },
    { question: "Which platforms should it ship on first?", header: "Platforms", multiSelect: true, options: [
      { label: "Web", description: "Any browser" },
      { label: "iOS", description: "iPhone and iPad" },
      { label: "Android", description: "Phones" },
    ] },
    { question: "How should sign-in work?", header: "Sign-in", multiSelect: false, options: [
      { label: "Email link", description: "No passwords" },
      { label: "Google SSO", description: "Company accounts" },
    ] },
  ],
};
const ONE = { questions: [{ question: "Tabs or spaces?", header: "Indent", multiSelect: false, options: [{ label: "Tabs", description: "" }, { label: "Spaces", description: "" }] }] };

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
const shots = process.env.SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
const shot = (page, name) => shots && page.screenshot({ path: path.join(shots, `${name}.png`) });

/** Answer the three questions in a card; returns nothing. Checks the stepper on the way. */
async function walk(page, card, tag) {
  await card.waitFor({ timeout: 20_000 });
  check((await card.locator(".qcount").innerText()).toLowerCase().includes("question 1 of 3"), `${tag}: starts on Question 1 of 3`);
  check((await card.locator(".question").count()) === 1, `${tag}: only one question shows at a time`);
  check((await card.locator(".qtab").count()) === 4, `${tag}: a tab per question plus Submit`);
  check(await card.locator(".perm-title").innerText().then((t) => t.includes("3 questions")), `${tag}: the title says 3 questions`);
  await shot(page, `${tag}-q1`);
  // A single pick moves on by itself.
  await card.locator(".qopt", { hasText: "SQLite" }).click();
  await until(async () => (await card.locator(".qcount").innerText()).toLowerCase().includes("question 2 of 3"), 3000, "step 2");
  check(true, `${tag}: picking an option on a one-answer question moves to Question 2`);
  check(await card.locator(".qtab").first().evaluate((e) => e.classList.contains("done")), `${tag}: the first tab shows as answered`);
  // Several picks: stays until Next.
  await card.locator(".qopt", { hasText: "Web" }).click();
  await card.locator(".qopt", { hasText: "Android" }).click();
  await sleep(400);
  check((await card.locator(".qcount").innerText()).toLowerCase().includes("question 2 of 3"), `${tag}: a pick-several question waits for Next`);
  await shot(page, `${tag}-q2-multi`);
  // Back keeps the earlier answer.
  await card.locator(".qnav button", { hasText: "Back" }).click();
  check(await card.locator(".qopt.on", { hasText: "SQLite" }).count() === 1, `${tag}: Back shows Question 1 with its answer kept`);
  await card.locator(".qnav button", { hasText: "Next" }).click();
  await card.locator(".qnav button", { hasText: "Next" }).click();
  // Own words with Enter.
  await card.locator(".qother").fill("Magic link plus passkeys");
  await card.locator(".qother").press("Enter");
  await card.locator(".qreview").waitFor({ timeout: 3000 });
  check(true, `${tag}: after the last question comes the review`);
  const rev = await card.locator(".qreview").innerText();
  check(rev.includes("SQLite") && rev.includes("Web, Android") && rev.includes("Magic link plus passkeys"), `${tag}: the review lists every answer`, rev);
  await shot(page, `${tag}-review`);
  // Changing an answer from the review comes back to the review.
  await card.locator(".qreview-row", { hasText: "Which database" }).click();
  await card.locator(".qopt", { hasText: "Postgres" }).click();
  await card.locator(".qreview").waitFor({ timeout: 3000 });
  check((await card.locator(".qreview").innerText()).includes("Postgres"), `${tag}: a change made from the review returns to the review`);
  await card.locator(".qreview-row", { hasText: "Which database" }).click();
  await card.locator(".qopt", { hasText: "SQLite" }).click();
  await card.locator(".qreview").waitFor({ timeout: 3000 });
  check(asked().length === 0 || asked().length === answeredBefore, `${tag}: nothing went to Claude before Submit`);
  await card.locator(".qnav button", { hasText: "Submit answers" }).click();
}
let answeredBefore = 0;

try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];
  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });

  for (const [tag, viewport, mobile] of [["chat-desktop", { width: 1300, height: 900 }, false], ["chat-phone", { width: 390, height: 844 }, true]]) {
    console.log(`A regular chat (${tag})`);
    const { session } = await api("/api/sessions", { method: "POST", body: { cwd: repo, kind: "chat", name: `Stack ${tag}` } });
    await wsChat(session.id, { t: "send", text: `@@ask AskUserQuestion ${JSON.stringify(QS)}` });
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: shots ? 2 : 1, isMobile: mobile, hasTouch: mobile });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#s=${session.id}`);
    const card = page.locator(".perm.ask").first();
    answeredBefore = asked().length;
    await walk(page, card, tag);
    const a = await until(() => asked()[answeredBefore], 10_000, "answer");
    const ans = a.answer?.updatedInput?.answers || {};
    check(a.answer?.behavior === "allow" && ans["Which database should the app use?"] === "SQLite" && ans["Which platforms should it ship on first?"] === "Web, Android" && ans["How should sign-in work?"] === "Magic link plus passkeys", `${tag}: all three answers reach Claude together, in one reply`, a.answer);
    await page.locator(".perm-done", { hasText: "answered" }).first().waitFor({ timeout: 10_000 });
    await ctx.close();
  }

  console.log("A single question stays one screen");
  {
    const { session } = await api("/api/sessions", { method: "POST", body: { cwd: repo, kind: "chat", name: "One" } });
    await wsChat(session.id, { t: "send", text: `@@ask AskUserQuestion ${JSON.stringify(ONE)}` });
    const ctx = await browser.newContext({ viewport: { width: 1300, height: 900 }, deviceScaleFactor: shots ? 2 : 1 });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#s=${session.id}`);
    const card = page.locator(".perm.ask").first();
    await card.waitFor({ timeout: 20_000 });
    check((await card.locator(".qtab").count()) === 0 && (await card.locator(".qcount").count()) === 0, "no tabs or counter for one question");
    const before = asked().length;
    await card.locator(".qopt", { hasText: "Spaces" }).click();
    await sleep(500);
    check(asked().length === before, "a pick alone doesn't send it");
    await card.locator("button", { hasText: "Submit answers" }).click();
    const a = await until(() => asked()[before], 10_000, "answer");
    check(a.answer?.updatedInput?.answers?.["Tabs or spaces?"] === "Spaces", "Submit sends the answer", a.answer);
    await ctx.close();
  }

  console.log("A project thread");
  {
    const { project } = await api("/api/cprojects", { method: "POST", body: { name: "Stack", folders: [repo] } });
    const { thread } = await api(`/api/cprojects/${project.id}/threads`, { method: "POST", body: { title: "Pick the stack", brief: `@@ask AskUserQuestion ${JSON.stringify(QS)}` } });
    for (const [tag, viewport, mobile] of [["thread-desktop", { width: 1400, height: 900 }, false]]) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: shots ? 2 : 1, isMobile: mobile, hasTouch: mobile });
      await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
      const page = await ctx.newPage();
      await page.goto(`${base}/#p=${project.id}&t=${thread.id}`);
      const card = page.locator(".pjp-thread .pjp-perm .perm.ask").first();
      answeredBefore = asked().length;
      await walk(page, card, tag);
      const a = await until(() => asked()[answeredBefore], 10_000, "thread answer");
      const ans = a.answer?.updatedInput?.answers || {};
      check(Object.keys(ans).length === 3 && ans["Which database should the app use?"] === "SQLite", `${tag}: the thread gets all answers together`, a.answer);
      await ctx.close();
    }
  }
} catch (e) {
  failures++;
  console.log("  FAIL", e.stack || e.message);
} finally {
  await browser?.close();
  server.kill();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
