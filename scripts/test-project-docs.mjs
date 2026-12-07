#!/usr/bin/env node
// Project page > Context: a file in the project's library or an artifact a thread published opens
// in a side panel on the project page (full screen on a phone), with a tab per opened item. An HTML
// file's own CSS next to it loads; plain text shows as text. Opening a thread's Changes panel closes it.
// Run: node scripts/test-project-docs.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
import { spawn } from "node:child_process";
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-pdocs-"));
const port = 22000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const repo = path.join(tmp, "projects", "app");
fs.mkdirSync(repo, { recursive: true });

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
const call = (tool, input) => `@@call ${tool} ${JSON.stringify(input)}`;

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const brief = [call("ui__publish_artifact", { content: "# Phase 2 coverage\n\nAll **12** scenarios passed.\n", format: "markdown", title: "Phase 2 coverage" }), call("project__post_message", { text: "Published the coverage report." }), "@@sleep 300"].join("\n");
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "ATP", folders: [repo], prompt: `brainstorm\n${call("project__start_thread", { title: "Brainstorm ATP", brief, new: true })}\n${call("project__post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  const art = await until(async () => (await api(`/api/artifacts?cproject=${project.id}&published=1`)).artifacts[0], 30_000, "published artifact");

  // Library files: a folder with a Markdown note and an HTML page with its own stylesheet, and a log.
  const lib = await api(`/api/cprojects/${project.id}/library`);
  const dir = path.join(lib.root, "brainstorm-atp");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "atp-harness-design.md"), "# Harness design\n\nThe harness replays **TC flows**.\n");
  fs.writeFileSync(path.join(dir, "dry-run.css"), "body { background: rgb(1, 2, 3); }\n");
  fs.writeFileSync(path.join(dir, "atp-dry-run.html"), '<!doctype html><link rel="stylesheet" href="dry-run.css"><h1 id="h">Dry run on 5 flows</h1>');
  fs.writeFileSync(path.join(lib.root, "run.log"), "step 1 ok\nstep 2 ok\n");
  // Pages that follow the theme (color-scheme: light dark, no background) and pages that don't.
  fs.writeFileSync(path.join(lib.root, "themed.html"), '<!doctype html><style>:root{color-scheme:light dark}</style><h1 id="h">Themed page</h1>');
  fs.writeFileSync(path.join(lib.root, "plain.html"), '<!doctype html><h1 id="h">Plain page</h1>');

  console.log("Library URLs");
  const files = (await api(`/api/cprojects/${project.id}/library`)).files;
  const md = files.find((f) => f.path.endsWith("atp-harness-design.md"));
  check(md?.url?.startsWith(`/lib/${project.id}/`), "library listing gives each file a signed /lib URL", md);
  const r1 = await fetch(base + md.url);
  check(r1.ok && (await r1.text()).includes("Harness design") && !r1.headers.get("content-disposition"), "the URL serves the file inline without a login cookie");
  check(/sandbox/.test(r1.headers.get("content-security-policy") || ""), "served in a CSP sandbox");
  const bad = md.url.replace(/\/lib\/([^/]+)\/[^/]+\//, "/lib/$1/AAAAAAAAAAAAAAAAAAAAAA/");
  check((await fetch(base + bad)).status === 404, "a wrong signature is refused");
  const escape = md.url.replace(/\/[^/]+\/[^/]+$/, "/..%2F..%2Fproject.json");
  check((await fetch(base + escape)).status === 404, "a path outside the library is refused");
  const log = await fetch(base + files.find((f) => f.path === "run.log").url);
  check((log.headers.get("content-type") || "").startsWith("text/plain"), "a .log is served as text", log.headers.get("content-type"));

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const [label, vp, scheme] of [
    ["desktop-dark", { width: 1400, height: 860 }, "dark"],
    ["desktop-light", { width: 1400, height: 860 }, "light"],
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    console.log(label);
    const phone = label === "phone";
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&tab=context`);
    const ctxTab = page.locator(".pjp-ctx");
    await ctxTab.waitFor({ timeout: 15_000 });
    const panel = page.locator(".side-panel.pj-docs");

    // An artifact a thread published.
    await ctxTab.locator(".pjp-ctx-row", { hasText: "Phase 2 coverage" }).click();
    await panel.locator(".art-doc .md h1").waitFor({ timeout: 10_000 });
    check((await panel.locator(".art-doc").innerText()).includes("scenarios passed"), `${label}: the artifact opens in the side panel`);
    if (phone) check(await panel.evaluate((el) => el.getBoundingClientRect().width >= 389), `${label}: the panel covers the screen`);
    else {
      // It opens with the thread that made it beside it; going back returns to the Context tab.
      check((await page.locator(".pjp-crumb-title").innerText()) === "Brainstorm ATP" && (await page.locator(".pjp-crumbs button.linklike").innerText()) === "Context", `${label}: the thread that published it opens beside it`);
      check(await page.locator(".pj-right .pjp-composer textarea").isVisible(), `${label}: with its composer`);
    }
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-artifact.png`) });
    if (!phone) {
      await page.locator(".pjp-crumbs button.linklike").click();
      await ctxTab.waitFor({ timeout: 5_000 });
      const onRow = await ctxTab.locator(".pjp-ctx-row.on", { hasText: "Phase 2 coverage" }).waitFor({ timeout: 5_000 }).then(() => true, () => false);
      check(onRow, `${label}: back on Context, its row shows as open`);
    }

    // A library file in a folder: open the folder, then the HTML page.
    if (phone) await panel.locator('button[title="Close panel"]').click();
    if (await page.locator(".pjp-crumbs").count()) await page.locator(".pjp-crumbs button.linklike").click();
    const folder = ctxTab.locator(".pjp-ctx-row", { hasText: "brainstorm-atp" });
    if (!(await ctxTab.locator(".pjp-ctx-row", { hasText: "atp-dry-run.html" }).count())) await folder.click();
    await ctxTab.locator(".pjp-ctx-row", { hasText: "atp-dry-run.html" }).click();
    const frame = page.frameLocator(".side-panel.pj-docs iframe.art-frame");
    await frame.locator("#h").waitFor({ timeout: 10_000 });
    const bg = await frame.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor);
    check(bg === "rgb(1, 2, 3)", `${label}: the HTML file opens, with its own CSS`, bg);
    if (!phone) check((await panel.locator(".panel-tab").count()) === 2, `${label}: each opened item gets a tab`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-html.png`) });

    if (phone) await panel.locator('button[title="Close panel"]').click();
    if (await page.locator(".pjp-crumbs").count()) await page.locator(".pjp-crumbs button.linklike").click();
    if (!(await ctxTab.locator(".pjp-ctx-row", { hasText: "atp-harness-design.md" }).count())) await folder.click();
    await ctxTab.locator(".pjp-ctx-row", { hasText: "atp-harness-design.md" }).click();
    await panel.locator(".art-doc .md").waitFor({ timeout: 10_000 });
    check((await panel.locator(".art-doc").innerText()).includes("replays TC flows"), `${label}: a Markdown file renders`);
    if (phone) await panel.locator('button[title="Close panel"]').click();
    if (await page.locator(".pjp-crumbs").count()) await page.locator(".pjp-crumbs button.linklike").click();
    await ctxTab.locator(".pjp-ctx-row", { hasText: "run.log" }).click();
    await panel.locator(".art-text").waitFor({ timeout: 10_000 });
    const logText = await until(async () => { const x = await panel.locator(".art-text").innerText(); return x.includes("step 2") && x; }, 5_000, "log text").catch(() => panel.locator(".art-text").innerText());
    check(logText.includes("step 2 ok"), `${label}: a log file shows as text`, logText);
    if (!phone) check((await page.locator(".pj-left > .pj-docs-pop > .pj-docs").count()) === 1 && (await page.locator(".pj-right").count()) === 1, `${label}: the panel is a popup over the project chat, the right column stays`);

    // Text stays readable: what the page paints behind its text contrasts with the text, in either theme.
    for (const name of ["themed.html", "plain.html"]) {
      if (phone) await panel.locator('button[title="Close panel"]').click();
      await ctxTab.locator(".pjp-ctx-row", { hasText: name }).click();
      await page.frameLocator(".side-panel.pj-docs iframe.art-frame").locator("#h").waitFor({ timeout: 10_000 });
      await page.waitForTimeout(300);
      // Just the heading's box, so only the heading text and what's painted behind it count.
      const fb = await panel.locator("iframe.art-frame").boundingBox();
      const hb = await page.frameLocator(".side-panel.pj-docs iframe.art-frame").locator("#h").evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: Math.min(r.width, 300), height: r.height }; });
      const shot = await page.screenshot({ clip: { x: fb.x + hb.x, y: fb.y + hb.y, width: hb.width, height: hb.height } });
      const { width, height, px } = await page.evaluate(async (b64) => {
        const img = new Image();
        img.src = "data:image/png;base64," + b64;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.width; c.height = img.height;
        const g = c.getContext("2d");
        g.drawImage(img, 0, 0);
        return { width: img.width, height: img.height, px: Array.from(g.getImageData(0, 0, img.width, img.height).data) };
      }, shot.toString("base64"));
      let lo = 255, hi = 0;
      for (let i = 0; i < px.length; i += 4) { const l = (px[i] + px[i + 1] + px[i + 2]) / 3; lo = Math.min(lo, l); hi = Math.max(hi, l); }
      check(hi - lo > 150, `${label}: ${name} text is readable (contrast ${Math.round(hi - lo)})`, { width, height, lo, hi });
      if (shots) await page.screenshot({ path: path.join(shots, `${label}-${name}.png`) });
    }

    await panel.locator('button[title="Close panel"]').click();
    await page.waitForTimeout(200);
    check((await page.locator(".side-panel").count()) === 0, `${label}: ✕ closes the panel`);
    if (!phone) check((await page.locator(".pj-docs-pop").count()) === 0, `${label}: the popup is gone`);

    if (!phone) {
      // Only one side panel: opening the thread's Changes panel closes the file panel.
      await ctxTab.locator(".pjp-ctx-row", { hasText: "run.log" }).click();
      await panel.waitFor({ timeout: 5_000 });
      await page.goto(`${base}/#p=${project.id}&t=${t.id}`);
      await page.locator(".pjp-head button[title^='Changes']").click();
      await page.waitForTimeout(300);
      check((await page.locator(".side-panel").count()) === 1 && (await page.locator(".side-panel.pj-docs").count()) === 0, `${label}: the thread's panel replaces the file panel`);
    }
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
