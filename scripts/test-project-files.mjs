#!/usr/bin/env node
// Any file (not only pictures) in a project thread's composer and the project chat box: paste, drop,
// or the attach button. Each shows as a chip, is saved to library/uploads under its own name, shows
// as a chip in the sent bubble (downloads from the library), and its path reaches the thread's Claude.
// The coordinator gets the text of small text files with its wake. Uses the fake CLI.
// Run: node scripts/test-project-files.mjs   (SHOTS=<dir> saves screenshots)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pfiles-"));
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


const HTML = "<!doctype html><title>Report</title><h1>Quarterly report</h1>\n";
const MD = "# Notes\n\nThe launch is on Friday.\n";
const lib = () => path.join(env.CW_DATA_DIR);
const findFile = (dir, name) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const f = findFile(p, name);
      if (f) return f;
    } else if (e.name === name) return p;
  }
  return null;
};
const drop = (box, files) =>
  box.evaluate((el, files) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([f.text], f.name, { type: f.type }));
    el.dispatchEvent(new DragEvent("dragover", { dataTransfer: dt, bubbles: true, cancelable: true }));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, files);
const paste = (box, files) =>
  box.evaluate((el, files) => {
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([f.text], f.name, { type: f.type }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, files);

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const brief = call("post_message", { kind: "result", text: "Send me the files." });
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Files", folders: [repo], prompt: `review my files\n${call("start_thread", { title: "Review files", brief, new: true })}\n${call("post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  await until(async () => !(await api(`/api/cprojects/${project.id}`)).project.threads[0].busy && prompts().length >= 2, 30_000, "thread's first turn");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const newCtx = async (vp, phone, scheme = "light") => {
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    return ctx;
  };

  for (const [label, vp] of [
    ["desktop", { width: 1400, height: 860 }],
    ["phone", { width: 390, height: 844 }],
  ]) {
    console.log(`thread composer (${label})`);
    const phone = label === "phone";
    const ctx = await newCtx(vp, phone);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
    const box = page.locator(".pjp-composer textarea");
    await box.waitFor({ timeout: 15_000 });
    const before = prompts().length;
    if (phone) {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator(".pjp-composer .pj-attach").click()]);
      check(!(await chooser.element().getAttribute("accept")), "the picker is not limited to pictures");
      await chooser.setFiles([{ name: "report.html", mimeType: "text/html", buffer: Buffer.from(HTML) }]);
    } else {
      await drop(box, [{ name: "report.html", type: "text/html", text: HTML }]);
      await paste(box, [{ name: "data.csv", type: "text/csv", text: "a,b\n1,2\n" }]);
    }
    const n = phone ? 1 : 2;
    await until(async () => (await page.locator(".pjp-composer .attach:not(.loading)").count()) === n, 10_000, "file chips uploaded");
    check(true, `${n} file chip(s) show in the composer and finish uploading`);
    check((await page.locator(".pjp-composer .attach").first().innerText()).includes("report"), "the chip shows the file's name");
    if (!phone) await box.fill("what do you think of these?");
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-composer.png`) });
    const send = page.locator(".pjp-composer .pjp-send");
    check(await send.isEnabled(), "Send is enabled (files alone are enough)");
    await send.click();
    await until(async () => (await page.locator(".pjp-composer .attach").count()) === 0, 5_000, "chips cleared");
    const last = page.locator(".pjp-thread .pjp-msg.user").last();
    const ok = await until(async () => (await last.locator(".attach").count()) === n && (await last.innerText()).includes(phone ? "2-report.html" : "data.csv"), 10_000, "sent chips").catch(() => false);
    check(ok, "the sent bubble shows the file chip(s)", await page.locator(".pjp-thread .pjp-msg.user").last().innerText().catch(() => ""));
    check(!(await page.locator(".pjp-thread .pjp-msg.user .pjp-bubble").last().innerText()).includes("Attached files"), "the bubble hides the raw path list");
    const href = await page.locator(".pjp-thread .pjp-msg.user").last().locator("a.attach").first().getAttribute("href");
    const got = await fetch(base + href, { headers: { cookie } }).then((r) => r.text());
    check(got === HTML, "the chip downloads the file from the library", got.slice(0, 80));
    const p = await until(() => prompts().slice(before).find((x) => x.sessionId && /Attached files:/.test(x.prompt)), 20_000, "the thread's Claude gets the message");
    const m = /Attached files:\n- (\S*\/library\/uploads\/[^\n]*report\.html)/.exec(p.prompt);
    check(m, "the wake lists the file's library path under its own name", p.prompt.slice(-300));
    check(m && fs.readFileSync(m[1], "utf8") === HTML, "the file on disk has the uploaded bytes");
    await sleep(800);
    if (shots) await page.screenshot({ path: path.join(shots, `thread-${label}-sent.png`) });
    await ctx.close();
  }

  console.log("project chat box: a file and a picture together");
  {
    const ctx = await newCtx({ width: 1400, height: 860 }, false);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}`);
    const box = page.locator(".pj-composer-box textarea");
    await box.waitFor({ timeout: 15_000 });
    const before = prompts().length;
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator(".pj-composer-box .pj-attach").click()]);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    await chooser.setFiles([
      { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from(MD) },
      { name: "dot.png", mimeType: "image/png", buffer: png },
    ]);
    await until(async () => (await page.locator(".pj-composer-box .attach:not(.loading)").count()) === 1 && (await page.locator(".pj-composer-box .thumb:not(.uploading)").count()) === 1, 10_000, "chip + thumbnail");
    check(true, "the chat box shows a chip for the file and a thumbnail for the picture");
    await box.fill("read my notes");
    if (shots) await page.screenshot({ path: path.join(shots, "project-chat-composer.png") });
    await page.locator(".pj-composer-box .pjp-send").click();
    const p = await until(() => prompts().slice(before).find((x) => /attached-file/.test(x.prompt)), 20_000, "coordinator wake");
    check(p.prompt.includes("The launch is on Friday."), "the coordinator gets the text of the attached file with its wake", p.prompt.slice(-400));
    check(p.images === 1, "and still gets the picture inline", p);
    await page.locator(".pj-msg .attach, .pjp-msg .attach").last().waitFor({ timeout: 10_000 }).catch(() => {});
    check((await page.locator("a.attach", { hasText: "notes.md" }).count()) >= 1, "the sent message shows a notes.md chip");
    await sleep(800);
    if (shots) await page.screenshot({ path: path.join(shots, "project-chat-sent.png") });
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
