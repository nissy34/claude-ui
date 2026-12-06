#!/usr/bin/env node
// Lazy worktrees for threads that change several repos: a project with two git folders and a plain
// one. The thread starts in its own worktree of the first; its first edit in the second (a Write, or
// a Bash command that writes there) gets it a worktree there on the same branch and is refused with
// the new path; reads are left alone; another thread's worktree is off limits; Changes lists both
// repos; resolving cleans both up. Uses the fake CLI and calls the edit hook the way the CLI does.
// Run: node scripts/test-thread-worktrees.mjs
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bashTargets } from "../server/thread-worktrees.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cw-twt-")));
const port = 19000 + Math.floor(Math.random() * 900);
const base = `http://127.0.0.1:${port}`;
const g = (cwd, ...a) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], {
    cwd,
    encoding: "utf8",
  }).trim();
/** A repo cloned from its own bare origin (so new worktrees fetch and start from origin/main). */
function makeRepo(name) {
  const seed = path.join(tmp, `${name}-seed`);
  fs.mkdirSync(seed, { recursive: true });
  g(seed, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(seed, "README.md"), `# ${name}\n`);
  g(seed, "add", ".");
  g(seed, "commit", "-qm", "init");
  g(tmp, "clone", "-q", "--bare", seed, path.join(tmp, `${name}.git`));
  const dir = path.join(tmp, "projects", name);
  g(tmp, "clone", "-q", path.join(tmp, `${name}.git`), dir);
  return dir;
}
const repoA = makeRepo("app");
const repoB = makeRepo("lib");
const plain = path.join(tmp, "projects", "notes");
fs.mkdirSync(plain, { recursive: true });

const dataDir = path.join(tmp, "data");
const env = {
  ...process.env,
  CW_PORT: String(port),
  CW_PASSWORD: "pw",
  CW_DATA_DIR: dataDir,
  CW_PROJECTS_ROOT: path.join(tmp, "projects"),
  CW_CLAUDE_BIN: path.join(here, "fake-claude.mjs"),
  CW_BROWSER: "0",
  CW_AUTO_TITLES: "0",
  CW_PROJECT_BATCH_QUIET_MS: "300",
  CW_PROJECT_BATCH_MAX_MS: "1500",
  FAKE_CLAUDE_LOG: path.join(tmp, "fake.log"),
  CLAUDE_CONFIG_DIR: path.join(tmp, "claude"),
  PATH: `${path.join(tmp, "nogh")}:${process.env.PATH}`, // no gh: PR polling stays quiet
};
for (const k of [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
])
  delete env[k];

