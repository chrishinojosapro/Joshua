// Joshua on the Portal: one public port.
//   /functions/v1/joshua-owner*        -> Joshua's brain (same paths the page used on Supabase)
//   /functions/v1/joshua-correspondence -> not moved yet (needs that function's code)
//   everything else                     -> PocketBase (the page itself, sign-in, admin dashboard)
import http from "node:http";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = process.env.JOSHUA_ENV || path.join(here, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    if (v !== "" && !process.env[m[1]]) process.env[m[1]] = v; // a blank inherited value never hides the real one
  }
}
process.env.SUPABASE_URL ||= process.env.PUBLIC_URL || "http://localhost:8080";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "pocketbase";
process.env.JOSHUA_MODEL_DIR ||= path.join(here, "models");

// Use native ARM Whisper for faster Portal transcription when the optional Termux build is installed.
const whisperHome = path.join(process.env.HOME || "", "whisper.cpp");
const whisperBin = path.join(whisperHome, "build/bin/whisper-server");
const whisperModel = path.join(whisperHome, "models/ggml-tiny.en.bin");
let whisperProcess = null;
const testRun = process.env.JOSHUA_SKIP_NATIVE_WHISPER === "1"; // the updater trying out a new build on a spare port
function startWhisper() {
  if (testRun || whisperProcess || !fs.existsSync(whisperBin) || !fs.existsSync(whisperModel)) return;
  const whisperPort = process.env.JOSHUA_NATIVE_WHISPER_PORT || "8181";
  process.env.JOSHUA_NATIVE_WHISPER_URL ||= `http://127.0.0.1:${whisperPort}`;
  // a Whisper left over from an earlier start would hold the port and share the CPU: clear it first
  try { spawnSync("pkill", ["-f", "build/bin/whisper-server"]); } catch { /* none running */ }
  // Whisper pads every clip to 30 s by default; the display never sends more than about 7 s,
  // so a 10 s audio window (512) makes each clip several times quicker to transcribe.
  const audioCtx = process.env.JOSHUA_WHISPER_AUDIO_CTX || "512";
  whisperProcess = spawn(whisperBin, ["-m", whisperModel, "--host", "127.0.0.1", "--port", whisperPort, "-t", "4", "-bo", "1", "-bs", "1", "-ac", audioCtx, "-nf", "-ng", "-nt"], { stdio: "ignore" });
  whisperProcess.on("error", (e) => console.error("native Whisper could not start:", e.message));
  whisperProcess.on("exit", (code) => { if (code && code !== 0) console.error(`native Whisper exited with code ${code}`); });
}
const stopWhisper = () => { if (whisperProcess && !whisperProcess.killed) whisperProcess.kill("SIGTERM"); whisperProcess = null; };
startWhisper();

