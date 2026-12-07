#!/usr/bin/env node
// ```mermaid blocks in rendered markdown draw as diagrams: in a chat reply and in a published Markdown
// file (artifact panel), on desktop and phone. A source that doesn't parse stays code; "Code" shows the
// source of a drawn one; switching to dark theme redraws it. The mermaid library loads only once needed.
// Run: node scripts/test-mermaid.mjs   (SHOTS=<dir> saves screenshots; CHROMIUM_PATH picks the browser)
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
const { chromium, devices } = await import("playwright-core");
const exe = process.env.CHROMIUM_PATH || (fs.existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);
const shots = process.env.SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

let failures = 0;
const check = (cond, msg, extra) => {
  if (!cond) failures++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${msg}`, !cond && extra !== undefined ? JSON.stringify(extra).slice(0, 400) : "");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cw-mermaid-"));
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
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
};
if (exe) env.CW_BROWSER_PATH = exe;
for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CW_BROWSER"]) delete env[k];

async function until(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const seq = [
  "sequenceDiagram",
  "    participant Caller",
  "    participant Main as Broker main",
  "    Caller->>Main: POST /messages/devices/{id}",
  "    Main->>Main: look up the row (TC devices; they skip socket rows)",
  "    alt no row",
  "        Main-->>Caller: 404 Device is not connected",
  "    end",
  "    Main-->>Caller: 200 {status, payload}",
].join("\n");
const reply = `Here is the flow.\n\n\`\`\`mermaid\n${seq}\n\`\`\`\n\nAgain:\n\n\`\`\`mermaid\n${seq}\n\`\`\`\n\nAnd a broken one:\n\n\`\`\`mermaid\nnot a diagram at all ((\n\`\`\`\n\nDone.`;
const doc = `# Delivery\n\n\`\`\`mermaid\nflowchart LR\n  A[Caller] --> B{Row?}\n  B -->|yes| C[Publish]\n  B -->|no| D[404]\n\`\`\`\n`;

const server = spawn(process.execPath, [path.join(here, "..", "server", "index.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
let browser;
try {
  await until(() => fetch(base + "/api/me").then(() => true), 15_000, "server");
  const res = await fetch(base + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
  const cookie = res.headers.get("set-cookie").split(";")[0];
  const [cname, cval] = cookie.split("=");
  browser = await chromium.launch({ executablePath: exe });

  for (const vp of [{ name: "desktop", viewport: { width: 1280, height: 900 } }, { name: "phone", ...devices["iPhone 13"] }]) {
    console.log(`${vp.name}:`);
    const ctx = await browser.newContext({ ...vp, name: undefined, deviceScaleFactor: vp.deviceScaleFactor || (shots ? 2 : 1) });
    await ctx.addCookies([{ name: cname, value: cval, url: base }]);
    await ctx.addInitScript(() => localStorage.setItem("cw.theme", "light"));
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const mermaidLoads = [];
    page.on("request", (r) => /mermaid/i.test(r.url()) && mermaidLoads.push(r.url()));

    const r = await fetch(base + "/api/sessions", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ cwd: repo, kind: "chat", name: `Mermaid ${vp.name}` }) });
    const { session } = await r.json();
    await page.goto(`${base}/#s=${session.id}`);
    const box = page.locator("[contenteditable][data-placeholder]").first();
    await box.waitFor({ timeout: 10_000 });
    await sleep(500);
    check(mermaidLoads.length === 0, "mermaid isn't downloaded before a diagram shows", mermaidLoads);

    await box.click();
    await page.keyboard.type(`draw it\n`.trim());
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type(`@@sayjson ${JSON.stringify(reply)}`);
    if (vp.isMobile) await page.locator("button.send").click();
    else await page.keyboard.press("Enter");

    const drawn = page.locator(".msg .mermaid-block.drawn, .md .mermaid-block.drawn").first();
    const ok = await drawn.waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
    check(ok, "the sequence diagram is drawn in the reply");
    if (ok) {
      check(await drawn.locator(".mermaid-view svg").count() === 1, "it shows an SVG");
      check(!(await drawn.locator("pre").isVisible()), "the source is hidden while the diagram shows");
      const text = await drawn.locator(".mermaid-view svg").textContent();
      check(text.includes("Broker main") && text.includes("404 Device is not connected"), "the diagram has the participants and messages", text.slice(0, 200));
      check(text.includes("TC devices; they skip"), "a ';' inside a message still draws, shown as ';'", text.slice(0, 300));
      const failed = page.locator(".mermaid-block.failed").first();
      await failed.waitFor({ timeout: 10_000 }).catch(() => {});
      check((await failed.count()) === 1 && (await failed.locator("pre").isVisible()), "a source that doesn't parse stays as code");
      check(await failed.locator(".mermaid-toggle").isHidden(), "…with no Code/Diagram switch");
      const why = failed.locator(".mermaid-error");
      check((await why.count()) === 1 && (await why.isVisible()) && /Couldn't draw this diagram/.test(await why.textContent()), "…and says on the block why it isn't drawn");
      await page.locator(".mermaid-block.drawn").nth(1).waitFor({ timeout: 10_000 }).catch(() => {});
      // (ids mermaid scopes by diagram: the svg, its styles' selector and its arrowhead markers)
      const ids = await page.$$eval(".mermaid-view [id*=mermaid-svg]", (els) => els.map((e) => e.id));
      check(ids.length > 0 && new Set(ids).size === ids.length, "two copies of one diagram don't share element ids", ids.filter((x, i) => ids.indexOf(x) !== i).slice(0, 5));
      check((await page.locator("[id^=dmermaid]").count()) === 0, "no mermaid error box is left on the page");
      if (shots) await drawn.screenshot({ path: path.join(shots, `${vp.name}-light.png`) });
      const lightFill = await drawn.locator(".mermaid-view svg rect.actor").first().evaluate((el) => getComputedStyle(el).fill).catch(() => "");

      await drawn.locator(".mermaid-toggle").click();
      check(await drawn.locator("pre").isVisible(), "Code shows the source");
      check((await drawn.locator(".mermaid-toggle").textContent()) === "Diagram", "…and the switch says Diagram");
      await drawn.locator(".mermaid-toggle").click();
      check(await drawn.locator(".mermaid-view svg").isVisible(), "Diagram brings the drawing back");

      await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
      await sleep(1500);
      const darkFill = await drawn.locator(".mermaid-view svg rect.actor").first().evaluate((el) => getComputedStyle(el).fill).catch(() => "");
      check(lightFill && darkFill && lightFill !== darkFill, "dark theme redraws it in dark colors", { lightFill, darkFill });
      if (shots) {
        await page.screenshot({ path: path.join(shots, `${vp.name}-chat-dark.png`) });
        await drawn.screenshot({ path: path.join(shots, `${vp.name}-dark.png`) });
      }
      await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    }

    // A published Markdown file opens in the artifact panel with its diagram drawn.
    if (!vp.isMobile) {
      await box.click();
      await page.keyboard.type(`publish\n`.trim());
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type(`@@call ui__publish_artifact ${JSON.stringify({ content: doc, format: "markdown", title: "Delivery" })}`);
      await page.keyboard.press("Enter");
      const art = page.locator(".art-doc .mermaid-block.drawn").first();
      const artOk = await art.waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
      check(artOk, "a Markdown file in the artifact panel draws its diagram");
      if (artOk && shots) await page.screenshot({ path: path.join(shots, `${vp.name}-artifact.png`) });
    }
    check(errors.length === 0, "no page errors", errors);
    if (failures && shots) await page.screenshot({ path: path.join(shots, `${vp.name}-fail.png`) });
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