let server;
let cookie = "";
let failures = 0;
let passes = 0;
const check = (cond, msg, extra) => {
  if (cond) (passes++, console.log(`  ok   ${msg}`));
  else
    (failures++,
      console.log(
        `  FAIL ${msg}`,
        extra !== undefined ? JSON.stringify(extra).slice(0, 800) : "",
      ));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
async function until(fn, ms = 10_000, label = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const fakeLog = () =>
  fs.existsSync(env.FAKE_CLAUDE_LOG)
    ? fs
        .readFileSync(env.FAKE_CLAUDE_LOG, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const settingsOf = (argv) =>
  JSON.parse(argv[argv.indexOf("--settings") + 1] || "{}");
const hook = (sid, body) =>
  fetch(base + "/internal/cproject/edit", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-cw-token": fs
        .readFileSync(path.join(dataDir, "internal-token"), "utf8")
        .trim(),
      "x-cw-session": sid,
    },
    body: JSON.stringify({ hook_event_name: "PreToolUse", ...body }),
  }).then((r) => r.json());
const decision = (r) => r?.hookSpecificOutput?.permissionDecision || "none";
const reason = (r) => r?.hookSpecificOutput?.permissionDecisionReason || "";

function unit() {
  console.log("Which shell commands write where");
  const t = (cmd, want) =>
    check(
      JSON.stringify(bashTargets(cmd, "/w")) === JSON.stringify(want),
      `${cmd} -> ${want.join(", ") || "nothing"}`,
      bashTargets(cmd, "/w"),
    );
  t("ls /r/b && cat /r/b/x && grep -r foo /r/b | head", []);
  t("cd /r/b && git status && git log -3 && git diff", []);
  t("cd /r/b && git commit -am x", ["/r/b"]);
  t("git -C /r/b push origin HEAD", ["/r/b"]);
  t("cp /r/b/x ./y", ["/w/y"]);
  t("echo hi > /r/b/f.txt 2>&1", ["/r/b/f.txt"]);
  t("sed -i s/a/b/ /r/b/z.js", ["/r/b/z.js"]);
  t("npm test 2>/dev/null", []);
  t("cd /r/b; npm install", ["/r/b"]);
  t("git worktree list && git stash list && git tag", []);
  t('echo "=> done" && node -e "console.log(1>0); x>y"', []);
  t("git tag v1 && git stash", ["/w"]);
  t("cmd 2>&1 | tee log.txt", ["/w/log.txt"]);
}

async function ui(pid, tid, branch, wtA) {
  const { chromium } = await import("playwright-core");
  const shots = process.env.SHOTS;
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const appFile = path.join(wtA, "app.js");
  fs.writeFileSync(appFile, 'import { x } from "lib";\nconsole.log(x);\n');
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || "/opt/pw-browsers/chromium",
    args: ["--no-sandbox"],
  });
  try {
    for (const [label, vp, scheme] of [
      ["desktop", { width: 1400, height: 860 }, "light"],
      ["desktop-dark", { width: 1400, height: 860 }, "dark"],
      ["phone", { width: 390, height: 844 }, "light"],
    ]) {
      const phone = label === "phone";
      console.log(`UI (${label})`);
      const ctx = await browser.newContext({
        viewport: vp,
        deviceScaleFactor: shots ? 2 : 1,
        colorScheme: scheme,
        isMobile: phone,
        hasTouch: phone,
      });
      await ctx.addCookies([
        {
          name: cookie.split("=")[0],
          value: cookie.split("=").slice(1).join("="),
          url: base,
        },
      ]);
      const page = await ctx.newPage();
      await page.goto(`${base}/#p=${pid}&t=${tid}`);
      const dock = page.locator(".pjp-dock .pjp-prbar.none");
      await dock.waitFor({ timeout: 10_000 });
      const dockText = await dock.innerText();
      check(
        dockText.includes(branch) && /in lib, app/.test(dockText),
        `${label}: the thread shows its branch and both repos`,
        dockText,
      );
      if (shots)
        await page.screenshot({
          path: path.join(shots, `${label}-thread.png`),
        });
      await page.locator('.pjp-head button[title^="Changes"]').click();
      const panel = page.locator(".side-panel");
      const chips = panel.locator(".changes-roots .chip");
      await chips.first().waitFor({ timeout: 10_000 });
      check(
        (await chips.allInnerTexts()).join(",") === "lib,app",
        `${label}: Changes has a chip per repo`,
        await chips.allInnerTexts(),
      );
      await chips.nth(1).click();
      await panel
        .locator(".change-head .cpath", { hasText: "app.js" })
        .waitFor({ timeout: 5_000 });
      await chips.nth(0).click();
      await panel
        .locator(".change-head .cpath", { hasText: "lib.js" })
        .waitFor({ timeout: 5_000 });
      const libFiles = await panel
        .locator(".change-head .cpath")
        .allInnerTexts();
      check(
        libFiles.includes("lib.js") && !libFiles.includes("app.js"),
        `${label}: lib shows its own changes`,
        libFiles,
      );
      await panel.locator(".change-head", { hasText: "lib.js" }).click();
      await panel.locator(".diff").first().waitFor({ timeout: 5_000 });
      if (shots)
        await page.screenshot({
          path: path.join(shots, `${label}-changes.png`),
        });
      await panel
        .locator('.change-head .icon-btn[title="Open file"]')
        .first()
        .click();
      await panel.locator(".file-view").waitFor({ timeout: 5_000 });
      check(
        (await panel.locator(".file-view").innerText()).includes(
          "export const x",
        ),
        `${label}: opening a file of lib shows it`,
      );
      await ctx.close();
    }
  } finally {
    await browser.close();
    fs.rmSync(appFile, { force: true });
  }
}

