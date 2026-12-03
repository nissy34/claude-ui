#!/usr/bin/env node
// The checklist and PR bar pinned above the composer, with the fake CLI and fake gh.
// A project thread and a regular chat each link to a PR on another branch (the folder's own branch
// has no PR), so the bar shows the linked PR; its CI dropdown lists the checks.
// Run: node scripts/test-pr-bar.mjs   (SHOTS=<dir> also saves screenshots; CHROMIUM_PATH picks the browser)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-prbar-"));
const port = 20000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "streamer");
fs.mkdirSync(repo, { recursive: true });
const git = (...a) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], {
    cwd: repo,
  });
git("init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "README.md"), "# streamer\n");
git("add", ".");
git("commit", "-qm", "init");
git(
  "remote",
  "add",
  "origin",
  "https://github-chf01.example.com/hyperscale/hyperscale-ui-streamer.git",
);
const PR =
  "https://github-chf01.example.com/hyperscale/hyperscale-ui-streamer/pull/1494";
// The project's second folder: another repo the thread changes too.
const repo2 = path.join(tmp, "projects", "scaler");
fs.mkdirSync(repo2, { recursive: true });
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo2 });
execFileSync(
  "git",
  ["remote", "add", "origin", "https://github-chf01.example.com/hyperscale/uiscaler.git"],
  { cwd: repo2 },
);

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: "pw",
  CW_DATA_DIR: path.join(tmp, "data"),
  CW_PROJECTS_ROOT: path.join(tmp, "projects"),
  CW_CLAUDE_BIN: path.join(here, "fake-claude.mjs"),
  CW_GH_BIN: path.join(here, "fake-gh.mjs"),
  FAKE_GH_MODE: "none",
  CW_BROWSER: "0",
  CW_AUTO_TITLES: "0",
  CW_PROJECT_BATCH_QUIET_MS: "300",
  CW_PROJECT_BATCH_MAX_MS: "1500",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
};
for (const k of [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
])
  delete env[k];

