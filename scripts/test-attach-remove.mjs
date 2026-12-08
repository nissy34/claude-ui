#!/usr/bin/env node
// Every composer that takes attachments lets you take one back off before sending: the normal chat
// composer, a project thread's composer and the project chat box. A file chip with a long name still
// shows its ✕ (the name shortens instead), the ✕ works by click/tap and by keyboard (Tab to it, Enter),
// and picture thumbnails have the same remove button. Desktop and phone. Uses the fake CLI.
// Run: node scripts/test-attach-remove.mjs   (SHOTS=<dir> saves screenshots)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-attrm-"));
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

const LONG = "TC removal _ Metrics handover and the full migration plan for next quarter.md";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const FILES = [
  { name: LONG, mimeType: "text/markdown", buffer: Buffer.from("# Handover\n" + "x".repeat(6000)) },
  { name: "short.txt", mimeType: "text/plain", buffer: Buffer.from("hi\n") },
  { name: "dot.png", mimeType: "image/png", buffer: PNG },
];

// The ✕ sits inside its chip's visible box (not clipped off by the chip's overflow), with a usable size.
const xVisible = (chip) =>
  chip.evaluate((el) => {
    const x = el.querySelector(".attach-x");
    if (!x) return { ok: false, why: "no button" };
    const c = el.getBoundingClientRect();
    const b = x.getBoundingClientRect();
    return { ok: b.width >= 16 && b.height >= 16 && b.left >= c.left && b.right <= c.right + 0.5, chip: [c.left, c.right], x: [b.left, b.right, b.width, b.height] };
  });

async function exercise(page, scope, label, phone, shots) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator(`${scope} .pj-attach`).click()]);
  await chooser.setFiles(FILES);
  await exerciseLoaded(page, scope, label, phone, shots);
}

async function exerciseLoaded(page, scope, label, phone, shots) {
  await until(async () => (await page.locator(`${scope} .attach:not(.loading)`).count()) === 2 && (await page.locator(`${scope} .thumb:not(.uploading)`).count()) === 1, 10_000, "chips + thumb");
  const longChip = page.locator(`${scope} .attach`, { hasText: "TC removal" });
  const v = await xVisible(longChip);
  check(v.ok, `${label}: the long-named chip still shows its ✕ inside the chip`, v);
  check(/^Remove (\d+-)?TC removal/.test(await longChip.locator(".attach-x").getAttribute("aria-label")), `${label}: the ✕ is labelled with the file's name`);
  if (shots) await page.screenshot({ path: path.join(shots, `${label.replace(/\W+/g, "-")}-before.png`) });

  // Click / tap the ✕ on the long one.
  if (phone) await longChip.locator(".attach-x").tap();
  else await longChip.locator(".attach-x").click();
  await until(async () => (await page.locator(`${scope} .attach`).count()) === 1, 3_000, "long chip removed").then(
    () => check(true, `${label}: ${phone ? "tapping" : "clicking"} ✕ removes the file`),
    () => check(false, `${label}: ${phone ? "tapping" : "clicking"} ✕ removes the file`),
  );

  if (!phone) {
    // Keyboard: focus the remaining chip's ✕ and press Enter.
    const x = page.locator(`${scope} .attach .attach-x`);
    await x.focus();
    const focused = await page.evaluate(() => document.activeElement?.classList.contains("attach-x"));
    check(focused, `${label}: the ✕ takes keyboard focus`);
    await page.keyboard.press("Enter");
    await until(async () => (await page.locator(`${scope} .attach`).count()) === 0, 3_000, "short chip removed").then(
      () => check(true, `${label}: Enter on the focused ✕ removes the file`),
      () => check(false, `${label}: Enter on the focused ✕ removes the file`),
    );
  } else {
    await page.locator(`${scope} .attach .attach-x`).tap();
    await until(async () => (await page.locator(`${scope} .attach`).count()) === 0, 3_000, "short chip removed").catch(() => {});
  }
  // The picture.
  const tx = page.locator(`${scope} .thumb button`);
  check((await tx.count()) === 1 && (await tx.isVisible()), `${label}: the picture thumbnail shows a remove button`);
  if (phone) await tx.tap();
  else await tx.click();
  await until(async () => (await page.locator(`${scope} .thumb`).count()) === 0, 3_000, "thumb removed").then(
    () => check(true, `${label}: the remove button takes the picture off`),
    () => check(false, `${label}: the remove button takes the picture off`),
  );
}

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const { session } = await api("/api/sessions", { method: "POST", body: { cwd: repo, kind: "chat", name: "Attach" } });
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
    // The + menu: pick its upload item, which opens the file picker.
    const item = page.locator(".plus-pop button", { hasText: "Upload or add files" });
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), item.click()]);
    await chooser.setFiles(FILES);
    await exerciseLoaded(page, ".composer", `chat ${label}`, phone, shots);

    console.log(`thread composer (${label})`);
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    await page.locator(".pjp-composer textarea").waitFor({ timeout: 15_000 });
    await exercise(page, ".pjp-composer", `thread ${label}`, phone, shots);

    console.log(`project chat box (${label})`);
    await page.close();
    page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}`);
    await page.locator(".pj-composer-box textarea").waitFor({ timeout: 15_000 });
    await exercise(page, ".pj-composer-box", `project chat ${label}`, phone, shots);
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
