// Joshua's Portal updater. Runs next to the brain on the Portal Go.
//  1. Every minute: if GitHub's main branch has a new commit that changes the brain (or this portal folder),
//     build it, start it on a spare port, health-check it, and only then switch the live brain over.
//     If it fails, the running brain is left alone and the commit is taken back off GitHub.
//     Every result is written to joshua_brain_config.portal_deploys, which Joshua reads to track his own changes.
//  2. Publishes the Portal's current public address to portal.json on the portal-address branch,
//     which Joshua's page (on GitHub Pages) reads to find him.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOME = process.env.HOME;
const LIVE = process.env.JOSHUA_HOME || path.join(HOME, "joshua");
const REPO = process.env.JOSHUA_REPO_DIR || path.join(LIVE, "repo");
const NEXT = path.join(LIVE, "next");
const STATE = path.join(LIVE, "updater-state.json");
const PAGE_COPY = process.env.JOSHUA_PAGE_COPY || path.join(HOME, "pb", "pb_public", "index.html");
const TUNNEL_LOG = process.env.JOSHUA_TUNNEL_LOG || "/sdcard/Download/pb-tunnel.log";
const BRAIN = "supabase/functions/joshua-owner/index.ts";
const PAGE = "index.html";
const TEST_PORT = 8081;
const INTERVAL = Number(process.env.JOSHUA_UPDATE_SECONDS || 60) * 1000;

// settings (same file the brain uses)
const envFile = path.join(LIVE, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    if (v !== "" && !process.env[m[1]]) process.env[m[1]] = v; // a blank inherited value never hides the real one
  }
}
const GH_REPO = (process.env.JOSHUA_GITHUB_REPO || "chrishinojosapro/Joshua").replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/, "");
const GH_TOKEN = process.env.JOSHUA_GITHUB_TOKEN || "";
const BRANCH = process.env.JOSHUA_GITHUB_BRANCH || "main";
const REMOTE = process.env.JOSHUA_REPO_URL || `https://github.com/${GH_REPO}.git`;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return { deployed: null, failed: [], published_url: null }; } };
const saveState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 1));

// ---------------------------------------------------------------- reporting to Joshua's database
const { createClient } = await import(path.join(LIVE, "repo", "portal", "pbclient.mjs")).catch(() => import("./pbclient.mjs"));
const db = createClient();
async function report(sha, entry) {
  try {
    const { data } = await db.from("joshua_brain_config").select("value").eq("key", "portal_deploys").maybeSingle();
    let all = {}; try { all = JSON.parse(data?.value ?? "{}"); } catch { /* start over */ }
    all[sha] = { ...(all[sha] ?? {}), ...entry, at: new Date().toISOString() };
    const keep = Object.entries(all).sort((a, b) => String(b[1].at).localeCompare(String(a[1].at))).slice(0, 30);
    await db.from("joshua_brain_config").upsert({ key: "portal_deploys", value: JSON.stringify(Object.fromEntries(keep)), updated_at: new Date().toISOString() });
    await db.from("joshua_events").insert({ source: "portal", kind: `deploy_${entry.status}`, detail: `${sha.slice(0, 7)}: ${entry.step || entry.status}${entry.error ? ` — ${String(entry.error).slice(0, 300)}` : ""}` });
  } catch (e) { log("could not report deploy:", e.message); }
}