// His local brain: a small AI run by llama.cpp (Termux package llama-cpp), started only when Chris puts it in charge.
// It needs about 70 MB plus the 700 MB model file, so Whisper steps aside while it runs, and it pauses while the updater builds a new version.
const localModels = ["LFM2.5-1.2B-Instruct-QAD-Q4_0.gguf", "Qwen3.5-0.8B-Q4_0.gguf"].map((f) => path.join(process.env.HOME || "", "models", f)); // best first
const localModel = process.env.JOSHUA_LOCAL_MODEL || localModels.find((f) => fs.existsSync(f)) || localModels[0];
const pauseFile = path.join(here, ".local-ai-pause");
// ~/joshua/.local-ai-off keeps it from loading at all: in local mode everything then goes to OpenRouter's free models, never
// Claude. It's there since December 21, 2026: loading LFM2.5 ran the Portal out of memory and Android closed everything.
const offFile = path.join(here, ".local-ai-off");
const paused = () => { if (fs.existsSync(offFile)) return true; try { return Date.now() - fs.statSync(pauseFile).mtimeMs < 10 * 60_000; } catch { return false; } };
const memFree = () => { try { return Number(/MemAvailable:\s+(\d+)/.exec(fs.readFileSync("/proc/meminfo", "utf8"))[1]) / 1024; } catch { return Infinity; } };
let restUntil = 0;
const localAI = {
  url: "http://127.0.0.1:8182", wanted: false, up: false, child: null, timer: null,
  installed: () => !testRun && fs.existsSync(localModel),
  ready: () => localAI.up,
  start() {
    if (!localAI.installed()) return;
    localAI.wanted = true;
    stopWhisper();
    localAI.tick();
    localAI.timer ??= setInterval(localAI.tick, 5000);
  },
  stop() {
    localAI.wanted = false; localAI.up = false;
    clearInterval(localAI.timer); localAI.timer = null;
    if (localAI.child) localAI.child.kill("SIGTERM");
    localAI.child = null;
    startWhisper();
  },
  async tick() {
    if (!localAI.wanted) return;
    if (coderAI.busy) { if (localAI.child) { localAI.child.kill("SIGTERM"); localAI.child = null; } localAI.up = false; return; }
    if (paused()) { if (localAI.child) { console.log("local brain: paused for an update"); localAI.child.kill("SIGTERM"); localAI.child = null; } localAI.up = false; return; }
    // Android closes everything in Termux when memory runs out, so the model waits for the brain to settle and for enough
    // room, and lets go early if room gets short (OpenRouter's free models answer meanwhile)
    if (localAI.child && memFree() < 350) {
      console.error(`local brain: only ${Math.round(memFree())} MB left, so it's resting for 5 minutes`);
      restUntil = Date.now() + 5 * 60_000; localAI.up = false; localAI.child.kill("SIGKILL"); localAI.child = null; return;
    }
    if (!localAI.child && (process.uptime() < 22 || Date.now() < restUntil || memFree() < 950)) return;
    if (!localAI.child) {
      try { spawnSync("pkill", ["-x", "llama-server"]); } catch { /* none running */ }
      // One conversation at a time, no thinking out loud. --no-repack matters: llama.cpp's repacked in-memory copy is faster
      // but needs 700 MB more, and Android answered that by shutting down everything in Termux (December 21, 2026).
      const threads = process.env.JOSHUA_LOCAL_THREADS || "4";
      const child = spawn("llama-server", ["-m", localModel, "--host", "127.0.0.1", "--port", "8182", "-t", threads, "-tb", threads, "-c", "2048", "-np", "1", "--cache-ram", "0", "--no-repack", "--ctx-checkpoints", "3", "--no-webui", "--reasoning-budget", "0"], { stdio: "ignore" });
      localAI.child = child;
      const gone = (why) => { if (localAI.child === child) { localAI.child = null; localAI.up = false; if (localAI.wanted) console.error(`local brain stopped (${why}); starting it again`); } };
      child.on("error", (e) => gone(e.message)); child.on("exit", (code, sig) => gone(sig || `code ${code}`));
    }
    try { localAI.up = (await fetch(`${localAI.url}/health`, { signal: AbortSignal.timeout(3000) })).ok; }
    catch (e) { if (e?.name !== "TimeoutError") localAI.up = false; }
  },
};
globalThis.__joshuaLocalAI = localAI;

