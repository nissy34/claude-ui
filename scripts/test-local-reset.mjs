#!/usr/bin/env node
// Usage-limit reset times the CLI writes in the server's timezone ("resets 12:10pm (UTC)") show in
// the browser's timezone: unit checks of localizeResets, then a chat (reply text and the failed turn's
// error) and a project chat ("couldn't finish" notice), on desktop and phone, in Asia/Jerusalem.
// Run: node scripts/test-local-reset.mjs   (SHOTS=<dir> saves screenshots; needs `npm run build`)
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (cond, msg, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}`, !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 400) : "");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- unit
console.log("localizeResets:");
const mod = path.join(here, "..", "web", "src", "chat", "localTime.js");
const run = (tz, texts) =>
  JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", `import { localizeResets as L } from ${JSON.stringify("file://" + mod)}; const now = Date.UTC(2026, 11, 6, 11, 0); console.log(JSON.stringify(${JSON.stringify(texts)}.map((t) => L(t, now))));`], { env: { ...process.env, TZ: tz } }).toString(),
  );
const cases = [
  ["You've hit your 5-hour limit · resets 12:10pm (UTC)", "You've hit your 5-hour limit · resets 2:10pm", "You've hit your 5-hour limit · resets 4:10am"],
  ["resets 12pm (UTC)", "resets 2pm", "resets 4am"],
  ["You've used 90% of your weekly limit · resets Dec 9, 4pm (Etc/UTC)", "You've used 90% of your weekly limit · resets Dec 9, 6pm", "You've used 90% of your weekly limit · resets Dec 9, 8am"],
  ["resets Jan 2, 2027, 4:30pm (America/New_York)", "resets Jan 2, 2027, 11:30pm", "resets Jan 2, 2027, 1:30pm"],
  ["resets Jan 2, 4pm (UTC)", "resets Jan 2, 2027, 6pm", "resets Jan 2, 2027, 8am"],
  ["resets 3pm (Not/AZone)", "resets 3pm (Not/AZone)", "resets 3pm (Not/AZone)"],
  ["nothing to see", "nothing to see", "nothing to see"],
];
const il = run("Asia/Jerusalem", cases.map((c) => c[0]));
const la = run("America/Los_Angeles", cases.map((c) => c[0]));
cases.forEach((c, i) => {
  check(il[i] === c[1], `Jerusalem: ${c[0]}`, il[i]);
  check(la[i] === c[2], `Los Angeles: ${c[0]}`, la[i]);
});

// ---------------------------------------------------------------- UI
if (!fs.existsSync(path.join(here, "..", "dist", "index.html"))) {
  console.error("dist/ is missing: run `npm run build` first");
  process.exit(1);
}
const { chromium } = await import("playwright-core");
const exe = process.env.CHROMIUM_PATH || (fs.existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);
const shots = process.env.SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-reset-"));
const port = 23000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "app");
fs.mkdirSync(repo, { recursive: true });
const env = {
  ...process.env,
  TZ: "UTC", // the server (and the CLI) in UTC, the browser in Jerusalem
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

async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// 12:10pm UTC is 2:10pm in Jerusalem (UTC+2 in December).
const LIMIT = "You've hit your 5-hour limit · resets 12:10pm (UTC)";
const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const api = async (p, body) => {
    const r = await fetch(base + p, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", cookie }, body: body ? JSON.stringify(body) : undefined });
    return r.json();
  };
  const { project } = await api("/api/cprojects", { name: "Limits", folders: [repo], prompt: `go\n@@fail ${LIMIT}` });
  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });

  for (const [label, vp, phone] of [
    ["desktop", { width: 1280, height: 860 }, false],
    ["phone", { width: 390, height: 844 }, true],
  ]) {
    console.log(`${label}:`);
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, isMobile: phone, hasTouch: phone, timezoneId: "Asia/Jerusalem", colorScheme: "dark" });
    const [cname, ...cval] = cookie.split("=");
    await ctx.addCookies([{ name: cname, value: cval.join("="), url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    // A chat: the reply text and the failed turn's error.
    const { session } = await api("/api/sessions", { cwd: repo, kind: "chat", name: `Limit ${label}` });
    await page.goto(`${base}/#s=${session.id}`);
    const box = page.locator("[contenteditable][data-placeholder]").first();
    await box.waitFor({ timeout: 10_000 });
    await box.click();
    await page.keyboard.type("hi");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type(`@@say Weekly: resets Dec 9, 4pm (UTC)`);
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type(`@@fail ${LIMIT}`);
    if (phone) await page.locator("button.send").click();
    else await page.keyboard.press("Enter");
    const err = page.locator(".turn-end.err").first();
    await err.waitFor({ timeout: 20_000 });
    const errText = await err.textContent();
    check(errText.includes("resets 2:10pm") && !errText.includes("UTC"), "a failed turn shows the reset in the browser's time", errText);
    const reply = await page.locator(".msg, .md").filter({ hasText: "Weekly:" }).last().textContent();
    check(reply.includes("resets Dec 9, 6pm") && !reply.includes("UTC"), "reply text shows it too", reply);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-chat.png`) });

    // The project chat's "couldn't finish" notice.
    await page.goto(`${base}/#p=${project.id}`);
    const notice = page.locator(".pj-notice.warn").filter({ hasText: "couldn't finish" }).first();
    const seen = await notice.waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
    const nText = seen ? await notice.textContent() : "";
    check(seen && nText.includes("resets 2:10pm") && !nText.includes("UTC"), "project chat's couldn't finish notice shows it in the browser's time", nText);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-project.png`) });
    check(errors.length === 0, "no page errors", errors);
    await ctx.close();
  }
} catch (e) {
  failures++;
  console.log("FAIL", e.message);
} finally {
  await browser?.close();
  server.kill();
  await sleep(300);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
}
console.log(failures ? `${failures} failed` : "all passed");
process.exit(failures ? 1 : 0);
