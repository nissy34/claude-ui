#!/usr/bin/env node
// Project settings > Environment > Folders: Browse… opens a folder browser (folders root first,
// into subfolders, up, breadcrumbs, filter, typed path) and picks a folder; "Add git repository"
// clones into the folders root and adds the clone. Folder lists don't show project coordinators'
// folders or thread worktrees (the duplicate entries the old dropdown showed).
// Run: node scripts/test-folder-picker.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cw-fpick-")));
const port = 23000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const root = path.join(tmp, "projects");
const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
const repo = path.join(root, "app");
fs.mkdirSync(repo, { recursive: true });
git(repo, "init", "-q", "-b", "main");
fs.writeFileSync(path.join(repo, "README.md"), "app\n");
git(repo, "add", ".");
git(repo, "commit", "-qm", "init");
fs.mkdirSync(path.join(root, "lib"));
fs.mkdirSync(path.join(root, "services", "billing-service-with-a-really-long-folder-name"), { recursive: true });
fs.mkdirSync(path.join(root, "services", "auth"), { recursive: true });
fs.mkdirSync(path.join(root, ".hidden-stuff"));

// A repository to clone, served over git's "dumb" HTTP protocol by a tiny static server.
const srv = path.join(tmp, "srv");
fs.mkdirSync(srv);
git(tmp, "clone", "-q", "--bare", repo, path.join(srv, "widgets.git"));
git(path.join(srv, "widgets.git"), "update-server-info");
const gitServer = http.createServer((req, res) => {
  const f = path.join(srv, decodeURIComponent(req.url.split("?")[0]));
  if (!f.startsWith(srv) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return res.writeHead(404).end();
  res.writeHead(200).end(fs.readFileSync(f));
});
await new Promise((r) => gitServer.listen(0, "127.0.0.1", r));
const repoUrl = `http://127.0.0.1:${gitServer.address().port}/widgets.git`;

const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: "pw",
  CW_DATA_DIR: path.join(tmp, "data"),
  CW_PROJECTS_ROOT: root,
  CW_CLAUDE_BIN: path.join(here, "fake-claude.mjs"),
  CW_GH_BIN: path.join(here, "fake-gh.mjs"),
  FAKE_GH_MODE: "none",
  CW_AUTO_TITLES: "0",
  CW_PROJECT_BATCH_QUIET_MS: "300",
  CW_PROJECT_BATCH_MAX_MS: "1500",
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
};
if (exe) env.CW_BROWSER_PATH = exe;
for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CW_BROWSER", "HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) delete env[k];

