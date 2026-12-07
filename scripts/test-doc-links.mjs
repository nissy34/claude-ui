#!/usr/bin/env node
// Links inside a Markdown file in the reader resolve from the file's own folder, not the app's address:
// a relative link to another document opens it in the same reader (Back returns), #section links
// scroll inside the document, a/b.md#part opens b and scrolls, images next to the file load, a file
// the reader can't show opens by its signed URL in a new tab, and full https links are untouched.
// Covers /lib (library) files and /raw (published artifact) files, plus resolveDocLink itself.
// Run: node scripts/test-doc-links.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-doclinks-"));
const port = 23000 + Math.floor(Math.random() * 1000);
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

console.log("resolveDocLink");
const { resolveDocLink } = await import("../web/src/chat/docLinks.js");
const L = "/lib/p1/SIG/design/plan.md";
const R = "/raw/s1/SIG/home/me/repo/docs/plan.md";
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
check(eq(resolveDocLink("lld/00-delivery.md", L), { url: "/lib/p1/SIG/design/lld/00-delivery.md", path: "design/lld/00-delivery.md", hash: "" }), "library: a sibling folder", resolveDocLink("lld/00-delivery.md", L));
check(eq(resolveDocLink("../plan/03-messaging.md#part-two", L), { url: "/lib/p1/SIG/plan/03-messaging.md", path: "plan/03-messaging.md", hash: "part-two" }), "library: ../ and a #section");
check(resolveDocLink("../../../../etc/passwd", L).url === "/lib/p1/SIG/etc/passwd", "library: ../ can't climb out of the signed prefix");
check(eq(resolveDocLink("./lld/a b.md", R), { url: "/raw/s1/SIG/home/me/repo/docs/lld/a%20b.md", path: "/home/me/repo/docs/lld/a b.md", hash: "" }), "raw: a sibling with a space");
check(resolveDocLink("/home/me/repo/README.md", R).path === "/home/me/repo/README.md", "raw: an absolute path stays absolute");
check(resolveDocLink("/README.md", L).path === "README.md", "library: / is the library root");
for (const h of ["#goals", "https://example.com/a.md", "mailto:a@b.c", "//cdn.example.com/x.md", ""]) check(resolveDocLink(h, L) === null, `left alone: ${JSON.stringify(h)}`);
check(resolveDocLink("a.md", "/api/other") === null, "only signed file URLs are resolved");