let failures = 0;
const check = (cond, msg, extra) => {
  if (!cond) failures++;
  console.log(
    `  ${cond ? "ok  " : "FAIL"} ${msg}`,
    !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 400) : "",
  );
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = "";
async function api(p, opts = {}) {
  const res = await fetch(base + p, {
    method: opts.method || "GET",
    headers: { "content-type": "application/json", cookie },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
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
const call = (tool, input) =>
  `@@call project__${tool} ${JSON.stringify(input)}`;

const server = spawn(
  process.execPath,
  [path.join(here, "..", "server", "index.js")],
  { env, stdio: ["ignore", "pipe", "pipe"] },
);
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "pw" }),
  });
  cookie = res.headers.get("set-cookie").split(";")[0];

  console.log("A thread that pushes to a PR on another branch");
  const steps = [
    { step: "Read the review comments on #1494", status: "completed" },
    { step: "Fix the Pods query", status: "completed" },
    { step: "Push to the PR branch", status: "in_progress" },
    { step: "Reply to the reviewer", status: "pending" },
  ];
  const brief = [
    call("update_checklist", { title: "Address review on #1494", steps }),
    // Mentioning or reading another PR doesn't put it on the bar; checking out #1494 does.
    "@@say It isn't related: https://github-chf01.example.com/hyperscale/hyperscale-ui-streamer/pull/1493 was replaced.",
    "@@bash gh pr checkout 1494",
    "@@bash gh pr edit 1530 --add-label ready",
    `@@bash cd ${repo2} && gh pr ready 77`,
    call("post_message", {
      kind: "progress",
      text: `Pushed the fix to ${PR}.`,
    }),
    "@@sleep 300",
  ].join("\n");
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: {
      name: "Streamer",
      folders: [repo, repo2],
      prompt: `review it\n${call("start_thread", { title: "Address review comments", brief, new: true })}\n${call("post_message", { text: "on it" })}`,
    },
  });
  const t = await until(
    async () =>
      (await api(`/api/cprojects/${project.id}`)).project.threads.find(
        (x) => x.prs?.some((y) => y.number === 1494),
      ),
    30_000,
    "thread PR",
  );
  check(
    t.prs.find((y) => y.number === 1494).linked &&
      t.prs.find((y) => y.number === 1494).head === "multisession",
    "the thread shows the PR it linked to (its own branch has none)",
    t.prs,
  );
  check(t.checklist?.steps?.length === 4, "the thread has its checklist");
  const t2 = await until(
    async () =>
      (await api(`/api/cprojects/${project.id}`)).project.threads.find(
        (x) => x.prs?.length === 3,
      ),
    15_000,
    "all thread PRs",
  );
  check(
    JSON.stringify(t2.prs.map((x) => x.number)) === "[77,1530,1494]" &&
      t2.prs[0].url.includes("/uiscaler/pull/77"),
    "a thread with PRs in two repos keeps all of them, newest first",
    t2.prs,
  );

  console.log("A regular chat that linked a PR");
  const { session } = await api("/api/sessions", {
    method: "POST",
    body: { cwd: repo, kind: "chat" },
  });

  const exe =
    process.env.CHROMIUM_PATH ||
    (fs.existsSync("/opt/pw-browsers/chromium")
      ? "/opt/pw-browsers/chromium"
      : undefined);
  browser = await chromium.launch({
    executablePath: exe,
    args: ["--no-sandbox"],
  });
  const shots = process.env.SHOTS;
  for (const [label, vp, scheme] of [
    ["desktop-light", { width: 1400, height: 860 }, "light"],
    ["desktop-dark", { width: 1400, height: 860 }, "dark"],
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    const ctx = await browser.newContext({
      viewport: vp,
      deviceScaleFactor: shots ? 2 : 1,
      colorScheme: scheme,
      isMobile: label === "phone",
      hasTouch: label === "phone",
    });
    await ctx.addCookies([
      {
        name: cookie.split("=")[0],
        value: cookie.split("=").slice(1).join("="),
        url: base,
      },
    ]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    check(
      (await page.locator(".pjp-dock .prbar").count()) === 3 ||
        (await page
          .locator(".pjp-dock .prbar")
          .nth(2)
          .waitFor({ timeout: 10_000 })
          .then(() => true, () => false)),
      `${label}: one PR bar row per PR`,
    );
    const bar = page.locator(".pjp-dock .prbar").filter({ hasText: "#1494" });
    await bar.waitFor({ timeout: 15_000 });
    check(
      (await bar.innerText()).includes("#1494") &&
        (await bar.innerText()).includes("multisession") &&
        (await bar.innerText()).includes("+1"),
      `${label}: thread PR bar shows number, branch and size`,
    );
    const cl = page.locator(".pjp-dock .pjp-cl.pinned");
    check(
      (await cl.count()) === 1 &&
        (await page.locator(".pjp-thread .pjp-cl").count()) === 0,
      `${label}: checklist is pinned above the composer, not in the feed`,
    );
    if (shots)
      await page.screenshot({ path: path.join(shots, `thread-${label}.png`) });
    await bar.locator(".prbar-ci").click();
    await page.locator(".prbar-checks li").first().waitFor({ timeout: 10_000 });
    check(
      (await page.locator(".prbar-checks li").count()) === 2,
      `${label}: CI dropdown lists the checks`,
    );
    if (shots)
      await page.screenshot({
        path: path.join(shots, `thread-ci-${label}.png`),
      });
    await page.keyboard.press("Escape");
    await cl.locator(".pjp-cl-head").click();
    check(
      (await page.locator(".pjp-dock .pjp-cl-step").count()) === 0,
      `${label}: checklist folds to one line`,
    );
    if (shots && label === "desktop-light")
      await page.screenshot({ path: path.join(shots, `thread-folded.png`) });

    if (label === "desktop-light") {
      await page.goto(`${base}/#s=${session.id}`);
      const ta = page
        .locator(".composer textarea, .composer [contenteditable]")
        .first();
      await ta.waitFor({ timeout: 10_000 });
      await ta.click();
      await page.keyboard.type(`@@say Opened ${PR}`);
      await page.keyboard.press("Enter");
      const cbar = page.locator(".chat-prbar .prbar");
      await cbar.waitFor({ timeout: 20_000 });
      check(
        (await cbar.innerText()).includes("#1494"),
        "chat: PR bar shows the PR the chat linked to",
      );
      await cbar.locator(".prbar-x").click();
      check(
        (await page.locator(".chat-prbar .prbar").count()) === 0,
        "chat: × hides the bar",
      );
      await page.evaluate(() => localStorage.removeItem("prbar-dismissed"));
      await page.reload();
      await page.locator(".chat-prbar .prbar").waitFor({ timeout: 20_000 });
      // The Details panel's PR card names the PR's repo, like the bar does.
      const railBtn = page.locator('button[title="Session details"]');
      if ((await railBtn.getAttribute("aria-pressed")) !== "true") await railBtn.click();
      const cardTitle = page.locator(".pr-card .pr-repo").first();
      await cardTitle.waitFor({ timeout: 15_000 });
      check(
        (await cardTitle.innerText()) === "hyperscale-ui-streamer" &&
          (await page.locator(".pr-card .pr-title").first().getAttribute("title")).startsWith("hyperscale-ui-streamer#1494"),
        "chat: Details PR card names the repo",
        await cardTitle.innerText(),
      );
      if (shots)
        await page.locator(".pr-card").first().screenshot({
          path: path.join(shots, `details-card-desktop-light.png`),
        });
      if (shots)
        await page.screenshot({
          path: path.join(shots, `chat-desktop-light.png`),
        });
    }
    await ctx.close();
  }

  console.log("A list left mid-way doesn't look busy");
  {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 }, deviceScaleFactor: shots ? 2 : 1, colorScheme: "light" });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const cl = page.locator(".pjp-dock .pjp-cl.pinned");
    await cl.waitFor({ timeout: 15_000 });
    check(
      (await page.locator(".pjp-dock .pjp-cl.still").count()) === 1 &&
        (await page.locator(".pjp-cl-note").innerText()).includes("Not running now"),
      "idle thread: the in-progress step doesn't spin and the list says it isn't running",
    );
    if (shots) await page.screenshot({ path: path.join(shots, "checklist-idle.png") });
    await api(`/api/cprojects/${project.id}/threads/${t.id}/resolve`, { method: "POST" });
    await page.locator(".pjp-dock .pjp-cl.closed").waitFor({ timeout: 10_000 });
    const head = await cl.locator(".pjp-cl-title").innerText();
    check(head.includes("Resolved with 2 steps not checked off"), "resolved thread: the list folds and says 2 steps were left open", head);
    if (shots) await page.screenshot({ path: path.join(shots, "checklist-resolved.png") });
    await cl.locator(".pjp-cl-head").click();
    check((await page.locator(".pjp-cl-note").innerText()).includes("resolved without checking"), "resolved thread: opened list explains it");
    if (shots) await page.screenshot({ path: path.join(shots, "checklist-resolved-open.png") });
    await ctx.close();
  }
} catch (e) {
  failures++;
  console.log("  FAIL", e.message);
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