let cookie = "";
async function api(p, opts = {}) {
  const res = await fetch(base + p, { method: opts.method || "GET", headers: { "content-type": "application/json", cookie }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`${p}: ${j.error || res.status}`), { status: res.status });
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

  console.log("Browse API");
  const b0 = await api("/api/folders/browse");
  check(b0.path === root && b0.root === root, "starts at the folders root", b0);
  check(JSON.stringify(b0.dirs.map((d) => d.name)) === JSON.stringify(["app", "lib", "services"]), "lists subfolders by name, hidden ones left out", b0.dirs);
  check(b0.dirs.find((d) => d.name === "app").git && !b0.dirs.find((d) => d.name === "lib").git, "marks git repositories");
  check(b0.parent === null && b0.home === null, "no way above the folders root (CW_ALLOW_ANY_DIR off)", b0);
  const b1 = await api(`/api/folders/browse?path=services`);
  check(b1.path === path.join(root, "services") && b1.dirs.length === 2, "a name is taken from the folders root", b1);
  const b2 = await api(`/api/folders/browse?hidden=1`);
  check(b2.dirs.some((d) => d.name === ".hidden-stuff"), "hidden=1 shows hidden folders");
  const b3 = await api(`/api/folders/browse?path=${encodeURIComponent(tmp)}`).catch((e) => e);
  check(b3.status === 403, "a folder outside the root is refused, like saving it would be", b3.message);
  check((await api(`/api/folders/browse?path=services`)).parent === root, "a subfolder's parent is the root");
  const nf = await api(`/api/folders/browse?path=nope`).catch((e) => e);
  check(nf.status === 404, "a missing folder is a 404", nf.message);

  // A project with a thread: its coordinator runs in the data dir, the thread in a worktree.
  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: { name: "Picker", folders: [repo], prompt: `go\n${call("project__start_thread", { title: "Work", brief: "@@sleep 200", new: true })}\n${call("project__post_message", { text: "on it" })}` },
  });
  const t = await until(async () => (await api(`/api/cprojects/${project.id}`)).project.threads[0], 30_000, "thread");
  await until(async () => (await api(`/api/sessions`)).sessions?.some?.((s) => s.cwd?.includes(`${path.sep}.claude${path.sep}worktrees`)) || fs.existsSync(path.join(repo, ".claude", "worktrees")), 15_000, "worktree").catch(() => null);

  console.log("Folder list has no duplicates");
  const list = await api("/api/projects");
  check(!list.projects.some((p) => p.name.startsWith("..") || p.path.startsWith(path.join(tmp, "data"))), "no Claude UI internal folders", list.projects.map((p) => p.path));
  check(!list.projects.some((p) => /[\\/]\.claude[\\/]worktrees[\\/]/.test(p.path)), "no thread worktrees", list.projects.map((p) => p.path));
  check(new Set(list.projects.map((p) => p.path)).size === list.projects.length, "each folder once");

  browser = await chromium.launch({ executablePath: exe, args: ["--no-sandbox"] });
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  let cloned = false;
  for (const [label, vp, scheme] of [
    ["desktop-dark", { width: 1400, height: 860 }, "dark"],
    ["phone", { width: 390, height: 844 }, "light"],
  ]) {
    console.log(label);
    const phone = label === "phone";
    await api(`/api/cprojects/${project.id}`, { method: "PATCH", body: { folders: [{ path: repo }] } });
    const cloneHere = !cloned;
    const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: shots ? 2 : 1, colorScheme: scheme, isMobile: phone, hasTouch: phone });
    await ctx.addCookies([{ name: cookie.split("=")[0], value: cookie.split("=").slice(1).join("="), url: base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${base}/#p=${project.id}&tab=settings`);
    const modal = page.locator(".modal-card").first();
    await modal.waitFor({ timeout: 15_000 });
    await modal.locator(".pjs-nav button", { hasText: "Environment" }).click();
    const rows = modal.locator(".pj-folder-row");
    await rows.first().waitFor();
    check((await rows.count()) === 1 && (await rows.first().locator("input").inputValue()) === repo, `${label}: the project's folder is listed`);
    check((await page.locator("datalist").count()) === 0, `${label}: no browser autocomplete dropdown`);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-folders.png`) });

    // Add folder -> browser at the folders root -> services -> billing -> Use.
    await modal.getByRole("button", { name: /Add folder/ }).click();
    const fb = page.locator(".fb.modal-card");
    await fb.waitFor();
    await fb.locator(".fb-row", { hasText: "services" }).waitFor();
    const names = await fb.locator(".fb-row .fb-name").allInnerTexts();
    check(names.includes("app") && names.includes("lib") && names.includes("services") && !names.some((n) => n.startsWith(".")), `${label}: browser opens at the folders root`, names);
    check((await fb.locator(".fb-row", { hasText: "app" }).locator(".fb-tag").innerText()) === "git", `${label}: git repos are tagged`);
    const box = await fb.boundingBox();
    check(box.x >= 0 && box.x + box.width <= vp.width + 1, `${label}: the browser fits the screen`, box);
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-browser-root.png`) });
    await fb.locator(".fb-row", { hasText: "services" }).click();
    await fb.locator(".fb-row", { hasText: "auth" }).waitFor();
    check((await fb.locator(".fb-crumbs button.on").innerText()) === "services", `${label}: breadcrumbs show where you are`);
    await fb.locator(".fb-filter").fill("bill");
    check((await fb.locator(".fb-row").count()) === 1, `${label}: filter narrows the list`);
    await fb.locator(".fb-filter").press("Enter");
    await fb.locator(".fb-empty", { hasText: "No folders inside" }).waitFor();
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-browser-deep.png`) });
    const useBtn = fb.locator(".modal-foot .btn.primary");
    const ub = await useBtn.boundingBox();
    check(ub.x + ub.width <= vp.width + 1, `${label}: the Use button with a long name stays on screen`, ub);
    await useBtn.click();
    await fb.waitFor({ state: "detached" });
    const deep = path.join(root, "services", "billing-service-with-a-really-long-folder-name");
    check((await rows.count()) === 2 && (await rows.nth(1).locator("input").inputValue()) === deep, `${label}: the picked folder is added`);

    // Browse… on a row starts at that folder; Up and the breadcrumb go back; typed path works.
    await rows.nth(1).getByRole("button", { name: "Browse…" }).click();
    await fb.locator(".fb-empty", { hasText: "No folders inside" }).waitFor();
    await fb.getByRole("button", { name: "Up one folder" }).click();
    await fb.locator(".fb-row", { hasText: "auth" }).waitFor();
    await fb.locator(".fb-crumbs button", { hasText: "projects" }).click();
    await fb.locator(".fb-row", { hasText: "lib" }).waitFor();
    await fb.getByRole("button", { name: "Path…" }).click();
    await fb.locator(".fb-path").fill(path.join(root, "lib"));
    await fb.locator(".fb-path").press("Enter");
    await fb.locator(".fb-crumbs button.on", { hasText: "lib" }).waitFor();
    // A folder that's already in the list can't be picked twice.
    await fb.locator(".fb-crumbs button", { hasText: "projects" }).click();
    await fb.locator(".fb-row", { hasText: "app" }).click();
    await fb.locator(".fb-crumbs button.on", { hasText: "app" }).waitFor();
    check((await useBtn.innerText()) === "Already added" && (await useBtn.isDisabled()), `${label}: a folder already added can't be added again`);
    await fb.locator(".fb-crumbs button", { hasText: "projects" }).click();
    await fb.locator(".fb-row", { hasText: "lib" }).click();
    await fb.locator(".fb-crumbs button.on", { hasText: "lib" }).waitFor();
    await useBtn.click();
    await fb.waitFor({ state: "detached" });
    check((await rows.nth(1).locator("input").inputValue()) === path.join(root, "lib"), `${label}: Browse… replaces that row's folder`);
    // A folder typed as a name in the folders root counts as added too.
    await rows.nth(1).locator("input").fill("lib/");
    await modal.getByRole("button", { name: /Add folder/ }).click();
    await fb.locator(".fb-row", { hasText: "lib" }).click();
    await fb.locator(".fb-crumbs button.on", { hasText: "lib" }).waitFor();
    check((await useBtn.innerText()) === "Already added", `${label}: a folder typed by name is seen as already added`);
    await fb.getByRole("button", { name: "Cancel" }).click();
    await fb.waitFor({ state: "detached" });
    await rows.nth(1).locator("input").fill(path.join(root, "lib"));
    check((await page.locator(".modal-card").count()) === 1, `${label}: the settings dialog stays open`);

    // Add git repository: clone into the folders root, added as a folder.
    if (!cloned) {
      await modal.getByRole("button", { name: /Add git repository/ }).click();
      const cl = page.locator(".clone-modal");
      await cl.waitFor();
      await cl.locator('input[aria-label="Repository address"]').fill(repoUrl);
      if (shots) await page.screenshot({ path: path.join(shots, `${label}-clone.png`) });
      await cl.getByRole("button", { name: "Clone" }).click();
      await cl.waitFor({ state: "detached", timeout: 30_000 });
      const widgets = path.join(root, "widgets");
      check(fs.existsSync(path.join(widgets, "README.md")), `${label}: the repository is cloned into the folders root`);
      check((await rows.count()) === 3 && (await rows.nth(2).locator("input").inputValue()) === widgets, `${label}: the clone is added as a folder`);
      check((await page.locator(".modal-card").count()) === 1, `${label}: cloning doesn't close or submit settings`);
      await until(async () => (await rows.nth(2).locator(".pj-folder-ico").innerHTML()).includes("circle"), 5_000, "git icon").catch(() => null);
      check((await rows.nth(2).locator(".pj-folder-ico").innerHTML()).includes("circle"), `${label}: the clone shows as a git repository`);
      cloned = true;
    }
    if (shots) await page.screenshot({ path: path.join(shots, `${label}-added.png`) });
    for (const r of await rows.all()) {
      const rb = await r.boundingBox();
      if (rb.x + rb.width > vp.width + 1) check(false, `${label}: a folder row overflows`, rb);
    }
    // Save and check the project kept the folders.
    await modal.getByRole("button", { name: /^Save/ }).first().click();
    const saved = await until(async () => { const p = (await api(`/api/cprojects/${project.id}`)).project; return p.settings.folders.length >= (cloneHere ? 3 : 2) && p; }, 5_000, "saved folders").catch(() => null);
    check(saved && saved.settings.folders[1].path === path.join(root, "lib") && (!cloneHere || saved.settings.folders[2].path === path.join(root, "widgets")), `${label}: Save keeps the picked folders`, saved?.settings?.folders);
    check(!errors.length, `${label}: no page errors`, errors);

    // New project dialog: the same picker, inside its form, without submitting it.
    if (!phone) {
      await page.goto(`${base}/#`);
      await page.locator('button[title="New project"]').first().click();
      const np = page.locator(".modal-card", { hasText: "New project" });
      {
        await np.waitFor({ timeout: 5_000 });
        await np.getByRole("button", { name: /Add folder/ }).click();
        await fb.locator(".fb-row", { hasText: "lib" }).click();
        await fb.locator(".fb-crumbs button.on", { hasText: "lib" }).waitFor();
        await useBtn.click();
        await fb.waitFor({ state: "detached" });
        check((await np.locator(".pj-folder-row input").first().inputValue()) === path.join(root, "lib"), `${label}: New project fills its empty folder row`);
        check((await page.locator(".modal-card", { hasText: "New project" }).count()) === 1, `${label}: New project stays open (not submitted)`);
      }
    }
    await ctx.close();
  }
} catch (e) {
  failures++;
  console.error(e);
} finally {
  await browser?.close();
  server.kill();
  gitServer.close();
  await new Promise((r) => (server.exitCode != null ? r() : server.once("exit", r)));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