async function main() {
  unit();
  fs.mkdirSync(path.join(tmp, "nogh"));
  server = spawn(
    process.execPath,
    [path.join(here, "..", "server", "index.js")],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  server.stderr.on(
    "data",
    (d) => process.env.VERBOSE && process.stderr.write(d),
  );
  await until(
    () =>
      fetch(base + "/api/me")
        .then(() => true)
        .catch(() => false),
    15_000,
    "server",
  );
  const res = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "pw" }),
  });
  cookie = res.headers.get("set-cookie").split(";")[0];

  const { project } = await api("/api/cprojects", {
    method: "POST",
    body: {
      name: "Multi",
      folders: [repoA, repoB, plain],
      setupScript:
        'echo "$PROJ_VAR $(basename $(git rev-parse --show-toplevel | sed s#/.claude/worktrees/.*##))" > setup-ran.txt',
      env: { PROJ_VAR: "set" },
    },
  });
  const pid = project.id;
  const { thread } = await api(`/api/cprojects/${pid}/threads`, {
    method: "POST",
    body: { title: "Cross repo change", brief: "@@say started" },
  });
  const tid = thread.id;
  const detail = async () => (await api(`/api/cprojects/${pid}`)).project;
  const tOf = async (id = tid) =>
    (await detail()).threads.find((x) => x.id === id);
  const t0 = await tOf();
  const home = t0.cwd;
  const wtDir = (repo) =>
    fs.existsSync(path.join(repo, ".claude", "worktrees"))
      ? fs
          .readdirSync(path.join(repo, ".claude", "worktrees"))
          .map((d) => path.join(repo, ".claude", "worktrees", d))
      : [];
  console.log("A new thread");
  check(
    home.startsWith(path.join(dataDir, "cprojects", pid, "homes")) &&
      fs.existsSync(home),
    "starts in an empty home folder of its own",
    home,
  );
  check(
    !wtDir(repoA).length && !wtDir(repoB).length,
    "with no worktree in either repo",
  );
  check(
    /^claude\/cross-repo-change-/.test(t0.branch || ""),
    "its one branch name is set up front",
    t0.branch,
  );
  check(!t0.repos, "lists no repos yet", t0.repos);
  const launch = await until(
    () =>
      fakeLog().find(
        (l) => l.argv && l.argv.includes("--add-dir") && l.argv.includes(repoB),
      ),
    10_000,
    "thread launch",
  );
  const pre = settingsOf(launch.argv).hooks?.PreToolUse || [];
  const h = pre.find((x) => /Edit/.test(x.matcher) && /Bash/.test(x.matcher));
  check(
    h &&
      h.hooks[0].url.endsWith("/internal/cproject/edit") &&
      h.hooks[0].timeout >= 60,
    "launches with the edit hook (Edit, Write, NotebookEdit, Bash)",
    pre,
  );
  check(
    launch.argv.includes(repoA) &&
      launch.argv.includes(repoB) &&
      launch.argv.includes(plain),
    "every folder is added to read, the first one too",
    launch.argv,
  );
  const sys0 =
    launch.argv[launch.argv.indexOf("--append-system-prompt") + 1] || "";
  check(
    sys0.includes(`empty home folder`) &&
      sys0.includes(`${repoA}, ${repoB}`) &&
      sys0.includes(plain),
    "its prompt explains the home folder, the repos and the plain folder",
    sys0.slice(0, 300),
  );
  const c00 = await api(`/api/sessions/${tid}/changes`);
  check(c00.home && !c00.git, "Changes says no repo changed yet", c00);

  console.log("Reads in the shared repos");
  check(
    decision(
      await hook(tid, {
        tool_name: "Bash",
        tool_input: {
          command: `cat ${repoB}/README.md && git -C ${repoB} log --oneline`,
        },
        cwd: home,
      }),
    ) === "none",
    "cat and git log there are left alone",
  );
  check(
    decision(
      await hook(tid, {
        tool_name: "Read",
        tool_input: { file_path: `${repoA}/README.md` },
        cwd: home,
      }),
    ) === "none",
    "Read is left alone",
  );
  check(
    decision(
      await hook(tid, {
        tool_name: "Write",
        tool_input: { file_path: `${home}/notes.md` },
        cwd: home,
      }),
    ) === "none",
    "a scratch file in its home folder goes ahead",
  );
  check(
    !wtDir(repoA).length && !wtDir(repoB).length,
    "and none of it makes a worktree",
  );

  console.log("First edit in a repo (the second folder)");
  const r1 = await hook(tid, {
    tool_name: "Write",
    tool_input: { file_path: `${repoB}/src/new.js`, content: "x" },
    cwd: home,
  });
  check(decision(r1) === "deny", "is refused", r1);
  const wtB = wtDir(repoB)[0] || "";
  check(
    wtB && fs.existsSync(path.join(wtB, "README.md")),
    "a worktree of that repo now exists",
    wtB,
  );
  check(!wtDir(repoA).length, "and none in the first folder");
  check(
    reason(r1).includes(path.join(wtB, "src", "new.js")),
    "the refusal names the same file in the new worktree",
    reason(r1),
  );
  check(
    reason(r1).includes("setup script ran there"),
    "and says the setup script ran there",
    reason(r1),
  );
  check(
    fs.readFileSync(path.join(wtB, "setup-ran.txt"), "utf8").includes("lib"),
    "the setup script ran in the new worktree, with the project variables",
  );
  check(
    !fs.existsSync(path.join(repoB, "src", "new.js")),
    "nothing was written in the shared checkout",
  );
  check(
    g(wtB, "rev-parse", "--abbrev-ref", "HEAD") === t0.branch,
    `on the thread's branch (${t0.branch})`,
    g(wtB, "rev-parse", "--abbrev-ref", "HEAD"),
  );
  const t1 = await tOf();
  check(
    t1.repos?.length === 1 && t1.repos[0].name === "lib",
    "the thread lists that repo",
    t1.repos,
  );

  console.log("Later edits");
  const r2 = await hook(tid, {
    tool_name: "Bash",
    tool_input: { command: `cd ${repoB} && git commit -am "x"` },
    cwd: home,
  });
  check(
    decision(r2) === "deny" &&
      reason(r2).includes(`Your worktree of lib is ${wtB}`),
    "a git commit in the shared checkout points to the existing worktree",
    reason(r2),
  );
  check(wtDir(repoB).length === 1, "no second worktree");
  check(
    decision(
      await hook(tid, {
        tool_name: "Edit",
        tool_input: { file_path: `${wtB}/README.md` },
        cwd: home,
      }),
    ) === "none",
    "an edit in its own worktree goes ahead",
  );
  check(
    decision(
      await hook(tid, {
        tool_name: "Bash",
        tool_input: { command: "git commit -am x" },
        cwd: wtB,
      }),
    ) === "none",
    "a commit with the shell inside that worktree goes ahead",
  );
  check(
    decision(
      await hook(tid, {
        tool_name: "Write",
        tool_input: { file_path: `${plain}/todo.md` },
        cwd: home,
      }),
    ) === "none",
    "an edit in the plain (non-git) folder goes ahead",
  );
  const r3 = await hook(tid, {
    tool_name: "Edit",
    tool_input: { file_path: `${repoA}/README.md` },
    cwd: home,
  });
  const wtA = wtDir(repoA)[0] || "";
  check(
    decision(r3) === "deny" &&
      wtA &&
      reason(r3).includes(path.join(wtA, "README.md")),
    "an edit in the first folder makes its worktree the same way",
    reason(r3),
  );
  check(
    wtA && g(wtA, "rev-parse", "--abbrev-ref", "HEAD") === t0.branch,
    "on the same branch name",
  );
  const t2 = await tOf();
  check(
    t2.repos?.map((r) => r.name).join(",") === "lib,app",
    "the thread lists both repos",
    t2.repos,
  );

  console.log("A cd carried over from an earlier command");
  await api(`/api/cprojects/${pid}/threads/${tid}/message`, {
    method: "POST",
    body: { text: `@@bash cd ${repoB}` },
  });
  const r5 = await until(
    async () => {
      const r = await hook(tid, {
        tool_name: "Bash",
        tool_input: { command: "git add -A" },
      }); // no cwd from the CLI
      return decision(r) === "deny" && r;
    },
    10_000,
    "carried cd",
  ).catch(() => null);
  check(
    r5 && reason(r5).includes(wtB),
    "a later git add with no path is refused with the worktree path",
    r5,
  );
  check(
    decision(
      await hook(tid, {
        tool_name: "Bash",
        tool_input: { command: "git add -A" },
        cwd: home,
      }),
    ) === "none",
    "the cwd the CLI sends wins over the carried cd",
  );
  await api(`/api/cprojects/${pid}/threads/${tid}/message`, {
    method: "POST",
    body: { text: `@@bash cd ${home}` },
  });
  await until(
    async () =>
      decision(
        await hook(tid, {
          tool_name: "Bash",
          tool_input: { command: "git add -A" },
        }),
      ) === "none",
    10_000,
    "cd back",
  ).catch(() => check(false, "cd back clears it"));

  console.log("Another thread's worktree");
  const { thread: other } = await api(`/api/cprojects/${pid}/threads`, {
    method: "POST",
    body: { title: "Other work", brief: "@@say hi" },
  });
  const r4 = await hook(other.id, {
    tool_name: "Write",
    tool_input: { file_path: `${wtB}/README.md` },
    cwd: other.cwd,
  });
  check(
    decision(r4) === "deny" && /another session's worktree/.test(reason(r4)),
    "is refused",
    reason(r4),
  );

  console.log("Changes panel");
  fs.writeFileSync(path.join(wtB, "lib.js"), "export const x = 1;\n");
  const c0 = await api(`/api/sessions/${tid}/changes`);
  check(
    c0.roots?.map((r) => r.name).join(",") === "lib,app" &&
      c0.roots[0].branch === t0.branch,
    "lists both repos",
    c0.roots,
  );
  check(
    c0.files.some((f) => f.path === "lib.js"),
    "the first one is shown by default",
    c0.files.map((f) => f.path),
  );
  const c1 = await api(`/api/sessions/${tid}/changes?root=app`);
  check(
    c1.git && !c1.files.some((f) => f.path === "lib.js"),
    "root=app shows the other repo's changes",
    c1.files.map((f) => f.path),
  );
  const f1 = await api(`/api/file?session=${tid}&path=lib.js&root=lib`);
  check(/export const x/.test(f1.content || ""), "and opens its files", f1);
  const gone = await fetch(
    `${base}/api/file?session=${tid}&path=lib.js&root=nope`,
    { headers: { cookie } },
  );
  check(
    !gone.ok,
    "a repo it has no worktree of is an error, not another repo",
    gone.status,
  );

  // The UI, with a browser (CHROMIUM_PATH, as test:ui; SHOTS=<dir> saves screenshots).
  if (process.env.CHROMIUM_PATH || process.env.SHOTS)
    await ui(pid, tid, t0.branch, wtA);

  console.log("Next launch");
  await api(`/api/sessions/${tid}/kill`, { method: "POST" });
  await sleep(500);
  await api(`/api/cprojects/${pid}/threads/${tid}/message`, {
    method: "POST",
    body: { text: "@@say again" },
  }).catch((e) => console.log("   (message:", e.message, ")"));
  const relaunch = await until(
    () =>
      fakeLog()
        .filter((l) => l.argv && l.argv.includes(wtB))
        .pop(),
    10_000,
    "relaunch with the new worktree",
  ).catch(() => null);
  check(
    relaunch && relaunch.argv.includes(wtA),
    "its worktrees are among its folders",
    relaunch?.argv,
  );
  if (relaunch) {
    const sys =
      relaunch.argv[relaunch.argv.indexOf("--append-system-prompt") + 1] || "";
    check(
      sys.includes(`lib: ${wtB}`) && sys.includes(`app: ${wtA}`),
      "and its prompt names them",
      sys.slice(0, 300),
    );
  }

  console.log("Side question");
  const side = await api(`/api/cprojects/${pid}/threads/${tid}/side`, {
    method: "POST",
    body: { question: "@@say what is in lib?" },
  }).catch(() => null);
  const sid = side?.thread?.id || side?.id;
  if (sid) {
    check(
      decision(
        await hook(sid, {
          tool_name: "Write",
          tool_input: { file_path: `${repoA}/x.js` },
          cwd: home,
        }),
      ) === "deny",
      "is refused an edit in a shared checkout",
    );
    check(wtDir(repoA).length === 1, "and makes no worktree");
  } else check(false, "side question started", side);

  console.log("Resolve");
  fs.rmSync(path.join(wtB, "lib.js"));
  for (const w of [wtA, wtB])
    fs.rmSync(path.join(w, "setup-ran.txt"), { force: true });
  await until(
    async () => !(await tOf()).status?.match(/working|queued/),
    10_000,
    "idle",
  );
  await api(`/api/cprojects/${pid}/threads/${tid}/resolve`, { method: "POST" });
  await until(
    () => !fs.existsSync(wtB) && !fs.existsSync(wtA),
    15_000,
    "worktrees removed",
  ).catch(() => {});
  check(
    !fs.existsSync(wtB) && !fs.existsSync(wtA),
    "removes its clean worktrees in both repos",
  );
  check(
    !g(repoB, "branch", "--list", t0.branch) &&
      !g(repoA, "branch", "--list", t0.branch),
    "branches without commits are deleted",
  );
  const t5 = await tOf();
  check(!t5.repos, "the thread lists no repos any more", t5.repos);
  if (sid) {
    check(fs.existsSync(home), "its home folder stays while its open side question works there");
    await api(`/api/cprojects/${pid}/threads/${sid}/resolve`, { method: "POST" });
  }
  await until(() => !fs.existsSync(home), 10_000, "home folder removed").catch(() => {});
  check(!fs.existsSync(home), "its home folder goes once nothing open works there");
  await api(`/api/cprojects/${pid}/threads/${tid}/message`, { method: "POST", body: { text: "@@say back again" } }).catch(() => {});
  await until(() => fakeLog().some((l) => l.prompt?.includes?.("back again") || JSON.stringify(l).includes("back again")), 10_000, "reopened turn").catch(() => {});
  check(fs.existsSync(home) && (await tOf()).cwd === home, "reopened, it works in the same home folder again (made anew)", (await tOf()).cwd);
  check(!fakeLog().some((l) => l.error && /ENOENT|spawn/.test(String(l.error))), "and its CLI starts there");

  console.log("Worktrees turned off");
  await api(`/api/cprojects/${pid}`, {
    method: "PATCH",
    body: { policy: { ...project.settings.policy, worktrees: false } },
  });
  check(
    decision(
      await hook(other.id, {
        tool_name: "Write",
        tool_input: { file_path: `${repoB}/x.js` },
        cwd: other.cwd,
      }),
    ) === "none",
    "edits in shared folders go ahead",
  );
  const { thread: plainT } = await api(`/api/cprojects/${pid}/threads`, {
    method: "POST",
    body: { title: "No worktrees", brief: "@@say hi" },
  });
  check(
    plainT.cwd === repoA,
    "a new thread works in the first folder as it is",
    plainT.cwd,
  );
}

main()
  .catch((e) => {
    failures++;
    console.log("  FAIL", e.stack || e.message);
  })
  .finally(() => {
    server?.kill();
    console.log(`\n${passes} passed, ${failures} failed`);
    if (!process.env.KEEP)
      for (let i = 0; i < 5; i++)
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
          break;
        } catch {} // the server may still be writing
    process.exit(failures ? 1 : 0);
  });