// ---------------------------------------------------------------- GitHub API (only with a token)
async function gh(method, p, body) {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}${p}`, {
    method,
    headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "joshua-portal", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const t = await r.text();
  if (!r.ok) throw Object.assign(new Error(`GitHub ${method} ${p}: ${r.status} ${t.slice(0, 200)}`), { status: r.status });
  return t ? JSON.parse(t) : null;
}

/** Puts files back the way they were at `good`, as a new commit on top of `bad` (only if main hasn't moved). */
async function revert(bad, good, files) {
  if (!GH_TOKEN) return "";
  const message = git("log", "-1", "--format=%s", bad);
  const tree = await gh("POST", "/git/trees", {
    base_tree: git("rev-parse", `${bad}^{tree}`),
    tree: files.map((f) => {
      let content = null;
      try { content = git("show", `${good}:${f}`); } catch { /* file didn't exist before: delete it */ }
      return content === null ? { path: f, mode: "100644", type: "blob", sha: null } : { path: f, mode: "100644", type: "blob", content: content + "\n" };
    }),
  });
  const commit = await gh("POST", "/git/commits", {
    message: `Revert "${message.slice(0, 120)}"\n\nThis reverts commit ${bad}.\nThe Portal couldn't run it, so the last working version stays live.`,
    tree: tree.sha, parents: [bad],
  });
  await gh("PATCH", `/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: false });
  return commit.sha;
}

// ---------------------------------------------------------------- build + test + switch
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 600_000, ...opts });

async function healthy(port, ms, gaveUp = () => false) {
  const until = Date.now() + ms;
  while (Date.now() < until && !gaveUp()) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/functions/v1/joshua-owner/health`, { signal: AbortSignal.timeout(3000) });
      if (r.ok && (await r.json()).ok === true) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

async function testBuild() {
  const out = [];
  const child = spawn("node", [path.join(NEXT, "server.mjs")], { cwd: NEXT, env: { ...process.env, PORT: String(TEST_PORT), JOSHUA_ENV: envFile, JOSHUA_MODEL_DIR: path.join(LIVE, "models"), JOSHUA_SKIP_NATIVE_WHISPER: "1" } });
  child.stdout.on("data", (d) => out.push(String(d)));
  child.stderr.on("data", (d) => out.push(String(d)));
  let exited = false; child.on("exit", () => { exited = true; });
  const ok = await healthy(TEST_PORT, 45_000, () => exited);
  if (!exited) child.kill("SIGTERM");
  return { ok, output: out.join("").split("\n").filter(Boolean).slice(-20).join("\n") };
}

// server.mjs watches this file and lets the local brain go while it's there
function pauseLocalAI() {
  try { fs.writeFileSync(path.join(LIVE, ".local-ai-pause"), String(Date.now())); run("sleep", ["7"]); } catch (e) { log("couldn't pause the local brain:", e.message); }
}

function restartLive() {
  // run.sh restarts the brain a few seconds after it stops
  try { run("pkill", ["-f", "^node server.mjs$"]); } catch { /* wasn't running */ }
}

async function deploy(state, head) {
  const from = state.deployed;
  const changed = from ? git("diff", "--name-only", from, head).split("\n").filter(Boolean) : [BRAIN, PAGE];
  const brainChanged = changed.some((f) => f === BRAIN || f.startsWith("portal/"));
  if (changed.includes(PAGE)) {
    try { fs.copyFileSync(path.join(REPO, PAGE), PAGE_COPY); } catch (e) { log("page copy failed:", e.message); }
  }
  if (!brainChanged) {
    log(`${head.slice(0, 7)}: no brain changes (${changed.join(", ") || "nothing"}); page copy refreshed`);
    state.deployed = head; saveState(state);
    return;
  }
  const steps = [];
  const fail = async (step, error) => {
    steps.push(`${step}: FAILED`);
    log(`${head.slice(0, 7)} failed at ${step}:`, error);
    let reverted = "";
    try { reverted = await revert(head, from, changed.filter((f) => f === BRAIN || f.startsWith("portal/"))); } catch (e) { log("revert failed:", e.message); }
    await report(head, { status: "failed", step, steps: steps.join("; "), error: String(error).slice(0, 1800), reverted_by: reverted });
    state.failed = [...(state.failed ?? []).slice(-20), head];
    if (reverted) state.failed.push(reverted); // the revert brings back code that's already live
    if (reverted) state.deployed = reverted;
    saveState(state);
  };

  pauseLocalAI(); // it takes 580 MB, and building needs the room
  await report(head, { status: "building", step: "installing build tools", steps: "" });
  try { run("npm", ["install", "--no-audit", "--no-fund", "--omit=dev"], { cwd: path.join(REPO, "portal") }); steps.push("install: passed"); }
  catch (e) { return fail("install", e.stderr || e.message); }

  await report(head, { status: "building", step: "compiling the brain", steps: steps.join("; ") });
  fs.rmSync(NEXT, { recursive: true, force: true });
  try { run("node", [path.join(REPO, "portal", "build.mjs"), NEXT]); steps.push("compile: passed"); }
  catch (e) { return fail("compile", (e.stderr || e.stdout || e.message).slice(0, 1800)); }

  await report(head, { status: "building", step: "starting it on a spare port and checking its health", steps: steps.join("; ") });
  const t = await testBuild();
  if (!t.ok) return fail("health check", t.output || "it never answered /health");
  steps.push("health check: passed");

  // switch: keep the previous build so it can come back if the live start fails
  const prev = path.join(LIVE, "previous");
  fs.rmSync(prev, { recursive: true, force: true }); fs.mkdirSync(prev);
  for (const f of ["brain.mjs", "server.mjs", "meta.json"]) {
    if (fs.existsSync(path.join(LIVE, f))) fs.copyFileSync(path.join(LIVE, f), path.join(prev, f));
    fs.copyFileSync(path.join(NEXT, f), path.join(LIVE, f));
  }
  for (const f of ["embed.mjs"]) if (fs.existsSync(path.join(REPO, "portal", f))) fs.copyFileSync(path.join(REPO, "portal", f), path.join(LIVE, f));
  restartLive();
  if (!(await healthy(Number(process.env.PORT || 8080), 60_000))) {
    for (const f of fs.readdirSync(prev)) fs.copyFileSync(path.join(prev, f), path.join(LIVE, f));
    restartLive();
    return fail("going live", "the new brain passed its test but didn't come up on the live port; the previous one was put back");
  }
  steps.push("live: passed");
  await report(head, { status: "live", step: "live", steps: steps.join("; ") });
  state.deployed = head; saveState(state);
  log(`${head.slice(0, 7)} is live`);
}