const filler = (n, tag) => Array.from({ length: n }, (_, i) => `Filler paragraph ${tag} ${i + 1} with enough words to take a line of its own in the reader.`).join("\n\n");

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
server.stdout.on("data", (d) => process.env.VERBOSE && process.stdout.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const brief = [call("ui__publish_artifact", { content: "# Coverage\n\nSee [the extra detail](extra.md).\n", format: "markdown", title: "Coverage" }), call("project__post_message", { text: "Published." }), "@@sleep 300"].join("\n");
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Links", folders: [repo], prompt: `go\n${call("project__start_thread", { title: "Write coverage", brief, new: true })}\n${call("project__post_message", { text: "on it" })}` },
  });
  await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  const art = await until(async () => (await api(`/api/artifacts?cproject=${project.id}&published=1`)).artifacts[0], 30_000, "published artifact");
  fs.writeFileSync(path.join(path.dirname(art.path), "extra.md"), "# Extra detail\n\nThe published file's sibling.\n");

  const lib = await api(`/api/cprojects/${project.id}/library`);
  const w = (rel, text) => (fs.mkdirSync(path.dirname(path.join(lib.root, rel)), { recursive: true }), fs.writeFileSync(path.join(lib.root, rel), text));
  w("design/plan.md", [
    "# Plan",
    "[Delivery](lld/00-delivery.md) · [Goals](#goals) · [Messaging part two](../notes/03-messaging.md#part-two) · [Missing](lld/missing.md) · [External](https://example.com/x) · [Script](tools/run.py) · [Archive](bundle.zip)",
    "![logo](img/logo.svg)",
    filler(60, "plan"),
    "## Goals",
    "Ship the delivery layer. See [the delivery details](lld/00-delivery.md).",
    filler(30, "tail"),
  ].join("\n\n"));
  w("design/lld/00-delivery.md", "# Delivery\n\n[Back to plan goals](../plan.md#goals)\n");
  w("notes/03-messaging.md", `# Messaging\n\n${filler(60, "msg")}\n\n## Part two\n\nSecond part body.\n\n${filler(30, "end")}`);
  w("design/tools/run.py", "print('hello from run.py')\n");
  w("design/img/logo.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="red"/></svg>');
  w("design/bundle.zip", "PK not really a zip");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  for (const [label, vp] of [["desktop", { width: 1400, height: 860 }], ["phone", { width: 390, height: 844 }]]) {
    console.log(label);
    const phone = label === "phone";
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    await page.goto(`${base}/#p=${project.id}&tab=context`);
    const ctxTab = page.locator(".pjp-ctx");
    await ctxTab.waitFor({ timeout: 15_000 });
    const panel = page.locator(".side-panel.pj-docs");
    const doc = panel.locator(".art-doc");
    const nameIs = async (n) => until(async () => (await panel.locator(".art-name").innerText()).startsWith(n), 5_000, `reader showing ${n}`).then(() => true, () => false);
    const headingAtTop = async (text) => {
      await page.waitForTimeout(150);
      return doc.evaluate((el, t) => {
        const h = [...el.querySelectorAll("h1,h2,h3")].find((x) => x.textContent.trim() === t);
        if (!h || el.scrollTop < 50) return false;
        const d = h.getBoundingClientRect().top - el.getBoundingClientRect().top;
        return d > -5 && d < 120;
      }, text);
    };
    const appUrl = page.url();

    if (!(await ctxTab.locator(".pjp-ctx-row", { hasText: "plan.md" }).count())) await ctxTab.locator(".pjp-ctx-row", { hasText: "design" }).click();
    await ctxTab.locator(".pjp-ctx-row", { hasText: "plan.md" }).click();
    await doc.locator(".md h1", { hasText: "Plan" }).waitFor({ timeout: 10_000 });
    const backBtn = panel.locator('button[aria-label="Back"]');
    check((await backBtn.count()) === 0, `${label}: no Back button on the file that was opened`);

    const href = await doc.getByRole("link", { name: "Delivery", exact: true }).getAttribute("href");
    check(href.startsWith(`/lib/${project.id}/`) && href.endsWith("/design/lld/00-delivery.md"), `${label}: a relative link points at the file's signed URL`, href);
    check((await doc.locator("a", { hasText: "External" }).getAttribute("href")) === "https://example.com/x" && (await doc.locator("a", { hasText: "External" }).getAttribute("target")) === "_blank", `${label}: a full https link is untouched and opens in a new tab`);
    const imgOk = await until(() => doc.locator("img").evaluate((i) => i.complete && i.naturalWidth > 0), 5_000, "image").catch(() => false);
    check(imgOk, `${label}: an image next to the file loads`);

    await doc.locator("a", { hasText: "Goals" }).click();
    check(await headingAtTop("Goals"), `${label}: a #section link scrolls inside the document`);
    check(page.url() === appUrl, `${label}: ...without changing the app's address`, page.url());

    await doc.locator("a", { hasText: "the delivery details" }).click();
    check(await nameIs("00-delivery.md"), `${label}: a relative link opens the file in the same reader`);
    await doc.locator(".md h1", { hasText: "Delivery" }).waitFor({ timeout: 5_000 });
    check(ctx.pages().length === 1 && page.url() === appUrl, `${label}: no new tab, the app stays where it was`, { pages: ctx.pages().length, url: page.url() });
    check((await backBtn.count()) === 1, `${label}: a Back button appears`);
    check((await panel.locator(".pj-docs-name").innerText()) === "00-delivery.md", `${label}: the reader's title follows the file shown`, await panel.locator(".pj-docs-name").innerText());
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-delivery.png`) });

    await doc.locator("a", { hasText: "Back to plan goals" }).click();
    check(await nameIs("plan.md"), `${label}: ../plan.md#goals opens the plan`);
    await doc.locator(".md h2", { hasText: "Goals" }).waitFor({ timeout: 5_000 });
    check(await headingAtTop("Goals"), `${label}: ...scrolled to its #goals section`);

    await backBtn.click();
    check(await nameIs("00-delivery.md"), `${label}: Back returns to the previous file`);
    await backBtn.click();
    check(await nameIs("plan.md"), `${label}: Back again returns to the file that was opened`);
    await doc.locator(".md h1", { hasText: "Plan" }).waitFor({ timeout: 5_000 });
    check(await headingAtTop("Goals"), `${label}: ...where the reader left it`, await doc.evaluate((el) => el.scrollTop));
    check((await backBtn.count()) === 0, `${label}: Back is gone at the first file`);
    check((await panel.locator(".pj-docs-name").innerText()) === "plan.md", `${label}: ...and the title is the file's again`);

    await doc.locator("a", { hasText: "Messaging part two" }).click();
    check(await nameIs("03-messaging.md"), `${label}: ../notes/03-messaging.md#part-two opens across folders`);
    await doc.locator(".md h2", { hasText: "Part two" }).waitFor({ timeout: 5_000 });
    check(await headingAtTop("Part two"), `${label}: ...scrolled to #part-two`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-messaging.png`) });
    await backBtn.click();
    await doc.locator(".md h1", { hasText: "Plan" }).waitFor({ timeout: 5_000 });

    await doc.locator("a", { hasText: "Missing" }).click();
    const missing = await until(async () => (await panel.locator(".panel-empty").innerText()).includes("404"), 5_000, "missing").catch(() => false);
    check(missing, `${label}: a link to a missing file says it can't open it`);
    await backBtn.click();
    await doc.locator(".md h1", { hasText: "Plan" }).waitFor({ timeout: 5_000 });

    await doc.locator("a", { hasText: "Script" }).click();
    const py = await until(async () => (await panel.locator(".art-text").innerText()).includes("hello from run.py"), 5_000, "script").catch(() => false);
    check(py, `${label}: a code file opens as text in the reader`);
    await backBtn.click();
    await doc.locator(".md h1", { hasText: "Plan" }).waitFor({ timeout: 5_000 });

    const asked = [];
    const onReq = (r) => asked.push(r.url());
    ctx.on("request", onReq);
    await doc.locator("a", { hasText: "Archive" }).click();
    await until(async () => asked.some((u) => u.includes("bundle.zip")), 5_000, "archive request").catch(() => {});
    ctx.off("request", onReq);
    const zipUrl = asked.find((u) => u.includes("bundle.zip"));
    check(zipUrl && new URL(zipUrl).pathname.startsWith(`/lib/${project.id}/`) && zipUrl.endsWith("/design/bundle.zip"), `${label}: a file the reader can't show opens by its signed URL`, asked);
    check(await nameIs("plan.md"), `${label}: ...and the reader stays on the document`);
    for (const p of ctx.pages()) if (p !== page) await p.close();

    if (!phone) {
      // Opening the file again from Context shows the file itself, not the one a link led to.
      await doc.getByRole("link", { name: "Delivery", exact: true }).click();
      await nameIs("00-delivery.md");
      await ctxTab.locator(".pjp-ctx-row", { hasText: "plan.md" }).click();
      const titled = await until(async () => (await panel.locator(".pj-docs-name").innerText()) === "plan.md", 3_000, "title").catch(() => false);
      check((await nameIs("plan.md")) && titled && (await backBtn.count()) === 0, `${label}: reopening the file from Context shows it again`);
    }

    // A published artifact (served from /raw): its sibling opens the same way.
    await panel.locator('button[title="Close panel"]').click();
    if (await page.locator(".pjp-crumbs").count()) await page.locator(".pjp-crumbs button.linklike").click();
    await ctxTab.locator(".pjp-ctx-row", { hasText: "Coverage" }).first().click();
    await doc.locator(".md h1", { hasText: "Coverage" }).waitFor({ timeout: 10_000 });
    check((await doc.locator("a", { hasText: "the extra detail" }).getAttribute("href")).startsWith("/raw/"), `${label}: a published file's link points at its signed /raw URL`);
    await doc.locator("a", { hasText: "the extra detail" }).click();
    const extra = await doc.locator(".md h1", { hasText: "Extra detail" }).waitFor({ timeout: 5_000 }).then(() => true, () => false);
    check(extra, `${label}: ...and opens the sibling in the reader`);
    await ctx.close();
  }
} catch (e) {
  failures++;
  console.log("  FAIL", e.stack);
} finally {
  await browser?.close();
  server.kill();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
