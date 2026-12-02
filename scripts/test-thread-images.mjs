#!/usr/bin/env node
// Pictures in a project thread's composer: paste, drop, or the attach button (the phone's way in).
// Each shows as a thumbnail, is saved to the library, shows in the sent bubble, and reaches the
// thread's Claude as an image block. Also checks the attach button in the project chat box.
// Uses the fake CLI. Run: node scripts/test-thread-images.mjs   (SHOTS=<dir> saves screenshots)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-timages-"));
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

// A small PNG made in the page (a canvas), so no fixture file is needed.
const PNG = async (page, color) =>
  page.evaluate(async (color) => {
    const c = document.createElement("canvas");
    c.width = 120;
    c.height = 80;
    const g = c.getContext("2d");
    g.fillStyle = color;
    g.fillRect(0, 0, 120, 80);
    g.fillStyle = "#fff";
    g.font = "20px sans-serif";
    g.fillText("hello", 30, 48);
    const b = await new Promise((r) => c.toBlob(r, "image/png"));
    return Array.from(new Uint8Array(await b.arrayBuffer()));
  }, color);

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const brief = call("post_message", { kind: "result", text: "Ready for your screenshots." });
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Screens", folders: [repo], prompt: `look at my screens\n${call("start_thread", { title: "Review screenshots", brief, new: true })}\n${call("post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  await until(async () => !(await api(`/api/cprojects/${project.id}`)).project.threads[0].busy && prompts().length >= 2, 30_000, "thread's first turn");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const [label, vp, scheme] of [
    ["desktop", { width: 1400, height: 860 }, "light"],
    ["desktop-dark", { width: 1400, height: 860 }, "dark"],
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    console.log(label);
    const phone = label === "phone";
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const box = page.locator(".pjp-composer textarea");
    await box.waitFor({ timeout: 15_000 });
    const before = prompts().length;

    if (phone) {
      // The attach button opens the picker (photo library / camera on a phone).
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator(".pjp-composer .pj-attach").click()]);
      await chooser.setFiles([{ name: "photo.png", mimeType: "image/png", buffer: Buffer.from(await PNG(page, "#2a7")) }]);
    } else if (label === "desktop") {
      // Paste (Ctrl+V of a screenshot) and a drop.
      const bytes = await PNG(page, "#c53");
      await box.evaluate((el, bytes) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], "shot.png", { type: "image/png" }));
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      }, bytes);
      const bytes2 = await PNG(page, "#36c");
      await box.evaluate((el, bytes) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], "drop.png", { type: "image/png" }));
        el.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
        el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, bytes2);
    } else {
      const bytes = await PNG(page, "#a3c");
      await box.evaluate((el, bytes) => {
        const dt = new DataTransfer();
        dt.items.add(new File([new Uint8Array(bytes)], "shot.png", { type: "image/png" }));
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      }, bytes);
    }
    const n = label === "desktop" ? 2 : 1;
    await until(async () => (await page.locator(".pjp-composer .thumb:not(.uploading)").count()) === n, 10_000, "uploaded thumbnails");
    check(true, `${n} thumbnail(s) show in the thread composer and finish uploading`);
    await box.fill(label === "desktop" ? "what's wrong in these?" : "");
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-composer.png`) });
    const send = page.locator(".pjp-composer .pjp-send");
    check(await send.isEnabled(), "Send is enabled (pictures alone are enough)");
    await send.click();
    await until(async () => (await page.locator(".pjp-composer .thumb").count()) === 0, 5_000, "thumbnails cleared");
    const sent = page.locator(".pjp-thread .pjp-msg.user .sent-image img").last();
    await sent.waitFor({ timeout: 10_000 });
    await until(() => sent.evaluate((el) => el.complete && el.naturalWidth > 0), 10_000, "sent image loads");
    check(true, "the sent bubble shows the picture (served from the library)");
    check(!(await page.locator(".pjp-thread .pjp-msg.user .pjp-bubble").last().innerText()).includes("Attached images"), "the bubble hides the raw path list");
    const p = await until(() => prompts().slice(before).find((x) => x.sessionId && x.images), 20_000, "the thread's Claude gets the message");
    check(p.images === n, `the thread's Claude got ${n} image block(s)`, p);
    check(/Attached images:\n- .*\/library\/.*pasted-/.test(p.prompt), "the wake also lists the library paths", p.prompt.slice(-300));
    await sleep(800);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-sent.png`) });
    await ctx.close();
  }

  console.log("project chat box: attach button");
  {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 860 } });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}`);
    const btn = page.locator(".pj-composer-box .pj-attach");
    await btn.waitFor({ timeout: 15_000 });
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), btn.click()]);
    await chooser.setFiles([{ name: "photo.png", mimeType: "image/png", buffer: Buffer.from(await PNG(page, "#555")) }]);
    await until(async () => (await page.locator(".pj-composer-box .thumb:not(.uploading)").count()) === 1, 10_000, "chat thumbnail");
    check(true, "attach adds a thumbnail in the project chat box");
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