// The coding model: LFM3-1.7B-Agentic-Coding (a 1.25 GB copy; the full 2.1 GB one doesn't fit in memory and took 7.5 s per
// token). It doesn't fit beside the chat model either, so the chat model steps aside while a change is being written.
const coderModel = path.join(process.env.HOME || "", "models", "LFM3-1.7B-Agentic-Coding-Q4_K_M.gguf");
const coderAI = {
  url: "http://127.0.0.1:8183", busy: false, child: null, guard: null, why: "",
  installed: () => !testRun && fs.existsSync(coderModel),
  async start() {
    if (coderAI.busy) throw new Error("already writing a change");
    if (paused()) throw new Error("the Portal is busy updating");
    coderAI.busy = true; coderAI.why = "";
    const began = Date.now();
    try {
      await localAI.tick();
      while (memFree() < 1000) { if (Date.now() - began > 20_000) throw new Error("the Portal is short on memory right now"); await new Promise((r) => setTimeout(r, 1000)); }
      const child = spawn("llama-server", ["-m", coderModel, "--host", "127.0.0.1", "--port", "8183", "-t", "4", "-tb", "4", "-c", "8192", "-np", "1", "--cache-ram", "0", "--no-repack", "--no-webui", "--jinja"], { stdio: "ignore" });
      coderAI.child = child;
      child.on("error", (e) => { coderAI.why ||= e.message; coderAI.child = null; }); child.on("exit", () => { if (coderAI.child === child) coderAI.child = null; });
      const quit = (why) => { coderAI.why = why; console.error(`coding model stopped: ${why}`); child.kill("SIGKILL"); };
      coderAI.guard = setInterval(() => {
        if (memFree() < 250) quit("the Portal ran short on memory");
        else if (paused()) quit("the Portal started an update");
        else if (Date.now() - began > 25 * 60_000) quit("it took too long");
      }, 1000);
      for (;;) {
        if (!coderAI.child) throw new Error(coderAI.why || "the coding model couldn't start");
        try { if ((await fetch(`${coderAI.url}/health`, { signal: AbortSignal.timeout(2000) })).ok) return; } catch { /* still loading */ }
        if (Date.now() - began > 120_000) throw new Error("the coding model took too long to load");
        await new Promise((r) => setTimeout(r, 1000));
      }
    } catch (e) { coderAI.stop(); throw e; }
  },
  stop() { clearInterval(coderAI.guard); if (coderAI.child) coderAI.child.kill("SIGKILL"); coderAI.child = null; coderAI.busy = false; },
};
globalThis.__joshuaCoder = coderAI;
// Would this TypeScript even parse? "" if it does, the mistake if it doesn't. Uses the esbuild the updater builds with.
coderAI.check = async (code) => {
  const esbuild = await import(pathToFileURL([path.join(here, "repo", "portal"), here].map((d) => path.join(d, "node_modules", "esbuild", "lib", "main.js")).find((f) => fs.existsSync(f))).href);
  try { await (esbuild.default ?? esbuild).transform(code, { loader: "ts", logLevel: "silent" }); return ""; }
  catch (e) { if (!e?.errors?.length) throw e; return `${e.errors[0].text} (line ${e.errors[0].location?.line ?? "?"})`; }
  finally { await (esbuild.default ?? esbuild).stop?.(); }
};
// ~/joshua/.openrouter-off: while this file is there, nothing is sent to OpenRouter (Chris can also switch it by voice)
const orOff = path.join(here, ".openrouter-off");
globalThis.__joshuaOpenRouter = { off: () => fs.existsSync(orOff), set: (on) => { if (on) fs.rmSync(orOff, { force: true }); else fs.writeFileSync(orOff, ""); } };
const stopAll = () => { stopWhisper(); coderAI.stop(); localAI.wanted = false; if (localAI.child) localAI.child.kill("SIGTERM"); };
process.on("exit", stopAll);
process.on("SIGTERM", () => { stopAll(); process.exit(0); });
process.on("SIGINT", () => { stopAll(); process.exit(0); });
globalThis.__joshuaJobs = [];

await import("./brain.mjs");
const brain = globalThis.__joshuaHandler;
if (typeof brain !== "function") throw new Error("brain did not register a handler");

const PB = new URL(process.env.PB_URL || "http://127.0.0.1:8090");
const PORT = Number(process.env.PORT || 8080);

const readBody = (req) => new Promise((ok, bad) => {
  const chunks = []; let n = 0;
  req.on("data", (c) => { n += c.length; if (n > 2_000_000) { bad(new Error("too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => ok(Buffer.concat(chunks)));
  req.on("error", bad);
});

async function toBrain(req, res, url) {
  const body = ["GET", "HEAD"].includes(req.method) ? undefined : await readBody(req);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const proto = req.headers["x-forwarded-proto"] || (req.headers["cf-visitor"]?.includes("https") ? "https" : "http");
  const request = new Request(`${proto}://${req.headers.host}${url.pathname}${url.search}`, { method: req.method, headers, body });
  let response;
  try { response = await brain(request); }
  catch (e) { console.error("brain crashed", e); response = new Response(JSON.stringify({ code: "internal", error: "Joshua hit an unexpected error." }), { status: 500 }); }
  const out = {};
  response.headers.forEach((v, k) => { out[k] = v; });
  res.writeHead(response.status, out);
  if (!response.body) return res.end();
  for await (const chunk of response.body) res.write(chunk);
  res.end();
}

function toPocketBase(req, res) {
  const p = http.request({ host: PB.hostname, port: PB.port, method: req.method, path: req.url, headers: { ...req.headers, host: PB.host } }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  p.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("PocketBase is not reachable."); });
  req.pipe(p);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/functions/v1/joshua-owner" || url.pathname.startsWith("/functions/v1/joshua-owner/")) return await toBrain(req, res, url);
    if (url.pathname.startsWith("/functions/v1/joshua-correspondence")) {
      res.writeHead(req.method === "OPTIONS" ? 204 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(req.method === "OPTIONS" ? "" : JSON.stringify({ error: "Correspondence is unavailable." }));
    }
    return toPocketBase(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(PORT, "0.0.0.0", () => console.log(`Joshua listening on :${PORT} (PocketBase at ${PB.origin})`));