// ---------------------------------------------------------------- the Portal's public address
async function publishAddress(state) {
  let url = "";
  try { url = (/https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(fs.readFileSync(TUNNEL_LOG, "utf8")) ?? [""])[0]; } catch { return; }
  if (!url || url === state.published_url || !GH_TOKEN) return;
  const body = JSON.stringify({ url, updated_at: new Date().toISOString() }, null, 1) + "\n";
  try {
    let sha;
    try { sha = (await gh("GET", `/contents/portal.json?ref=portal-address`)).sha; }
    catch (e) {
      if (e.status !== 404) throw e;
      try { await gh("GET", `/git/ref/heads/portal-address`); }
      catch (e2) {
        if (e2.status !== 404) throw e2;
        const main = await gh("GET", `/git/ref/heads/${BRANCH}`);
        await gh("POST", `/git/refs`, { ref: "refs/heads/portal-address", sha: main.object.sha });
      }
    }
    await gh("PUT", `/contents/portal.json`, { message: `Portal address: ${url}`, content: Buffer.from(body).toString("base64"), branch: "portal-address", ...(sha ? { sha } : {}) });
    state.published_url = url; saveState(state);
    log(`published address ${url}`);
  } catch (e) { log("could not publish address:", e.message); }
}

// ---------------------------------------------------------------- loop
async function tick() {
  const state = loadState();
  await publishAddress(state);
  if (!fs.existsSync(path.join(REPO, ".git"))) run("git", ["clone", "--quiet", REMOTE, REPO]);
  git("fetch", "--quiet", "origin", BRANCH);
  const head = git("rev-parse", `origin/${BRANCH}`);
  if (head === state.deployed || (state.failed ?? []).includes(head)) return;
  git("checkout", "--quiet", "--detach", head);
  try { await deploy(state, head); }
  finally { try { fs.rmSync(path.join(LIVE, ".local-ai-pause"), { force: true }); } catch { /* it lapses by itself after 10 minutes */ } }
}

if (process.argv.includes("--once")) {
  await tick();
  process.exit(0);
}
log(`updater watching ${GH_REPO}@${BRANCH} every ${INTERVAL / 1000}s${GH_TOKEN ? "" : " (no GitHub token: can't revert failed changes or publish the address)"}`);
for (;;) {
  try { await tick(); } catch (e) { log("update check failed:", e.message); }
  await new Promise((r) => setTimeout(r, INTERVAL));
}
