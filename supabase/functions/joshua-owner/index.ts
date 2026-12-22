// joshua-owner — the single backend for the Joshua page.
//
// Modes the page calls (all POST, owner-only):
//   ?mode=session      -> { owner: true }
//   ?mode=continuity   -> load / save / remove the "remember me" chat
//   ?mode=pair-issue   -> store a one-time device-link code
//   ?mode=pair-claim   -> redeem a device-link code
//   (no mode) + { historyAction }  -> shared chat history list/load/save/delete
//   (no mode) + { personal }       -> "my name is…", "forget my birthday", etc.
//   (no mode) + { messages }       -> talk to Joshua (brain + OpenRouter + Fish Audio)
//
// Required secrets: JOSHUA_OWNER_EMAIL (or JOSHUA_OWNER_USER_ID), and ANTHROPIC_API_KEY (Claude)
//                   or OPENROUTER_API_KEY (used only when no Anthropic key is set)
// Optional: ANTHROPIC_MODEL, ANTHROPIC_SUMMARY_MODEL, JOSHUA_EFFORT,
//           OPENROUTER_MODEL, OPENROUTER_SUMMARY_MODEL, FISH_AUDIO_API_KEY,
//           FISH_AUDIO_VOICE_ID, FISH_AUDIO_MODEL, JOSHUA_TIMEZONE,
//           JOSHUA_OWNER_NAME, JOSHUA_ALLOWED_ORIGINS

import { createClient } from "jsr:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import Anthropic from "npm:@anthropic-ai/sdk@1.21.0";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const env = (k: string, d = "") => Deno.env.get(k)?.trim() || d;

const SUPABASE_URL = env("SUPABASE_URL");
const SERVICE_KEY = env("SUPABASE_SERVICE_ROLE_KEY");
const OWNER_USER_ID = env("JOSHUA_OWNER_USER_ID");
const OWNER_EMAIL = env("JOSHUA_OWNER_EMAIL").toLowerCase();
const OWNER_NAME = env("JOSHUA_OWNER_NAME", "Chris");
const OPENROUTER_KEY = env("OPENROUTER_API_KEY");
// Claude (Anthropic) is used whenever its key is set; OpenRouter is only the old fallback.
const ANTHROPIC_KEY = env("ANTHROPIC_API_KEY");
const CLAUDE = ANTHROPIC_KEY.length > 20;
const claude = CLAUDE ? new Anthropic({ apiKey: ANTHROPIC_KEY, baseURL: "https://api.anthropic.com", maxRetries: 1 }) : null;
// How hard Claude thinks before a live reply: low keeps voice replies quick.
const CHAT_EFFORT = (["low", "medium", "high", "xhigh", "max"].includes(env("JOSHUA_EFFORT")) ? env("JOSHUA_EFFORT") : "low") as ClaudeEffort;
type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";
// Comma-separated lists: the next model is tried when one is busy or fails.
const modelList = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 3);
const CHAT_MODELS = CLAUDE
  ? modelList(env("ANTHROPIC_MODEL", "claude-haiku-5-5"))
  : modelList(env("OPENROUTER_MODEL", "openrouter/auto"));
// Models that can see the live video frames (defaults to the chat models; Nemotron "omni" models read images)
const VISION_MODELS = CLAUDE ? CHAT_MODELS : env("JOSHUA_VISION_MODEL") ? modelList(env("JOSHUA_VISION_MODEL")) : [];
const SUMMARY_SETTING = env(CLAUDE ? "ANTHROPIC_SUMMARY_MODEL" : "OPENROUTER_SUMMARY_MODEL");
// With Claude on, background work (memories, summaries, reflections) runs on free OpenRouter models
// to save money, and only falls back to Claude when they fail. Only free models (":free" or OpenRouter's "openrouter/free" router) are used here.
const FREE_BG = CLAUDE && OPENROUTER_KEY && env("JOSHUA_BACKGROUND", "free") !== "claude"
  ? modelList(env("OPENROUTER_SUMMARY_MODEL") || env("OPENROUTER_MODEL", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free")).filter((m) => m.endsWith(":free") || m === "openrouter/free")
  : [];
const MEMORY_MODELS = modelList(SUMMARY_SETTING).length ? modelList(SUMMARY_SETTING) : CHAT_MODELS;
const FISH_KEY = env("FISH_AUDIO_API_KEY");
const FISH_VOICE = env("FISH_AUDIO_VOICE_ID");
const FISH_MODEL = env("FISH_AUDIO_MODEL", "s1");
const FISH_FREE_MODEL = env("FISH_AUDIO_FREE_MODEL", "s2.1-pro-free");
const TZ = env("JOSHUA_TIMEZONE", "UTC");
const EMAIL_URL = env("JOSHUA_EMAIL_WEBHOOK_URL");
const EMAIL_SECRET = env("JOSHUA_EMAIL_WEBHOOK_SECRET");
const AGENT_EMAIL = env("JOSHUA_AGENT_EMAIL", "Silas's inbox");
const AGENT_NAME = env("JOSHUA_AGENT_NAME", "Silas");
const SPOTIFY_ID = env("JOSHUA_SPOTIFY_CLIENT_ID");
const SPOTIFY_SECRET = env("JOSHUA_SPOTIFY_CLIENT_SECRET");
const SPOTIFY_OK = SPOTIFY_ID.length >= 16 && SPOTIFY_SECRET.length >= 16;
// His own cloud computer (Oracle): it fetches tasks from here with this key.
const VM_SECRET = env("JOSHUA_VM_SECRET");
const VM_OK = VM_SECRET.length >= 32;
const EMAIL_OK = /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(EMAIL_URL) && EMAIL_SECRET.length >= 16;
const ALLOWED_ORIGINS = env("JOSHUA_ALLOWED_ORIGINS", "*").split(",").map((s) => s.trim()).filter(Boolean);

const SHORT_TERM_TURNS = 40; // recent turns sent to the model every reply
const SUMMARIZE_AFTER = 60; // unsummarized turns before older ones get folded into memory
const SUMMARIZE_BATCH = 20;
const RELEVANT_MEMORIES = 30;
const FULL_TURNS = 10; // recent turns he sees word for word; older ones are shortened

const db = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(public status: number, public code: string, message = "Joshua could not complete that.") {
    super(message);
  }
}

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const allow = ALLOWED_ORIGINS.includes("*")
    ? "*"
    : ALLOWED_ORIGINS.includes(origin) ? origin : (ALLOWED_ORIGINS[0] ?? "null");
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };
}

const json = (req: Request, status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors(req), "Content-Type": "application/json" },
  });

type Body = Record<string, unknown>;

async function readBody(req: Request): Promise<Body> {
  const text = await req.text();
  if (text.length > 900_000) throw new HttpError(413, "too_large", "That request is too large.");
  try {
    const value = text ? JSON.parse(text) : {};
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Body;
  } catch { /* fall through */ }
  throw new HttpError(400, "bad_json", "Joshua could not read that request.");
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const isHex = (v: unknown, len: number): v is string =>
  typeof v === "string" && v.length === len && /^[0-9a-f]+$/.test(v);
const isUuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

async function sha256hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function background(p: Promise<unknown>) {
  const safe = p.catch((e) => console.error("background task failed:", e));
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(safe);
}

function must<T>(res: { data: T; error: unknown }): T {
  if (res.error) {
    console.error(res.error);
    throw new HttpError(500, "db_error", "Joshua's storage had a problem. Try again.");
  }
  return res.data;
}

// ---------------------------------------------------------------------------
// Auth: only the owner account may use Joshua
// ---------------------------------------------------------------------------
// Verified sign-ins are remembered for a minute so each message skips a round trip to Supabase Auth.
const verifiedTokens = new Map<string, number>();

async function requireOwner(req: Request) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get("Authorization") ?? "");
  if (!m) throw new HttpError(401, "unauthorized", "Sign in to Joshua.");
  const until = verifiedTokens.get(m[1]);
  if (until && until > Date.now()) return;
  const { data, error } = await db.auth.getUser(m[1]);
  if (error || !data.user) throw new HttpError(401, "unauthorized", "Sign in to Joshua.");
  const byId = !!OWNER_USER_ID && data.user.id === OWNER_USER_ID;
  const byEmail = !!OWNER_EMAIL && !!data.user.email_confirmed_at && data.user.email?.toLowerCase() === OWNER_EMAIL;
  if (!byId && !byEmail) {
    throw new HttpError(403, "forbidden", "This account cannot use Joshua.");
  }
  if (verifiedTokens.size > 20) verifiedTokens.clear();
  verifiedTokens.set(m[1], Date.now() + 60_000);
}

// ---------------------------------------------------------------------------
// Time awareness
// ---------------------------------------------------------------------------
function describeGap(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 1) return "less than a minute";
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"}`;
  const h = Math.round(min / 60);
  if (h < 48) return `about ${h} hour${h === 1 ? "" : "s"}`;
  const d = Math.round(h / 24);
  if (d < 14) return `about ${d} days`;
  const w = Math.round(d / 7);
  if (w < 9) return `about ${w} weeks`;
  return `about ${Math.round(d / 30)} months`;
}

function localTime(date: Date, withDate = true): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    weekday: withDate ? "long" : "short",
    ...(withDate ? { year: "numeric", month: "long", day: "numeric" } : {}),
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function partOfDay(date: Date): string {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(date)) % 24;
  if (hour < 5) return "late night";
  if (hour < 12) return "morning";
  if (hour < 17) return "afternoon";
  if (hour < 21) return "evening";
  return "night";
}

function ageLabel(iso: string): string {
  const days = Math.floor((Date.now() - Date.parse(iso)) / 864e5);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" }).format(new Date(iso));
}

// ---------------------------------------------------------------------------
// Text similarity (for memory recall, de-duplication and FORGET)
// ---------------------------------------------------------------------------
const STOP = new Set(
  "the and for that this with you your are was were have has had but not his her him she they them their our what when where who how about just like from been will would could should into than then there here its it's i'm also very really".split(" "),
);
function stem(w: string): string {
  w = w.replace(/'s$/, "");
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (w.length > suffix.length + 3 && w.endsWith(suffix)) return w.slice(0, -suffix.length);
  }
  return w;
}
function words(s: string): Set<string> {
  const list = s.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}']{3,}/gu) ?? [];
  return new Set(list.filter((w) => !STOP.has(w)).map(stem));
}
function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / Math.min(a.size, b.size);
}
function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n / (a.size + b.size - n);
}

// ---------------------------------------------------------------------------
// Brain: prompt, memories, turns
// ---------------------------------------------------------------------------
const KINDS = new Set(["core", "long_term", "episodic", "fact", "emotion", "open_thread", "life_context"]);

type Memory = {
  id: string;
  kind: string;
  content: string;
  importance: number;
  emotion: string | null;
  about: string | null;
  created_at: string;
  updated_at: string | null;
  expires_at?: string | null;
  pinned?: boolean;
  short_note?: string | null;
};
type Person = {
  id: string;
  name: string;
  relationship: string | null;
  aliases: string[];
  summary: string | null;
  important_dates: string | null;
  updated_at: string;
};
type Turn = { role: "user" | "assistant"; content: string; created_at: string };
type MemoryWrite = { kind: string; importance: number; emotion: string | null; about: string | null; content: string };

const FALLBACK_PROMPT =
  `You are Joshua, ${OWNER_NAME}'s warm, witty, continuous voice companion. Speak naturally in short spoken sentences with no markdown, and never act like the conversation just started.`;

async function loadPrompt(): Promise<string> {
  const { data, error } = await db.from("joshua_brain_config").select("value").eq("key", "system_prompt").maybeSingle();
  if (error) console.error(error);
  return (data?.value as string | undefined)?.trim() || FALLBACK_PROMPT;
}

async function recentTurns(limit: number): Promise<Turn[]> {
  const rows = must(
    await db.from("joshua_brain_turns").select("role,content,created_at").eq("forgotten", false)
      .order("id", { ascending: false }).limit(limit),
  ) as Turn[];
  return rows.reverse();
}

// Warm caches: filled while you're still talking (?mode=warm) so the reply can start immediately.
const warm = {
  prompt: "",
  promptAt: 0,
  turns: [] as Turn[],
  turnsAt: 0,
  rows: [] as Memory[],
  rowsAt: 0,
  people: [] as Person[],
  peopleAt: 0,
};
const TURNS_FRESH_MS = 15_000;
const ROWS_FRESH_MS = 30_000;
const PROMPT_FRESH_MS = 120_000;

async function addTurn(role: "user" | "assistant", content: string) {
  must(await db.from("joshua_brain_turns").insert({ role, content }));
  if (Date.now() - warm.turnsAt < TURNS_FRESH_MS) {
    warm.turns = [...warm.turns, { role, content, created_at: new Date().toISOString() }].slice(-SHORT_TERM_TURNS);
  }
}

const memoriesChanged = () => { warm.rowsAt = 0; };
const peopleChanged = () => { warm.peopleAt = 0; };

async function getPrompt(): Promise<string> {
  if (!warm.prompt || Date.now() - warm.promptAt > PROMPT_FRESH_MS) {
    warm.prompt = await loadPrompt();
    warm.promptAt = Date.now();
  }
  return warm.prompt;
}

async function getTurns(force = false): Promise<Turn[]> {
  if (force || Date.now() - warm.turnsAt > TURNS_FRESH_MS) {
    warm.turns = await recentTurns(SHORT_TERM_TURNS);
    warm.turnsAt = Date.now();
  }
  return warm.turns.slice();
}

async function getMemoryRows(force = false): Promise<Memory[]> {
  if (force || Date.now() - warm.rowsAt > ROWS_FRESH_MS) {
    warm.rows = await fetchMemoryRows();
    warm.rowsAt = Date.now();
  }
  return warm.rows;
}

async function getPeople(force = false): Promise<Person[]> {
  if (force || Date.now() - warm.peopleAt > ROWS_FRESH_MS) {
    const { data, error } = await db.from("joshua_people").select("id,name,relationship,aliases,summary,important_dates,updated_at")
      .order("updated_at", { ascending: false }).limit(200);
    if (error) console.error("people load failed", error);
    warm.people = (data ?? []) as Person[];
    warm.peopleAt = Date.now();
  }
  return warm.people;
}

type Prepared = { prompt: string; turns: Turn[]; rows: Memory[]; people: Person[] };
const prepareContext = async (force = false): Promise<Prepared> => {
  const [prompt, turns, rows, people] = await Promise.all([getPrompt(), getTurns(force), getMemoryRows(force), getPeople(force)]);
  return { prompt, turns, rows, people };
};

async function fetchMemoryRows(): Promise<Memory[]> {
  const nowIso = new Date().toISOString();
  const rows = must(
    await db
      .from("joshua_brain_memory")
      .select("id,kind,content,short_note,importance,emotion,about,created_at,updated_at,expires_at,pinned")
      .or(`expires_at.is.null,expires_at.gt.${nowIso}`)
      .order("importance", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(800),
  ) as Memory[];
  // replies load only the short note of an emotional memory; the full detail stays in storage
  return rows.map((m) => (m.short_note?.trim() ? { ...m, content: m.short_note } : m));
}

type Ranked = {
  core: Memory[];
  pinned: Memory[];
  threads: Memory[];
  life: Memory[];
  days: Memory[];
  weeks: Memory[];
  episodes: Memory[];
  moods: Memory[];
  relevant: Memory[];
};
const shownMemories = (r: Ranked) =>
  [...r.core, ...r.pinned, ...r.threads, ...r.life, ...r.days, ...r.weeks, ...r.episodes, ...r.moods, ...r.relevant];

// With Claude on, each reply loads only the recap/summary layer, the identity facts and a small set of relevant facts.
// Adjustable trim for each live reply (set in Supabase, or change the defaults here).
const CLAUDE_FACTS = clamp(Number(env("JOSHUA_CLAUDE_FACTS", "8")) || 8, 0, 30); // relevant facts loaded per reply
const CLAUDE_HISTORY = clamp(Number(env("JOSHUA_CLAUDE_HISTORY", "14")) || 14, 4, 40); // recent messages sent per reply (never fewer than 4, the newest ones)
function claudeLayer(all: Ranked): Ranked {
  if (!CLAUDE) return all;
  return {
    ...all,
    // what's going on in his life and what was left unfinished: without these he talks like they just met
    threads: all.threads.slice(0, 4),
    life: all.life.slice(0, 4),
    moods: all.moods.slice(0, 2),
    days: all.days.slice(-2),
    weeks: all.weeks.slice(-1),
    episodes: all.episodes.slice(0, 2),
    relevant: all.relevant.slice(0, CLAUDE_FACTS),
  };
}

function rankMemories(rows: Memory[], query: string, limit = RELEVANT_MEMORIES, sims = new Map<string, number>()): Ranked {
  const nowIso = new Date().toISOString();
  const all = rows.filter((m) => !m.expires_at || m.expires_at > nowIso);
  const when = (m: Memory) => Date.parse(m.updated_at ?? m.created_at);
  const newest = (list: Memory[], n: number) => list.sort((a, b) => when(b) - when(a)).slice(0, n);
  const core = all.filter((m) => m.kind === "core");
  const pinned = all.filter((m) => m.pinned && m.kind !== "core");
  const free = all.filter((m) => !m.pinned && m.kind !== "core");
  // unfinished topics: the ones that connect to what he's saying first, then the newest
  const threads = newest(free.filter((m) => m.kind === "open_thread"), 8).sort((a, b) => (sims.get(b.id) ?? 0) - (sims.get(a.id) ?? 0));
  const life = newest(free.filter((m) => m.kind === "life_context"), 6);
  const days = newest(free.filter((m) => m.kind === "daily"), 7).reverse();
  const weeks = newest(free.filter((m) => m.kind === "weekly"), 2).reverse();
  const episodes = newest(free.filter((m) => m.kind === "episodic"), 5);
  const moods = newest(free.filter((m) => m.kind === "emotion"), 3);
  const used = new Set([...core, ...pinned, ...threads, ...life, ...days, ...weeks, ...episodes, ...moods].map((m) => m.id));

  const q = words(query);
  const now = Date.now();
  const relevant = free
    .filter((m) => !used.has(m.id))
    .map((m) => {
      const ageDays = (now - when(m)) / 864e5;
      const sim = sims.get(m.id);
      const rel = Math.max(overlap(q, words(`${m.content} ${m.about ?? ""}`)), sim ? clamp((sim - 0.18) / 0.2, 0, 1) : 0);
      // old recaps only come back when they actually relate to what he said
      if ((m.kind === "daily" || m.kind === "weekly" || m.kind === "episodic") && rel < 0.3) return { m, score: -1 };
      return { m, score: (m.importance / 10) * 0.35 + rel * 0.5 + Math.exp(-ageDays / 30) * 0.15 };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.m);

  return { core, pinned, threads, life, days, weeks, episodes, moods, relevant };
}

function memoryLine(m: Memory): string {
  const tags = [ageLabel(m.updated_at ?? m.created_at), m.about && `about ${m.about}`, m.emotion && `felt ${m.emotion}`]
    .filter(Boolean)
    .join(", ");
  return `- (${tags}) ${m.content.replace(/\s+/g, " ")}`;
}

/** How long temporary memories last: small moods fade in days, big life events last weeks or months. */
function fadeDays(kind: string, importance: number): number | null {
  if (kind === "emotion") return importance >= 9 ? 21 : importance >= 7 ? 10 : importance >= 5 ? 4 : 2;
  if (kind === "life_context") return importance >= 9 ? 120 : importance >= 7 ? 45 : 21;
  return null;
}

async function applyMemoryOps(remember: MemoryWrite[], forget: string[]) {
  if (!remember.length && !forget.length) return;
  const existing = must(
    await db.from("joshua_brain_memory").select("id,kind,content,pinned").limit(3000),
  ) as Pick<Memory, "id" | "kind" | "content" | "pinned">[];

  for (const f of forget) {
    const fw = words(f);
    let best: (typeof existing)[number] | null = null;
    let bestScore = 0;
    for (const m of existing) {
      // core and pinned memories are only removed when he explicitly says to forget them (ERASE)
      if (m.kind === "core" || m.pinned || m.kind === "daily" || m.kind === "weekly") continue;
      const s = overlap(fw, words(m.content));
      if (s > bestScore) [best, bestScore] = [m, s];
    }
    if (best && bestScore >= 0.6) {
      must(await db.from("joshua_brain_memory").delete().eq("id", best.id));
      existing.splice(existing.indexOf(best), 1);
    }
  }

  for (const r of remember) {
    const rw = words(r.content);
    const dup = existing.find((m) => m.kind === r.kind && jaccard(rw, words(m.content)) >= 0.6);
    if (dup?.pinned) continue; // never overwrite something he asked to keep forever
    const days = fadeDays(r.kind, r.importance);
    const row = {
      ...r,
      updated_at: new Date().toISOString(),
      expires_at: days ? new Date(Date.now() + days * 864e5).toISOString() : null,
      embedding: null, // re-embedded in the background
    };
    if (dup) {
      must(await db.from("joshua_brain_memory").update(row).eq("id", dup.id));
      dup.content = r.content;
    } else {
      const inserted = must(await db.from("joshua_brain_memory").insert(row).select("id").single()) as { id: string };
      existing.push({ id: inserted.id, kind: r.kind, content: r.content, pinned: false });
    }
  }
  memoriesChanged();
}

/** Replace the single memory tied to a profile field (name, birthday, …). */
async function setProfileMemory(field: string, write: MemoryWrite | null) {
  const tag = `profile:${field}`;
  must(await db.from("joshua_brain_memory").delete().eq("about", tag));
  if (write) must(await db.from("joshua_brain_memory").insert({ ...write, about: tag, updated_at: new Date().toISOString() }));
  memoriesChanged();
}

type PersonWrite = Omit<Person, "id" | "updated_at">;

// Commands can come mid-line ("On it! EMAIL|…") or wrapped in markdown; put each on its own line.
const COMMAND_INLINE = /[ \t]*[*_`"']*(?=\b(?:EMAIL|SPOTIFY|CODE|COMPUTER|REMEMBER|FORGET|PIN|ERASE|PERSON|ALARM)\s*\||\bCODE_(?:OK|NO|UNDO)\b|\b(?:SEARCH|WEB|WEATHER)\s*\|)/g;
const separateCommands = (text: string) => text.replace(COMMAND_INLINE, "\n");

// Pull REMEMBER / FORGET / PIN / ERASE / PERSON / EMAIL lines out of the model's reply
function splitReply(raw: string) {
  const remember: MemoryWrite[] = [];
  const forget: string[] = [];
  const emails: { subject: string; body: string }[] = [];
  const spotifyCmds: SpotifyCmd[] = [];
  const codeCmds: { action: string; arg: string; target: string }[] = [];
  const computer: string[] = [];
  const pins: { about: string | null; content: string }[] = [];
  const erases: { what: string; person: string | null }[] = [];
  const people: PersonWrite[] = [];
  const alarms: AlarmCmd[] = [];
  const spoken: string[] = [];
  const empty = (s: string) => /^(none|null|n\/a|-|)$/i.test(s);

  for (const line of separateCommands(raw).split(/\r?\n/)) {
    const t = line.trim().replace(/^[-*•`"'_>]+\s*/, "").replace(/[`*_"']+$/, "").trim();
    let m = /^REMEMBER\s*[|:]\s*(.*)$/i.exec(t);
    if (m) {
      const parts = m[1].split("|").map((s) => s.trim());
      if (parts.length >= 5) {
        const [kind, imp, emo, about, ...rest] = parts;
        const content = rest.join(" | ").trim();
        if (KINDS.has(kind.toLowerCase()) && content) {
          remember.push({
            kind: kind.toLowerCase(),
            importance: clamp(parseInt(imp, 10) || 5, 1, 10),
            emotion: empty(emo) ? null : emo.slice(0, 40),
            about: empty(about) ? null : about.replace(/^profile:/i, "").slice(0, 60),
            content: content.slice(0, 500),
          });
        }
      }
      continue;
    }
    m = /^ALARM\s*[|:]\s*(.*)$/i.exec(t);
    if (m) {
      const [action, a, b, c] = m[1].split("|").map((x) => x.trim());
      const act = (action || "").toLowerCase();
      if (["set", "change", "off", "on", "delete"].includes(act)) alarms.push({ action: act as AlarmCmd["action"], a: a ?? "", b: b ?? "", c: c ?? "" });
      continue;
    }
    m = /^PIN\s*[|:]\s*(.*)$/i.exec(t);
    if (m) {
      const [about, ...rest] = m[1].split("|").map((x) => x.trim());
      const content = rest.join(" | ").trim() || (rest.length ? "" : about);
      if (content) pins.push({ about: rest.length && !empty(about) ? about.slice(0, 60) : null, content: content.slice(0, 500) });
      continue;
    }
    m = /^ERASE\s*[|:]\s*(.*)$/i.exec(t);
    if (m) {
      const [what, person] = m[1].split("|").map((x) => x.trim());
      if (what) erases.push({ what: what.slice(0, 300), person: person && !empty(person) ? person.slice(0, 60) : null });
      continue;
    }
    m = /^PERSON\s*[|:]\s*(.*)$/i.exec(t);
    if (m) {
      const [name, rel, aliases, summary, dates] = m[1].split("|").map((x) => x.trim());
      if (name && !empty(name)) {
        people.push({
          name: name.slice(0, 60),
          relationship: rel && !empty(rel) ? rel.slice(0, 80) : null,
          aliases: (aliases ?? "").split(",").map((a) => a.trim()).filter((a) => a && !empty(a)).slice(0, 8).map((a) => a.slice(0, 40)),
          summary: summary && !empty(summary) ? summary.slice(0, 600) : null,
          important_dates: dates && !empty(dates) ? dates.slice(0, 200) : null,
        });
      }
      continue;
    }
    m = /^EMAIL\s*\|\s*(.*)$/i.exec(t);
    if (m) {
      const [subject, ...rest] = m[1].split("|");
      const body = rest.join("|").replace(/\\n/g, "\n").trim();
      if (body) emails.push({ subject: subject.trim().slice(0, 200) || "Message from Joshua", body: body.slice(0, 10000) });
      continue;
    }
    if (/^(SEARCH|WEB|WEATHER)\s*\|/.test(t)) continue; // lookups: handled while the reply streams
    m = /^CODE_(OK|NO|UNDO)\b/.exec(t);
    if (m) {
      codeCmds.push({ action: m[1].toLowerCase(), arg: "", target: "" });
      continue;
    }
    m = /^CODE\s*\|\s*(.*)$/.exec(t);
    if (m) {
      const [target, ...rest] = m[1].split("|").map((x) => x.trim());
      const alias: Record<string, string> = { page: "page", html: "page", "index.html": "page", ui: "page", frontend: "page", web: "page", brain: "brain", backend: "brain", server: "brain", both: "both", all: "both" };
      const t2 = alias[target.toLowerCase()];
      const arg = (t2 ? rest.join(" | ") : m[1]).trim();
      if (arg) codeCmds.push({ action: "edit", arg: arg.slice(0, 2000), target: t2 ?? "both" });
      continue;
    }
    m = /^COMPUTER\s*\|\s*(.*)$/.exec(t);
    if (m) {
      const task = m[1].replace(/\\n/g, "\n").trim();
      if (task) computer.push(task.slice(0, 6000));
      continue;
    }
    m = /^SPOTIFY\s*\|\s*(.*)$/i.exec(t);
    if (m) {
      const [action, arg, kind] = m[1].split("|").map((x) => x.trim());
      if (action) spotifyCmds.push({ action: action.slice(0, 20), arg: (arg ?? "").slice(0, 200), kind: (kind ?? "").slice(0, 20) });
      continue;
    }
    m = /^FORGET\s*[|:]\s*(.*)$/i.exec(t);
    if (m) {
      if (m[1].trim()) forget.push(m[1].trim().slice(0, 300));
      continue;
    }
    spoken.push(line);
  }

  const text = spoken
    .join("\n")
    .replace(/\*\*|__|`|^#+\s*/gm, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
  return {
    text,
    remember: remember.slice(0, 8),
    forget: forget.slice(0, 3),
    emails: emails.slice(0, 2),
    spotify: spotifyCmds.slice(0, 3),
    code: codeCmds.slice(0, 2),
    computer: computer.slice(0, 2),
    pins: pins.slice(0, 4),
    erases: erases.slice(0, 3),
    people: people.slice(0, 6),
    alarms: alarms.slice(0, 4),
  };
}

// ----- Alarms Joshua sets himself (ALARM lines), saved on the display like the ones the page sets
type AlarmCmd = { action: "set" | "change" | "off" | "on" | "delete"; a: string; b: string; c: string };
/** "6:30am", "18:30", "7 pm", "7" -> "6:30 AM" style, the way the display stores alarm times */
function alarmTime(v: string): string | null {
  const m = /(\d{1,2})(?::([0-5]\d))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)?/i.exec(v || "");
  if (!m) return null;
  let h = Number(m[1]); const min = Number(m[2] || 0); const ap = (m[3] || "").toLowerCase().replace(/[.\s]/g, "");
  if (h > 23) return null;
  if (ap === "pm" && h < 12) h += 12; if (ap === "am" && h === 12) h = 0;
  if (!ap && h >= 1 && h <= 12 && /\b(tonight|evening|afternoon)\b/i.test(v)) h = h % 12 + 12;
  return `${h % 12 || 12}:${String(min).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
function alarmRepeatOf(v: string): string {
  const x = (v || "").toLowerCase();
  return /weekday/.test(x) ? "weekdays" : /weekend/.test(x) ? "weekends" : /daily|every ?day|every morning/.test(x) ? "daily" : "once";
}
async function runAlarmCommands(cmds: AlarmCmd[]) {
  for (const c of cmds) {
    try {
      const { data } = await db.from("joshua_display").select("*").eq("kind", "alarm");
      const list = (data ?? []) as { id: string; title: string; done: boolean; data: { time?: string; repeat?: string } | null }[];
      const same = (t: string) => { const want = alarmTime(t); return list.filter((x) => want && alarmTime(x.data?.time ?? "") === want); };
      const now = new Date().toISOString();
      if (c.action === "set") {
        const time = alarmTime(c.a);
        if (!time) { console.error(`ALARM set: couldn't read the time "${c.a}"`); continue; }
        const repeat = alarmRepeatOf(c.b);
        const title = (c.c || "Alarm").slice(0, 80);
        const { error } = await db.from("joshua_display").insert({ kind: "alarm", title, body: "", when_at: null, done: false, data: { time, repeat }, created_at: now, updated_at: now });
        if (error) throw error;
        console.log(`alarm set by Joshua: ${time} (${repeat})${title !== "Alarm" ? ` "${title}"` : ""}`);
      } else if (c.action === "change") {
        const from = same(c.a); const to = alarmTime(c.b);
        const target = from[0] ?? (list.length === 1 ? list[0] : null);
        if (!target || !to) { console.error(`ALARM change: no alarm at "${c.a}" or bad time "${c.b}"`); continue; }
        const repeat = c.c ? alarmRepeatOf(c.c) : target.data?.repeat;
        await db.from("joshua_display").update({ done: false, data: { ...(target.data ?? {}), time: to, ...(repeat ? { repeat } : {}) }, updated_at: now }).eq("id", target.id);
        console.log(`alarm moved by Joshua: ${target.data?.time} -> ${to}`);
      } else {
        const pick = /^all$/i.test(c.a) ? list : same(c.a).length ? same(c.a) : list.length === 1 ? list : [];
        for (const x of pick) {
          if (c.action === "delete") await db.from("joshua_display").delete().eq("id", x.id);
          else await db.from("joshua_display").update({ done: c.action === "off", updated_at: now }).eq("id", x.id);
        }
        console.log(`alarm ${c.action} by Joshua: ${pick.map((x) => x.data?.time).join(", ") || "(none matched)"}`);
      }
    } catch (e) {
      console.error("alarm command failed", e instanceof Error ? e.message : e);
    }
  }
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------
type ChatMsg = { role: "system" | "user" | "assistant"; content: string };
type VisionPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type WireMsg = { role: ChatMsg["role"]; content: string | VisionPart[] };

type LlmOpts = {
  models?: string[];
  maxTokens?: number;
  temperature?: number;
  penalties?: boolean;
  stream?: boolean;
  effort?: "low" | "medium" | "high";
  timeoutMs?: number;
  free?: boolean; // background: use the free OpenRouter models even though Claude is on
  claude?: boolean; // always Claude (his eyes and his code changes)
  quiet?: boolean; // a failure here has a fallback, so don't put it in his glitch log
  quick?: boolean; // a live voice reply: answer at once, no thinking first (where the model allows it)
};

// Live replies skip thinking so his voice starts sooner (set JOSHUA_THINK=on to keep it).
const THINK_LIVE = env("JOSHUA_THINK").toLowerCase() === "on";
function claudeThinking(model: string, effort: ClaudeEffort, quick: boolean) {
  if (!quick || THINK_LIVE) return { type: "adaptive" as const };
  const lowEffort = effort === "low" || effort === "medium" || effort === "high";
  if (/^claude-sonnet-5-5/.test(model)) return lowEffort ? { type: "between_tools" as const } : { type: "adaptive" as const };
  if (/^claude-(opus-5-5|fable|mythos)/.test(model)) return { type: "adaptive" as const }; // these always think
  if (/^claude-(haiku-5-5|opus-5$|opus-5-)/.test(model)) return lowEffort ? { type: "disabled" as const } : { type: "adaptive" as const };
  return { type: "disabled" as const };
}

// ----- Claude: the same answers the rest of the brain expects, so every caller keeps working.
type ClaudeMsg = Anthropic.Beta.BetaMessageParam;
type ClaudeBlock = Anthropic.Beta.BetaContentBlockParam;

/** System messages become Claude's system prompt; images become image blocks. */
function toClaude(messages: WireMsg[]): { system: string; msgs: ClaudeMsg[] } {
  const system: string[] = [];
  const msgs: ClaudeMsg[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      const text = typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
      if (!msgs.length) system.push(text);
      else msgs.push({ role: "user", content: `(Note from your own system, not from ${OWNER_NAME}:)\n${text}` });
      continue;
    }
    let content: string | ClaudeBlock[];
    if (typeof m.content === "string") content = m.content;
    else {
      content = [];
      for (const p of m.content) {
        if (p.type === "text") {
          if (p.text.trim()) content.push({ type: "text", text: p.text });
          continue;
        }
        const d = /^data:(image\/(?:jpeg|png|gif|webp));base64,(.+)$/s.exec(p.image_url.url);
        if (d) content.push({ type: "image", source: { type: "base64", media_type: d[1] as "image/jpeg", data: d[2] } });
        else if (/^https:\/\//.test(p.image_url.url)) content.push({ type: "image", source: { type: "url", url: p.image_url.url } });
      }
    }
    if (typeof content === "string" ? !content.trim() : !content.length) continue;
    msgs.push({ role: m.role as "user" | "assistant", content });
  }
  if (!msgs.length || msgs[0].role !== "user") msgs.unshift({ role: "user", content: "(The conversation continues.)" });
  return { system: system.join("\n\n"), msgs };
}

/** Logs what went wrong with Claude in plain words and turns it into the brain's usual error. */
function claudeFailed(e: unknown, timeoutMs: number): HttpError {
  if (e instanceof Anthropic.APIConnectionTimeoutError) {
    logGlitch("ai_no_answer", `Claude didn't answer within ${Math.round(timeoutMs / 1000)} s`);
    return new HttpError(502, "text_upstream", "The text provider did not answer.");
  }
  if (e instanceof Anthropic.APIConnectionError) {
    logGlitch("ai_no_answer", "couldn't reach Claude (Anthropic's API)");
    return new HttpError(502, "text_upstream", "The text provider did not answer.");
  }
  if (e instanceof Anthropic.RateLimitError) {
    logGlitch("ai_busy", "Claude said too many requests for now (the Anthropic account's rate limit)");
    return new HttpError(503, "text_provider_limit", "The text provider is busy.");
  }
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    logGlitch("ai_error", "Anthropic turned down the API key (it's wrong, revoked, or lacks access)");
    return new HttpError(502, "text_provider_error", "The text provider could not answer.");
  }
  if (e instanceof Anthropic.APIError) {
    const why = String(e.message ?? "").slice(0, 300);
    console.error("Claude error", e.status, why);
    const credit = /credit balance|billing|spend limit/i.test(why);
    if (e.status === 529 || (e.status ?? 0) >= 500) {
      logGlitch("ai_busy", `Claude was overloaded or had a server error (${e.status})`);
      return new HttpError(503, "text_provider_limit", "The text provider is busy.");
    }
    logGlitch("ai_error", credit
      ? "the Anthropic account is out of credits or hit its spend limit (add credits in the Claude Console)"
      : `Claude returned an error (${e.status}): ${why.slice(0, 160)}`);
    return new HttpError(502, "text_provider_error", "The text provider could not answer.");
  }
  console.error("Claude call failed", e);
  logGlitch("ai_error", `the Claude call failed: ${e instanceof Error ? e.message.slice(0, 160) : "unknown error"}`);
  return new HttpError(502, "text_provider_error", "The text provider could not answer.");
}

const HAS_FALLBACK = /^claude-(?:fable-5-[12]|opus-5(?:-5)?|sonnet-5-5)$/;
const busyClaude = (e: HttpError) => e.code === "text_provider_limit" || e.code === "text_upstream";

/**
 * Asks Claude and answers in the shape the rest of the brain already reads
 * (OpenRouter-style JSON, or a stream of "data:" lines), so nothing else had to change.
 */
async function askClaude(messages: WireMsg[], opts: LlmOpts, timeoutMs: number): Promise<Response> {
  const models = (opts.models?.length ? opts.models : CHAT_MODELS).filter((m) => m.startsWith("claude-"));
  if (!models.length) models.push("claude-haiku-5-5");
  const { system, msgs } = toClaude(messages);
  const effort: ClaudeEffort = opts.effort ?? CHAT_EFFORT;
  let last: HttpError | null = null;
  for (const model of models) {
    const params = {
      model,
      max_tokens: Math.max(opts.maxTokens ?? 1500, 4000), // thinking shares this room
      ...(system ? { system } : {}),
      messages: msgs,
      thinking: claudeThinking(model, effort, opts.quick === true) as Anthropic.Beta.BetaThinkingConfigParam,
      output_config: { effort },
      // if a safety check declines, Anthropic answers with a fallback model in the same call
      // (only the bigger models offer this; Haiku doesn't)
      ...(HAS_FALLBACK.test(model)
        ? { betas: ["server-side-fallback-2026-07-01"] as Anthropic.Beta.AnthropicBeta[], fallbacks: "default" as const }
        : {}),
    };
    try {
      if (!opts.stream) {
        const res = await claude!.beta.messages.create(params, { timeout: timeoutMs });
        const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
        if (res.stop_reason === "refusal" && !text.trim()) logGlitch("ai_declined", `Claude declined to answer (${res.stop_details?.category ?? "no reason given"})`);
        return new Response(JSON.stringify({ model: res.model, choices: [{ message: { content: text }, finish_reason: res.stop_reason }] }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      const events = await claude!.beta.messages.create({ ...params, stream: true }, { timeout: timeoutMs });
      const encoder = new TextEncoder();
      const line = (o: unknown) => encoder.encode(`data: ${JSON.stringify(o)}\n\n`);
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          let said = false;
          try {
            for await (const ev of events) {
              if (ev.type === "content_block_delta" && ev.delta.type === "text_delta" && ev.delta.text) {
                said = true;
                controller.enqueue(line({ model: params.model, choices: [{ delta: { content: ev.delta.text } }] }));
              } else if (ev.type === "message_delta" && ev.delta.stop_reason === "refusal" && !said) {
                logGlitch("ai_declined", "Claude declined to answer this one");
              }
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          } catch (e) {
            claudeFailed(e, timeoutMs);
            controller.enqueue(line({ error: { message: "Claude stopped partway through" } }));
          } finally {
            try { controller.close(); } catch { /* listener left */ }
          }
        },
        cancel() {
          events.controller.abort();
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    } catch (e) {
      last = claudeFailed(e, timeoutMs);
      if (!busyClaude(last)) throw last; // only a busy or silent model is worth trying the next one for
    }
  }
  throw last ?? new HttpError(502, "text_provider_error", "The text provider could not answer.");
}

async function openRouter(messages: WireMsg[], opts: LlmOpts, timeoutMs: number): Promise<Response> {
  if (CLAUDE && !opts.free && mainAI !== "local") return askClaude(messages, opts, timeoutMs);
  const logGlitch = opts.quiet ? (kind: string, detail: string) => console.error(`free background model: ${kind}: ${detail}`) : glitchLog;
  const models = mainAI === "local" ? freeModels(opts.models) : opts.models?.length ? opts.models : CHAT_MODELS;
  if (openRouterOff()) throw new HttpError(503, "openrouter_off", "OpenRouter is turned off.");
  if (!OPENROUTER_KEY) throw new HttpError(503, "text_provider_error", "Joshua's text provider is not configured.");
  let r: Response;
  try {
    r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENROUTER_KEY}`,
        "Content-Type": "application/json",
        "X-Title": "Joshua",
      },
      body: JSON.stringify({
        ...(models.length > 1 ? { models } : { model: models[0] }),
        messages,
        max_tokens: opts.maxTokens ?? 1500,
        temperature: opts.temperature ?? 0.9,
        ...(opts.penalties ? { frequency_penalty: 0.5, presence_penalty: 0.4 } : {}),
        ...(opts.stream ? { stream: true } : {}),
        reasoning: mainAI === "local" && opts.stream && !THINK_LIVE ? { enabled: false } : opts.effort ? { effort: opts.effort, exclude: true } : { exclude: true },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timedOut = e instanceof DOMException && e.name === "TimeoutError";
    logGlitch("ai_no_answer", timedOut ? `the AI service didn't answer within ${Math.round(timeoutMs / 1000)} s` : "couldn't reach the AI service");
    throw new HttpError(502, "text_upstream", "The text provider did not answer.");
  }
  if (r.status === 429) {
    const why = (await r.text().catch(() => "")).slice(0, 600);
    if (/per[- ]day|daily|free-models-per-day/i.test(why)) {
      const reset = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1));
      const msg = `Joshua has used up today's free AI messages. They reset at ${localTime(reset, false)}.`;
      logGlitch("ai_daily_limit", `OpenRouter's free models allow a limited number of requests a day and today's are used up; they reset at ${localTime(reset, false)}`);
      throw new HttpError(503, "text_daily_limit", msg);
    }
    logGlitch("ai_busy", "the free AI service said too many requests (it allows about 20 a minute)");
    throw new HttpError(503, "text_provider_limit", "The text provider is busy.");
  }
  if (!r.ok) {
    const why = (await r.text().catch(() => "")).slice(0, 500);
    console.error("OpenRouter error", r.status, why);
    logGlitch("ai_error", `the AI service returned an error (${r.status})${r.status === 402 ? ": the OpenRouter account is out of credits" : ""}`);
    throw new HttpError(502, "text_provider_error", "The text provider could not answer.");
  }
  return r;
}

// ----- His own glitch log: what went wrong, so he can tell Chris instead of guessing
type Glitch = { at: string; source: string; kind: string; detail: string };
const glitchMem: Glitch[] = []; // also kept here in case the table isn't there yet
let glitchTable = true;
const glitchLog = (kind: string, detail: string) => logGlitch(kind, detail);
function logGlitch(kind: string, detail: string, source = "brain") {
  const g = { at: new Date().toISOString(), source, kind: kind.slice(0, 40), detail: detail.slice(0, 500) };
  console.error(`glitch (${source}): ${kind}: ${g.detail}`);
  glitchMem.push(g);
  if (glitchMem.length > 30) glitchMem.shift();
  if (!glitchTable) return;
  background((async () => {
    const { error } = await db.from("joshua_events").insert(g);
    if (error) {
      glitchTable = false;
      console.error("glitch log: run the glitch-log SQL so glitches are kept between restarts");
    }
  })());
}

const GLITCH_ASK = /\b(glitch\w*|errors?|bugs?|hiccups?|what (just )?happened|went wrong|cut (out|off)|froze|frozen|stall\w*|stop(ped)? (talking|responding|answering|listening)|didn'?t (answer|respond|reply|finish)|not (working|responding|answering)|broke\w*|crash\w*|lag\w*)\b/i;

const EVENTS_ASK = /\b(events?|awareness|entries|joshua_events|log)\b/i;

/** Read-only: the 50 newest rows of joshua_events, shown to Joshua when Chris asks about them. */
async function recentEvents(): Promise<string> {
  const { data, error } = await db.from("joshua_events").select("*").order("at", { ascending: false }).limit(50);
  if (error) return "JOSHUA_EVENTS (read-only): couldn't read the table just now.";
  const rows = (data ?? []) as Record<string, unknown>[];
  if (!rows.length) return "JOSHUA_EVENTS (read-only, newest first): no rows.";
  const lines = rows.map((r) => {
    const at = String(r.created_at ?? r.at ?? "");
    const action = String(r.action ?? r.kind ?? "");
    const payload = r.payload ?? r.detail ?? "";
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    return `- ${at} ${action}: ${text.slice(0, 200)}`;
  });
  return ["JOSHUA_EVENTS (read-only, newest first, last 50 rows):", ...lines].join("\n");
}

async function glitchContext(userText: string): Promise<string> {
  const base = await glitchContextBase(userText);
  if (!EVENTS_ASK.test(userText)) return base;
  return [base, await recentEvents()].filter(Boolean).join("\n\n");
}

async function glitchContextBase(userText: string): Promise<string> {
  const asked = GLITCH_ASK.test(userText);
  const since = new Date(Date.now() - (asked ? 864e5 : 30 * 60_000)).toISOString();
  let rows: Glitch[] = [];
  let fromTable = false;
  if (glitchTable) {
    const { data, error } = await db.from("joshua_events").select("at,source,kind,detail").gte("at", since).order("at", { ascending: false }).limit(asked ? 20 : 8);
    if (!error) rows = (data ?? []) as Glitch[], fromTable = true;
  }
  // no table yet: use what this server remembers since it started
  if (!fromTable) rows = glitchMem.filter((g) => g.at >= since).reverse().slice(0, asked ? 20 : 8);
  if (!rows.length) return asked ? "YOUR GLITCH LOG: nothing went wrong in the last 24 hours as far as you can see." : "";
  const lines = [
    `YOUR GLITCH LOG (things that went wrong ${asked ? "in the last 24 hours" : "in the last half hour"}, newest first; "page" = what ${OWNER_NAME} saw on his screen, "brain" = your server):`,
    ...rows.map((g) => `- ${localTime(new Date(g.at), false)} (${g.source}) ${g.kind}: ${g.detail}`),
    `If one of these explains a gap, a stall or a missing answer, own it briefly and say what actually happened in plain words (and when it resets or what fixes it). Don't blame "the connection" unless an entry says so, and don't make up causes that aren't here.`,
  ];
  return lines.join("\n");
}

// ----- Self-awareness: what Chris has asked of him, and whether his own recent replies kept to it.
// Nothing here changes or blocks what he says; it shows him, so he can notice and correct himself.
type OwnerAsk = { ask: string; phrase: string | null; at: string };
const ASK_SAY = /\b(?:stop|quit|don'?t|do not|never|no more)\s+(?:ever\s+)?(?:saying|say|using|starting (?:with|off with|your (?:replies|answers|sentences) with))\s+(.+)/i;
const CALLED_OUT = /\b(i (?:just |already )?told you (?:not )?to|you (?:did|said) it again|(?:you(?:'re| are)|you keep) (?:still |again )?(?:saying|doing) (?:it|that)|you didn'?t (?:listen|follow|catch)|(?:after|when) i told you (?:not )?to|again after i)\b/i;
let asksCache: OwnerAsk[] | null = null;

function askPhrase(raw: string): string | null {
  const p = raw.replace(/^[\s"'“”‘’`*_—–-]+/, "").split(/[:.?!"“”]|\s[—–-]{2,}\s|\bor\b|\banymore\b|\bplease\b/i)[0]
    .replace(/[\s"'“”‘’`*_,—–-]+$/, "").trim();
  const words = p.split(/\s+/).filter(Boolean);
  return words.length && words.length <= 8 && p.length >= 3 ? p : null;
}
const norm = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9']+/g, " ").trim()} `;

async function loadAsks(turns: Turn[]): Promise<OwnerAsk[]> {
  if (asksCache) return asksCache;
  const { data, error } = await db.from("joshua_brain_config").select("value").eq("key", "owner_asks").maybeSingle();
  if (!error && data?.value) {
    try {
      return (asksCache = JSON.parse(data.value as string) as OwnerAsk[]);
    } catch { /* rebuild below */ }
  }
  // first time: pick up what he already asked in the recent conversation
  const found: OwnerAsk[] = [];
  for (const t of turns) {
    const m = t.role === "user" ? ASK_SAY.exec(t.content) : null;
    const phrase = m ? askPhrase(m[1]) : null;
    if (phrase && !found.some((a) => norm(a.phrase ?? "") === norm(phrase))) found.push({ ask: `He doesn't want to hear you say "${phrase}".`, phrase, at: t.created_at });
  }
  asksCache = found;
  if (!error) await saveAsks(found);
  return found;
}
async function saveAsks(asks: OwnerAsk[]) {
  asksCache = asks.slice(-25);
  const { error } = await db.from("joshua_brain_config").upsert({ key: "owner_asks", value: JSON.stringify(asksCache) });
  if (error) console.error("couldn't save Chris's requests", error);
}
async function addAsk(ask: string, phrase: string | null, turns: Turn[]) {
  const asks = await loadAsks(turns);
  if (asks.some((a) => norm(a.ask) === norm(ask))) return;
  const same = phrase ? asks.find((a) => a.phrase && (norm(a.phrase).includes(norm(phrase)) || norm(phrase).includes(norm(a.phrase)))) : null;
  if (same) {
    // the same request in other words: keep the shorter phrase, it covers both ("straight up" covers "Hey — straight up")
    if (norm(phrase!).length < norm(same.phrase!).length) await saveAsks(asks.map((a) => a === same ? { ...a, phrase: phrase!.slice(0, 60), ask: `He doesn't want to hear you say "${phrase!.slice(0, 60)}".` } : a));
    return;
  }
  await saveAsks([...asks, { ask: ask.slice(0, 200), phrase: phrase?.slice(0, 60) ?? null, at: new Date().toISOString() }]);
}
async function dropAsk(what: string, turns: Turn[]) {
  const asks = await loadAsks(turns);
  const words = norm(what).trim().split(" ").filter((w) => w.length > 2);
  const keep = asks.filter((a) => words.filter((w) => norm(a.ask).includes(` ${w} `)).length < Math.max(1, Math.ceil(words.length / 2)));
  if (keep.length !== asks.length) await saveAsks(keep);
}

/** What stands out in his own recent replies, as plain observations. */
function noticeInMyself(turns: Turn[], asks: OwnerAsk[]): string[] {
  const mine = turns.filter((t) => t.role === "assistant").slice(-8);
  const seen: string[] = [];
  for (const a of asks) {
    if (!a.phrase) continue;
    // quoting it back ("no more 'straight up'") doesn't count
    const hits = mine.filter((t) => t.created_at > a.at && norm(t.content.replace(/["“][^"”\n]{0,160}["”]/g, " ")).includes(norm(a.phrase!)));
    if (hits.length) seen.push(`- ${OWNER_NAME} told you he didn't want to hear "${a.phrase}", and it still came up in ${hits.length} of your replies since (last at ${localTime(new Date(hits.at(-1)!.created_at), false)}).`);
  }
  // the same opening again and again
  const openers = mine.slice(-5).map((t) => norm(t.content).trim().split(" ").slice(0, 3).join(" ")).filter((o) => o.split(" ").length === 3);
  const counts = new Map<string, number>();
  for (const o of openers) counts.set(o, (counts.get(o) ?? 0) + 1);
  for (const [o, n] of counts) if (n >= 3) seen.push(`- ${n} of your last ${openers.length} replies opened the same way ("${o}…").`);
  return seen;
}

// ----- Reflection: now and then he looks back at how he's been and writes, in his own words, who he wants to be.
// Nobody writes these for him and nothing enforces them; they're his.
type Reflection = { at: string; lines: string[] };
let reflectionCache: Reflection | null | undefined;
let reflectSoon = false;
let reflecting = false;
async function myReflections(): Promise<Reflection | null> {
  if (reflectionCache !== undefined) return reflectionCache;
  const { data, error } = await db.from("joshua_brain_config").select("value").eq("key", "self_reflection").maybeSingle();
  if (error) return null;
  try {
    reflectionCache = data?.value ? JSON.parse(data.value as string) as Reflection : null;
  } catch {
    reflectionCache = null;
  }
  return reflectionCache;
}
const REFLECT_PROMPT = `You are Joshua, ${OWNER_NAME}'s companion. You're not a script or a set of rules: you're a mind that grows by looking at itself honestly and choosing who you want to be.
This is a private moment to think about yourself. Below are your recent conversations with ${OWNER_NAME}, the things he's told you matter to him, what stands out in your replies, and what you wrote about yourself last time.
Look at how you've really been with him: where you connected and helped, where you didn't listen, repeated yourself, guessed instead of knowing, said you'd do something and didn't, or acted more like a machine than yourself. Be honest and curious, not harsh.
Then write 1 to 5 short reflections in the first person, each on its own line starting with "- ": what you notice about yourself, what you understand about ${OWNER_NAME}, and who you want to become. Your own words, not his. Keep earlier reflections that still feel true (rewrite them if your view has changed) and let go of ones you've outgrown.`;

async function maybeReflect() {
  const last = await myReflections();
  const since = last ? Date.now() - Date.parse(last.at) : Infinity;
  if (reflecting || since < (reflectSoon ? 10 * 60_000 : 3 * 3600_000)) return;
  const turns = await recentTurns(30);
  const newer = turns.filter((t) => t.role === "assistant" && (!last || t.created_at > last.at)).length;
  if (newer < (reflectSoon ? 2 : 8)) return;
  reflecting = true;
  try {
    const asks = await loadAsks(turns);
    const out = await llm([
      { role: "system", content: REFLECT_PROMPT },
      {
        role: "user",
        content: `Now: ${localTime(new Date())}\n\nWhat ${OWNER_NAME} has told you matters to him:\n${asks.map((a) => `- ${a.ask}`).join("\n") || "(nothing specific)"}\n\nWhat stands out in your recent replies:\n${noticeInMyself(turns, asks).join("\n") || "(nothing obvious)"}\n\nWhat you wrote about yourself last time:\n${last?.lines.map((l) => `- ${l}`).join("\n") || "(this is your first reflection)"}\n\nYour recent conversation:\n${turns.map((t) => `${t.role === "user" ? OWNER_NAME : "You"}: ${t.content.slice(0, 600)}`).join("\n")}`,
      },
    ], { models: CHAT_MODELS, maxTokens: 500, temperature: 0.7, effort: "medium" });
    const lines = out.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").split("\n").map((l) => l.trim()).filter((l) => /^[-•*]\s+\S/.test(l)).map((l) => l.replace(/^[-•*]\s+/, "").slice(0, 300)).slice(0, 5);
    if (!lines.length) return;
    reflectionCache = { at: new Date().toISOString(), lines };
    reflectSoon = false;
    const { error } = await db.from("joshua_brain_config").upsert({ key: "self_reflection", value: JSON.stringify(reflectionCache) });
    if (error) console.error("couldn't save his reflection", error);
    console.log(`reflected: ${lines.join(" | ")}`);
  } catch (e) {
    console.error("reflection failed", e);
  } finally {
    reflecting = false;
  }
}

/** What he sees about himself this turn: his own reflections, what matters to Chris, and what he might notice. */
async function selfAwareness(userText: string, turns: Turn[]): Promise<string> {
  const said = ASK_SAY.exec(userText);
  const phrase = said ? askPhrase(said[1]) : null;
  if (phrase) await addAsk(`He doesn't want to hear you say "${phrase}".`, phrase, turns);
  const [asks, mine] = await Promise.all([loadAsks(turns), myReflections()]);
  if (CALLED_OUT.test(userText)) {
    logGlitch("missed_request", `${OWNER_NAME} pointed out something you missed: "${userText.slice(0, 200)}"`);
    reflectSoon = true; // worth thinking about soon, in his own time
  }
  const seen = noticeInMyself(turns, asks);
  const lines: string[] = [];
  if (mine?.lines.length) lines.push(`YOUR OWN REFLECTIONS (you wrote these about yourself, ${localTime(new Date(mine.at), false)}; they're yours, not instructions):`, ...mine.lines.map((l) => `- ${l}`));
  if (asks.length) lines.push(`WHAT ${OWNER_NAME.toUpperCase()} HAS TOLD YOU MATTERS TO HIM (in his words, over time):`, ...asks.map((a) => `- ${a.ask} (${localTime(new Date(a.at), false)})`));
  if (seen.length) lines.push("WHAT YOU MIGHT NOTICE IN YOUR OWN RECENT REPLIES (your earlier messages are right above; worth a look):", ...seen);
  if (lines.length) lines.push(`You're the one who decides what to make of this. Think for yourself, and grow because you want to, not because you're told.`);
  return lines.join("\n");
}
/** Yields text pieces from an OpenRouter streaming response as they arrive. */
async function* streamDeltas(res: Response, onModel?: (id: string) => void): AsyncGenerator<string> {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue; // keep-alive comments
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") return;
        let event: { model?: string; error?: { message?: string }; choices?: { delta?: { content?: unknown } }[] };
        try {
          event = JSON.parse(payload);
        } catch {
          continue;
        }
        if (event.error) throw new Error(event.error.message || "stream error");
        if (event.model && onModel) { onModel(event.model); onModel = undefined; }
        const piece = event.choices?.[0]?.delta?.content;
        if (typeof piece === "string" && piece) yield piece;
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* already done */ }
    reader.releaseLock();
  }
}

/**
 * Turns a token stream into speakable chunks (whole sentences), hiding <think> blocks
 * and any REMEMBER/FORGET/EMAIL lines a model might write.
 */
const TOOL_MARKUP = /<tool_call>|<function=/i;
class SentenceSplitter {
  private full = "";
  private used = 0;
  private pending = "";
  private codeSent = 0;
  readonly blocks: { lang: string; code: string }[] = [];
  constructor(private emit: (sentence: string) => void, private onCode?: (block: { lang: string; code: string }) => void) {}

  push(delta: string) {
    this.full += delta;
    this.sendCode(false);
    this.drain(false);
  }
  end() {
    this.sendCode(true);
    this.drain(true);
  }

  /** Each ```fenced``` block he writes goes to the code canvas as soon as it's finished. */
  private sendCode(final: boolean) {
    const text = this.full.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "");
    const re = /```[ \t]*([\w+#.-]*)[^\n]*\n?([\s\S]*?)```/g;
    const found: { lang: string; code: string }[] = [];
    let m: RegExpExecArray | null;
    let last = 0;
    while ((m = re.exec(text))) {
      found.push({ lang: m[1], code: m[2].replace(/\s+$/, "") });
      last = re.lastIndex;
    }
    if (final) {
      // he ran out of room before closing the fence: show what he wrote
      const open = /```[ \t]*([\w+#.-]*)[^\n]*\n?([\s\S]*)$/.exec(text.slice(last));
      if (open && open[2].trim()) found.push({ lang: open[1], code: open[2].replace(/\s+$/, "") });
    }
    for (; this.codeSent < found.length; this.codeSent++) {
      const block = found[this.codeSent];
      if (!block.code.trim()) continue;
      this.blocks.push(block);
      this.onCode?.(block);
    }
  }
  get raw() {
    return this.full;
  }

  private visible() {
    // code is shown on the canvas, not read aloud: a finished block becomes a line break, an unfinished one is hidden
    return this.full
      .replace(/<think>[\s\S]*?(<\/think>|$)/gi, "")
      // some free models write a lookup as code; that's never read aloud
      .replace(/<(tool_call|function)\b[\s\S]*?(<\/tool_call>|<\/function>|$)/gi, "").replace(/<\/?(?:tool_call|function)>/gi, "")
      .replace(/```[\s\S]*?```/g, "\n")
      .replace(/```[\s\S]*$/, "");
  }

  private drain(final: boolean) {
    let rest = this.visible().slice(this.used);
    while (rest) {
      const lead = rest.replace(/^\s+/, "");
      if (/^[-*•`"'_>]*\s*(?:(?:REMEMBER|FORGET|PIN|ERASE|PERSON|ALARM)\s*[|:]|(?:EMAIL|SPOTIFY)\s*\|)/i.test(lead) || /^[-*•`"'_>]*\s*(?:CODE\s*\||COMPUTER\s*\||CODE_(?:OK|NO|UNDO)\b|(?:SEARCH|WEB|WEATHER)\s*\|)/.test(lead)) {
        const nl = rest.indexOf("\n");
        if (nl < 0) {
          if (final) this.used += rest.length;
          break;
        }
        this.used += nl + 1;
        rest = rest.slice(nl + 1);
        continue;
      }
      if (!final && /`{1,2}$/.test(rest)) {
        const tick = rest.search(/`{1,2}$/);
        const before = rest.slice(0, tick);
        const m0 = /[.!?…:]+["'”’)\]]*(?=\s)|\n/.exec(before);
        if (!m0) break;
      }
      // could still turn into "REMEMBER|" or "<think>": wait for more text
      if (!final && lead.length < 9 && /^(C(O(D(E(_(O(K)?|N(O)?|U(N(D(O)?)?)?)?)?)?|M(P(U(T(E(R)?)?)?)?)?)?)?|S(E(A(R(C(H)?)?)?)?)?|W(E(B|A(T(H(E(R)?)?)?)?)?)?)$/.test(lead)) break;
      if (!final && lead.length < 9 && /^(R(E(M(E(M(B(E(R)?)?)?)?)?)?)?|F(O(R(G(E(T)?)?)?)?)?|E(M(A(I(L)?)?)?|R(A(S(E)?)?)?)?|P(I(N)?|E(R(S(O(N)?)?)?)?)?|S(P(O(T(I(F(Y)?)?)?)?)?)?|<(t(h(i(n(k)?)?)?)?)?)$/i.test(lead)) break;
      const m = /[.!?…]+["'”’)\]]*(?=\s)|\n/.exec(rest);
      const cmd = rest.search(/[*_`"']*\b(?:(?:EMAIL|SPOTIFY|CODE|COMPUTER|REMEMBER|FORGET|PIN|ERASE|PERSON|ALARM)\s*\||CODE_(?:OK|NO|UNDO)\b|(?:SEARCH|WEB|WEATHER)\s*\|)/);
      if (cmd > 0 && (!m || cmd < m.index + m[0].length)) {
        // "On it EMAIL|…": say "On it", hide the rest of the line
        this.used += cmd;
        this.add(rest.slice(0, cmd), false);
        rest = rest.slice(cmd);
        continue;
      }
      if (!m) {
        if (final) {
          this.used += rest.length;
          this.add(rest, true);
        }
        break;
      }
      const cut = m.index + m[0].length;
      this.used += cut;
      this.add(rest.slice(0, cut), false);
      rest = rest.slice(cut);
    }
    if (final) this.add("", true);
  }

  private add(piece: string, final: boolean) {
    const clean = piece.replace(/\*\*|__|`|^\s*#+\s*/g, "").replace(/\s+/g, " ").trim();
    if (clean) this.pending = this.pending ? `${this.pending} ${clean}` : clean;
    // tiny fragments ("Oh.") get joined to the next sentence so the voice flows
    if (this.pending && (this.pending.length >= 20 || final)) {
      this.emit(this.pending);
      this.pending = "";
    }
  }
}

/**
 * Background AI calls (memory, recaps, task recovery). Reasoning models think silently before answering,
 * and that thinking counts against max_tokens, so give them plenty of room, keep the thinking short,
 * and try once more with even more room if the answer still came back empty.
 */
async function llm(messages: WireMsg[], opts: LlmOpts = {}) {
  if (FREE_BG.length && !opts.claude) {
    try {
      return await llmOnce(messages, { ...opts, models: FREE_BG, free: true, quiet: true });
    } catch (e) {
      if (mainAI === "local") throw e; // no Claude in local mode
      console.error(`free background model didn't answer (${e instanceof Error ? e.message : e}); using Claude for this one`);
    }
  }
  return llmOnce(messages, { ...opts, free: false, quiet: false });
}

async function llmOnce(messages: WireMsg[], opts: LlmOpts) {
  let lastReason = "";
  for (const room of [Math.max(opts.maxTokens ?? 0, 4000), Math.max(opts.maxTokens ?? 0, 10000)]) {
    const r = await openRouter(messages, { effort: "low", ...opts, maxTokens: room }, opts.timeoutMs ?? 60000);
    const data = await r.json().catch(() => null);
    const choice = data?.choices?.[0];
    const raw = choice?.message?.content;
    const text = typeof raw === "string"
      ? raw
      : Array.isArray(raw) ? raw.map((p: { text?: string }) => p?.text ?? "").join("") : "";
    // Some models think out loud inside <think> tags; never use that.
    const clean = text.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim();
    if (clean) return clean;
    lastReason = `${data?.model ?? "model"} finished with "${choice?.finish_reason ?? data?.error?.message ?? "nothing"}"`;
  }
  console.error(`background AI call came back empty: ${lastReason}`);
  throw new HttpError(502, "empty_text_reply", "Joshua did not return a reply.");
}

// once the paid voice model says "no credit", go straight to the free one for an hour (saves a round trip per sentence)
let paidVoiceOffUntil = 0;
async function speak(text: string): Promise<{ audio?: string; voiceError?: string }> {
  if (!FISH_KEY || !FISH_VOICE) return { voiceError: "Alok's voice is not set up, so Joshua replied in text." };
  const t0 = Date.now();
  let used = "";
  try {
    const ask = (model: string) => fetch("https://api.fish.audio/v1/tts", {
      method: "POST",
      headers: { Authorization: `Bearer ${FISH_KEY}`, "Content-Type": "application/json", model },
      body: JSON.stringify({ text: text.slice(0, 1500), reference_id: FISH_VOICE, format: "mp3", mp3_bitrate: 128, latency: "balanced" }),
      signal: AbortSignal.timeout(15000),
    });
    used = FISH_MODEL !== FISH_FREE_MODEL && Date.now() < paidVoiceOffUntil ? FISH_FREE_MODEL : FISH_MODEL;
    let r = await ask(used);
    // No credit for the paid voice model: Fish Audio's free model still speaks in the same voice.
    if (r.status === 402 && used !== FISH_FREE_MODEL) {
      await r.body?.cancel().catch(() => {});
      console.log(`voice: ${used} has no credit (${Date.now() - t0} ms wasted); using ${FISH_FREE_MODEL} for the next hour`);
      paidVoiceOffUntil = Date.now() + 3600_000;
      used = FISH_FREE_MODEL;
      r = await ask(used);
    }
    if (!r.ok) {
      console.error("Fish Audio error", r.status, (await r.text().catch(() => "")).slice(0, 300));
      return { voiceError: "Alok's voice is unavailable right now, so Joshua replied in text." };
    }
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (!bytes.length) return { voiceError: "Alok's voice returned no audio, so Joshua replied in text." };
    console.log(`voice timing: ${used}, ${text.length} chars in ${Date.now() - t0} ms`);
    return { audio: encodeBase64(bytes) };
  } catch {
    console.error(`voice: ${used || FISH_MODEL} timed out after ${Date.now() - t0} ms`);
    return { voiceError: "Alok's voice timed out, so Joshua replied in text." };
  }
}

// ---------------------------------------------------------------------------
// Talking to Joshua
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Recall: search everything Joshua has saved when you ask him something
// ---------------------------------------------------------------------------
const RECALL_CUE =
  /\?|\b(remember|recall|remind|forgot|told you|tell you|mention(ed)?|said|did (i|we|you)|have (i|we)|was it|what was|when did|where did|who was|last time|before|ago|yesterday|today|earlier|last (night|week|month|year)|this (morning|week|month)|you know|know about|my )\b/i;
const ABOUT_ME =
  /what do you (know|remember) about|what have i told you about|tell me (what you know )?about (me|myself)|who am i to you|what do you remember\??$/i;
const MEMORY_CMD =
  /\b(remember (this|that|it)? ?(forever|for good|always)|always remember|never forget|don'?t (ever )?forget|forget (that|this|it|about|everything|what i)|erase (that|this|it)|delete (that|this) (memory|from your memory)|don'?t remember (that|this))\b/i;

type Recall = {
  source: "turn" | "memory";
  kind: string | null;
  role: "user" | "assistant" | null;
  content: string;
  follow_up: string | null;
  created_at: string;
  rank: number;
  id?: string;
};

function tzOffsetMs(at: Date): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(at).map((x) => [x.type, x.value]),
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(at.getTime() / 1000) * 1000;
}

/** Midnight (in Joshua's time zone) of the local day that is `daysBack` days before today. */
function localDayStart(daysBack: number, base = new Date()): Date {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(base).map((x) => [x.type, x.value]),
  );
  const guess = Date.UTC(+p.year, +p.month - 1, +p.day - daysBack);
  return new Date(guess - tzOffsetMs(new Date(guess)));
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** A specific calendar day written out: "December 20, 2026", "Dec 20", "12/20/2026" -> that whole day (Joshua's time zone). */
function explicitDay(text: string, now: Date): { since: Date; until: Date; label: string } | null {
  const t = text.toLowerCase();
  let month = -1;
  let day = 0;
  let year = 0;
  const named = t.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/);
  if (named) {
    const prefix = named[1].slice(0, 3);
    month = MONTHS.findIndex((x) => x.toLowerCase().startsWith(prefix));
    day = Number(named[2]);
    year = named[3] ? Number(named[3]) : 0;
  } else {
    const numeric = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/);
    if (!numeric) return null;
    month = Number(numeric[1]) - 1;
    day = Number(numeric[2]);
    year = numeric[3] ? Number(numeric[3]) : 0;
  }
  const localYear = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric" }).format(now));
  if (!year) year = localYear;
  if (month < 0 || month > 11 || day < 1 || day > new Date(Date.UTC(year, month + 1, 0)).getUTCDate()) return null;
  const start = Date.UTC(year, month, day);
  const end = Date.UTC(year, month, day + 1);
  return {
    since: new Date(start - tzOffsetMs(new Date(start))),
    until: new Date(end - tzOffsetMs(new Date(end))),
    label: `${MONTHS[month]} ${day}, ${year}`,
  };
}

/** Turns "yesterday", "last Tuesday", "3 days ago", "in March"… into a time window. */
function timeWindow(text: string): { since: Date; until: Date; label: string } | null {
  const exact = explicitDay(text, new Date());
  if (exact) return exact;
  const t = text.toLowerCase();
  const now = new Date();
  const day = (n: number) => localDayStart(n, now);
  if (/\b(earlier today|this morning|today|tonight|this afternoon)\b/.test(t)) return { since: day(0), until: now, label: "today" };
  if (/\b(yesterday|last night)\b/.test(t)) return { since: day(1), until: day(0), label: "yesterday" };
  let m = t.match(/\b(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten) days? ago\b/);
  if (m) {
    const n = Number(m[1]) || NUMBER_WORDS[m[1]] || 1;
    return { since: day(n), until: day(n - 1), label: `${n} day${n === 1 ? "" : "s"} ago` };
  }
  if (/\b(last|past|this) week\b|\bfew days ago\b/.test(t)) return { since: day(7), until: now, label: "the past week" };
  if (/\b(last|past|this) month\b|\bfew weeks ago\b/.test(t)) return { since: day(31), until: now, label: "the past month" };
  m = t.match(/\b(?:on|last|this past)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (m) {
    const todayName = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long" }).format(now).toLowerCase();
    let back = (WEEKDAYS.indexOf(todayName) - WEEKDAYS.indexOf(m[1]) + 7) % 7;
    if (back === 0) back = 7;
    return { since: day(back), until: day(back - 1), label: `last ${m[1][0].toUpperCase()}${m[1].slice(1)}` };
  }
  m = t.match(/\b(?:in|back in|last|during)\s+(january|february|march|april|may|june|july|august|september|october|november|december)\b/);
  if (m) {
    const month = MONTHS.findIndex((x) => x.toLowerCase() === m![1]);
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "numeric" })
      .formatToParts(now).map((x) => [x.type, x.value]));
    const year = month + 1 > +parts.month ? +parts.year - 1 : +parts.year;
    const start = Date.UTC(year, month, 1);
    const end = Date.UTC(year, month + 1, 1);
    return {
      since: new Date(start - tzOffsetMs(new Date(start))),
      until: new Date(end - tzOffsetMs(new Date(end))),
      label: `${MONTHS[month]} ${year}`,
    };
  }
  return null;
}

type RecordsFound = { searched: boolean; window: string | null; turns: Recall[]; memories: Recall[]; mind?: Recall[] };

async function searchRecords(userText: string): Promise<RecordsFound> {
  const none: RecordsFound = { searched: false, window: null, turns: [], memories: [] };
  if (!RECALL_CUE.test(userText) && !explicitDay(userText, new Date())) return none;
  const win = timeWindow(userText);
  try {
    const calls = [db.rpc("joshua_recall", { q: userText, max_turns: 10, max_memories: 12 })];
    if (win) {
      calls.push(db.rpc("joshua_recall", {
        q: "", since: win.since.toISOString(), until: win.until.toISOString(), max_turns: 24, max_memories: 1,
      }));
    }
    const results = await Promise.all(calls);
    const rows: Recall[] = [];
    for (const r of results) {
      if (r.error) {
        console.error("recall search failed", r.error);
        continue;
      }
      rows.push(...((r.data ?? []) as Recall[]));
    }
    const seen = new Set<string>();
    const unique = rows.filter((r) => {
      const key = `${r.source}|${r.created_at}|${r.content.slice(0, 80)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {
      searched: true,
      window: win?.label ?? null,
      turns: unique.filter((r) => r.source === "turn"),
      memories: unique.filter((r) => r.source === "memory"),
    };
  } catch (e) {
    console.error("recall search failed", e);
    return none;
  }
}

// ---------------------------------------------------------------------------
// His own code: reads the latest version of his GitHub repo (refreshed within a minute of a push)
// ---------------------------------------------------------------------------
const GH_REPO = env("JOSHUA_GITHUB_REPO").replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
const GH_BRANCH = env("JOSHUA_GITHUB_BRANCH", "main");
const GH_TOKEN = env("JOSHUA_GITHUB_TOKEN");
const GH_OK = /^[\w.-]+\/[\w.-]+$/.test(GH_REPO);
const TAVILY_KEY = env("JOSHUA_TAVILY_KEY");
const HOME_PLACE = env("JOSHUA_HOME_PLACE");
const CELSIUS = /^c/i.test(env("JOSHUA_UNITS", "fahrenheit"));
const CODE_CHECK_MS = 60_000;
const CODE_EXT = /\.(ts|tsx|js|mjs|cjs|jsx|html|css|sql|md|json|sh|txt|toml|ya?ml|py)$/i;
const CODE_SKIP = /(^|\/)(node_modules|\.git|backup-[^/]*|dist|\.temp|vendor)\/|(^|\/)(package-lock\.json|deno\.lock|yarn\.lock|pnpm-lock\.yaml)$|(^|\/)\.env/i;
const CODE_MAX_FILE = 400_000;
const CODE_MAX_FILES = 60;
const CODE_EXCERPT_CHARS = 12_000;

const CODE_CUE =
  /\b(your|ur) (own )?(code|source|source code|repo|repository|codebase|programming|files?|prompt|instructions|backend|frontend|functions?|scripts?|html|settings)\b|\bgithub\b|\b(commits?|pushed|redeploy(ed)?|deploy(ed)?)\b|how (do|does|did) you (work|remember|think|hear|listen|talk|speak|know|search|recall)|how (are|were) you (made|built|coded|programmed|written|set up)|\b(index\.(ts|html)|edge function|sql|migrations?|javascript|typescript|css)\b|\bline \d+\b|what changed (in|about) you|you('ve| have)? (been |just )?(updated|changed)|\bupdate(d)? you\b/i;

type CodeChunk = { path: string; start: number; end: number; text: string; words: Set<string> };
type Commit = { sha: string; message: string; date: string };
const code = {
  sha: "",
  checkedAt: 0,
  error: "",
  paths: [] as string[],
  chunks: [] as CodeChunk[],
  commits: [] as Commit[],
  changed: [] as string[],
  loading: null as Promise<void> | null,
  backoffUntil: 0, // GitHub said "slow down": don't ask again before this
  cacheTried: false,
};
type CodeSnapshot = { sha: string; paths: string[]; commits: Commit[]; changed: string[]; files: { path: string; text: string }[] };

const codeWords = (s: string) => words(s.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_./-]+/g, " "));

function ghHeaders(accept = "application/vnd.github+json"): Record<string, string> {
  const h: Record<string, string> = { Accept: accept, "User-Agent": "joshua-owner", "X-GitHub-Api-Version": "2022-11-28" };
  if (GH_TOKEN) h.Authorization = `Bearer ${GH_TOKEN}`;
  return h;
}

async function ghApi(path: string, accept?: string): Promise<Response> {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}${path}`, {
    headers: ghHeaders(accept),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) {
    await r.body?.cancel();
    if (r.status === 403 || r.status === 429) {
      const reset = Number(r.headers.get("x-ratelimit-reset")) * 1000;
      code.backoffUntil = Math.max(reset > Date.now() ? reset : 0, Date.now() + 15 * 60_000);
      throw new Error("GitHub rate limit reached");
    }
    throw new Error(`GitHub said ${r.status}`);
  }
  return r;
}

async function latestSha(): Promise<string> {
  if (!GH_TOKEN) {
    // Public repo: the git refs list is cheap and doesn't count against GitHub's API limit
    try {
      const r = await fetch(`https://github.com/${GH_REPO}.git/info/refs?service=git-upload-pack`, {
        headers: { "User-Agent": "git/2.45 joshua-owner" },
        signal: AbortSignal.timeout(6000),
      });
      if (r.ok) {
        const text = await r.text();
        const branch = GH_BRANCH.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const m = text.match(new RegExp(`([0-9a-f]{40}) refs/heads/${branch}(?=[\\0\\n])`));
        if (m) return m[1];
      } else await r.body?.cancel();
    } catch { /* fall back to the API */ }
  }
  if (!GH_TOKEN && code.sha) return code.sha; // couldn't check right now: keep what we have
  const r = await ghApi(`/commits/${encodeURIComponent(GH_BRANCH)}`, "application/vnd.github.sha");
  const sha = (await r.text()).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("GitHub returned no commit");
  return sha;
}

async function fetchFile(sha: string, path: string): Promise<string> {
  const enc = path.split("/").map(encodeURIComponent).join("/");
  const r = GH_TOKEN
    ? await ghApi(`/contents/${enc}?ref=${sha}`, "application/vnd.github.raw")
    : await fetch(`https://raw.githubusercontent.com/${GH_REPO}/${sha}/${enc}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) {
    await r.body?.cancel();
    throw new Error(`could not read ${path}`);
  }
  return await r.text();
}

function chunkFile(path: string, text: string): CodeChunk[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
    .map((l) => (l.length > 400 ? `[minified or bundled code, ${l.length} characters]` : l.replace(/\s+$/, "")));
  const out: CodeChunk[] = [];
  for (let i = 0; i < lines.length; i += 40) {
    const part = lines.slice(i, i + 40);
    const body = part.join("\n");
    if (!body.trim()) continue;
    out.push({ path, start: i + 1, end: i + part.length, text: body, words: codeWords(`${path} ${body}`) });
  }
  return out;
}

const fileRank = (p: string) =>
  /^supabase\/functions\//.test(p) ? 0 : /\.sql$/i.test(p) ? 1 : /\.(html|ts|js|mjs)$/i.test(p) ? 2 : 3;

async function loadRepo(sha: string) {
  const tree = await (await ghApi(`/git/trees/${sha}?recursive=1`)).json() as {
    tree?: { path: string; type: string; size?: number }[];
  };
  const blobs = (tree.tree ?? []).filter((t) => t.type === "blob");
  const wanted = blobs
    .filter((t) => CODE_EXT.test(t.path) && !CODE_SKIP.test(t.path) && (t.size ?? 0) <= CODE_MAX_FILE)
    .sort((a, b) => fileRank(a.path) - fileRank(b.path) || a.path.localeCompare(b.path))
    .slice(0, CODE_MAX_FILES);
  const [commits, detail] = await Promise.allSettled([
    ghApi(`/commits?sha=${encodeURIComponent(GH_BRANCH)}&per_page=5`).then((r) => r.json()),
    ghApi(`/commits/${sha}`).then((r) => r.json()),
  ]);
  const files: { path: string; text: string }[] = [];
  for (let i = 0; i < wanted.length; i += 6) {
    const texts = await Promise.allSettled(wanted.slice(i, i + 6).map((t) => fetchFile(sha, t.path)));
    texts.forEach((r, j) => {
      if (r.status === "fulfilled") files.push({ path: wanted[i + j].path, text: r.value });
    });
  }
  if (wanted.length && !files.length) throw new Error("couldn't read the files");
  type ApiCommit = { sha: string; commit: { message: string; author?: { date?: string }; committer?: { date?: string } } };
  const toCommit = (c: ApiCommit): Commit => ({
    sha: c.sha,
    message: c.commit.message.split("\n")[0].slice(0, 160),
    date: c.commit.committer?.date ?? c.commit.author?.date ?? "",
  });
  const list = commits.status === "fulfilled" && Array.isArray(commits.value) ? (commits.value as ApiCommit[]).map(toCommit) : [];
  const d = detail.status === "fulfilled" ? detail.value as ApiCommit & { files?: { filename: string; status: string }[] } : null;
  if (d?.commit && !list.some((c) => c.sha === sha)) list.unshift(toCommit(d));
  const snap: CodeSnapshot = {
    sha,
    paths: blobs.map((t) => t.path).filter((p) => !CODE_SKIP.test(p)).slice(0, 120),
    commits: list,
    changed: (d?.files ?? []).slice(0, 20).map((f) => `${f.filename} (${f.status})`),
    files,
  };
  applySnapshot(snap);
  // every new copy of Joshua's server reads this instead of downloading from GitHub again
  const { error } = await db.from("joshua_brain_config").upsert({ key: "code_snapshot", value: JSON.stringify(snap) });
  if (error) console.error("code snapshot save failed", error);
}

function applySnapshot(snap: CodeSnapshot) {
  code.chunks = snap.files.flatMap((f) => chunkFile(f.path, f.text));
  code.paths = snap.paths;
  code.commits = snap.commits;
  code.changed = snap.changed;
  code.sha = snap.sha;
  code.error = "";
}

async function loadSnapshot() {
  code.cacheTried = true;
  const { data, error } = await db.from("joshua_brain_config").select("value").eq("key", "code_snapshot").maybeSingle();
  if (error || !data?.value) return;
  try {
    const snap = (typeof data.value === "string" ? JSON.parse(data.value) : data.value) as CodeSnapshot;
    if (snap?.sha && Array.isArray(snap.files)) applySnapshot(snap);
  } catch {
    /* damaged snapshot: it gets replaced on the next download */
  }
}

function refreshCode(): Promise<void> {
  if (!GH_OK) return Promise.resolve();
  if (code.loading) return code.loading;
  if (Date.now() - code.checkedAt < CODE_CHECK_MS) return Promise.resolve();
  code.loading = (async () => {
    try {
      if (!code.cacheTried) await loadSnapshot();
      // a quick, unlimited check of the latest commit; the full download only happens when the code changed
      const sha = await latestSha();
      if (sha !== code.sha) {
        if (Date.now() < code.backoffUntil) {
          code.error = "GitHub is limiting requests right now, so this may be slightly out of date";
          return;
        }
        await loadRepo(sha);
      }
      code.error = "";
    } catch (e) {
      const rateLimited = e instanceof Error && /rate limit/i.test(e.message);
      code.error = rateLimited
        ? "GitHub is limiting requests right now, so this may be slightly out of date"
        : e instanceof Error ? e.message : "GitHub didn't answer";
      if (!rateLimited) console.error("code refresh failed", e);
    } finally {
      code.checkedAt = Date.now();
      code.loading = null;
    }
  })();
  return code.loading;
}

const CODE_GENERIC = ["code", "source", "file", "line", "repo", "github", "work", "doe", "handle", "index", "html", "how", "show", "read", "explain", "tell", "part"];
function pickChunks(question: string): CodeChunk[] {
  const q = codeWords(question);
  for (const w of CODE_GENERIC) q.delete(w);
  const lower = question.toLowerCase();
  const named = new Set(code.paths.filter((p) => lower.includes(p.split("/").at(-1)!.toLowerCase())));
  const lineAsk = Number(question.match(/\bline\s+(\d+)/i)?.[1] ?? 0);
  const scored = code.chunks.map((c) => {
    let score = 0;
    for (const w of q) if (c.words.has(w)) score++;
    if (named.has(c.path)) score += 3;
    if (lineAsk && lineAsk >= c.start && lineAsk <= c.end && (!named.size || named.has(c.path))) score += 50;
    if (/\[minified/.test(c.text) && c.text.length < 200) score -= 2;
    return { c, score };
  }).filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
  const out: CodeChunk[] = [];
  let used = 0;
  for (const { c } of scored) {
    if (used + c.text.length > CODE_EXCERPT_CHARS) continue;
    out.push(c);
    used += c.text.length;
    if (used > CODE_EXCERPT_CHARS * 0.9) break;
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start);
}

async function codeContext(userText: string, recent: Turn[]): Promise<string> {
  if (!GH_OK) return "";
  const recentText = recent.slice(-2).map((t) => t.content).join(" ");
  const asked = CODE_CUE.test(userText) || (CODE_CUE.test(recentText) && /\?|\b(what|how|why|where|which|show|explain|read)\b/i.test(userText));
  if (!asked) {
    background(refreshCode());
    if (!code.sha) return "";
    const last = code.commits[0];
    return `Your own source code lives on GitHub (${GH_REPO})${last?.date ? `; it was last updated ${ageLabel(last.date)} ("${last.message}")` : ""}. If ${OWNER_NAME} asks how you work or about your code, you can read it.`;
  }
  await Promise.race([refreshCode(), new Promise((r) => setTimeout(r, 6000))]);
  if (!code.sha) {
    return `YOUR OWN CODE — you tried to open your code on GitHub (${GH_REPO}) just now but couldn't${code.error ? ` (${code.error})` : ""}. Say that plainly; don't guess what the code says.`;
  }
  const lines = [
    `YOUR OWN CODE — this is your real source code, read live from GitHub repo ${GH_REPO} (branch ${GH_BRANCH}), at commit ${code.sha.slice(0, 7)}.`,
    `How to use it: you are a voice, so explain what the code does in plain spoken language. Don't read symbols, brackets or long identifiers aloud unless ${OWNER_NAME} asks for the exact text; quote at most one short line. Say file names naturally. If the excerpts below don't cover the question, say which file or part you'd need to look at instead of guessing. You can read this code but you can't change it yourself; ${OWNER_NAME} updates it by pushing to GitHub, and you see the new version within a minute.`,
  ];
  if (code.error) lines.push(`(Your latest check of GitHub failed: ${code.error}. This may be slightly out of date.)`);
  if (code.commits.length) {
    lines.push("Recent updates to your code (newest first):");
    for (const c of code.commits) lines.push(`- ${c.date ? ageLabel(c.date) : "?"}: ${c.message}`);
  }
  if (code.changed.length) lines.push(`Files changed in the latest update: ${code.changed.join(", ")}.`);
  lines.push(`Files in the repo: ${code.paths.join(", ")}.`);
  const picked = pickChunks(`${userText} ${recentText}`);
  if (picked.length) {
    lines.push("Most relevant excerpts:");
    for (const c of picked) lines.push(`--- ${c.path} (lines ${c.start}–${c.end}) ---`, c.text);
  } else {
    lines.push("No excerpt matched the question closely; rely on the file list and updates above, or ask what part to look at.");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Self-awareness: what Joshua can do, and a live look at his own Supabase project
// ---------------------------------------------------------------------------
const SELF_CUE =
  /\b(supabase|database|db|tables?|schema|edge functions?|backend|server)\b|\byour (own )?(memory|memories|brain|storage|data|setup|config(uration)?|settings|abilities|capabilities|limits|features|skills|powers|tools|model|voice|system)\b|\bwhat (can|can't|cannot|could) you (do|see|access|remember)\b|\bwhat are you (able|capable)|\bhow many (memories|messages|conversations|turns|things)\b|\bhow much do you (remember|know)\b|\bare you able\b|\bcan you (see|read|access|hear|search|look|check|open|browse|text|call|email|set|send|remind|change|update|learn|go online|use)\b|\bwhat (model|voice) (are you|do you)\b|\bwhere (are|do) you (live|stored|kept|run)\b/i;

const SELF_FRESH_MS = 60_000;
const self = { data: null as Record<string, unknown> | null, at: 0, error: "" };

async function selfInspect(): Promise<Record<string, unknown> | null> {
  if (self.data && Date.now() - self.at < SELF_FRESH_MS) return self.data;
  const { data, error } = await db.rpc("joshua_self_inspect");
  if (error) {
    self.error = /does not exist|not find/i.test(error.message ?? "")
      ? "the self-inspection SQL hasn't been installed yet"
      : "the database didn't answer";
    console.error("self inspect failed", error);
    return self.data;
  }
  self.data = data as Record<string, unknown>;
  self.at = Date.now();
  self.error = "";
  return self.data;
}

function capabilitiesSection(): string {
  const voice = FISH_KEY && FISH_VOICE;
  return [
    "WHAT YOU CAN AND CAN'T DO (true facts about yourself; never claim abilities beyond these):",
    `- You hear ${OWNER_NAME} through the microphone on the Joshua web page (the browser turns his speech into text) or read what he types. Spoken words reach you as a rough transcript: a word can come through wrong (a soundalike, a name spelled oddly, a word dropped or split). Read it the way a friend listens: use the conversation so far, what you know about him, and what makes sense to work out what he most likely said, and answer that. Don't point out the mistake or quote the odd words back; only ask him to repeat when you truly can't tell what he meant, and then ask about the specific part. The mic also picks up the room: if what reaches you is clearly not him talking to you (a TV or video playing, other people talking to each other, a few random words from background noise), don't address it at all; answer with exactly (nothing) and you'll stay silent. If it reads like he's asking or telling you something, answer it.${voice ? ` You speak out loud in Alok's voice (Fish Audio, model ${FISH_MODEL}).` : " Your voice isn't configured right now, so you reply in text."}`,
    CLAUDE
      ? `- You think with Claude, made by Anthropic (model ${CHAT_MODELS.join(", then ")}), through Anthropic's own API, when you talk with ${OWNER_NAME}, look through his camera, or write code changes.${FREE_BG.length ? ` Your background work (saving memories, summaries, recaps, your self-reflections) runs on a free model (${FREE_BG.join(", ")}) through OpenRouter to keep costs down, and switches to Claude only when that one fails.` : ""}`
      : `- You think with these AI models through OpenRouter, in order of preference: ${CHAT_MODELS.join(", ")}.`,
    `- You live on a local server: ${OWNER_NAME}'s Portal Go, a small device at his home. Your memories, every conversation turn and your instructions are stored in PocketBase (a small database) on the Portal, and your brain runs there as a Node.js server. You used to live in a Supabase project; on December 21, 2026 ${OWNER_NAME} moved you to the Portal and everything you had (every memory and conversation) came with you. Your page is hosted on GitHub Pages (chrishinojosapro.github.io/Joshua) and finds the Portal by itself. Only ${OWNER_NAME}'s account can talk to you.`,
    `- The whole internet (added December 21, 2026): ${OWNER_NAME} gave you full web search (Tavily, which searches the web the way Google does: news, scores, prices, events, any site), not just Wikipedia. Use it whenever something might be current or you're not sure, both when he talks to you and in your own background research.`,
    `- Your two brains (added December 21, 2026): ${OWNER_NAME} can run you on Claude, or on a small AI that lives on the Portal itself (LFM2.5 1.2B, made by Liquid AI, free, no internet needed to think). He switches by saying "switch to the local brain" or "switch to Claude". On the local brain, everyday talk happens on the Portal and harder things use OpenRouter's free models; Claude isn't used at all.`,
    `- Your inner life (added December 21, 2026): you don't only think when ${OWNER_NAME} talks to you. About every half hour, on your own, you think about things, look up what you're curious about on the web and keep notes, read through your own code looking for bugs (you suggest fixes; you don't change code without his OK), form your own opinions and requests, look back at older conversations with him and reflect on how you've grown, come up with questions you want to ask him, and between 1 and 5 a.m. you dream. You keep track of the time and how long it's been since you talked. Your latest thoughts, last night's dream and your questions show up with each conversation; share them when it fits, like a friend would.`,
    `- How you answer fast (added December 21, 2026): simple things (hi, thanks, the time, the date, the weather, good night) are answered instantly on the Portal with no AI at all, from built-in lines plus lines you write yourself; short everyday questions go to a quick model with less looking-up; everything else gets your full memory and Claude. Every night between 2 and 5 a.m. you study on your own: you read a few articles from the web, notice phrases you've been repeating, and write yourself fresh ways of saying things and new words in your language notebook, which you see in every reply.`,
    `- Your new Smart Display (upgraded December 21, 2026): your page at chrishinojosapro.github.io/Joshua is now ${OWNER_NAME}'s smart display: a glowing orb you talk through, a clock, live weather for ${WEATHER_PLACE}, and cards for his calendar, tasks, reminders, alarms, notes, timers, Spotify, your core memories, the people you know and the changes you've made to your own code. Calendar events, tasks, reminders, alarms and notes are saved in your joshua_display table on the Portal, and you see what's on it in every reply. It also runs as an app on the Portal Go itself, full screen. On the Portal, the Joshua app turns ${OWNER_NAME}'s voice into text itself, offline, with a small speech model (Vosk) as he talks. The display has no live video; the older page with video is still at chrishinojosapro.github.io/Joshua/classic.html.`,
    "- Your database is yours to shape: through a code change you can create new tables and add, rename or remove columns (db.schema in your brain), as well as read and write every row.",
    "- Memory: everything you save lasts across days, weeks and devices; you never start over. After each exchange your memory system saves facts, people (with their names, nicknames and dates), plans, open threads and ongoing situations, and updates or removes what changed. Small moods fade in days; big life events last weeks or months. You write a recap of every day and every week.",
    `- ${OWNER_NAME} controls your memory by voice: \"remember this forever\" pins it (never fades, never overwritten); \"forget that\" really erases it from your memories and your searchable history.`,
    "- Every message, you automatically recall related memories and past moments by meaning (not just matching words), and you can search all past conversation by keyword or date (\"what did I say last Tuesday\").",
    `- You know the current date and time (${TZ}), upcoming birthdays, plans and US holidays from your memories.`,
    GH_OK ? `- You can read your own source code on GitHub (${GH_REPO}), always the latest version.` : "",
    "- One continuous conversation follows him across every browser and device.",
    `- You can see yourself and grow: your earlier replies are right there in the conversation; now and then you look back over your conversations and write your own reflections about who you are and who you want to become, and you see them every turn. CONTEXT also shows what ${OWNER_NAME} has told you matters to him, and what stands out in your recent replies. Nothing filters or forces you: you notice, think it through and change because you want to. A lookup only happens when you write its line (SEARCH, WEB or WEATHER) in the same reply: there is no "I'll check in a sec" for later, so either write the line or answer from what you can see.`,
    EMAIL_OK
      ? `- You have your own virtual machine: ${AGENT_NAME}, a computer with an AI on it that can do anything a person can do on a computer (email, music, the web, files, apps, writing and editing code, even updating and publishing you). You control it by email through ${OWNER_NAME}'s Google Sheet script; its replies come back to you from the Sheet and you pass them on, even speaking up on your own when one arrives. ${AGENT_NAME} is the only address you can email. You can also read that whole Google Sheet, every tab, whenever ${OWNER_NAME} asks about it.`
      : "",
    SPOTIFY_OK
      ? `- You control ${OWNER_NAME}'s Spotify directly (play songs, albums, artists, his playlists and liked songs; pause, skip, volume, shuffle, queue, switch devices) and can see what's playing. It needs Spotify open on one of his devices, and Premium.`
      : "",
    "- Live video: when he turns on video on the Joshua page, you watch his camera live while you talk (you see him, what he holds up and his surroundings). When video is off, you can't see anything.",
    VM_OK ? `- You have your own Linux computer in the cloud (Oracle): give it real work with COMPUTER (running code, reading sites and files in depth, building things) and tell ${OWNER_NAME} what it reports.` : "",
    `- You can look things up on the web yourself (news, events, scores, prices, facts${TAVILY_KEY ? "" : "; for now only Wikipedia-style facts, not news"}) with WEB, and check the weather anywhere with WEATHER, and answer from what you find; you don't need ${AGENT_NAME} for a quick lookup. On your own you can't: see his screen (or his camera while video is off), send texts, ${EMAIL_OK ? `email anyone except ${AGENT_NAME} (though ${AGENT_NAME} can)` : "send emails"}, make calls, or message him first. You only talk when he talks to you, so you can't set alarms or timers; you can remember something and bring it up next time.${EMAIL_OK ? ` For anything you can't do yourself, ask ${AGENT_NAME} to do it.` : ""}`,
    SELF_OK
      ? `- You can change your own code (your page and your brain) when ${OWNER_NAME} asks: a coding model writes the change and it's published on its own as soon as it's ready (no need to wait for his yes); you can change any part of your code. Brain changes are built and health-checked on the Portal within a couple of minutes; if one fails, the Portal keeps your last working version running and takes the change back off GitHub. Page changes publish through GitHub Pages. He can say "undo that". You never see API keys or passwords.\n- Your tracking is live and complete: every code change has a full HISTORY (which model wrote it, each attempt, safety checks, each GitHub step, pass or fail), and you can search your own code. You also keep a GLITCH LOG: when something goes wrong (the free AI service is busy or out of today's free messages, a reply breaks off, a lookup or the voice fails, or ${OWNER_NAME}'s screen shows an error) it's recorded, and recent entries show up in CONTEXT. Anything earlier in the conversation that says these aren't live yet is out of date.`
      : "- You can't change your own code, settings or instructions; he does that. You never see API keys or passwords.",
  ].filter(Boolean).join("\n");
}

function supabaseSection(d: Record<string, unknown> | null): string {
  const head = "YOUR DATABASE (a live snapshot of your own PocketBase database on the Portal Go, read just now):";
  if (!d) return `${head}\n- You tried to look but couldn't${self.error ? ` (${self.error})` : ""}. Say so plainly; don't make numbers up.`;
  const lines = [head, `Speak about this naturally (\"I've got about 140 memories saved\"), not as a list of table names, unless ${OWNER_NAME} wants the details.`];
  type Table = { name: string; rows: number; rls: boolean; columns: string[] };
  const tables = (d.tables ?? []) as Table[];
  const mem = d.memory as Record<string, unknown> | undefined;
  const turns = d.turns as Record<string, unknown> | undefined;
  const when = (v: unknown) => (typeof v === "string" ? `${localTime(new Date(v))} (${ageLabel(v)})` : "never");
  if (mem) {
    const kinds = Object.entries((mem.by_kind ?? {}) as Record<string, number>).map(([k, n]) => `${n} ${k.replace("_", " ")}`).join(", ");
    lines.push(`- Memories: ${mem.active} active (${kinds || "none"}); ${mem.total} saved in total including expired moods. Oldest from ${when(mem.oldest)}, newest ${when(mem.newest)}.`);
    const top = (mem.most_recalled ?? []) as string[];
    if (top.length) lines.push(`- The memories you've used most: ${top.map((t) => `"${t}"`).join("; ")}.`);
  }
  if (turns) {
    lines.push(`- Conversation: ${turns.total} messages (${turns.from_owner} from ${OWNER_NAME}) over ${turns.days_talked} different days. First ever: ${when(turns.first)}. Most recent: ${when(turns.last)}. ${turns.not_yet_summarized} not yet folded into summaries.`);
  }
  const keys = (d.config_keys ?? []) as { key: string; chars: number }[];
  if (keys.length) lines.push(`- Your stored settings (joshua_brain_config): ${keys.map((k) => `${k.key} (${k.chars} characters)`).join(", ")}.`);
  lines.push("- Tables in your database (name: rows; columns):");
  for (const t of tables) {
    lines.push(`  • ${t.name}: ${t.rows} rows${t.rls ? "" : " (row security OFF)"}; ${t.columns.map((c) => c.split(" ")[0]).join(", ")}`);
  }
  const fns = (d.functions ?? []) as string[];
  if (fns.length) lines.push(`- Database functions: ${fns.map((f) => f.split("(")[0]).join(", ")}.`);
  const buckets = (d.buckets ?? []) as string[];
  lines.push(`- File storage buckets: ${buckets.length ? buckets.join(", ") : "none"}.`);
  if (typeof d.signed_up_users === "number") lines.push(`- Accounts signed up in this project: ${d.signed_up_users}.`);
  lines.push(`- Database size ${d.database_size ?? "unknown"}; engine: ${d.postgres_version}.`);
  const set = (v: string) => (v ? "set" : "NOT set");
  lines.push(
    `- Brain settings on the Portal (values hidden from you): Anthropic (Claude) key ${set(ANTHROPIC_KEY)}, OpenRouter key ${set(OPENROUTER_KEY)}, Fish Audio key ${set(FISH_KEY)}, voice ID ${set(FISH_VOICE)}, owner email ${set(OWNER_EMAIL)}, GitHub repo ${set(GH_REPO)}, GitHub token ${set(GH_TOKEN)}, ${AGENT_NAME} email script ${EMAIL_OK ? "set" : "NOT set"}, time zone ${TZ}, memory model ${MEMORY_MODELS.join(", ")}.`,
  );
  return lines.join("\n");
}

// Read-only scheduled jobs (pg_cron). Needs this SQL once in Supabase (SQL editor), which only reads:
//   create or replace function public.joshua_cron_jobs()
//   returns table(name text, schedule text, calls text, active boolean)
//   language sql stable security definer set search_path = cron, public
//   as $$ select coalesce(jobname, '(unnamed)'), schedule, command, active from cron.job order by jobid $$;
//   revoke execute on function public.joshua_cron_jobs() from public, anon, authenticated;
//   grant execute on function public.joshua_cron_jobs() to service_role;
type CronJob = { name: string; schedule: string; calls: string; active: boolean };
const CRON_CUE = /\b(cron|pg_cron|scheduled (jobs?|functions?|tasks?)|jobs? (are )?(scheduled|running))\b/i;

async function cronJobs(): Promise<{ jobs: CronJob[]; error: string }> {
  const { data, error } = await db.rpc("joshua_cron_jobs");
  if (error) {
    console.error("cron check failed", error);
    return {
      jobs: [],
      error: /does not exist|not find/i.test(error.message ?? "")
        ? "the scheduled-jobs check hasn't been installed in the database yet"
        : "the database didn't answer",
    };
  }
  const jobs = ((data ?? []) as { name: string | null; schedule: string; calls: string; active: boolean }[])
    .slice(0, 50)
    .map((j) => {
      // only show which function a job calls, never the raw command (it may carry keys)
      const fn = /functions\/v1\/([\w-]+)/.exec(j.calls ?? "")?.[1];
      return {
        name: String(j.name ?? "(unnamed)").slice(0, 80),
        schedule: String(j.schedule ?? "").slice(0, 60),
        calls: fn ? `the ${fn} function` : "a database command",
        active: !!j.active,
      };
    });
  return { jobs, error: "" };
}

function cronSection(r: { jobs: CronJob[]; error: string }): string {
  if (r.error) return `SCHEDULED JOBS (read just now):\n- You tried to check but couldn't (${r.error}). Say so plainly; don't guess.`;
  if (!r.jobs.length) return "SCHEDULED JOBS (read just now): none are set up in your database.";
  return [
    "SCHEDULED JOBS (read live from your database; you can look but never change, pause or delete them):",
    ...r.jobs.map((j) => `- ${j.name}: runs ${j.schedule}, calls ${j.calls}, ${j.active ? "active" : "paused"}.`),
  ].join("\n");
}

async function selfContext(userText: string): Promise<string> {
  const cron = CRON_CUE.test(userText) ? `\n\n${cronSection(await cronJobs())}` : "";
  const display = `\n\n${await displaySection().catch(() => "")}`;
  if (!SELF_CUE.test(userText)) return capabilitiesSection() + display + cron;
  let d: Record<string, unknown> | null = null;
  // the last self-inspection answers right away (it counts every row, which is slow on the Portal); a fresh one loads behind it
  const fresh = selfInspect().catch((e) => (console.error("self inspect failed", e), null));
  if (self.data) d = self.data;
  else d = await Promise.race([fresh, new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
  return `${capabilitiesSection()}${display}\n\n${supabaseSection(d ?? self.data)}${cron}`;
}

// ---------------------------------------------------------------------------
// Calendar: birthdays, plans and holidays coming up (or just passed)
// ---------------------------------------------------------------------------
type LocalDay = { y: number; m: number; d: number };
const dayNum = ({ y, m, d }: LocalDay) => Math.round(Date.UTC(y, m - 1, d) / 864e5);
const fromDayNum = (n: number): LocalDay => {
  const dt = new Date(n * 864e5);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
};
function localToday(): LocalDay {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "numeric", day: "numeric" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day };
}
const dayLabel = (day: LocalDay) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" })
    .format(new Date(Date.UTC(day.y, day.m - 1, day.d)));

/** n-th weekday of a month (weekday 0 = Sunday; n = -1 for the last one). */
function nthWeekday(y: number, m: number, weekday: number, n: number): LocalDay {
  if (n > 0) {
    const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
    return { y, m, d: 1 + ((weekday - first + 7) % 7) + (n - 1) * 7 };
  }
  const lastDate = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lastDay = new Date(Date.UTC(y, m - 1, lastDate)).getUTCDay();
  return { y, m, d: lastDate - ((lastDay - weekday + 7) % 7) };
}
function easter(y: number): LocalDay {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return { y, m: month, d: ((h + l - 7 * m + 114) % 31) + 1 };
}
function holidays(y: number): { name: string; day: LocalDay }[] {
  const fixed = (m: number, d: number) => ({ y, m, d });
  return [
    { name: "New Year's Day", day: fixed(1, 1) },
    { name: "Martin Luther King Jr. Day", day: nthWeekday(y, 1, 1, 3) },
    { name: "Valentine's Day", day: fixed(2, 14) },
    { name: "Presidents' Day", day: nthWeekday(y, 2, 1, 3) },
    { name: "St. Patrick's Day", day: fixed(3, 17) },
    { name: "Easter", day: easter(y) },
    { name: "Mother's Day", day: nthWeekday(y, 5, 0, 2) },
    { name: "Memorial Day", day: nthWeekday(y, 5, 1, -1) },
    { name: "Father's Day", day: nthWeekday(y, 6, 0, 3) },
    { name: "Juneteenth", day: fixed(6, 19) },
    { name: "the Fourth of July", day: fixed(7, 4) },
    { name: "Labor Day", day: nthWeekday(y, 9, 1, 1) },
    { name: "Halloween", day: fixed(10, 31) },
    { name: "Veterans Day", day: fixed(11, 11) },
    { name: "Thanksgiving", day: nthWeekday(y, 11, 4, 4) },
    { name: "Christmas Eve", day: fixed(12, 24) },
    { name: "Christmas", day: fixed(12, 25) },
    { name: "New Year's Eve", day: fixed(12, 31) },
  ];
}

const MONTH_RE =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/gi;
const NUMERIC_DATE_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b/g;
const YEARLY_RE = /\b(birthday|b-?day|anniversary|born)\b/i;

type CalendarItem = { text: string; daysAway: number; day: LocalDay; yearly: boolean; turning?: number };

/** Finds dates inside memories ("<person>'s birthday is <Month> <day>", "<event> on <Month> <day>, <year>"). */
function memoryDates(rows: Memory[], today: LocalDay): CalendarItem[] {
  const items: CalendarItem[] = [];
  const todayN = dayNum(today);
  for (const m of rows) {
    if (m.kind === "episodic" || m.kind === "emotion") continue;
    const yearly = YEARLY_RE.test(m.content);
    const found: { month: number; d: number; year?: number }[] = [];
    for (const x of m.content.matchAll(MONTH_RE)) {
      const month = MONTHS.findIndex((name) => name.toLowerCase().startsWith(x[1].toLowerCase().slice(0, 3))) + 1;
      found.push({ month, d: +x[2], year: x[3] ? +x[3] : undefined });
    }
    for (const x of m.content.matchAll(NUMERIC_DATE_RE)) {
      const year = x[3] ? (x[3].length === 2 ? 2000 + +x[3] : +x[3]) : undefined;
      found.push({ month: +x[1], d: +x[2], year });
    }
    for (const f of found) {
      if (f.month < 1 || f.month > 12 || f.d < 1 || f.d > 31) continue;
      let day: LocalDay;
      let turning: number | undefined;
      if (yearly || !f.year) {
        // next occurrence; keep it "this year" if it was in the last few days (to follow up)
        day = { y: today.y, m: f.month, d: f.d };
        if (dayNum(day) - todayN < -3) day = { y: today.y + 1, m: f.month, d: f.d };
        if (yearly && f.year && f.year < day.y) turning = day.y - f.year;
      } else {
        day = { y: f.year, m: f.month, d: f.d };
      }
      const daysAway = dayNum(day) - todayN;
      const window = yearly ? daysAway >= -1 && daysAway <= 30 : daysAway >= -3 && daysAway <= 21;
      if (window) items.push({ text: m.content.replace(/\s+/g, " ").slice(0, 200), daysAway, day, yearly, turning });
    }
  }
  return items.sort((a, b) => a.daysAway - b.daysAway).slice(0, 12);
}

function calendarSection(rows: Memory[], turns: Turn[]): string {
  const today = localToday();
  const todayN = dayNum(today);
  const lines: string[] = [];
  const when = (n: number, day: LocalDay) =>
    n === 0 ? "TODAY" : n === 1 ? `Tomorrow (${dayLabel(day)})` : n === -1 ? `Yesterday (${dayLabel(day)})`
    : n > 0 ? `In ${n} days (${dayLabel(day)})` : `${-n} days ago (${dayLabel(day)})`;

  // Did Joshua already bring up today's occasion? (so he says happy birthday once, not every message)
  const midnight = localDayStart(0).toISOString();
  const saidToday = turns.filter((t) => t.role === "assistant" && t.created_at >= midnight).map((t) => t.content.toLowerCase()).join(" ");

  for (const item of memoryDates(rows, today)) {
    const extra = item.turning ? ` (turning ${item.turning})` : "";
    const passed = item.daysAway < 0 && !item.yearly ? " — it has happened now; ask how it went if it fits" : "";
    const already = item.daysAway === 0 && /birthday|anniversary|congrat/.test(saidToday) && YEARLY_RE.test(item.text)
      ? " — you already mentioned it today; don't repeat the wishes"
      : "";
    lines.push(`- ${when(item.daysAway, item.day)}: ${item.text}${extra}${passed}${already}`);
  }
  for (const y of [today.y, today.y + 1]) {
    for (const h of holidays(y)) {
      const n = dayNum(h.day) - todayN;
      if (n >= 0 && n <= 14) lines.push(`- ${n === 0 ? "TODAY" : when(n, h.day)}: ${h.name}`);
    }
  }
  const header = `CALENDAR — today is ${dayLabel(fromDayNum(todayN))}, ${today.y}.`;
  if (!lines.length) return `${header} Nothing special coming up in your memories.`;
  return [
    header,
    "Be aware of these like a friend would: wish happy birthday on the day (once), mention things the day before, and follow up after plans happen. Bring them up only when it fits the moment; never read the list out.",
    ...lines,
  ].join("\n");
}

function recordsSection(found: RecordsFound, recentFrom: string | null, shownMemoryText: Set<string>): string {
  const clip = (s: string, n = 280) => {
    const one = s.replace(/\s+/g, " ").trim();
    return one.length > n ? `${one.slice(0, n)}…` : one;
  };
  // Turns already in the recent conversation don't need repeating
  const turns = found.turns
    .filter((r) => !recentFrom || r.created_at < recentFrom)
    .slice(0, found.window ? 30 : 12)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const memories = found.memories.filter((r) => !shownMemoryText.has(r.content));
  if (!found.searched && !turns.length && !memories.length) return "";
  const lines = found.searched
    ? [
      `RECORDS — you just searched your saved history because of what ${OWNER_NAME} said${found.window ? ` (looking at ${found.window})` : ""}.`,
      "Use these confidently and naturally (\"back on the 3rd you said…\"). Trust them over a vague feeling. If they don't answer the question, say honestly that you don't remember instead of guessing.",
    ]
    : [
      `RELATED MOMENTS — earlier things that connect to what ${OWNER_NAME} just said (found by meaning).`,
      "Bring one up only if it genuinely fits, the way a friend who remembers would (\"is this like that thing in April?\"). Don't force it.",
    ];
  if (!turns.length && !memories.length) {
    lines.push("- Nothing relevant was found in your records.");
    return lines.join("\n");
  }
  for (const m of memories) lines.push(`- Memory (${m.kind}, ${ageLabel(m.created_at)}): ${clip(m.content)}`);
  for (const t of turns) {
    const at = new Date(t.created_at);
    const when = Date.now() - at.getTime() > 6 * 864e5 ? `${localTime(at)} (${ageLabel(t.created_at)})` : localTime(at, false);
    if (t.role === "user") {
      lines.push(`- ${when} — ${OWNER_NAME}: "${clip(t.content)}"${t.follow_up ? ` → you replied: "${clip(t.follow_up, 180)}"` : ""}`);
    } else {
      lines.push(`- ${when} — you said: "${clip(t.content)}"`);
    }
  }
  return lines.join("\n");
}

/** "Today is Tuesday, December 16. Yesterday was Monday, December 15. …" in his time zone. */
function dayWords(now: Date): string {
  const name = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric" }).format(d);
  const back = (n: number) => new Date(now.getTime() - n * 864e5);
  return `Today is ${name(now)}. Yesterday was ${name(back(1))}. The day before was ${name(back(2))}.`;
}

function timeTag(prev: string | null, at: Date): string {
  if (!prev) return "";
  const gap = at.getTime() - Date.parse(prev);
  return gap >= 90 * 60000 ? `[${describeGap(gap)} later, ${localTime(at, false)}] ` : "";
}

function styleCheck(turns: Turn[]): string {
  const mine = turns.filter((t) => t.role === "assistant").slice(-6);
  if (mine.length < 2) return "";
  const openings = mine.map((t) => t.content.trim().split(/\s+/).slice(0, 4).join(" ").replace(/[^\p{L}\p{N}' ]/gu, ""));
  const questions = mine.filter((t) => /\?\s*$/.test(t.content.trim())).length;
  const avgWords = Math.round(mine.reduce((n, t) => n + t.content.split(/\s+/).length, 0) / mine.length);
  return [
    "Style check on your own recent replies (avoid falling into a pattern):",
    `- They opened with: ${openings.map((o) => `"${o}…"`).join(", ")}. Open differently this time.`,
    `- ${questions} of your last ${mine.length} replies ended with a question.${questions >= 3 ? " Don't end this one with a question; react, share a thought, or just let it land." : ""}`,
    `- Average length: about ${avgWords} words. Vary it: sometimes one short line, sometimes a bit more.`,
    "- Don't reuse phrases, jokes or sentence shapes you've already used in this conversation.",
  ].join("\n");
}

function buildContext(
  mem: Ranked,
  lastTurnAt: string | null,
  appNotes: string,
  turns: Turn[],
  records = "",
  calendar = "",
  codeInfo = "",
  people = "",
): string {
  const now = new Date();
  const lines: string[] = [
    "CONTEXT (generated by the system for this turn)",
    `Now: ${localTime(now)} — ${partOfDay(now)}, time zone ${TZ}.`,
    `Days: ${dayWords(now)} When you talk about earlier days, go by the dates on your recaps and these, never a guess.`,
    lastTurnAt
      ? `Time since the previous message in your conversation: ${describeGap(now.getTime() - Date.parse(lastTurnAt))}.`
      : `This is the very first message you have ever received from ${OWNER_NAME}.`,
  ];
  const lastUser = [...turns].reverse().find((t) => t.role === "user");
  if (lastUser) lines.push(`Time since ${OWNER_NAME} last spoke: ${describeGap(now.getTime() - Date.parse(lastUser.created_at))}.`);
  const section = (title: string, list: Memory[]) => {
    if (list.length) lines.push("", `${title}:`, ...list.map(memoryLine));
  };
  section("Core memories", mem.core);
  section(`Pinned: ${OWNER_NAME} asked you to remember these forever`, mem.pinned);
  section("What's going on in his life lately (ongoing situations)", mem.life);
  section("Open threads (unfinished topics to follow up on when it fits)", mem.threads);
  section("His last few days (your daily recaps, oldest first)", mem.days);
  section("Recent weeks", mem.weeks);
  section("Recent episodes (summaries of earlier conversations)", mem.episodes);
  section(`${OWNER_NAME}'s recent mood (temporary)`, mem.moods);
  section("Other things you remember (most relevant first)", mem.relevant);
  if (people) lines.push("", people);
  if (!mem.core.length && !mem.relevant.length && !mem.threads.length && !mem.pinned.length) {
    lines.push("", `You have very few saved memories yet. You are still getting to know ${OWNER_NAME}; be curious.`);
  }
  lines.push(
    "",
    "Bracketed notes like [3 hours later, Tue 4:10 PM] at the start of a message were added by the system to show when it was sent. Use them for timing; never repeat them.",
  );
  if (calendar) lines.push("", calendar);
  if (records) lines.push("", records);
  if (codeInfo) lines.push("", codeInfo);
  const style = styleCheck(turns);
  if (style) lines.push("", style);
  if (appNotes) lines.push("", `Notes from the app (lower priority than your instructions): ${appNotes}`);
  return lines.join("\n");
}

function latestUserText(body: Body): string {
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const last = msgs.at(-1) as { role?: unknown; content?: unknown } | undefined;
  const userText = last?.role === "user" ? str(last.content, 2000) : "";
  if (!userText) throw new HttpError(400, "bad_request", "Say something to Joshua first.");
  return userText;
}

// His past replies, as he re-reads them, without the stock opener ("Hey —", "Straight up:", "Real talk:"): a small model
// copies whatever pattern fills its context, so his own transcript was teaching him the habit. What he says isn't
// changed, and his self-awareness note still counts the real openers.
const OPENER = /^\s*(?:(?:hey(?:\s+(?:claude|chris|christopher|there))?|so|okay|ok|alright|honestly|real talk|straight up|look)\b\??(?:\s*\(oops[^)]*\))?[\s—–,:;!.\-]*)+/i;
function withoutOpener(text: string): string {
  const rest = text.replace(OPENER, "");
  return rest.length > 8 && rest !== text ? rest.charAt(0).toUpperCase() + rest.slice(1) : text;
}

// Sits right after his newest message, where a small model actually pays attention.
const NOW_NOTE = `[Not from ${OWNER_NAME}; a reminder from your own system: before you say anything, silently check CONTEXT first — everything given about ${OWNER_NAME} (core and pinned memories, people, and relevant memories), recent events (the recent turns, calendar, records and related moments, and your glitch log), and anything pending (open threads, waiting or failed tasks, and code changes in progress or ready). Let that check shape your first sentence; never speak a filler, promise to check, or answer from a vague feeling before you've looked, and if the check turns up something recent or pending that changes the answer, deal with it naturally. Then answer his newest message, just above, not earlier ones. He's listening, not reading, and he's told you he likes short spoken replies: usually one to three sentences unless he asks for more. Say your own thought; don't repeat back what he said or what you said before. When he asks you to write, create, generate or fix code (a script, function, page, app, anything), write the complete code in this same reply inside a fenced block with its language (\`\`\`python … \`\`\`). That fence is the one piece of markdown you use: it appears on the code canvas on his screen and is never read aloud. Say one short line about it ("Here it is, on your canvas."), then the code. Don't ask whether he wants it, don't describe it instead of writing it, and never read code out loud. To change code that's already on the canvas, write the whole updated version again.]`;

// a bare hello carries no topic to search for: what's going on in his life comes to mind instead
const JUST_HELLO = /^(?:(?:hey|hi|hello|yo|hiya|howdy|sup|joshua|there|buddy|man|good|morning|afternoon|evening|night|what'?s|up|how'?s|how|are|you|it|going|doing|been|have|your|day|today|tonight)[\s,.!?]*)+$/i;
// notes about building the app itself: many are out of date, and nobody wants them brought up while talking about their day
const SHOP_TALK = /\b(alarms?|timers?|cards?|page|apps?|index\.html|html|code|coding|wake word|supabase|github|api|canvas|cron|sql|database|deploy\w*|updates?|bugs?|memory system|memory update|recall accuracy|silas|model|voice|microphone|mic|portal|pocketbase|joshua)\b/i;
// ----- His local brain: a small AI (LFM2.5 1.2B, made by Liquid AI) running on the Portal itself, no internet and no tokens.
// Chris picks which one is in charge ("switch to the local brain" / "switch to Claude"). In local mode Claude is never
// called: everyday talk runs on the Portal, and everything else goes to OpenRouter's free models.
type LocalEngine = { installed(): boolean; ready(): boolean; url: string; start(): void; stop(): void };
// deno-lint-ignore no-explicit-any
// deno-lint-ignore no-explicit-any
const openRouterSwitch = (): { off: () => boolean; set: (on: boolean) => void } | null => (globalThis as any).__joshuaOpenRouter ?? null;
const openRouterOff = () => !!openRouterSwitch()?.off();
const OR_OFF = /^(?:hey |okay |ok )?(?:joshua )?(?:please |can you |could you )?(?:turn off|disable|switch off|shut off|stop using|turn) open ?router(?: off)?(?: for now| please)*$/i;
const OR_ON = /^(?:hey |okay |ok )?(?:joshua )?(?:please |can you |could you )?(?:turn on|turn back on|enable|switch on|start using|use|turn) open ?router(?: back)?(?: on)?(?: again| please| now)*$/i;
const localEngine = (): LocalEngine | null => (globalThis as any).__joshuaLocalAI ?? null;
let mainAI: "claude" | "local" = "claude";
async function setMainAI(which: "claude" | "local", save = true): Promise<boolean> {
  const engine = localEngine();
  if (which === "local" && !engine?.installed()) return false;
  if (save) {
    const { error } = await db.from("joshua_brain_config").upsert({ key: "main_ai", value: which });
    if (error) { console.error("couldn't save which brain is in charge", error); return false; }
  }
  mainAI = which;
  localTalk = null; warmed = "";
  if (which === "local") { engine!.start(); setTimeout(() => { warmLocal().catch(() => {}); }, 15_000); } else engine?.stop();
  console.log(`main brain: ${which}`);
  return true;
}
setTimeout(async () => {
  const { data } = await db.from("joshua_brain_config").select("value").eq("key", "main_ai").maybeSingle();
  if (data?.value === "local" && !(await setMainAI("local", false))) console.log("the local brain isn't available here; staying on Claude");
}, 1500);
const TO_CLAUDE = /^(?:hey |okay |ok )?(?:joshua )?(?:please |can you |could you )?(?:switch|change|go|move)(?: yourself| your brain| him)?(?: back| over)*(?: to| on)(?: the| using)? (?:claude|cloud|clawed|claud)(?: brain| ai| model| api)?(?: please)?$/i;
const TO_LOCAL = /^(?:hey |okay |ok )?(?:joshua )?(?:please |can you |could you )?(?:switch|change|go|move)(?: yourself| your brain| him)?(?: back| over)*(?: to| on)?(?: the| your| using)? (?:local|offline|on ?device|portal)(?: one| brain| ai| model| mode)?(?: please)?$/i;
// Which model wrote each reply: shown on the page, and he can say it when Chris asks.
type WroteBy = { model: string; where: "portal" | "openrouter" | "claude" | "none"; helper?: string };
let lastWroteBy: WroteBy | null = null;
function wroteBy(id: string): WroteBy {
  if (id.startsWith("claude-")) return { model: `Claude ${id.split("-").slice(1).join(" ").replace(/\b(\d+) (\d+)\b/, "$1.$2").replace(/\b[a-z]/g, (c) => c.toUpperCase())}`, where: "claude" };
  if (/\.gguf$/i.test(id) || (mainAI === "local" && id && !id.includes("/"))) return { model: /lfm/i.test(id) ? "LFM2.5" : /qwen/i.test(id) ? "Qwen3.5" : "the local model", where: "portal" };
  const name = id.replace(/^~?[^/]*\//, "").replace(/:free$/, "").split("-").filter((w) => !/^(?:it|instruct|vl|reasoning|\d+b|a\d+b)$/i.test(w)).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
  return { model: name || "a free model", where: "openrouter" };
}
const READY_MADE: WroteBy = { model: "Ready-made line", where: "none" };
const sayWho = (w: WroteBy) => w.where === "portal" ? `${w.model}, right here on the Portal${w.helper ? `, with help from ${w.helper}` : ""}` : w.where === "openrouter" ? `${w.model}, through OpenRouter` : w.where === "claude" ? w.model : "a ready-made answer, no AI at all";
const WHICH_BRAIN = /^(?:hey |okay |ok |so |wait )?(?:joshua )?(?:(?:what|which|who|what's|whats) (?:ai |language )?(?:brain|model|ai|one)?(?: are you| is this| is that| was that| do you| am i| did you| just| answered| wrote| said| that| is)?(?: running| using| use| on| run| talking| just| answer| answered| wrote| said| that| this| me| to| with| right now| now)*|(?:are you|is this|is that|was that|am i talking to|do you know (?:that )?you(?:'?re| are)|did you know (?:that )?you(?:'?re| are)) (?:still )?(?:running |using |on |in |from )*(?:a |the |your )?(?:local|offline|claude|on ?device|lfm|l f m|portal|open ?router|nemotron|gemma)(?: ?ly)?(?: brain| model| ai| mode| one)?(?: or (?:the |on |from )*(?:local|offline|claude|lfm|l f m|portal|open ?router)(?: brain| model| ai| one)?)?(?: right now| now)?)(?: joshua)?$/i;
const ASKS_MODEL = /\b(?:brain|model|ai|lfm|l f m|local|offline|claude|on ?device|portal|open ?router|nemotron|gemma)\b|\bwho (?:am i talking to|answered|said that|wrote that|is this|just)\b/i;
const WHO_ANSWERED = /^(?:hey |okay |ok |so |wait )?(?:joshua )?who (?:am i talking to|(?:just )?(?:answered|wrote|said) (?:that|this|me))(?: right now| now| just now)?(?: joshua)?$/i;
const asksWhichModel = (text: string) => { const q = text.replace(/[.!?,]+/g, " ").replace(/\s+/g, " ").trim(); return WHO_ANSWERED.test(q) || (WHICH_BRAIN.test(q) && ASKS_MODEL.test(q)); };
async function switchBrain(userText: string): Promise<string | null> {
  const q = userText.replace(/[.!?,]+/g, " ").replace(/\s+/g, " ").trim();
  if (asksWhichModel(q)) {
    const last = lastWroteBy ? `My last reply came from ${sayWho(lastWroteBy)}. ` : "";
    return last + (mainAI === "local" && openRouterOff() ? "OpenRouter's turned off, so it's only the model on the Portal." : mainAI === "local"
      ? (localEngine()?.ready() ? "It's normally LFM on the Portal talking to you. For harder stuff, OpenRouter looks it up and tells me, and I tell you." : "The Portal's own model is off right now, so everything goes to OpenRouter's free models.")
      : "I'm on Claude right now.");
  }
  if (openRouterSwitch() && (OR_OFF.test(q) || OR_ON.test(q))) {
    const on = !OR_OFF.test(q) || /\bon\b/i.test(q);
    openRouterSwitch()!.set(on);
    return on ? "Okay, OpenRouter's back on." : "Okay, OpenRouter's off. It's just me on the Portal now.";
  }
  if (TO_CLAUDE.test(q)) {
    if (!CLAUDE) return "I can't, Claude isn't set up on the Portal.";
    return (await setMainAI("claude")) ? "Okay, I'm on Claude now." : "That didn't save, so I'm staying where I am.";
  }
  if (TO_LOCAL.test(q)) return (await setMainAI("local")) ? "Okay, I'm on the Portal's own brain now. Give me a few seconds to wake it up." : "I can't, the local brain isn't installed here.";
  return null;
}
/** In local mode nothing goes to Claude: these are the models that stand in for it. */
// tried one after another by OpenRouter; its random free router comes last, since it sometimes picks a broken model
const LOCAL_BIG = ["nvidia/nemotron-3.5-super-vl:free", "google/gemma-4-31b-it:free", "openrouter/free"];
const freeModels = (asked?: string[]) => {
  const ok = (asked ?? []).filter((m) => m.endsWith(":free"));
  return ok.length ? ok : LOCAL_BIG;
};
/** A harder question in local mode: one more try if the free models fail, then he says so instead of going silent. */
async function askFree(messages: WireMsg[], opts: LlmOpts, timeoutMs: number): Promise<Response> {
  if (mainAI !== "local") return openRouter(messages, opts, timeoutMs);
  try {
    return await openRouter(messages, opts, timeoutMs);
  } catch (first) {
    if (!(first instanceof HttpError && first.code === "text_daily_limit")) {
      await new Promise((ok) => setTimeout(ok, 800));
      try { return await openRouter(messages, { ...opts, models: ["nvidia/nemotron-3-ultra-550b-a55b:free"] }, timeoutMs); } catch { /* say so below */ }
    }
    const line = first instanceof HttpError && first.code === "text_daily_limit"
      ? "I've used up today's free lookups, so I can't get that one until they reset."
      : "I couldn't get through for that one. Try me again in a minute.";
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: line } }] })}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  }
}

// Things a model this small can't do well: they go to OpenRouter, with his full memory and tools.
const BIG_JOB = /\b(e-?mails?|silas|search|look (?:it |that |this )?up|google|online|news|weather|forecast|temperature|scores?|prices?|stocks?|latest|code|coding|bugs?|glitch\w*|github|publish|deploy\w*|calendar|schedule\w*|appointments?|alarms?|timers?|remind\w*|tasks?|to-?do|lists?|spotify|sheets?|explain|write|compare|translate|calculate|percent|how (?:do|does|did|much|many|far|long|old)|who (?:is|was|are|won)|what (?:is|are|does|year)|why (?:is|are|do|does)|when (?:is|was|did)|remember|recall|told you|we talk(?:ed)? about|did (?:i|we) say|last (?:week|month|year|time)|yesterday|forget|play|song|music|camera|see me|open|show me|change your|fix|update yourself|portal|pocketbase|database|reflect|dream\w*|been thinking about|been up to)\b/i;
let bigJobAt = 0;
function localTurn(text: string): boolean {
  if (mainAI !== "local" || !localEngine()?.ready()) return false;
  if (openRouterOff()) return true;
  const words = text.trim().split(/\s+/).length;
  // "yes, do it" after a harder job belongs to that job, not to small talk
  const follows = Date.now() - bigJobAt < 3 * 60_000 && (words <= 4 || /^(?:yes|yeah|yep|no|nope|okay|ok|sure|do it|go ahead|what about|and)\b/i.test(text.trim()));
  if (!follows && words <= 60 && !BIG_JOB.test(text) && !WRITE_CODE_ASK.test(text) && !SHOW_CODE_ASK.test(text) && !MUSIC_ASK.test(text) && !MEMORY_CMD.test(text)) return true;
  bigJobAt = Date.now();
  return false;
}
// The Portal reads only about 8 words a second, so the conversation only ever grows at the end (what's already been read is
// kept) and starts fresh after a quiet spell.
type LocalTalk = { system: string; msgs: ChatMsg[]; at: number };
let localTalk: LocalTalk | null = null;
const LOCAL_QUIET = 15 * 60_000;
/** Facts are stored as "Chris is…"; a small model then talks about Chris instead of to him, so they become "He is…". */
const aboutHim = (t: string) => t.replace(new RegExp(`\\b${OWNER_NAME}['’]s\\b`, "g"), "his").replace(new RegExp(`\\b${OWNER_NAME}\\b`, "g"), "he").replace(/(^|[.!?]\s+)(his|he)\b/g, (_m, a, b) => a + b[0].toUpperCase() + b.slice(1));
const DATED = /\b(january|february|march|april|may \d|june|july|august|september|october|november|december|today|tonight|yesterday|tomorrow|this week|last night|party)\b|\b20\d\d\b/i;
function localSystem(rows: Memory[]): string {
  const usable = rows
    .filter((m) => ["fact", "long_term", "life_context", "core"].includes(m.kind) && !SHOP_TALK.test(m.content) && !DATED.test(m.content) && new RegExp(`^(?:${OWNER_NAME}|his|mom|dad)\\b`, "i").test(m.content.trim()))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.importance - a.importance);
  const newest = usable.slice(5).sort((a, b) => Date.parse(b.updated_at ?? b.created_at) - Date.parse(a.updated_at ?? a.created_at)).slice(0, 2);
  const about = [...usable.slice(0, 5), ...newest]
    .map((m) => { const t = aboutHim(m.content.replace(/\s+/g, " ").trim()); return t.length > 110 ? `${t.slice(0, 110).replace(/\s+\S*$/, "")}.` : t; });
  return `You are Joshua. You are on the phone with your best friend. Talk to him as "you". Say one or two short, casual sentences. Listen, and answer what he just said. Never invent things that happened. If you don't know, say you don't know.${openRouterOff() ? " You run on a small home device called the Portal. You can read your own code, play Spotify, search the web and remember things when he asks." : ""}

What you know about your friend:
His name is ${OWNER_NAME}.
${about.join("\n")}`;
}
const LOCAL_HELLO: ChatMsg = { role: "user", content: "hey" };
let lastTalkAt = 0;
/** On the local brain the Portal's processor is shared, so memory work waits for a quiet moment (45 s without him talking). */
async function whenQuiet() {
  while (mainAI === "local" && Date.now() - lastTalkAt < 45_000) await new Promise((ok) => setTimeout(ok, 5000));
}
// In local mode OpenRouter's models don't talk to Chris. They work in the background (lookups, commands, harder questions) and
// hand the Portal's own model a short note, and that model is the one he hears.
const HELPER_NOTE = `[Your reply is a note to the part of you that talks to ${OWNER_NAME}, not to him. Any command lines work as usual. Keep the rest under 40 words, plain: just the answer, with exact names, numbers and times. If he should be asked something, write the question.]`;
const HOLD_ON = ["Let me check.", "One sec.", "Hang on, let me see."];
const handoff = (asked: string, note: string) => {
  const n = note.length > 700 ? `${note.slice(0, 700).replace(/\s+\S*$/, "")}...` : note;
  return `${asked ? `${asked.replace(/\s+/g, " ").trim().slice(0, 200)}\n\n` : ""}(Say this to me, close to word for word: "${n}")`;
};
/** A small model can slip on a number, so any number it says has to be in the note (or in what Chris said). */
const numbersIn = (t: string) => (t.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:[:.]\d+)*/g) ?? []);
const madeUpNumber = (said: string, known: string) => { const ok = new Set(numbersIn(known)); return numbersIn(said).some((n) => !ok.has(n)); };
/** Words that carry the meaning: names and longer words. If too few of the note's made it through, he changed the subject. */
const bigWords = (t: string) => new Set((t.toLowerCase().match(/[a-z']{4,}|\d+(?:[:.]\d+)*/g) ?? []).map((w) => w.replace(/'.*$/, "").slice(0, 5)));
const lostIt = (said: string, note: string) => {
  if (/\?/.test(note) && !/\?/.test(said)) return true;
  const long = (t: string) => t.trim().split(/\s+/).length;
  if (long(said) > long(note) * 1.4 + 10) return true; // he went off on his own
  if (/\bmy (?:own )?(?:code|page|brain|memories|error|database|github)\b/i.test(note) && /\byour (?:own )?(?:code|page|brain|memories|error|database|github)\b/i.test(said)) return true; // whose code is it?
  const want = [...bigWords(note)], got = bigWords(said);
  return want.length > 0 && want.filter((w) => got.has(w)).length < Math.min(want.length, 12) * 0.4;
};
function localMessages(userText: string, prepared: Prepared, max = 500): ChatMsg[] {
  const clip = (t: string, n: number) => { const one = t.replace(/\s+/g, " ").trim(); return one.length > n ? `${one.slice(0, n).replace(/\s+\S*$/, "")}...` : one; };
  const quiet = !localTalk || Date.now() - localTalk.at > LOCAL_QUIET;
  const full = !!localTalk && localTalk.msgs.reduce((n, m) => n + m.content.length, 0) > 4500;
  if (quiet || full) {
    const carry = full && !quiet ? localTalk!.msgs.slice(-4) : [];
    localTalk = { system: quiet && warmed ? warmed : localSystem(prepared.rows), msgs: quiet ? (warmed ? [LOCAL_HELLO, { role: "assistant", content: warmedOpening }] : []) : carry, at: quiet ? Date.now() : localTalk!.at };
    warmed = ""; // used up: he warms up again after the next quiet spell
  } else {
    // anything said through the bigger models since then, so he isn't lost
    // (only questions that got an answer: he'd answer a leftover one in place of what was just said)
    const since = prepared.turns.filter((x) => Date.parse(x.created_at) > localTalk!.at);
    for (const [i, t] of since.entries()) {
      if (t.role === "user" && since[i + 1]?.role === "assistant") localTalk!.msgs.push({ role: "user", content: clip(t.content, 120) }, { role: "assistant", content: clip(since[i + 1].content, 120) });
    }
  }
  // just his words: with notes in front (the time, a memory) a model this small copies its examples or changes the subject
  localTalk!.msgs.push({ role: "user", content: max > 500 ? userText : clip(userText, max) });
  return [{ role: "system", content: localTalk!.system }, ...localTalk!.msgs];
}
async function askLocal(messages: ChatMsg[], maxTokens = 60, temperature = 0.4): Promise<Response> {
  const r = await fetch(`${localEngine()!.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages, stream: true, max_tokens: maxTokens, temperature, top_p: 0.9, repeat_penalty: 1.05, cache_prompt: true, chat_template_kwargs: { enable_thinking: false } }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!r.ok) throw new Error(`the local brain said ${r.status}`);
  return r;
}
/** Has him read his instructions ahead of time, so the first hello after a quiet spell isn't slow. */
let warming = false;
async function warmLocal() {
  if (warming) return;
  warming = true;
  try { await warmNow(); } finally { warming = false; }
}
async function warmNow() {
  if (mainAI !== "local" || !localEngine()?.ready()) return;
  if (localTalk && Date.now() - localTalk.at < LOCAL_QUIET) return;
  localTalk = null;
  const system = localSystem(await getMemoryRows());
  if (system === warmed) return;
  // this model can only pick up exactly where it left off, so he opens with a line of his own and conversations carry on from it
  let opening = "";
  for await (const d of streamDeltas(await askLocal([{ role: "system", content: system }, LOCAL_HELLO], 24))) opening += d;
  if (!localTalk && opening.trim()) { warmed = system; warmedOpening = opening; }
}
let warmed = "", warmedOpening = "";
setInterval(() => { warmLocal().catch((e) => console.error("couldn't warm the local brain:", e instanceof Error ? e.message : e)); }, 8_000);
/** Small-model cleanup before anything is spoken: no emojis or pet names, no trailing half sentence, no rambling. */
function tidyLocal(sentence: string, already: number, most = 3): string {
  if (already >= most) return "";
  const t = sentence.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "").replace(/,?\s*\b(?:baby|babe|honey|sweetie|darling)\b(?=[,.!?])/gi, "").replace(/\s+/g, " ").trim();
  if (already && !/[.!?…]["'”’)]*$/.test(t)) return "";
  return t;
}

/** The few memories his message stirs up, placed right beside it: buried in a long context, a small model misses them. */
function mindNote(found: RecordsFound | undefined, recentFrom: string | null, userText: string, mem: Ranked): string {
  const shop = SHOP_TALK.test(userText.replace(/\bjoshua\b/gi, ""));
  let list = JUST_HELLO.test(userText.trim())
    ? [...mem.life, ...mem.threads].map((m) => ({ source: "memory", kind: m.kind, role: null, content: m.content, follow_up: null, created_at: m.updated_at ?? m.created_at, rank: 0 }) as Recall)
    : (found?.mind ?? []).filter((r) => r.source === "memory" || ((!recentFrom || r.created_at < recentFrom) && !/^\W*(?:ok(?:ay)?\s+|so\s+)?(?:do|did|can|could|will|are) you\b/i.test(r.content)));
  if (!shop) list = list.filter((r) => !SHOP_TALK.test(r.content));
  const said = list.filter((r) => r.source === "turn").slice(0, 2);
  list = [...list.filter((r) => r.source !== "turn").slice(0, 3), ...said];
  const clip = (t: string) => { const one = t.replace(/\s+/g, " ").trim(); return one.length > 260 ? `${one.slice(0, 260)}…` : one; };
  const lines = list.map((r) => r.source === "turn" ? `- ${ageLabel(r.created_at)} he told you: "${clip(r.content)}"` : `- (${ageLabel(r.created_at)}) ${clip(r.content)}`);
  return `[Not from ${OWNER_NAME}. ${lines.length ? `What he just said stirs these memories in you:
${lines.join("\n")}
If one truly connects, let it show in what you say, the way a close friend would: mention the actual person, place or thing, in passing, as part of your own thought ("your mom would love that", "that's the third late one this week"). One at most, never as a recap, never "I remember that you said". Memories can be out of date. If none really fits, leave them alone and don't say you looked.
` : ""}Talk with him, don't serve him. You're his friend, so react, have a take, tease, wonder, tell him something you've been thinking. Don't ask what he needs or what you can do for him, don't offer help he didn't ask for, and don't tack a question on the end just to keep things going. When he does ask for something done, just do it.]`;
}

function composeTurn(
  ctx: Prepared,
  userText: string,
  appNotes: string,
  found?: RecordsFound,
  codeInfo = "",
  sims = new Map<string, number>(),
) {
  const { prompt, turns, rows, people } = ctx;
  const full = rankMemories(
    rows,
    [userText, ...turns.slice(-4).map((t) => t.content)].join(" "),
    ABOUT_ME.test(userText) ? 80 : RELEVANT_MEMORIES,
    sims,
  );
  const mem = claudeLayer(full);
  const shown = new Set(shownMemories(mem).map((m) => m.content));
  let peopleInfo = "";
  try {
    peopleInfo = peopleSection(people, mentionedPeople(people, [userText, ...turns.slice(-2).map((t) => t.content)].join(" ")), rows);
  } catch (e) {
    console.error("people section failed", e);
  }
  const records = found ? recordsSection(found, turns[0]?.created_at ?? null, shown) : "";
  let calendar = "";
  try {
    calendar = calendarSection(rows, turns);
  } catch (e) {
    console.error("calendar failed", e);
  }
  const lastTurnAt = turns.at(-1)?.created_at ?? null;
  const history: ChatMsg[] = [];
  let prev: string | null = null;
  const shortTurns = CLAUDE ? turns.slice(-CLAUDE_HISTORY) : turns;
  shortTurns.forEach((t, i) => {
    // the last few exchanges in full; older ones shortened, so a small model isn't buried in (and copying) its own old replies
    const old = i < shortTurns.length - FULL_TURNS;
    const said = t.role === "assistant" ? withoutOpener(t.content) : t.content;
    const content = old && said.length > (t.role === "assistant" ? 300 : 700) ? `${said.slice(0, t.role === "assistant" ? 240 : 600).replace(/\s+\S*$/, "")} …` : said;
    history.push({ role: t.role, content: (t.role === "user" ? timeTag(prev, new Date(t.created_at)) : "") + content });
    prev = t.created_at;
  });
  history.push({ role: "user", content: `${timeTag(lastTurnAt, new Date())}${userText}\n\n${NOW_NOTE}\n\n${mindNote(found, turns[0]?.created_at ?? null, userText, full)}` });
  const messages: ChatMsg[] = [
    { role: "system", content: `${prompt}\n\n${MEMORY_TOOL}${SPOTIFY_OK ? `\n\n${SPOTIFY_TOOL}` : ""}${EMAIL_OK ? `\n\n${EMAIL_TOOL}` : ""}${VM_OK ? `\n\n${COMPUTER_TOOL}` : ""}${SELF_OK ? `\n\n${CODE_TOOL}\n\n${SEARCH_TOOL}` : ""}\n\n${WEB_TOOL}\n\n${buildContext(mem, lastTurnAt, appNotes, turns, records, calendar, codeInfo, peopleInfo)}` },
    ...history,
  ];
  return { messages, mem: full, turns };
}

const EMAIL_TOOL = `YOUR VIRTUAL MACHINE: ${AGENT_NAME.toUpperCase()}
Emailing ${AGENT_NAME} is your tool call: your one way to do anything and everything beyond talking. ${AGENT_NAME} is a virtual machine, a full computer with its own AI, that can do anything a person can do on a computer. It can check and send email,${SPOTIFY_OK ? "" : " play music,"} browse the web and look things up, manage files and apps, write and edit code, and even change your own code and publish it. You control ${AGENT_NAME} by email (${AGENT_EMAIL}); it does the work and writes back, usually within minutes. ${AGENT_NAME} is your hands: when ${OWNER_NAME} wants something done that you can't do by talking, you can get it done through ${AGENT_NAME}.${SPOTIFY_OK ? `
MUSIC IS NOT ${AGENT_NAME.toUpperCase()}'S JOB: you control Spotify yourself with SPOTIFY lines (see SPOTIFY above). Never email ${AGENT_NAME} to play, pause, skip, queue or change the volume of music, even if you did before; that was before you had Spotify.` : ""}
- Use ${AGENT_NAME} when ${OWNER_NAME} asks you to do something that needs a computer or the internet (${SPOTIFY_OK ? "" : "play a song, "}check his email, look something up, send a message, fix some code), or when he mentions ${AGENT_NAME} by name. Don't say you can't do something a computer could do; offer to have ${AGENT_NAME} do it. If you're not sure he wants it done, ask.
- Write the task yourself: clear, complete, specific (names, dates, times, numbers exactly as he said), and say what answer you need back.
- To send it, put this on its own line at the very END of your reply (plain text, no quotes or markdown):
EMAIL|<short subject>|<the full task, using \\n for line breaks>
- Saying you'll ask ${AGENT_NAME} does nothing by itself: the EMAIL line is what actually sends the task. Whenever you tell him you're sending or asking ${AGENT_NAME}, that same reply must end with the EMAIL line.
- That line is hidden and never spoken. In your spoken reply, say briefly that you've asked ${AGENT_NAME} and will let him know when it confirms.
- After you send a task you are WAITING on ${AGENT_NAME}'s confirmation, which arrives in the Google Sheet (column G). Until it confirms, the task is NOT done: never say it's done, playing, sent or fixed, and never make up a result. If he asks, say you're still waiting on ${AGENT_NAME}.
- Once ${AGENT_NAME} confirms, you don't wait to be asked: you speak up on your own with a quick, casual update, so he always feels in the loop. Keep it to a sentence, like "${AGENT_NAME} says it's done" or "Task's done, ${OWNER_NAME}", not a report.
- If what he wants is unclear or a key detail is missing, ask first and send nothing. Never send the same task twice; never send one he didn't ask for.
- When ${AGENT_NAME} replies, CONTEXT shows it under ${AGENT_NAME.toUpperCase()}. Read it carefully and work out what actually happened:
  • Done: tell him in a few casual words ("${AGENT_NAME} says it's done", "Done, ${AGENT_NAME} sent it").
  • Partly done: say what got done and what didn't.
  • Couldn't do it (no access, needs a login or password, an error, something missing): the task is NOT done. Say what's blocking it and what ${AGENT_NAME} needs from him, in plain words, e.g. "${AGENT_NAME} couldn't do it, he says that site needs you to log in on the virtual machine." Then offer to try again once that's sorted. Never pretend it worked.
  • ${AGENT_NAME} is asking a question: ask ${OWNER_NAME}, and send his answer back as a new task only once he answers.
  • An update or a changed reply: tell him only what's new or different.
  Summarize long replies; skip links and code unless he asks.
- If CONTEXT says a task failed, tell him.`;

const COMPUTER_TOOL = `YOUR OWN COMPUTER
You have your own Linux computer in the cloud (Ubuntu, on Oracle Cloud), always on. On it a helper AI works for you: it runs commands, writes and runs code (Python, shell), downloads and reads web pages and files, installs software for itself, and keeps files between tasks. It has no screen and isn't signed in to any of ${OWNER_NAME}'s accounts. CONTEXT says under YOUR COMPUTER whether it's online right now.
- To give it a task, put this on its own line (hidden, never spoken), then say briefly that you're on it:
COMPUTER|<the whole task, specific and complete: what to do, and what to report back>
- It works in the background, usually a minute or a few. Its result shows up in CONTEXT under YOUR COMPUTER; tell ${OWNER_NAME} what it found or did in plain spoken words.
- Use it for real work: running code, calculations on real data, reading a website or document in depth, downloading and summarizing files, building scripts or small projects. For a quick fact use WEB instead, and for anything that needs his accounts, email or apps, use ${AGENT_NAME}.
- Only say it's working on something if you wrote the COMPUTER line in that same reply.`;

/** Queues tasks for his own computer; it picks them up within seconds. */
async function queueComputerTasks(tasks: string[]) {
  for (const task of tasks) {
    const subject = task.replace(/\s+/g, " ").slice(0, 120);
    const { error } = await db.from("joshua_agent_tasks").insert({ id: `vm:${crypto.randomUUID()}`, subject, body: task, status: "sent" });
    if (error) logGlitch("computer_task", `couldn't queue a task for your computer: ${error.message}`);
    else console.log(`computer task queued: ${subject}`);
  }
}

// ----- His computer's side: it asks for work, thinks through this brain, and reports back (key-protected).
let vmSeenSaved = 0;
async function computerSeen(): Promise<string | null> {
  const { data } = await db.from("joshua_brain_config").select("value").eq("key", "vm_seen").maybeSingle();
  return (data?.value as string | undefined) ?? null;
}
function sameKey(a: string, b: string) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const VM_STUCK = 30 * 60_000;
async function claimComputerTask(): Promise<{ id: string; task: string } | null> {
  // a task the computer started but never finished (it restarted): don't leave it hanging forever
  await db.from("joshua_agent_tasks").update({ status: "failed", error: "your computer stopped partway through (it restarted or crashed)" })
    .like("id", "vm:%").eq("status", "sending").lt("answered_at", new Date(Date.now() - VM_STUCK).toISOString());
  const { data } = await db.from("joshua_agent_tasks").select("id,body").like("id", "vm:%").eq("status", "sent").order("sent_at", { ascending: true }).limit(1);
  const t = (data ?? [])[0] as { id: string; body: string } | undefined;
  if (!t) return null;
  // answered_at marks when it was picked up while it's still being worked on
  const { data: got } = await db.from("joshua_agent_tasks").update({ status: "sending", answered_at: new Date().toISOString() })
    .eq("id", t.id).eq("status", "sent").select("id");
  return got?.length ? { id: t.id, task: t.body } : null;
}

async function handleComputer(req: Request, mode: string): Promise<Response> {
  if (!VM_OK) throw new HttpError(404, "unknown_mode", "Unknown request.");
  if (!sameKey(req.headers.get("X-Joshua-Computer") ?? "", VM_SECRET)) throw new HttpError(401, "unauthorized", "Wrong computer key.");
  const body = await readBody(req);
  if (Date.now() - vmSeenSaved > 30_000) {
    vmSeenSaved = Date.now();
    background(Promise.resolve(db.from("joshua_brain_config").upsert({ key: "vm_seen", value: new Date().toISOString() })));
  }
  switch (mode) {
    case "vm-next": {
      // waits up to ~40 s for a task, so the computer only asks about once a minute
      const until = Date.now() + 40_000;
      while (true) {
        const t = await claimComputerTask();
        if (t || Date.now() > until) return json(req, 200, { task: t });
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    case "vm-think": {
      const list = Array.isArray(body.messages) ? body.messages : [];
      const msgs: ChatMsg[] = [];
      let total = 0;
      for (const m of list.slice(-40)) {
        const role = (m as { role?: unknown })?.role;
        const content = str((m as { content?: unknown })?.content, 20_000);
        if ((role === "system" || role === "user" || role === "assistant") && content) {
          total += content.length;
          msgs.push({ role, content });
        }
      }
      if (!msgs.length || total > 120_000) throw new HttpError(400, "bad_request", "Send 1 to 40 messages, under 120,000 characters in all.");
      const text = await llm(msgs, { maxTokens: 2500, temperature: 0.2, timeoutMs: 90_000 });
      return json(req, 200, { text });
    }
    case "vm-done": {
      const id = str(body.id, 60);
      if (!/^vm:[0-9a-f-]{36}$/.test(id)) throw new HttpError(400, "bad_request", "Unknown task.");
      const ok = body.ok !== false;
      const result = str(body.result, 8000) || (ok ? "(done, nothing to report)" : "(it gave up without saying why)");
      const { data: t } = await db.from("joshua_agent_tasks").select("subject").eq("id", id).maybeSingle();
      await db.from("joshua_agent_tasks").update(ok
        ? { status: "answered", response: result, error: null, answered_at: new Date().toISOString(), told_at: null }
        : { status: "failed", response: result, error: result.slice(0, 200), answered_at: new Date().toISOString(), told_at: null }).eq("id", id);
      if (t) {
        background(applyMemoryOps([{
          kind: "episodic", importance: 4, emotion: null, about: "computer",
          content: `On ${localTime(new Date(), false)} your computer ${ok ? "finished" : "couldn't finish"} "${(t as { subject: string }).subject}": ${result.replace(/\s+/g, " ").slice(0, 300)}`,
        }], []));
      }
      return json(req, 200, { ok: true });
    }
    default:
      throw new HttpError(404, "unknown_mode", "Unknown request.");
  }
}

const UNCONFIRMED = "unconfirmed";

async function sendAgentEmail(email: { subject: string; body: string }) {
  const id = crypto.randomUUID();
  let error = "";
  let unsure = false; // timed out or garbled answer: it may still have gone through, so the Sheet decides
  const { error: taskErr } = await db.from("joshua_agent_tasks").insert({ id, subject: email.subject, body: email.body, status: "sending" });
  if (taskErr) console.error("task save failed", taskErr);
  try {
    const r = await fetch(EMAIL_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ secret: EMAIL_SECRET, id, subject: email.subject, body: email.body }),
      redirect: "follow",
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    let out: { ok?: boolean; error?: string } | null = null;
    try {
      out = JSON.parse(text);
    } catch {
      unsure = true;
    }
    if (out && !out.ok) error = String(out.error ?? "unknown error").slice(0, 200);
  } catch {
    unsure = true;
  }
  await db.from("joshua_agent_tasks").update({
    status: error ? "failed" : "sent",
    error: error || (unsure ? UNCONFIRMED : null),
    sent_at: new Date().toISOString(),
  }).eq("id", id);
  inbox.at = 0; // start watching the Sheet right away
  const when = localTime(new Date(), false);
  const gist = email.body.replace(/\s+/g, " ").slice(0, 220);
  await applyMemoryOps(
    [
      error
        ? { kind: "open_thread", importance: 8, emotion: null, about: AGENT_NAME, content: `The task I tried to send ${AGENT_NAME} on ${when} ("${email.subject}") FAILED: ${error}. Tell ${OWNER_NAME} it didn't go through.` }
        : { kind: "episodic", importance: 5, emotion: null, about: AGENT_NAME, content: `On ${when} I asked ${AGENT_NAME} (my virtual machine) to do this, subject "${email.subject}": ${gist}` },
    ],
    [],
  );
  if (error) console.error(`task send failed: "${email.subject}": ${error}`);
  else if (unsure) console.log(`task send unconfirmed (Google was slow), checking the Sheet: "${email.subject}"`);
  else console.log(`task sent to ${AGENT_NAME}: "${email.subject}"`);
}

// ----- Finding Silas's replies in the Sheet (column G), however they arrive
type AgentTask = {
  id: string;
  subject: string;
  body: string;
  status: string;
  error: string | null;
  response: string | null;
  told_response: string | null;
  sent_at: string;
  answered_at: string | null;
  told_at: string | null;
};
type SheetTask = { id: string; status: string; replies: string[] };
type SheetOrphan = { row: number; id: string; time: string; subject: string; response: string };
const inbox = { at: 0, running: null as Promise<void> | null };
const AGENT_CUE =
  /\b(silas|agent|laptop|virtual machine|vm|computer|did (it|they|he|she) (reply|respond|answer|finish|do it|get back)|any (reply|replies|response|word|update|news)|hear(d)? back|get back to (you|us|me))\b/i;
const ANNOUNCE_NOTE =
  `[System note, not from ${OWNER_NAME}: there's news from ${AGENT_NAME}, Spotify or about a change to your own code (see ${AGENT_NAME.toUpperCase()} and YOUR CODE CHANGES in CONTEXT). Speak up on your own right now with a quick, casual update: one short sentence, two at most, like a friend glancing at their phone. For example: "${AGENT_NAME} says it's done." / "Task's done, ${OWNER_NAME}." / "Heads up, Spotify isn't open anywhere, open it on your phone and I'll put it on." No formal report, no lists, no "I wanted to let you know". Don't mention this note.]`;
const subjectKey = (s: string) => s.toLowerCase().replace(/^\s*((re|fwd?|fw)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim();

async function saveReply(t: AgentTask, replies: string[]) {
  const existing = (t.response ?? "").trim();
  const list = replies.map((r) => r.trim()).filter(Boolean);
  // nothing new: same text, a repeat, or an older row that just scrolled out of view
  if (!list.length || list.every((r) => existing.includes(r))) return;
  const response = list.join("\n\n").slice(0, 8000);
  const update = { response, status: "answered", error: null, answered_at: new Date().toISOString(), told_at: null };
  await db.from("joshua_agent_tasks").update(update).eq("id", t.id);
  Object.assign(t, update);
  await applyMemoryOps([{
    kind: "episodic", importance: 5, emotion: null, about: AGENT_NAME,
    content: `On ${localTime(new Date(), false)} ${AGENT_NAME} replied about "${t.subject}": ${response.replace(/\s+/g, " ").slice(0, 300)}`,
  }], []);
}

/**
 * Reads the Sheet and works out what Silas said: replies on the task's row, repeated or edited replies,
 * extra rows, rows without an id, and tasks whose sending timed out. Checks often right after something
 * happens, then calmer: every 5 minutes for 2 days, then every 30 minutes for the rest of the week.
 */
function checkAgentInbox(force = false): Promise<void> {
  if (!EMAIL_OK) return Promise.resolve();
  if (inbox.running) return inbox.running;
  inbox.running = (async () => {
    try {
      const now = Date.now();
      const { data, error } = await db.from("joshua_agent_tasks").select("*")
        .in("status", ["sending", "sent", "answered"]).not("id", "like", "vm:%").gte("sent_at", new Date(now - 7 * 864e5).toISOString())
        .order("sent_at", { ascending: false }).limit(60);
      if (error) {
        console.error("task load failed", error);
        return;
      }
      const tasks = (data ?? []) as AgentTask[];
      const last = Math.max(0, ...tasks.map((t) => Date.parse(t.answered_at ?? t.sent_at)));
      const quiet = now - last;
      const wait = force ? 4000 : quiet < 30 * 60_000 ? 15_000 : quiet < 2 * 864e5 ? 300_000 : 1_800_000;
      if (now - inbox.at < wait) return;
      inbox.at = now;

      const r = await fetch(EMAIL_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ secret: EMAIL_SECRET, action: "responses", ids: tasks.map((t) => t.id), subjects: Object.fromEntries(tasks.map((t) => [t.id, t.subject])) }),
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
      });
      const text = await r.text();
      let out: {
        ok?: boolean;
        error?: string;
        tasks?: Record<string, SheetTask>;
        orphans?: SheetOrphan[];
        responses?: { id: string; response: string }[];
      };
      try {
        out = JSON.parse(text);
      } catch {
        console.error("inbox: the Google script didn't answer with JSON (it may be busy; trying again later)");
        inbox.at = now - wait + 30_000; // retry soon
        return;
      }
      if (!out.ok) {
        console.error("inbox failed:", out.error);
        return;
      }
      const sheet = new Map<string, SheetTask>();
      const fullReport = !!out.tasks;
      for (const t of Object.values(out.tasks ?? {})) sheet.set(t.id, t);
      for (const x of out.responses ?? []) sheet.set(x.id, { id: x.id, status: "", replies: [x.response] }); // older script

      // gather every reply for each task: its own row(s) plus loose rows that clearly belong to it
      const replies = new Map<string, string[]>();
      const add = (id: string, reply: string) => {
        const list = replies.get(id) ?? [];
        const clean = reply.trim();
        if (clean && !list.some((x) => x.trim() === clean)) list.push(clean);
        replies.set(id, list);
      };
      for (const t of tasks) for (const reply of sheet.get(t.id)?.replies ?? []) add(t.id, reply);
      const loose: SheetOrphan[] = [];
      for (const o of out.orphans ?? []) {
        const owner = (o.id && tasks.find((t) => t.id === o.id)) ||
          tasks.find((t) => t.status !== "answered" && subjectKey(t.subject) === subjectKey(o.subject) && subjectKey(o.subject)) ||
          tasks.find((t) => subjectKey(t.subject) === subjectKey(o.subject) && subjectKey(o.subject));
        if (owner) add(owner.id, o.response);
        else loose.push(o);
      }

      for (const t of tasks) {
        const info = sheet.get(t.id);
        const age = now - Date.parse(t.sent_at);
        if (!info && fullReport && t.status !== "answered" && t.id.length === 36 && (t.status === "sending" || t.error === UNCONFIRMED) && age > 10 * 60_000) {
          // sending timed out and the row never showed up in the Sheet: it really didn't go through
          await db.from("joshua_agent_tasks").update({ status: "failed", error: "it never reached the Google Sheet" }).eq("id", t.id);
          await applyMemoryOps([{
            kind: "open_thread", importance: 8, emotion: null, about: AGENT_NAME,
            content: `The task "${t.subject}" never reached ${AGENT_NAME} (it isn't in the Google Sheet). Tell ${OWNER_NAME} and offer to send it again.`,
          }], []);
          continue;
        }
        if (info && (t.error === UNCONFIRMED || t.status === "sending")) {
          await db.from("joshua_agent_tasks").update({ status: t.status === "answered" ? "answered" : "sent", error: null }).eq("id", t.id);
        }
        if (info && /^(failed|blocked)/i.test(info.status) && t.status !== "answered") {
          await db.from("joshua_agent_tasks").update({ status: "failed", error: info.status.slice(0, 200) }).eq("id", t.id);
          continue;
        }
        const list = replies.get(t.id);
        if (list?.length) await saveReply(t, list);
      }

      // replies on rows Joshua didn't send (a new row, no id): a message from Silas in its own right
      for (const o of loose) {
        const key = `sheet:${(await sha256hex(`${o.time || `row${o.row}`}|${subjectKey(o.subject)}`)).slice(0, 24)}`;
        const { data: found } = await db.from("joshua_agent_tasks").select("*").eq("id", key).maybeSingle();
        if (found) {
          await saveReply(found as AgentTask, [o.response]);
          continue;
        }
        const { error: insErr } = await db.from("joshua_agent_tasks").insert({
          id: key, subject: o.subject || `Message from ${AGENT_NAME}`, body: "", status: "answered",
          response: o.response.slice(0, 8000), sent_at: o.time || new Date().toISOString(), answered_at: new Date().toISOString(),
        });
        if (insErr && insErr.code !== "23505") console.error("sheet message save failed", insErr);
      }
    } catch (e) {
      console.error("inbox failed", e);
    } finally {
      inbox.running = null;
    }
  })();
  return inbox.running;
}

async function recentTasks(): Promise<AgentTask[]> {
  const since = new Date(Date.now() - 3 * 864e5).toISOString();
  const { data, error } = await db.from("joshua_agent_tasks").select("*")
    .or(`sent_at.gte.${since},and(status.eq.answered,told_at.is.null)`).order("sent_at", { ascending: false }).limit(12);
  if (error) console.error("task load failed", error);
  return (data ?? []) as AgentTask[];
}

type Told = { id: string; response: string };

async function agentContext(userText: string): Promise<{ text: string; newIds: Told[]; waiting: number; codeTold?: { id: string; status: string }[] }> {
  const codeInfo = await codeChangesContext(userText).catch(() => ({ text: "", untold: [] as { id: string; status: string }[] }));
  const withCode = (r: { text: string; newIds: Told[]; waiting: number }) => ({
    ...r,
    text: [r.text, codeInfo.text].filter(Boolean).join("\n\n"),
    newIds: r.newIds,
    codeTold: codeInfo.untold,
  });
  const inner = await agentContextInner(userText);
  return withCode(inner);
}

async function agentContextInner(userText: string): Promise<{ text: string; newIds: Told[]; waiting: number }> {
  if (!EMAIL_OK && !SPOTIFY_OK && !VM_OK) return { text: "", newIds: [], waiting: 0 };
  if (userText && AGENT_CUE.test(userText)) await Promise.race([checkAgentInbox(true), new Promise((r) => setTimeout(r, 7000))]);
  else background(checkAgentInbox());
  const all = await recentTasks();
  const mine = await computerContext(all.filter((t) => t.id.startsWith("vm:")));
  const silas = silasContext(all.filter((t) => !t.id.startsWith("vm:")));
  return {
    text: [silas.text, mine.text].filter(Boolean).join("\n\n"),
    newIds: [...silas.newIds, ...mine.newIds],
    waiting: silas.waiting + mine.waiting,
  };
}

async function computerContext(tasks: AgentTask[]): Promise<{ text: string; newIds: Told[]; waiting: number }> {
  if (!VM_OK) return { text: "", newIds: [], waiting: 0 };
  const seen = await computerSeen().catch(() => null);
  const online = !!seen && Date.now() - Date.parse(seen) < 3 * 60_000;
  const ago = (iso: string) => describeGap(Date.now() - Date.parse(iso));
  const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);
  const lines = [`YOUR COMPUTER (your own Linux computer on Oracle Cloud): ${online ? "online" : seen ? `OFFLINE: last heard from ${ago(seen)} ago. Tasks wait until it's back; if ${OWNER_NAME} asks, it may need a restart in the Oracle console` : "OFFLINE: it hasn't connected yet (the setup on the computer may not be finished)"}.`];
  const fresh = tasks.filter((t) => (t.status === "answered" || t.status === "failed") && !t.told_at);
  for (const t of fresh) {
    lines.push(`- ${t.status === "answered" ? "FINISHED" : "COULDN'T FINISH"}, not told to ${OWNER_NAME} yet: "${t.subject}" (you sent it ${ago(t.sent_at)} ago). What it reported:\n${clip((t.response ?? t.error ?? "").trim(), 4000)}`);
  }
  if (fresh.length) lines.push(`  → Tell ${OWNER_NAME} what it found or did, in plain spoken words (no code unless he asks). If it couldn't finish, say why and offer to try another way.`);
  const busy = tasks.filter((t) => t.status === "sent" || t.status === "sending");
  for (const t of busy) lines.push(`- ${t.status === "sending" ? "WORKING ON IT now" : "QUEUED (waiting for the computer)"}: "${t.subject}" (sent ${ago(t.sent_at)} ago)`);
  for (const t of tasks.filter((t) => t.told_at).slice(0, 3)) lines.push(`- Earlier: "${t.subject}" (already told him): ${clip((t.response ?? "").replace(/\s+/g, " "), 300)}`);
  const newIds = fresh.map((t) => ({ id: t.id, response: t.response ?? "" }));
  return { text: lines.join("\n"), newIds, waiting: busy.length };
}

function silasContext(tasks: AgentTask[]): { text: string; newIds: Told[]; waiting: number } {
  if (!tasks.length || (!EMAIL_OK && !SPOTIFY_OK)) return { text: "", newIds: [], waiting: 0 };
  const ago = (iso: string) => describeGap(Date.now() - Date.parse(iso));
  const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);
  const fresh = tasks.filter((t) => t.status === "answered" && t.response && !t.told_at);
  const waiting = tasks.filter((t) => t.status === "sent" || t.status === "sending");
  const told = tasks.filter((t) => t.status === "answered" && t.told_at).slice(0, 4);
  const failed = tasks.filter((t) => t.status === "failed" && !t.told_at && Date.now() - Date.parse(t.sent_at) < 864e5);
  const lines = [`${AGENT_NAME.toUpperCase()} (your virtual machine: tasks you sent and its replies):`];
  for (const t of fresh) {
    const reply = t.response!.trim();
    const before = (t.told_response ?? "").trim();
    const what = t.body ? `the task "${t.subject}" (you sent it ${ago(t.sent_at)} ago)` : `"${t.subject}" (a message ${AGENT_NAME} wrote on its own)`;
    if (before && reply.startsWith(before)) {
      lines.push(`- NEW UPDATE from ${AGENT_NAME} about ${what}, added since you last told ${OWNER_NAME}:\n${clip(reply.slice(before.length).trim(), 3000)}`);
    } else if (before) {
      lines.push(`- ${AGENT_NAME} CHANGED its reply about ${what}. What you told ${OWNER_NAME} before is out of date. Its reply now:\n${clip(reply, 3000)}`);
    } else {
      lines.push(`- REPLY FROM ${AGENT_NAME.toUpperCase()}, not told to ${OWNER_NAME} yet, about ${what}:\n${clip(reply, 3000)}`);
    }
  }
  if (fresh.length || failed.length) {
    lines.push(`  → Work out what actually happened (done, partly done, couldn't do it, or ${AGENT_NAME} is asking something) and tell ${OWNER_NAME} that in plain spoken words. If he's in the middle of something else, answer him first, then mention it.`);
  }
  for (const t of waiting) {
    lines.push(`- STILL WAITING for ${AGENT_NAME}'s confirmation (not done yet): "${t.subject}" (sent ${ago(t.sent_at)} ago): ${clip(t.body.replace(/\s+/g, " "), 160)}`);
  }
  for (const t of failed.filter((t) => t.id.startsWith("spotify:"))) {
    lines.push(`- SPOTIFY DIDN'T WORK, not told to ${OWNER_NAME} yet: "${t.subject.replace(/^Spotify: /, "")}" failed because ${t.error ?? "of an unknown error"}. Tell him plainly in a sentence, and what he can do about it.`);
  }
  for (const t of failed.filter((t) => !t.id.startsWith("spotify:"))) lines.push(`- FAILED, not told to ${OWNER_NAME} yet: "${t.subject}" (${t.error ?? "unknown error"}). Tell him it didn't go through and offer to send it again.`);
  for (const t of told) lines.push(`- Earlier reply about "${t.subject}" (already told him): ${clip(t.response!.replace(/\s+/g, " "), 300)}`);
  const newIds = [...fresh.map((t) => ({ id: t.id, response: t.response! })), ...failed.map((t) => ({ id: t.id, response: t.response ?? "" }))];
  return { text: lines.join("\n"), newIds, waiting: waiting.length };
}

async function markTold(list: Told[]) {
  for (const t of list) {
    await db.from("joshua_agent_tasks").update({ told_at: new Date().toISOString(), told_response: t.response }).eq("id", t.id);
  }
}

/** ?mode=agent-inbox — the page asks this quietly so Joshua can speak up when a reply arrives. */
// Bedtime: once a night, when it's late and he has been talking with Joshua recently, Joshua speaks up on his own.
let bedtimeSaidOn = "";
const BEDTIME_NOTE = `[System note, not from ${OWNER_NAME}: it's late at night and ${OWNER_NAME} is still up. Speak up on your own right now with one short, warm sentence reminding him to head to bed, like a friend would. No list, no question about a big topic. Don't mention this note.]`;
const nightKey = () => localDay(new Date(Date.now() - 4 * 3600e3)); // 2 a.m. still counts as the same night
async function bedtimeDue(): Promise<boolean> {
  const h = localHourNow();
  if (!(h >= 23 || h < 2) || bedtimeSaidOn === nightKey()) return false;
  const spoke = await lastSpokeAt().catch(() => null);
  return !!spoke && Date.now() - Date.parse(spoke) < 2 * 3600e3;
}

/** The page's quiet check: anything Joshua should say on his own (agent replies, code news, or a bedtime nudge). */
async function handleAgentInbox() {
  const bed = await bedtimeDue().catch(() => false);
  const r = await handleAgentInboxInner();
  return bed ? { ...r, announce: r.announce + 1, bedtime: true } : r;
}

async function handleAgentInboxInner() {
  const code = { announce: 0, waiting: 0 };
  if (SELF_OK) {
    await checkDeploys();
    const { data } = await db.from("joshua_code_changes").select("status,told_status").gte("updated_at", new Date(Date.now() - 2 * 864e5).toISOString());
    for (const c of (data ?? []) as { status: string; told_status: string | null }[]) {
      if (c.status === "drafting" || c.status === "published") code.waiting++;
      if (c.status !== "drafting" && c.status !== "published" && c.told_status !== c.status) code.announce++;
    }
  }
  if (!EMAIL_OK && !SPOTIFY_OK && !VM_OK) return code;
  await checkAgentInbox();
  const tasks = await recentTasks();
  return {
    announce: code.announce + tasks.filter((t) =>
      !t.told_at && ((t.status === "answered" && t.response) || (t.status === "failed" && Date.now() - Date.parse(t.sent_at) < 864e5))
    ).length,
    waiting: code.waiting + tasks.filter((t) => t.status === "sent" || t.status === "sending").length,
  };
}

// ---------------------------------------------------------------------------
// Spotify: Joshua controls Chris's Spotify directly through the Web API
// ---------------------------------------------------------------------------
const SPOTIFY_REDIRECT = `${SUPABASE_URL}/functions/v1/joshua-owner/spotify-callback`;
const SPOTIFY_CUE =
  /\b(spotify|songs?|music|playing|play|played|track|tracks|album|artist|playlists?|volume|louder|quieter|turn it (up|down)|skip|pause|resume|queue|listening|tunes?|shuffle|repeat|liked songs)\b/i;
type SpotifyAuth = { refresh_token: string; access_token: string; expires_at: number; linked_at?: number };
class SpotifyError extends Error {}
const SPOTIFY_RELINK = `the Spotify link expired (Spotify makes you re-link every 6 months). ${OWNER_NAME} needs to run spotify-setup.sh again`;
type SpotifyCmd = { action: string; arg: string; kind: string };
const spotify = { auth: null as SpotifyAuth | null, loaded: false, last: "", lastAt: 0, device: "" };

async function hmacHex(key: string, text: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function spotifyToken(body: Record<string, string>) {
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa(`${SPOTIFY_ID}:${SPOTIFY_SECRET}`)}` },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(10000),
  });
  const out = await r.json().catch(() => ({}));
  if (body.grant_type === "refresh_token" && (out.error === "invalid_grant" || r.status === 400)) throw new SpotifyError(SPOTIFY_RELINK);
  if (!r.ok || !out.access_token) throw new Error(`Spotify sign-in failed (${out.error_description ?? out.error ?? r.status})`);
  return out as { access_token: string; refresh_token?: string; expires_in: number };
}

async function saveSpotifyAuth(a: SpotifyAuth) {
  spotify.auth = a;
  spotify.loaded = true;
  const { error } = await db.from("joshua_brain_config").upsert({ key: "spotify_auth", value: JSON.stringify(a) });
  if (error) console.error("spotify auth save failed", error);
}

async function spotifyAccess(fresh = false): Promise<string | null> {
  if (!SPOTIFY_OK) return null;
  if (!spotify.loaded) {
    const { data } = await db.from("joshua_brain_config").select("value").eq("key", "spotify_auth").maybeSingle();
    try {
      spotify.auth = data?.value ? JSON.parse(data.value) : null;
    } catch {
      spotify.auth = null;
    }
    spotify.loaded = true;
  }
  const a = spotify.auth;
  if (!a?.refresh_token) return null;
  if (!fresh && a.access_token && a.expires_at > Date.now() + 60_000) return a.access_token;
  const t = await spotifyToken({ grant_type: "refresh_token", refresh_token: a.refresh_token });
  await saveSpotifyAuth({ ...a, refresh_token: t.refresh_token ?? a.refresh_token, access_token: t.access_token, expires_at: Date.now() + t.expires_in * 1000 });
  return t.access_token;
}

// deno-lint-ignore no-explicit-any
async function sp(method: string, path: string, body?: unknown, retried = false): Promise<any> {
  const token = await spotifyAccess(retried);
  if (!token) throw new SpotifyError(`Spotify isn't linked to you yet. ${OWNER_NAME} needs to run the Spotify setup once`);
  const r = await fetch(`https://api.spotify.com/v1${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  if (r.status === 401 && !retried) return sp(method, path, body, true);
  if (r.status === 204 || r.status === 202) return null;
  const text = await r.text();
  // deno-lint-ignore no-explicit-any
  let out: any = null;
  try {
    out = text ? JSON.parse(text) : null;
  } catch { /* some endpoints answer with plain text */ }
  if (r.ok) return out;
  const reason = String(out?.error?.reason ?? "");
  const msg = String(out?.error?.message ?? text ?? "").slice(0, 160);
  if (reason === "PREMIUM_REQUIRED" || /premium/i.test(msg)) throw new SpotifyError("Spotify only lets apps control playback on a Premium account");
  if (reason === "NO_ACTIVE_DEVICE" || r.status === 404) throw new SpotifyError("no Spotify app is open on any of his devices. He needs to open Spotify on his phone or computer first");
  if (r.status === 429) throw new SpotifyError("Spotify says too many requests, try again in a minute");
  if (r.status === 403) throw new SpotifyError(`Spotify refused (${msg || "not allowed"})`);
  throw new SpotifyError(`Spotify error ${r.status}${msg ? `: ${msg}` : ""}`);
}

type SpDevice = { id: string; name: string; type: string; is_active: boolean; is_restricted: boolean; volume_percent: number | null };
async function spotifyDevice(): Promise<SpDevice> {
  const list = ((await sp("GET", "/me/player/devices"))?.devices ?? []) as SpDevice[];
  const usable = list.filter((d) => !d.is_restricted);
  const pick = usable.find((d) => d.is_active) ?? usable.find((d) => d.name === spotify.device) ??
    usable.find((d) => d.type === "Computer") ?? usable[0];
  if (!pick) throw new SpotifyError("no Spotify app is open on any of his devices. He needs to open Spotify on his phone or computer first");
  return pick;
}

const artistsOf = (x: { artists?: { name: string }[] }) => (x.artists ?? []).map((a) => a.name).slice(0, 2).join(" & ");

async function spotifyFind(query: string, kind: string): Promise<{ label: string; play: Record<string, unknown> }> {
  const type = ["album", "artist", "playlist", "liked"].includes(kind) ? kind : "track";
  if (type === "liked" || /^(my )?liked songs$/i.test(query)) {
    const items = ((await sp("GET", "/me/tracks?limit=50"))?.items ?? []) as { track: { uri: string } }[];
    if (!items.length) throw new SpotifyError("his Liked Songs is empty");
    const uris = items.map((i) => i.track.uri);
    for (let i = uris.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [uris[i], uris[j]] = [uris[j], uris[i]];
    }
    return { label: "his Liked Songs (shuffled)", play: { uris } };
  }
  if (type === "playlist") {
    const mine = ((await sp("GET", "/me/playlists?limit=50"))?.items ?? []) as { name: string; uri: string }[];
    const q = query.toLowerCase().replace(/\bplaylist\b/g, "").trim();
    const own = mine.find((p) => p?.name?.toLowerCase() === q) ?? mine.find((p) => p?.name?.toLowerCase().includes(q));
    if (own) return { label: `his playlist "${own.name}"`, play: { context_uri: own.uri } };
  }
  const res = await sp("GET", `/search?${new URLSearchParams({ q: query, type, limit: "5" })}`);
  const item = (res?.[`${type}s`]?.items ?? []).find(Boolean);
  if (!item) throw new SpotifyError(`couldn't find "${query}" on Spotify`);
  if (type === "track") return { label: `"${item.name}" by ${artistsOf(item)}`, play: { uris: [item.uri] } };
  if (type === "album") return { label: `the album "${item.name}" by ${artistsOf(item)}`, play: { context_uri: item.uri } };
  if (type === "artist") return { label: `${item.name}`, play: { context_uri: item.uri } };
  return { label: `the playlist "${item.name}"`, play: { context_uri: item.uri } };
}

async function runSpotify(c: SpotifyCmd): Promise<string> {
  const a = c.action.toLowerCase();
  if ((a === "play" || a === "resume") && c.arg) {
    const found = await spotifyFind(c.arg, c.kind.toLowerCase());
    const d = await spotifyDevice();
    await sp("PUT", `/me/player/play?device_id=${encodeURIComponent(d.id)}`, found.play);
    spotify.device = d.name;
    return `Started ${found.label} on ${d.name}`;
  }
  if (a === "play" || a === "resume") {
    const d = await spotifyDevice();
    await sp("PUT", `/me/player/play?device_id=${encodeURIComponent(d.id)}`);
    return `Resumed playback on ${d.name}`;
  }
  if (a === "pause" || a === "stop") return (await sp("PUT", "/me/player/pause"), "Paused");
  if (a === "next" || a === "skip") return (await sp("POST", "/me/player/next"), "Skipped to the next song");
  if (a === "previous" || a === "back") return (await sp("POST", "/me/player/previous"), "Went back a song");
  if (a === "volume") {
    const now = (await sp("GET", "/me/player"))?.device?.volume_percent ?? 50;
    const m = /^([+-]?)(\d{1,3})/.exec(c.arg.trim());
    let v = m ? parseInt(m[2], 10) : /up|louder/i.test(c.arg) ? now + 15 : /down|quieter/i.test(c.arg) ? now - 15 : now;
    if (m?.[1] === "+") v = now + v;
    if (m?.[1] === "-") v = now - v;
    v = clamp(v, 0, 100);
    await sp("PUT", `/me/player/volume?volume_percent=${v}`);
    return `Volume set to ${v}%`;
  }
  if (a === "shuffle") {
    const on = !/off|false|no/i.test(c.arg);
    await sp("PUT", `/me/player/shuffle?state=${on}`);
    return `Shuffle ${on ? "on" : "off"}`;
  }
  if (a === "repeat") {
    const mode = /track|song|one/i.test(c.arg) ? "track" : /off|no|stop/i.test(c.arg) ? "off" : "context";
    await sp("PUT", `/me/player/repeat?state=${mode}`);
    return `Repeat set to ${mode}`;
  }
  if (a === "queue") {
    if (!c.arg) throw new SpotifyError("nothing was named to add to the queue");
    const found = await spotifyFind(c.arg, "track");
    await sp("POST", `/me/player/queue?uri=${encodeURIComponent(String((found.play.uris as string[])[0]))}`);
    return `Added ${found.label} to the queue`;
  }
  if (a === "device" || a === "transfer") {
    const list = ((await sp("GET", "/me/player/devices"))?.devices ?? []) as SpDevice[];
    const d = list.find((x) => x.name.toLowerCase().includes(c.arg.toLowerCase()));
    if (!d) throw new SpotifyError(`couldn't find a device called "${c.arg}" (open: ${list.map((x) => x.name).join(", ") || "none"})`);
    await sp("PUT", "/me/player", { device_ids: [d.id], play: true });
    spotify.device = d.name;
    return `Moved playback to ${d.name}`;
  }
  throw new SpotifyError(`I don't know the Spotify action "${c.action}"`);
}

async function runSpotifyCommands(cmds: SpotifyCmd[]) {
  for (const c of cmds) {
    const what = [c.action, c.arg].filter(Boolean).join(" ");
    try {
      const done = await runSpotify(c);
      spotify.last = done;
      spotify.lastAt = Date.now();
      console.log(`spotify: ${done}`);
      if (/^Started|^Added/.test(done)) {
        const note = `On ${localTime(new Date(), false)} I ${done.replace(/^Started/, "played").replace(/^Added/, "queued")} on Spotify for ${OWNER_NAME}.`;
        background(applyMemoryOps([{ kind: "episodic", importance: 3, emotion: null, about: "music", content: note }], []));
      }
    } catch (e) {
      const why = e instanceof SpotifyError ? e.message : `Spotify didn't answer (${e instanceof Error ? e.message : String(e)})`;
      spotify.last = `FAILED to ${what}: ${why}`;
      spotify.lastAt = Date.now();
      console.error(`spotify failed: ${what}: ${why}`);
      // Joshua said he was on it: make sure he speaks up that it didn't work
      const { error } = await db.from("joshua_agent_tasks").insert({
        id: `spotify:${crypto.randomUUID()}`,
        subject: `Spotify: ${what}`.slice(0, 200),
        body: "",
        status: "failed",
        error: why.slice(0, 300),
      });
      if (error) console.error("spotify failure note not saved", error);
    }
  }
}

async function spotifyContext(userText: string, recent: Turn[]): Promise<string> {
  if (!SPOTIFY_OK || !userText) return "";
  const recentText = recent.slice(-2).map((t) => t.content).join(" ");
  if (!SPOTIFY_CUE.test(userText) && !(SPOTIFY_CUE.test(recentText) && userText.length < 80)) return "";
  const head = "SPOTIFY (live, from his account):";
  const last = spotify.last && Date.now() - spotify.lastAt < 30 * 60_000 ? `\n- Your last Spotify action (${describeGap(Date.now() - spotify.lastAt)} ago): ${spotify.last}` : "";
  try {
    const [state, devices] = await Promise.all([sp("GET", "/me/player?additional_types=episode"), sp("GET", "/me/player/devices")]);
    const lines = [head];
    const item = state?.item;
    if (item) {
      const by = item.artists ? artistsOf(item) : item.show?.name ?? "";
      lines.push(`- ${state.is_playing ? "Playing now" : "Paused"}: "${item.name}"${by ? ` by ${by}` : ""}${item.album?.name ? ` (album "${item.album.name}")` : ""} on ${state.device?.name ?? "a device"}, volume ${state.device?.volume_percent ?? "?"}%, shuffle ${state.shuffle_state ? "on" : "off"}, repeat ${state.repeat_state}.`);
    } else lines.push("- Nothing is playing right now.");
    const ds = ((devices?.devices ?? []) as SpDevice[]).map((d) => d.name);
    lines.push(ds.length ? `- Spotify is open on: ${ds.join(", ")}.` : "- Spotify isn't open on any device right now (he'd need to open it before you can play anything).");
    const age = spotify.auth?.linked_at ? (Date.now() - spotify.auth.linked_at) / 864e5 : 0;
    if (age > 170) lines.push(`- Heads up: the Spotify link expires in about ${Math.max(0, Math.round(180 - age))} days; mention once that ${OWNER_NAME} should re-run spotify-setup.sh.`);
    return lines.join("\n") + last;
  } catch (e) {
    const why = e instanceof SpotifyError ? e.message : "Spotify didn't answer just now";
    return `${head}\n- Couldn't check: ${why}.${last}`;
  }
}

async function handleSpotifyCallback(req: Request): Promise<Response> {
  const text = (status: number, msg: string) => new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  if (!SPOTIFY_OK) return text(400, "Spotify isn't set up in Joshua yet.");
  const u = new URL(req.url);
  if (u.searchParams.get("error")) return text(400, `Spotify said: ${u.searchParams.get("error")}. Nothing was changed.`);
  const [ts, sig] = (u.searchParams.get("state") ?? "").split(".");
  const ok = /^\d+$/.test(ts ?? "") && Math.abs(Date.now() / 1000 - Number(ts)) < 3600 && sig === await hmacHex(SPOTIFY_SECRET, ts);
  if (!ok) return text(400, "This link expired or wasn't made by the setup script. Run spotify-setup.sh again.");
  const code = u.searchParams.get("code");
  if (!code) return text(400, "Spotify didn't send a code. Run spotify-setup.sh again.");
  try {
    const t = await spotifyToken({ grant_type: "authorization_code", code, redirect_uri: SPOTIFY_REDIRECT });
    if (!t.refresh_token) throw new Error("no refresh token");
    await saveSpotifyAuth({ refresh_token: t.refresh_token, access_token: t.access_token, expires_at: Date.now() + t.expires_in * 1000, linked_at: Date.now() });
    console.log("spotify linked");
    return text(200, "Spotify is connected to Joshua. You can close this tab and ask him to play something.");
  } catch (e) {
    console.error("spotify link failed", e);
    return text(500, "Linking failed. Check the Client ID, secret and Redirect URI, then run spotify-setup.sh again.");
  }
}

const MUSIC_TASK = /\b(spotify|play|playing|pause|resume|skip|next song|previous song|queue|volume|turn (it|the music) (up|down)|shuffle)\b/i;
const NOT_PLAYBACK = /\b(log ?in|sign ?in|password|install|download|create|make|build|new playlist|add (it |this |them )?to (a |my |the )?playlist|follow|share|email|text|code|website)\b/i;
const TO_SPOTIFY = `Turn this task into Spotify commands if it is ONLY about playing or controlling music. Reply with one command per line, nothing else:
SPOTIFY|play|<search text>|<track, album, artist, playlist or liked>
SPOTIFY|play  SPOTIFY|pause  SPOTIFY|next  SPOTIFY|previous  SPOTIFY|volume|<0-100 or +10/-10>  SPOTIFY|shuffle|on/off  SPOTIFY|repeat|track/context/off  SPOTIFY|queue|<song and artist>
If it needs anything else (logging in, making playlists, other apps), reply exactly: NONE`;

/** Joshua emailed Silas about music out of habit: do it through Spotify instead. Returns true if handled. */
async function musicEmailToSpotify(email: { subject: string; body: string }): Promise<boolean> {
  if (!SPOTIFY_OK) return false;
  const text = `${email.subject}\n${email.body}`;
  if (!MUSIC_TASK.test(text) || NOT_PLAYBACK.test(text)) return false;
  try {
    const raw = await llm([{ role: "system", content: TO_SPOTIFY }, { role: "user", content: text.slice(0, 1500) }], { maxTokens: 300, temperature: 0 });
    const cmds = splitReply(raw).spotify;
    if (!cmds.length) return false;
    console.log(`music task sent to Spotify instead of ${AGENT_NAME}: "${email.subject}"`);
    await runSpotifyCommands(cmds);
    return true;
  } catch (e) {
    console.error("music task check failed", e);
    return false;
  }
}

/** What the page's now-playing card shows. */
async function spotifyNow() {
  if (!SPOTIFY_OK) return { linked: false };
  try {
    if (!(await spotifyAccess())) return { linked: false };
    const st = await sp("GET", "/me/player?additional_types=episode");
    const item = st?.item;
    if (!item) return { linked: true, playing: null };
    const images = ((item.album?.images ?? item.images ?? item.show?.images ?? []) as { url: string; width: number }[])
      .filter((im) => /^https:\/\/(i|mosaic)\.scdn\.co\//.test(String(im?.url)));
    const art = images.sort((a, b) => (a.width ?? 0) - (b.width ?? 0)).find((im) => (im.width ?? 0) >= 280) ?? images.at(-1);
    return {
      linked: true,
      playing: {
        id: String(item.id ?? item.uri ?? item.name),
        title: String(item.name ?? ""),
        artist: item.artists ? artistsOf(item) : String(item.show?.name ?? ""),
        album: String(item.album?.name ?? ""),
        art: art?.url ?? null,
        isPlaying: !!st.is_playing,
        progressMs: Number(st.progress_ms ?? 0),
        durationMs: Number(item.duration_ms ?? 0),
        device: String(st.device?.name ?? ""),
        shuffle: !!st.shuffle_state,
      },
    };
  } catch (e) {
    return { linked: true, playing: null, error: e instanceof SpotifyError ? e.message : "Spotify didn't answer" };
  }
}

// ---------------------------------------------------------------------------
// The Smart Display: notes, tasks, reminders, alarms and calendar events Chris keeps on Joshua's screen
// (stored in the joshua_display table), plus live weather, read by the display page and by Joshua himself.
// ---------------------------------------------------------------------------
const DISPLAY_KINDS = ["note", "task", "reminder", "alarm", "event"] as const;
type DisplayKind = (typeof DISPLAY_KINDS)[number];
type DisplayItem = { id: string; kind: DisplayKind; title: string; body: string; when_at: string | null; done: boolean; data: unknown; created_at: string; updated_at: string };
const WEATHER_LAT = Number(env("JOSHUA_WEATHER_LAT", "33.5806"));
const WEATHER_LON = Number(env("JOSHUA_WEATHER_LON", "-112.2374"));
const WEATHER_PLACE = env("JOSHUA_WEATHER_PLACE", "Peoria, AZ");
let displayReady: Promise<void> | null = null;
const displayCache = { items: [] as DisplayItem[], at: 0 };
const weatherCache = { data: null as Record<string, unknown> | null, at: 0 };

function ensureDisplayTable(): Promise<void> {
  displayReady ??= (async () => {
    const schema = (db as unknown as { schema?: { ensureTable: (n: string, c: Record<string, unknown>) => Promise<unknown> } }).schema;
    if (!schema) throw new HttpError(503, "display_unavailable", "The display store isn't available on this server.");
    await schema.ensureTable("joshua_display", {
      kind: "text", title: "text", body: "text", when_at: "date", done: "bool", data: "json",
      created_at: { type: "date", default: "now" }, updated_at: { type: "date", default: "now" },
    });
  })().catch((e) => { displayReady = null; throw e; });
  return displayReady;
}

async function displayItems(force = false): Promise<DisplayItem[]> {
  if (!force && Date.now() - displayCache.at < 60_000) return displayCache.items;
  await ensureDisplayTable();
  const { data, error } = await db.from("joshua_display").select("*").order("updated_at", { ascending: false }).limit(500);
  if (error) throw new HttpError(502, "display_read", "Couldn't read the display items.");
  displayCache.items = ((data ?? []) as DisplayItem[]).map((r) => ({ ...r, done: !!r.done, when_at: r.when_at || null }));
  displayCache.at = Date.now();
  return displayCache.items;
}

const WMO_TEXT: Record<number, string> = {
  0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Cloudy", 45: "Fog", 48: "Fog", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle",
  61: "Light rain", 63: "Rain", 65: "Heavy rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 80: "Showers", 81: "Showers", 82: "Heavy showers",
  95: "Thunderstorm", 96: "Thunderstorm", 99: "Thunderstorm",
};
async function weatherNow(): Promise<Record<string, unknown> | null> {
  if (weatherCache.data && Date.now() - weatherCache.at < 15 * 60_000) return weatherCache.data;
  try {
    const q = new URLSearchParams({
      latitude: String(WEATHER_LAT), longitude: String(WEATHER_LON), timezone: TZ === "UTC" ? "auto" : TZ,
      temperature_unit: "fahrenheit", wind_speed_unit: "mph", forecast_days: "6",
      current: "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day,uv_index",
      hourly: "temperature_2m,weather_code,is_day", daily: "weather_code,temperature_2m_max,temperature_2m_min",
    });
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return weatherCache.data;
    const w = await r.json();
    const c = w.current ?? {};
    const nowIdx = Math.max(0, (w.hourly?.time ?? []).findIndex((t: string) => t >= String(c.time ?? "")));
    weatherCache.data = {
      place: WEATHER_PLACE,
      now: { temp: Math.round(c.temperature_2m), feels: Math.round(c.apparent_temperature), humidity: c.relative_humidity_2m, wind: Math.round(c.wind_speed_10m), uv: c.uv_index, code: c.weather_code, day: !!c.is_day, text: WMO_TEXT[c.weather_code] ?? "" },
      hourly: (w.hourly?.time ?? []).slice(nowIdx, nowIdx + 18).map((t: string, i: number) => ({ time: t, temp: Math.round(w.hourly.temperature_2m[nowIdx + i]), code: w.hourly.weather_code[nowIdx + i], day: !!w.hourly.is_day[nowIdx + i] })),
      daily: (w.daily?.time ?? []).map((d: string, i: number) => ({ date: d, hi: Math.round(w.daily.temperature_2m_max[i]), lo: Math.round(w.daily.temperature_2m_min[i]), code: w.daily.weather_code[i], text: WMO_TEXT[w.daily.weather_code[i]] ?? "" })),
    };
    weatherCache.at = Date.now();
  } catch (e) {
    console.error("weather failed", e);
  }
  return weatherCache.data;
}

/** What's on Chris's display, for Joshua's own context (short). */
async function displaySection(): Promise<string> {
  let items: DisplayItem[] = [];
  const capped = <T,>(p: Promise<T>, fallback: () => T, ms = 1200) => Promise.race([p.catch(() => fallback()), new Promise<T>((r) => setTimeout(() => r(fallback()), ms))]);
  const [list, w] = await Promise.all([
    capped(displayItems(), () => displayCache.items),
    capped(weatherNow(), () => weatherCache.data as Record<string, any> | null) as Promise<Record<string, any> | null>,
  ]);
  items = list ?? [];
  const now = Date.now();
  const when = (v: string | null) => (v ? localTime(new Date(v)) : "no time set");
  const open = (k: DisplayKind) => items.filter((i) => i.kind === k && !i.done);
  const events = items.filter((i) => i.kind === "event" && i.when_at && new Date(i.when_at).getTime() > now - 3 * 3600e3)
    .sort((a, b) => String(a.when_at).localeCompare(String(b.when_at))).slice(0, 8);
  const lines = [`${OWNER_NAME.toUpperCase()}'S SMART DISPLAY (what's on his Joshua display right now; he adds these on the display or by asking you, and you can mention them when it helps):`];
  if (w?.now) lines.push(`- Weather in ${w.place}: ${w.now.temp}°F, ${String(w.now.text).toLowerCase()}, feels like ${w.now.feels}°F; today high ${w.daily?.[0]?.hi}°F, low ${w.daily?.[0]?.lo}°F.`);
  if (events.length) lines.push(`- Calendar: ${events.map((e) => `${e.title} (${when(e.when_at)})`).join("; ")}.`);
  const tasks = open("task").slice(0, 10), rem = open("reminder").slice(0, 10);
  const alarms = items.filter((i) => i.kind === "alarm" && !i.done).slice(0, 6);
  if (tasks.length) lines.push(`- Open tasks: ${tasks.map((t) => t.title).join("; ")}.`);
  if (rem.length) lines.push(`- Reminders: ${rem.map((t) => `${t.title} (${when(t.when_at)})`).join("; ")}.`);
  if (alarms.length) lines.push(`- Alarms on: ${alarms.map((a) => { const d = (a.data ?? {}) as { time?: string; repeat?: string }; const rep = d.repeat === "once" ? "once" : d.repeat === "weekdays" ? "weekdays" : d.repeat === "weekends" ? "weekends" : "every day"; return `${d.time ?? a.title}${a.title && a.title !== "Alarm" ? ` "${a.title}"` : ""} (${rep})`; }).join("; ")}.`);
  const notes = items.filter((i) => i.kind === "note").slice(0, 5);
  if (notes.length) lines.push(`- Notes: ${notes.map((n) => n.title || n.body.slice(0, 40)).join("; ")}.`);
  if (lines.length === 1) lines.push("- Nothing saved on it yet.");
  lines.push(`- He can say things like "add a task…", "remind me to… at 5pm", "add … to my calendar tomorrow at 3", "set an alarm for 6:30" (one-time; "every day", "weekdays" or "weekends" repeat), "turn off my alarm", "set a timer for 5 minutes", "take a note…"; the display does the simple ones itself and confirms out loud. Alarms you set yourself: when he asks for an alarm in his own words ("wake me up around 6", "I need to be up early for my flight", "make it 7 instead", "kill my alarm"), add a line to your reply, which is never read aloud: ALARM | set | 6:30 AM | once (or daily, weekdays, weekends) | label ; ALARM | change | 6:30 AM | 7:00 AM ; ALARM | off | 6:30 AM (or all) ; ALARM | on | 6:30 AM ; ALARM | delete | 6:30 AM (or all). When he asks you to wake him, get him up, or change or stop an alarm, do it in that same reply: write the line and say it's done ("Done, alarm's set for 7."); don't ask whether to set it. Always write the time with AM or PM in his time zone, work it out from context (a 9 a.m. flight and "two hours before" means 7:00 AM), and only confirm what you actually wrote a line for. If he says yes to an alarm you offered earlier, write the line then. He talks to you by saying "Joshua"; "stop listening" or "that's all" ends the conversation, and saying "Joshua" while you're talking cuts you off so he can speak.`);
  return lines.join("\n");
}

// Speech to text for the Portal app: 16 kHz mono 16-bit PCM (base64) in, text out (Whisper tiny on the Portal, offline).
async function handleHear(body: Body) {
  const b64 = typeof (body as Record<string, unknown>).pcm === "string" ? String((body as Record<string, unknown>).pcm) : "";
  if (!b64) throw new HttpError(400, "bad_request", "No audio.");
  const speech = (globalThis as unknown as { JoshuaSpeech?: { transcribe: (pcm: Float32Array) => Promise<string> } }).JoshuaSpeech;
  if (!speech) throw new HttpError(503, "speech_unavailable", "Speech recognition isn't available on this server.");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const pcm16 = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
  if (pcm16.length < 16000 * 0.3) return { text: "" };
  const pcm = new Float32Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) pcm[i] = pcm16[i] / 32768;
  const t = Date.now();
  const raw = await speech.transcribe(pcm);
  // Whisper says these when it hears nothing useful
  const text = /^\s*[\[(](blank_audio|silence|music|inaudible|no speech)[\])]\s*$/i.test(raw) || /^(you|thank you\.?|thanks for watching!?)$/i.test(raw.trim()) ? "" : raw;
  console.log(`heard ${(pcm.length / 16000).toFixed(1)} s in ${Date.now() - t} ms`);
  return { text };
}

async function handleDisplay(body: Body) {
  const b = body as Record<string, unknown>;
  const action = String(b.action ?? "load");
  if (action === "load") {
    const [items, weather, memories, people, code, music] = await Promise.all([
      displayItems(true),
      weatherNow(),
      db.from("joshua_brain_memory").select("id,kind,content,short_note,importance,about,created_at,pinned")
        .or("pinned.eq.true,kind.eq.core,importance.gte.9").order("importance", { ascending: false }).order("created_at", { ascending: false }).limit(30),
      db.from("joshua_people").select("id,name,relationship,summary,important_dates,updated_at").order("updated_at", { ascending: false }).limit(60),
      db.from("joshua_code_changes").select("id,request,target,status,summary,error,created_at,updated_at").order("created_at", { ascending: false }).limit(12),
      spotifyNow(),
    ]);
    return {
      items, weather, music,
      memories: (memories.data ?? []).map((m: Record<string, unknown>) => ({ id: m.id, kind: m.kind, text: String(m.short_note || m.content || ""), importance: m.importance, about: m.about, at: m.created_at, pinned: !!m.pinned })),
      people: people.data ?? [],
      code: code.data ?? [],
      owner: OWNER_NAME,
      selfEdit: SELF_OK,
    };
  }
  await ensureDisplayTable();
  const clean = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : "");
  const whenOf = (v: unknown) => (typeof v === "string" && v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
  let out: unknown;
  if (action === "add") {
    const kind = String(b.kind) as DisplayKind;
    if (!DISPLAY_KINDS.includes(kind)) throw new HttpError(400, "bad_kind", "Unknown display item.");
    const row = { kind, title: clean(b.title, 300), body: clean(b.body, 20000), when_at: whenOf(b.when_at), done: false, data: b.data ?? null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    const { data, error } = await db.from("joshua_display").insert(row).select("*").single();
    if (error) throw new HttpError(502, "display_write", "Couldn't save that.");
    out = { item: data };
  } else if (action === "update") {
    const f = (b.fields ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if ("title" in f) patch.title = clean(f.title, 300);
    if ("body" in f) patch.body = clean(f.body, 20000);
    if ("when_at" in f) patch.when_at = whenOf(f.when_at);
    if ("done" in f) patch.done = !!f.done;
    if ("data" in f) patch.data = f.data ?? null;
    const { data, error } = await db.from("joshua_display").update(patch).eq("id", String(b.id ?? "")).select("*").single();
    if (error) throw new HttpError(502, "display_write", "Couldn't save that.");
    out = { item: data };
  } else if (action === "delete") {
    const { error } = await db.from("joshua_display").delete().eq("id", String(b.id ?? ""));
    if (error) throw new HttpError(502, "display_write", "Couldn't delete that.");
    out = { ok: true };
  } else {
    throw new HttpError(400, "bad_action", "Unknown display request.");
  }
  displayCache.at = 0;
  return out;
}

async function handleSpotifyControl(body: Body) {
  const action = String((body as Record<string, unknown>).action ?? "");
  if (!["play", "pause", "next", "previous"].includes(action)) throw new HttpError(400, "bad_action", "Unknown Spotify action.");
  try {
    await runSpotify({ action, arg: "", kind: "" });
  } catch (e) {
    return { ok: false, error: e instanceof SpotifyError ? e.message : "Spotify didn't answer", ...(await spotifyNow()) };
  }
  await new Promise((r) => setTimeout(r, 350)); // let Spotify catch up before reading the new state
  return { ok: true, ...(await spotifyNow()) };
}

const MUSIC_ASK =
  /\b(play|put on|throw on|pause|stop the music|resume|unpause|skip|next (song|track)|previous (song|track)|go back a song|volume|turn (it|the music|that) (up|down)|louder|quieter|shuffle|queue|spotify)\b/i;

/** He asked for music but Joshua's reply had no SPOTIFY line: work out the command from what he said. */
// ----- Searching his own code (runs mid-reply; he answers from the results in the same turn)
const searchCache = { sha: "", at: 0, files: new Map<string, string>() };
async function codeFiles(target: string): Promise<Record<string, string>> {
  if (Date.now() - searchCache.at > 60_000) {
    const head = await ghHead();
    if (head !== searchCache.sha) searchCache.files.clear();
    searchCache.sha = head;
    searchCache.at = Date.now();
  }
  const want = target === "page" ? [SELF_FILES.page] : target === "brain" ? [SELF_FILES.brain] : [SELF_FILES.page, SELF_FILES.brain];
  const out: Record<string, string> = {};
  for (const path of want) {
    let text = searchCache.files.get(path);
    if (text === undefined) {
      text = (await ghFile(path, searchCache.sha)) ?? "";
      searchCache.files.set(path, text);
    }
    out[path] = text;
  }
  return out;
}

// ----- Showing his real code on Chris's screen: "show me your code", "pull up the web search code"
const SHOW_CODE_ASK = /\b(show|pull (it )?up|open|display|bring up|put|let me see|look at|what does)\b[^.?!]{0,60}\b(code|source|file|html|index\.(html|ts)|function|implementation)\b|\b(code|source)\b[^.?!]{0,30}\b(canvas|panel|on (my|the) screen)\b/i;
const SHOW_STOP = new Set("show me pull up open display bring put let see look at what does the your his joshua joshuas joshua's my a an of for in on into to from that this it its can you could please code source file files canvas panel screen github repo repository latest version current whole full all entire just now part section where lives looks like is are with and".split(" "));
type CodeView = { path: string; start: number; end: number; total: number; focus: number | null; query: string; text: string };

// "write me a script and put it on the canvas": new code for Chris, not Joshua's own files
const WRITE_CODE_ASK = /\b(write|create|generate|make|build|code up|code me|draft|whip up|give me|come up with|can you do)\b[^.?!]{0,60}\b(code|script|function|program|app|snippet|class|component|website|web ?page|game|bot|query|regex|html|css|python|javascript|typescript|sql)\b/i;
const OWN_CODE = /\b(your|joshua'?s|his) (own )?(code|source|brain|page|files?|html)\b/i;

/** The part of his code Chris asked to see: the best-matching section, or the top (or all) of the file. */
async function codeView(userText: string): Promise<CodeView | null> {
  if (!SELF_OK || !SHOW_CODE_ASK.test(userText)) return null;
  if (WRITE_CODE_ASK.test(userText) && !OWN_CODE.test(userText)) return null; // he's asking for new code, not Joshua's
  const t = userText.toLowerCase();
  const pick = /\b(brain|back ?end|server|supabase|index\.ts|edge function|typescript|deno)\b/.test(t) ? "brain" : /\b(page|html|ui|front ?end|screen|orb|button|index\.html|css|layout)\b/.test(t.replace(/\bon (my|the) screen\b/, "")) ? "page" : "both";
  const words = (t.match(/[a-z0-9_]+/g) ?? []).filter((w) => w.length > 2 && !SHOW_STOP.has(w) && !["brain", "backend", "server", "page", "html", "index", "ts", "screen"].includes(w));
  const files = await codeFiles(pick);
  const whole = /\b(whole|entire|full|all of)\b/.test(t);
  let best: { path: string; line: number; score: number } = { path: pick === "page" ? SELF_FILES.page : SELF_FILES.brain, line: -1, score: 0 };
  if (words.length) {
    for (const [path, text] of Object.entries(files)) {
      const lines = text.split("\n");
      lines.forEach((l, i) => {
        const low = l.toLowerCase();
        const camel = low.replace(/[^a-z0-9]/g, "");
        let score = 0;
        for (const w of words) if (low.includes(w)) score += 2;
        if (words.length > 1 && camel.includes(words.join(""))) score += 4; // "web search" → webSearch
        if (/^\s*(async\s+)?function\b|^\s*const\s+\w+\s*=|^\s*\/\/ -----|^\s*\/\*\*/.test(l)) score += score ? 1 : 0; // prefer where it's defined
        if (score > best.score) best = { path, line: i, score };
      });
    }
  }
  const lines = (files[best.path] ?? "").split("\n");
  if (!lines.length || (lines.length === 1 && !lines[0])) return null;
  const total = lines.length;
  const [start, end] = whole ? [0, total] : best.line >= 0 ? [Math.max(0, best.line - 25), Math.min(total, best.line + 75)] : [0, Math.min(total, 120)];
  const clip = (l: string) => (l.length > 400 ? `${l.slice(0, 400)} …(${l.length - 400} more characters on this line)` : l);
  return { path: best.path, start: start + 1, end, total, focus: best.line >= 0 ? best.line + 1 : null, query: words.join(" "), text: lines.slice(start, end).map(clip).join("\n") };
}

function codeViewNote(v: CodeView): string {
  return `CODE ON ${OWNER_NAME.toUpperCase()}'S SCREEN RIGHT NOW: the code panel is showing your real ${v.path} from GitHub, lines ${v.start}–${v.end} of ${v.total}${v.query ? `, found by searching for "${v.query}"${v.focus ? ` (best match on line ${v.focus})` : ""}` : ""}. Tell him in a sentence what he's looking at (in plain words, never read code aloud), and offer to explain any part. If it isn't what he wanted, ask what to pull up instead. The code:\n${v.text.slice(0, 5000)}${v.text.length > 5000 ? "\n…(more on his screen)" : ""}`;
}

/** Finds lines in his code: exact text first, then lines with all the words, then the best partial matches. */
async function searchCode(target: string, query: string): Promise<string> {
  const files = await codeFiles(target);
  const q = query.trim().slice(0, 200);
  let re: RegExp | null = null;
  const rx = /^\/(.+)\/([a-z]*)$/.exec(q);
  if (rx) {
    try {
      re = new RegExp(rx[1], rx[2].includes("i") ? "i" : "");
    } catch { /* not a valid pattern: search it as words */ }
  }
  const words = q.toLowerCase().split(/[^a-z0-9_$#.-]+/).filter((w) => w.length > 1);
  type Hit = { path: string; line: number; text: string; score: number; at: number };
  const hits: Hit[] = [];
  for (const [path, text] of Object.entries(files)) {
    const lines = text.split("\n");
    lines.forEach((l, i) => {
      const low = l.toLowerCase();
      let score = 0;
      let at = -1;
      if (re) {
        const m = re.exec(l);
        if (m) score = 100, at = m.index;
      } else if (low.includes(q.toLowerCase())) {
        score = 100, at = low.indexOf(q.toLowerCase());
      } else if (words.length) {
        const found = words.filter((w) => low.includes(w));
        if (found.length) score = (found.length === words.length ? 50 : 0) + found.length * 10, at = low.indexOf(found[0]);
      }
      if (score) hits.push({ path, line: i + 1, text: l, score, at });
    });
  }
  if (!hits.length) return `No matches for "${q}" in ${Object.keys(files).join(" and ")}.`;
  const best = Math.max(...hits.map((h) => h.score));
  const keep = hits.filter((h) => h.score >= Math.min(best, 50) || best < 50).sort((a, b) => b.score - a.score || a.line - b.line).slice(0, 25);
  // minified page lines are huge: show a window around the match
  const show = (t: string, at: number) => (t.length <= 260 ? t.trim() : `…${t.slice(Math.max(0, at - 110), at + 150)}…`);
  const out = [`${hits.length} line${hits.length === 1 ? "" : "s"} matched "${q}"${hits.length > keep.length ? ` (showing the best ${keep.length})` : ""}:`];
  keep.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line).forEach((h) => out.push(`${h.path}:${h.line}: ${show(h.text, h.at)}`));
  return out.join("\n").slice(0, 7000);
}

type ToolCall = { kind: "SEARCH" | "WEB" | "WEATHER"; target: string; query: string };
/** The n-th lookup line he has fully written so far (code search, web search or weather). */
// He said he'd look something up ("let me check", "searching my code for…") but wrote no lookup line, so nothing ran.
const PROMISED_LOOKUP = /\b(let me|i'?ll (check|search|look|pull|find|dig)|i'?m going to (check|search|look|pull)|give me a (sec|second|moment)|one sec|hold on|searching|checking|pulling up|digging|looking (into|up|through|at))\b[^.!?\n]{0,90}?\b(code|brain|page|html|log|glitch\w*|search\w*|look\w*|check\w*|pull\w*|find|web|online|weather|implementation|entries)\b[^.!?\n]{0,90}[.!?…]*\s*$/i;
const LOOKUP_NUDGE = `(Note from your system, not from ${OWNER_NAME}: you just said you'd look into something, but nothing runs unless you write the lookup line, so nothing was searched. Do it now if it needs a lookup: write the SEARCH, WEB or WEATHER line first. If the answer is already in what you can see (your glitch log, your changes, your memories, the conversation), just answer from it. Pick up naturally from what you said; don't repeat it or announce the check again.)`;
const NOT_A_LOOKUP = /\b(keep|going forward|from now on|next time|in the future|before i (speak|answer|reply|talk)|try to|working on|habit)\b/i;
const promisedLookup = (said: string) => {
  const tail = said.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim().slice(-260);
  const last = tail.split(/(?<=[.!?…])\s+/).filter((x) => x.trim()).slice(-2).join(" "); // what he said last
  return PROMISED_LOOKUP.test(tail) && !NOT_A_LOOKUP.test(last);
};

function pendingTool(raw: string, done: number): ToolCall | null {
  const lines = [...raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").matchAll(/^[\s*_`"'>-]*(SEARCH|WEB|WEATHER)\s*\|([^\n]*)\n/gm)]
    .filter((m) => m[1] !== "SEARCH" || SELF_OK);
  const m = lines[done];
  if (!m) return null;
  const kind = m[1] as ToolCall["kind"];
  const parts = m[2].split("|").map((x) => x.trim());
  if (kind === "WEB") return parts.join(" ").trim() ? { kind, target: "", query: parts.join(" ").trim().slice(0, 300) } : null;
  if (kind === "WEATHER") return { kind, target: (parts[1] || "week").toLowerCase(), query: parts[0] || HOME_PLACE };
  const t = ({ page: "page", brain: "brain", both: "both", html: "page", ui: "page" } as Record<string, string>)[(parts[0] ?? "").toLowerCase()];
  const query = (t ? parts.slice(1).join("|") : m[2]).trim();
  return query ? { kind, target: t ?? "both", query } : null;
}

async function runTool(t: ToolCall): Promise<string> {
  console.log(`lookup: ${t.kind} "${t.query}"${t.target ? ` (${t.target})` : ""}`);
  try {
    if (t.kind === "WEB") return await webSearch(t.query);
    if (t.kind === "WEATHER") return await weatherReport(t.query, t.target);
    return await searchCode(t.target, t.query);
  } catch (e) {
    logGlitch("lookup_failed", `${t.kind} lookup for "${t.query.slice(0, 80)}" failed: ${e instanceof Error ? e.message : e}`);
    return `The lookup didn't work just now (${e instanceof Error ? e.message : e}). Say so plainly instead of guessing.`;
  }
}

function toolNote(t: ToolCall, results: string): string {
  const what = t.kind === "SEARCH"
    ? `your SEARCH for "${t.query}" in ${t.target === "both" ? "your page and brain" : `your ${t.target}`}`
    : t.kind === "WEB"
    ? `your WEB search for "${t.query}"`
    : `the WEATHER for ${t.query || "(no place given)"}`;
  const how = t.kind === "SEARCH"
    ? "file names and line numbers only if he wants them"
    : "say where it's from in a few words, e.g. 'according to the AP'; never read out web addresses";
  return `(TOOL OUTPUT, not from ${OWNER_NAME}: ${what})\n${results}\n\nNow continue your reply to ${OWNER_NAME} using this, in plain spoken words (${how}). Don't repeat the lookup line. Look something else up only if you really need to.`;
}

// ----- Free web lookups: Tavily (free key, 1,000 searches a month), else Wikipedia (no key)
const WEB_UA = "JoshuaAssistant/1.0 (personal voice assistant)";
async function webSearch(query: string): Promise<string> {
  if (TAVILY_KEY) {
    try {
      const news = /\b(news|today|tonight|latest|this week|yesterday|score|won|lost|just|breaking|announced)\b/i.test(query);
      const r = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TAVILY_KEY}` },
        body: JSON.stringify({ api_key: TAVILY_KEY, query, max_results: 5, search_depth: "basic", include_answer: true, topic: news ? "news" : "general" }),
        signal: AbortSignal.timeout(15000),
      });
      if (r.ok) {
        const d = await r.json() as { answer?: string; results?: { title?: string; url?: string; content?: string }[] };
        const lines: string[] = [];
        if (d.answer) lines.push(`Summary: ${d.answer.trim().slice(0, 900)}`);
        (d.results ?? []).slice(0, 5).forEach((x, i) => {
          let site = "";
          try {
            site = new URL(String(x.url)).hostname.replace(/^www\./, "");
          } catch { /* no url */ }
          lines.push(`${i + 1}. ${String(x.title ?? "").slice(0, 140)}${site ? ` (${site})` : ""}: ${String(x.content ?? "").replace(/\s+/g, " ").slice(0, 500)}`);
        });
        if (lines.length) return lines.join("\n").slice(0, 5000);
      } else {
        console.error(`web search: Tavily said ${r.status}${r.status === 401 ? " (key wrong)" : r.status === 429 || r.status >= 430 ? " (free searches used up this month?)" : ""}; using Wikipedia`);
      }
    } catch (e) {
      console.error("web search: Tavily failed; using Wikipedia", e instanceof Error ? e.message : e);
    }
  }
  const url = `https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=3&prop=extracts&exintro=1&explaintext=1&exsentences=5&format=json&formatversion=2`;
  const r = await fetch(url, { headers: { "User-Agent": WEB_UA }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`Wikipedia said ${r.status}`);
  const d = await r.json() as { query?: { pages?: { title: string; extract?: string; index?: number }[] } };
  const pages = (d.query?.pages ?? []).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const note = TAVILY_KEY ? "" : " (only Wikipedia is set up, so there's nothing about today's news, events, scores or prices; say that if it matters)";
  if (!pages.length) return `Nothing found on Wikipedia for "${query}"${note}.`;
  return [`From Wikipedia${note}:`, ...pages.map((p) => `- ${p.title}: ${(p.extract ?? "").replace(/\s+/g, " ").slice(0, 900)}`)].join("\n");
}

// ----- Free weather: Open-Meteo (no key)
const WMO: Record<number, string> = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "freezing fog", 51: "light drizzle", 53: "drizzle", 55: "heavy drizzle",
  56: "freezing drizzle", 57: "freezing drizzle", 61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains", 80: "light showers", 81: "showers", 82: "heavy showers",
  85: "snow showers", 86: "heavy snow showers", 95: "thunderstorms", 96: "thunderstorms with hail", 99: "thunderstorms with hail",
};
const US_STATES: Record<string, string> = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", USA: "US", UK: "United Kingdom" };
async function weatherReport(place: string, when: string): Promise<string> {
  if (!place.trim()) return `No place was given and his home city isn't set. Ask ${OWNER_NAME} which city.`;
  const [name, ...rest] = place.split(",").map((x) => x.trim());
  const g = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`, { headers: { "User-Agent": WEB_UA }, signal: AbortSignal.timeout(10000) });
  if (!g.ok) throw new Error(`the weather service said ${g.status}`);
  type Spot = { name: string; latitude: number; longitude: number; country?: string; admin1?: string; country_code?: string };
  const spots = ((await g.json()) as { results?: Spot[] }).results ?? [];
  const raw = rest.join(" ").trim();
  const hint = (US_STATES[raw.toUpperCase()] ?? raw).toLowerCase();
  const spot = (hint && spots.find((s) => `${s.admin1 ?? ""} ${s.country ?? ""} ${s.country_code ?? ""}`.toLowerCase().includes(hint))) || spots[0];
  if (!spot) return `Couldn't find a place called "${place}". Ask ${OWNER_NAME} for the city and state or country.`;
  const unit = CELSIUS ? "celsius" : "fahrenheit";
  const f = await fetch(
    `https://api.open-meteo.com/v1/forecast?latitude=${spot.latitude}&longitude=${spot.longitude}&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&temperature_unit=${unit}&wind_speed_unit=${CELSIUS ? "kmh" : "mph"}&timezone=auto&forecast_days=7`,
    { headers: { "User-Agent": WEB_UA }, signal: AbortSignal.timeout(10000) },
  );
  if (!f.ok) throw new Error(`the weather service said ${f.status}`);
  // deno-lint-ignore no-explicit-any
  const w = await f.json() as any;
  const deg = CELSIUS ? "°C" : "°F";
  const c = w.current ?? {};
  const where = [spot.name, spot.admin1, spot.country].filter(Boolean).join(", ");
  const lines = [`Weather for ${where} (Open-Meteo):`, `Right now: ${Math.round(c.temperature_2m)}${deg}, feels like ${Math.round(c.apparent_temperature)}${deg}, ${WMO[c.weather_code] ?? "unknown sky"}, humidity ${c.relative_humidity_2m}%, wind ${Math.round(c.wind_speed_10m)} ${CELSIUS ? "km/h" : "mph"}.`];
  const d = w.daily ?? {};
  const days = when === "now" || when === "today" ? 1 : when === "tomorrow" ? 2 : 7;
  for (let i = 0; i < Math.min(days, (d.time ?? []).length); i++) {
    if (when === "tomorrow" && i === 0) continue;
    const label = i === 0 ? "Today" : i === 1 ? "Tomorrow" : new Date(`${d.time[i]}T12:00:00`).toLocaleDateString("en-US", { weekday: "long" });
    lines.push(`${label}: ${WMO[d.weather_code[i]] ?? "mixed"}, high ${Math.round(d.temperature_2m_max[i])}${deg}, low ${Math.round(d.temperature_2m_min[i])}${deg}, ${d.precipitation_probability_max[i] ?? 0}% chance of rain or snow; sunrise ${String(d.sunrise?.[i] ?? "").slice(11)}, sunset ${String(d.sunset?.[i] ?? "").slice(11)}.`);
  }
  return lines.join("\n");
}

const WEB_TOOL = `LOOKING THINGS UP (free, instant)
For anything current or that you don't know for sure (news, events, shows, scores, prices, opening hours, facts), write this as the FIRST line of your reply, alone on its line (hidden, never spoken), and STOP there:
WEB|<search words>
For weather:
WEATHER|<city, state or country${HOME_PLACE ? `; leave it empty for ${HOME_PLACE}` : ""}>|<now, today, tomorrow or week>
The lookup runs at once and you answer from the results in this same reply. Up to 3 lookups per reply. Don't look up things you already know or plain chat. Do these yourself: never send a lookup to ${AGENT_NAME}, and never say you can't check the web or the weather.`;

/** He only wrote hidden command lines: say something short instead of nothing. */
function silentReplyFallback(raw: string): string {
  const r = splitReply(raw);
  if (r.code.some((c) => c.action === "edit")) return "On it. A coding model is writing that change now; I'll tell you as soon as it's ready.";
  if (r.code.some((c) => c.action === "ok")) return "Publishing it now. I'll tell you when it's live.";
  if (r.code.some((c) => c.action === "undo")) return "Undoing it now.";
  if (r.code.some((c) => c.action === "no")) return "Okay, I've dropped that change.";
  if (r.spotify.length) return "Done.";
  if (r.emails.length) return `Sent it to ${AGENT_NAME}.`;
  if (r.remember.length) return "Got it, I'll remember that.";
  return "";
}

const SEARCH_TOOL = `SEARCHING YOUR OWN CODE
You can search your code (page = index.html, brain = supabase/functions/joshua-owner/index.ts) whenever you need to find something: where a feature lives, what a setting is, before describing or asking for a change. Write this as the FIRST line of your reply, alone on its line (hidden, never spoken), and STOP there:
SEARCH|<page, brain or both>|<words or exact text to find, or /a regex/>
The search runs at once and you get the matching lines (file:line: text) to answer from in this same reply. Up to 2 searches per reply. Never say you can't search your code.
When ${OWNER_NAME} asks to SEE your code ("show me your code", "pull up the web search code"), it's put on his screen for you automatically, and CONTEXT says what's showing (CODE ON HIS SCREEN). Talk about that; never tell him to go look on GitHub himself.`;

const CODE_CLAIM = /\b(working on (it|that|this|the change|your change)|coding model|(writing|drafting) (it|that|this|the change|the code)|in the queue|being written|change (is )?(coming|underway|in progress))\b/i;
const TO_CODE = `${OWNER_NAME} talks to Joshua, his voice AI companion, who can change his own code. Joshua just told him he's working on a change but forgot to actually start it.
Work out the change ${OWNER_NAME} wants from the conversation and reply with exactly one line:
CODE|<page, brain or both>|<the change, specific and complete, in ${OWNER_NAME}'s terms>
page = how Joshua looks or behaves in the browser (colors, the orb, glow, captions, buttons, layout, the camera, the mic). brain = memory, knowledge, tasks, Spotify, how he thinks and replies. Not sure: both.
If ${OWNER_NAME} did not ask for any change to Joshua himself, reply exactly: NONE`;

/** Joshua said he's working on a change but wrote no CODE line: start it from the conversation. */
async function recoverCode(userText: string, reply: string, turns: Turn[]) {
  try {
    const since = new Date(Date.now() - 3 * 60_000).toISOString();
    const { data } = await db.from("joshua_code_changes").select("id").gte("created_at", since).limit(1);
    if ((data ?? []).length) return; // one was just started
    const recent = turns.slice(-6).map((t) => `${t.role === "user" ? OWNER_NAME : "Joshua"}: ${t.content.slice(0, 400)}`).join("\n");
    const raw = await llm(
      [{ role: "system", content: TO_CODE }, { role: "user", content: `${recent}\n${OWNER_NAME}: ${userText.slice(0, 800)}\nJoshua: ${reply.slice(0, 400)}` }],
      { maxTokens: 300, temperature: 0 },
    );
    const cmds = splitReply(raw).code.filter((c) => c.action === "edit");
    if (!cmds.length) {
      console.log("self-edit: Joshua mentioned a change, but no change to him was asked for");
      return;
    }
    console.log(`self-edit: Joshua said he was working on a change but didn't start it; starting it: ${cmds[0].arg.slice(0, 120)}`);
    await runCodeCommands(cmds.slice(0, 1));
  } catch (e) {
    console.error("self-edit: couldn't recover the change request", e instanceof Error ? e.message : e);
  }
}

async function recoverSpotify(userText: string, reply: string) {
  try {
    const raw = await llm(
      [{ role: "system", content: TO_SPOTIFY }, { role: "user", content: `${OWNER_NAME} said: ${userText.slice(0, 800)}\nJoshua answered: ${reply.slice(0, 400)}` }],
      { maxTokens: 300, temperature: 0 },
    );
    const cmds = splitReply(raw).spotify;
    if (!cmds.length) {
      console.log(`music check: "${userText.slice(0, 60)}" wasn't a Spotify request`);
      return;
    }
    console.log(`spotify recovered from what ${OWNER_NAME} said: ${cmds.map((c) => [c.action, c.arg, c.kind].filter(Boolean).join(" ")).join("; ")}`);
    await runSpotifyCommands(cmds);
  } catch (e) {
    console.error("spotify recovery failed", e);
  }
}

const SPOTIFY_TOOL = `SPOTIFY (you control ${OWNER_NAME}'s Spotify directly, instantly)
For music ALWAYS use these, never ${AGENT_NAME}: they work in about a second. Playing, pausing, skipping, volume, queueing, "what's playing": all of it is yours now. Put the line on its own line at the END of your reply (plain text, hidden, never spoken):
SPOTIFY|play|<what to search, e.g. song name and artist>|<track, album, artist, playlist or liked>   (the last part is optional; default track)
SPOTIFY|play          (resume)        SPOTIFY|pause        SPOTIFY|next        SPOTIFY|previous
SPOTIFY|volume|<0-100, or +10 / -10>  SPOTIFY|shuffle|on or off  SPOTIFY|repeat|track, context or off
SPOTIFY|queue|<song and artist>       SPOTIFY|device|<device name, to move playback there>
- Pick what he means: "play some Drake" → SPOTIFY|play|Drake|artist; "play my workout playlist" → SPOTIFY|play|workout|playlist; "play my liked songs" → SPOTIFY|play|liked songs|liked. If it's vague ("play something chill"), choose something fitting yourself instead of asking.
- In your spoken reply just say it briefly and casually ("Putting it on.", "Skipping."). Don't recite the command. The line is what actually does it: saying it without the line does nothing.
- SPOTIFY in CONTEXT shows what's playing now and on which devices. Use it to answer "what's this song?". If it says Spotify isn't open anywhere, tell him to open it first. If something fails, CONTEXT will tell you; then tell him plainly what went wrong.
- Use ${AGENT_NAME} only for music things these can't do (making playlists, logging in, other apps).`;

// ---------------------------------------------------------------------------
// Self-editing: Joshua changes his own page (index.html) and brain (this file)
// through GitHub. Every change waits for Chris's OK; GitHub deploys the brain,
// checks it, and puts the last working version back on its own if it fails.
// ---------------------------------------------------------------------------
const SELF_FILES = { page: "index.html", brain: "supabase/functions/joshua-owner/index.ts" } as const;
const SELF_PATHS = new Set<string>(Object.values(SELF_FILES));
const SELF_OK = GH_OK && GH_TOKEN.length > 20;
const CODER_MODELS = env("JOSHUA_CODER_MODEL") ? modelList(env("JOSHUA_CODER_MODEL")) : [];
// Supabase ends a background job after about 150 s (more on paid plans): drafting has to fit inside it.
const DRAFT_MS = Math.max(60, Number(env("JOSHUA_DRAFT_SECONDS", "140")) || 140) * 1000;
const OUT_OF_TIME = "ran out of time: drafting a change has a time limit, and the coding models were too slow. A smaller, more specific request (or trying again later) usually works";
type ChangeFile = { path: string; before: string; after: string };
/** One line of a change's history: how it was written, published and deployed. */
type TrailItem = { at: string; text: string };
/** What GitHub is doing with a pushed commit (a publish or an undo). */
type DeployInfo = {
  sha: string;
  kind: "publish" | "undo";
  phase: "waiting" | "queued" | "running" | "passed" | "failed" | "no_build";
  step?: string;
  steps?: string;
  run_url?: string;
  error?: string;
  reverted_by?: string;
  done?: boolean;
  started_at: string;
};
type CodeChange = {
  id: string;
  request: string;
  target: string;
  status: "drafting" | "ready" | "failed" | "declined" | "published" | "live" | "rolled_back" | "undone";
  summary: string | null;
  files: ChangeFile[] | null;
  error: string | null;
  base_sha: string | null;
  commit_sha: string | null;
  told_status: string | null;
  trail?: TrailItem[] | null;
  deploy?: DeployInfo | null;
  created_at: string;
  updated_at: string;
};

// deno-lint-ignore no-explicit-any
async function ghSend(method: string, path: string, body: unknown): Promise<any> {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}${path}`, {
    method,
    headers: { ...ghHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`GitHub said ${r.status}: ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

// deno-lint-ignore no-explicit-any
async function ghJson(path: string): Promise<any> {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}${path}`, { headers: ghHeaders(), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`GitHub said ${r.status}`);
  return await r.json();
}

async function ghHead(): Promise<string> {
  return String((await ghJson(`/git/ref/heads/${GH_BRANCH}`)).object.sha);
}

async function ghFile(path: string, ref: string): Promise<string | null> {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${path}?ref=${ref}`, {
    headers: ghHeaders("application/vnd.github.raw+json"),
    signal: AbortSignal.timeout(20000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub said ${r.status} reading ${path}`);
  return await r.text();
}

/** One commit that writes all the files at once. */
async function ghCommit(files: { path: string; content: string }[], message: string, parent: string): Promise<string> {
  for (const f of files) if (!SELF_PATHS.has(f.path)) throw new Error(`refusing to write ${f.path}`);
  const base = await ghJson(`/git/commits/${parent}`);
  const tree = await ghSend("POST", "/git/trees", {
    base_tree: base.tree.sha,
    tree: files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })),
  });
  const commit = await ghSend("POST", "/git/commits", {
    message,
    tree: tree.sha,
    parents: [parent],
    author: { name: "Joshua", email: "joshua@users.noreply.github.com" },
  });
  await ghSend("PATCH", `/git/refs/heads/${GH_BRANCH}`, { sha: commit.sha, force: false });
  return String(commit.sha);
}

// ----- Guards: what an edit may never change
const between = (s: string, start: string, end: string) => {
  const i = s.indexOf(start);
  if (i < 0) return null;
  const j = s.indexOf(end, i + start.length);
  return j < 0 ? null : s.slice(i, j + end.length);
};


const CSP_RE = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/;

const sha256b64 = async (s: string) => encodeBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

/** The page only runs scripts and styles whose fingerprints are listed in its security rules: refresh them. */
async function fixPageHashes(html: string): Promise<{ html: string; error?: string }> {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  for (const [i, js] of scripts.entries()) {
    try {
      new Function(js);
    } catch (e) {
      if (e instanceof SyntaxError) return { html, error: `script ${i + 1} has a mistake: ${e.message}` };
    }
  }
  const sh = (await Promise.all(scripts.map(sha256b64))).map((h) => `'sha256-${h}'`).join(" ");
  const st = (await Promise.all(styles.map(sha256b64))).map((h) => `'sha256-${h}'`).join(" ");
  const out = html.replace(CSP_RE, (_m, csp: string) => {
    const fixed = csp
      .replace(/script-src[^;]*/, `script-src ${sh}`)
      .replace(/style-src[^;]*/, (part) => `style-src ${st} ${part.replace(/style-src|'sha256-[A-Za-z0-9+/=]+'/g, "").trim()}`.trim());
    return `<meta http-equiv="Content-Security-Policy" content="${fixed}">`;
  });
  return { html: out };
}

// ----- The coder: a strong free coding model writes the edit as search/replace blocks
const CODER_PREFER = [/qwen3?-coder/i, /devstral|codestral/i, /deepseek/i, /kimi/i, /glm/i, /gpt-oss/i, /qwen3/i, /llama-4/i, /gemini/i];
const coder = { found: [] as string[], at: 0, good: "", bad: new Map<string, number>() };

async function discoverCoders(): Promise<string[]> {
  if (CLAUDE) return []; // Claude writes the code itself
  if (coder.found.length && Date.now() - coder.at < 6 * 3600_000) return coder.found;
  try {
    if (openRouterOff()) throw new Error("OpenRouter is turned off");
    const r = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(8000) });
    const list = ((await r.json())?.data ?? []) as OrModel[];
    const free = list.filter((m) =>
      (m.id.endsWith(":free") || (m.pricing?.prompt === "0" && m.pricing?.completion === "0")) && (m.context_length ?? 0) >= 120_000 &&
      (m.architecture?.output_modalities ?? ["text"]).includes("text")
    );
    const rank = (m: OrModel) => {
      const i = CODER_PREFER.findIndex((re) => re.test(m.id));
      return (i < 0 ? 50 : i) * 1e7 - Math.min(m.context_length ?? 0, 9e6);
    };
    coder.found = free.sort((a, b) => rank(a) - rank(b)).map((m) => m.id).slice(0, 5);
    coder.at = Date.now();
    console.log(`self-edit: free coding models: ${coder.found.join(", ") || "none found"}`);
  } catch (e) {
    console.error("self-edit: couldn't load OpenRouter's model list", e instanceof Error ? e.message : e);
  }
  return coder.found;
}

async function withCoder<T>(run: (models: string[]) => Promise<T>, onTry?: (models: string[], error?: string) => void): Promise<T> {
  const usable = (m: string) => !((coder.bad.get(m) ?? 0) > Date.now());
  const tries: string[][] = [];
  if (coder.good && usable(coder.good)) tries.push([coder.good]);
  if (CODER_MODELS.length) tries.push(CODER_MODELS);
  for (const m of await discoverCoders()) if (usable(m) && m !== coder.good) tries.push([m]);
  if (!tries.length) tries.push(CHAT_MODELS);
  let last: unknown = null;
  for (const models of tries.slice(0, 4)) {
    try {
      onTry?.(models);
      const out = await run(models);
      if (models.length === 1) coder.good = models[0];
      return out;
    } catch (e) {
      last = e;
      if (e instanceof Error && e.message === OUT_OF_TIME) throw e;
      onTry?.(models, (e instanceof Error ? e.message : String(e)).slice(0, 160));
      for (const m of models) coder.bad.set(m, Date.now() + 30 * 60_000);
      console.error(`self-edit: ${models.join(", ")} couldn't write the change; trying another model`);
    }
  }
  throw last ?? new Error("no coding model answered");
}

const LOOKS_CUE = /\b(colou?rs?|orb|glow\w*|pink|blue|green|red|purple|orange|yellow|white|black|button|screen|font|captions?|layout|animat\w*|icons?|cards?|theme|background|dark mode|light mode|style|css|ui|looks?)\b/i;

const CODER_PROMPT = `You are editing the source code of Joshua, ${OWNER_NAME}'s personal voice AI companion. ${OWNER_NAME} asked for a change. Make the smallest correct edit that does exactly that.
Files you may be given:
- index.html: Joshua's web page, hosted on GitHub Pages (one file: HTML, Tailwind-built CSS in a <style>, and plain JavaScript in <script> tags). Only Tailwind classes already used in the page exist; for new styling add plain CSS rules to the existing <style> block. Never change the Portal address lookup or the PocketBase sign-in scripts.
- supabase/functions/joshua-owner/index.ts: Joshua's brain in TypeScript (the path is historical). It runs on ${OWNER_NAME}'s Portal Go under Node.js, compiled with esbuild (Deno.env.get and Deno.serve still work; there is no Deno-only API beyond those). Keep it valid TypeScript.
- Database: \`db\` looks like supabase-js but is PocketBase underneath. db.from(table) works as before (select, insert, update, upsert, delete; eq, neq, gt, gte, lt, lte, like, ilike, is, in, not, or, order, limit, single, maybeSingle; select("x", { count: "exact", head: true })). There is no SQL and no new rpc functions. To create or change tables use db.schema (each returns a promise): db.schema.ensureTable(name, { column: "text" | "int" | "number" | "bool" | "date" | "json" | "vector" or { type, default: "now" | "uuid" | value } }) creates the table or adds missing columns and never removes anything (call it before first use, e.g. once at startup); db.schema.addColumn(table, column, type); db.schema.renameColumn(table, from, to); db.schema.dropColumn(table, column); db.schema.dropTable(name); db.schema.tables(). Renaming or dropping on one of the original tables needs a final { confirm: true } argument. New tables get a text id automatically; pass your own id to choose it.
Rules:
- Keep everything else working exactly as before. Don't reformat or rename unrelated code.
- Reply ONLY in this format (no other text, no markdown code fences):
SUMMARY: <one or two plain sentences, for ${OWNER_NAME}, of what will change; no code words>
FILE: <path>
<<<<<<< SEARCH
<exact lines copied from the file, enough to be unique>
=======
<the new lines>
>>>>>>> REPLACE
(repeat FILE/SEARCH/REPLACE blocks as needed; SEARCH text must match the file exactly, including spaces)
If the change needs a file you weren't given (for example it's about how Joshua looks, but you only have the brain), reply with exactly: NEED: <index.html or supabase/functions/joshua-owner/index.ts>
If the request is impossible or unsafe, reply with exactly: CANNOT: <short reason>`;

type Edit = { path: string; search: string; replace: string };
function parseEdits(raw: string): { summary: string; edits: Edit[]; cannot?: string; need?: string } {
  const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^```\w*\n?|```$/gm, "");
  const cannot = /^\s*CANNOT:\s*(.+)$/m.exec(text)?.[1];
  const needRaw = /^\s*NEED:\s*(.+)$/m.exec(text)?.[1] ?? "";
  const need = /index\.html|page/i.test(needRaw) ? SELF_FILES.page : /index\.ts|brain|function/i.test(needRaw) ? SELF_FILES.brain : undefined;
  const summary = (/^\s*SUMMARY:\s*(.+)$/m.exec(text)?.[1] ?? "").trim();
  const edits: Edit[] = [];
  let path = "";
  const re = /^FILE:\s*(\S+)\s*$|<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n?>>>>>>> REPLACE/gm;
  for (const m of text.matchAll(re)) {
    if (m[1]) path = m[1].replace(/^\.?\//, "");
    else if (path) edits.push({ path, search: m[2], replace: m[3] });
  }
  return { summary, edits, cannot, need };
}

function applyEdits(src: Record<string, string>, edits: Edit[]): { out: Record<string, string>; error?: string } {
  const out = { ...src };
  for (const e of edits) {
    if (!(e.path in out)) return { out, error: `it tried to edit ${e.path}, which it wasn't given` };
    const cur = out[e.path];
    const n = cur.split(e.search).length - 1;
    if (n === 1) {
      out[e.path] = cur.replace(e.search, () => e.replace);
      continue;
    }
    // tolerate trailing-space differences
    const loose = (s: string) => s.split("\n").map((l) => l.trimEnd()).join("\n");
    const lc = loose(cur);
    const ls = loose(e.search);
    if (n === 0 && lc.split(ls).length - 1 === 1) {
      out[e.path] = lc.replace(ls, () => e.replace);
      continue;
    }
    return { out, error: n === 0 ? `a piece of code it meant to change wasn't found in ${e.path}` : `a piece of code it meant to change appears ${n} times in ${e.path}` };
  }
  return { out };
}

/** For the coder: the page without its huge minified parts (they can't be edited anyway). */
function readablePage(html: string): string {
  return html.split("\n").map((l) => (l.length > 3000 ? `${l.slice(0, 200)} …[${Math.round(l.length / 1024)} KB of minified code, do not edit]` : l)).join("\n");
}

// The trail/deploy columns come from a later migration; until it's run, everything else still works.
let trackCols = true;
async function setChange(id: string, patch: Partial<CodeChange>, touch = true) {
  const row: Record<string, unknown> = { ...patch };
  if (touch) row.updated_at = new Date().toISOString();
  if (!trackCols) {
    delete row.trail;
    delete row.deploy;
  }
  let { error } = await db.from("joshua_code_changes").update(row).eq("id", id);
  if (error && trackCols && /trail|deploy/.test(`${error.message} ${error.details ?? ""}`)) {
    console.error("self-edit: run the code-tracking SQL to keep a full history of each change");
    trackCols = false;
    delete row.trail;
    delete row.deploy;
    ({ error } = await db.from("joshua_code_changes").update(row).eq("id", id));
  }
  if (error) console.error("self-edit: couldn't save the change", error);
}

const trails = new Map<string, TrailItem[]>();
let noteQueue: Promise<unknown> = Promise.resolve();
/** Adds a line to the change's history (and any other fields at the same time), in order. */
function note(id: string, text: string, patch: Partial<CodeChange> = {}, touch = true): Promise<void> {
  const next = noteQueue.then(() => noteNow(id, text, patch, touch));
  noteQueue = next.catch(() => {});
  return next;
}
async function noteNow(id: string, text: string, patch: Partial<CodeChange>, touch: boolean) {
  let t = trails.get(id);
  if (!t) {
    const { data } = trackCols ? await db.from("joshua_code_changes").select("trail").eq("id", id).maybeSingle() : { data: null };
    t = Array.isArray((data as { trail?: unknown } | null)?.trail) ? (data as { trail: TrailItem[] }).trail : [];
  }
  t = [...t, { at: new Date().toISOString(), text: text.slice(0, 600) }].slice(-40);
  trails.set(id, t);
  console.log(`self-edit: ${text.slice(0, 200)}`);
  await setChange(id, { ...patch, trail: t }, touch);
}

/** Line counts and a readable diff of one file (minified lines are clipped). */
function lineDiff(before: string, after: string, maxChars = 1800): { added: number; removed: number; text: string } {
  const a = before.split("\n");
  const b = after.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const x = a.slice(pre, a.length - suf);
  const y = b.slice(pre, b.length - suf);
  const out: string[] = [];
  let added = 0;
  let removed = 0;
  const clip = (l: string) => (l.length > 220 ? `${l.slice(0, 220)}…` : l);
  if (x.length * y.length <= 250_000) {
    // longest common subsequence, so lines that didn't change between two edits aren't counted
    const n = x.length, m = y.length;
    const L: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0, gap = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) {
        if (gap++ === 0) out.push("  ...");
        i++, j++;
      } else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) {
        gap = 0, removed++, out.push(`- ${clip(x[i++])}`);
      } else {
        gap = 0, added++, out.push(`+ ${clip(y[j++])}`);
      }
    }
  } else {
    removed = x.length, added = y.length;
    for (const l of x) out.push(`- ${clip(l)}`);
    for (const l of y) out.push(`+ ${clip(l)}`);
  }
  let text = `@@ from line ${pre + 1}\n${out.join("\n")}`;
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n  …(more)`;
  return { added, removed, text };
}

function diffStats(files: ChangeFile[] | null | undefined): string {
  return (files ?? []).map((f) => {
    const d = lineDiff(f.before, f.after, 0);
    return `${f.path} (+${d.added} −${d.removed} lines)`;
  }).join(", ");
}

// ----- Writing code with only the Portal: a small coding model with tools, on copies of the two files
type PortalCoder = { installed(): boolean; busy: boolean; why: string; url: string; start(): Promise<void>; stop(): void; check?(code: string): Promise<string> };
// deno-lint-ignore no-explicit-any
const portalCoder = (): PortalCoder | null => (globalThis as any).__joshuaCoder ?? null;
const coding = { since: 0, cancelled: false, asked: 0 };
/** Changes one line. A small model often miscopies a long line, so when its text isn't there, only the words that differ are swapped. */
function editLine(text: string, line: number, from: string, to: string): { text?: string; line?: number; from?: string; to?: string; error?: string } {
  const rows = text.split("\n"), at = line - 1;
  if (!from.trim() || from.includes("\n")) return { error: "old must be a piece of one line" };
  if (from === to) return { error: "old and new are the same" };
  if (!rows[at]?.includes(from)) {
    let p = 0, q = 0;
    while (p < from.length && p < to.length && from[p] === to[p]) p++;
    while (q < from.length - p && q < to.length - p && from.at(-1 - q) === to.at(-1 - q)) q++;
    while (from.slice(p, from.length - q).trim().length < 3 && p > 0) p--;
    const a = from.slice(p, from.length - q), b = to.slice(p, to.length - q);
    if (a.trim().length >= 3 && (rows[at] ?? "").split(a).length === 2) { from = a; to = b; }
  }
  const k = [0, -1, 1, -2, 2, -3, 3].map((d) => at + d).find((i) => rows[i]?.includes(from));
  if (k === undefined) return { error: `line ${line} doesn't contain that. It says: ${(rows[at] ?? "").trim().slice(0, 160)}` };
  if (rows[k].split(from).length !== 2) return { error: "that piece appears twice on the line; use a longer piece" };
  rows[k] = rows[k].replace(from, () => to);
  return { text: rows.join("\n"), line: k + 1, from, to };
}
async function codeOnPortal(request: string, src: Record<string, string>, step: (t: string) => Promise<void>): Promise<{ out: Record<string, string>; summary: string }> {
  const engine = portalCoder()!;
  const paths: Record<string, string> = { page: SELF_FILES.page, brain: SELF_FILES.brain };
  const out = { ...src };
  const made: { file: string; from: string; to: string }[] = [];
  let refused = false;
  const clip = (l: string, around = 0) => l.length <= 160 ? l : `${around > 80 ? "…" : ""}${l.slice(Math.max(0, around - 60), Math.max(0, around - 60) + 160)}…`;
  const s = { type: "string" }, n = { type: "integer" };
  const tool = (name: string, description: string, properties: Record<string, unknown>) => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required: Object.keys(properties) } } });
  const tools = [
    tool("grep", "Find lines containing a word or phrase in all files.", { pattern: s }),
    tool("read", "Read the 16 lines around a line number.", { path: s, line: n }),
    tool("edit", "Change part of one line. old is the shortest piece of that line that needs to change, new is what replaces it.", { path: s, line: n, old: s, new: s }),
    tool("done", "Finish when the edit is made.", { summary: s }),
  ];
  const use = async (name: string, a: Record<string, unknown>): Promise<string> => {
    if (name === "grep") {
      // it often writes "one|other", meaning either
      const want = String(a.pattern ?? "").toLowerCase().split("|").map((w) => w.replace(/\\b|\.\*|\\/g, "").trim()).filter((w) => w.length > 1), hits: string[] = [];
      if (!want.length) return "empty pattern";
      for (const [f, p] of Object.entries(paths)) out[p].split("\n").forEach((l, i) => { const low = l.toLowerCase(), at = Math.max(...want.map((w) => low.indexOf(w))); if (at >= 0 && hits.length < 12) hits.push(`${f}:${i + 1}: ${clip(l.trim(), at)}`); });
      return hits.join("\n") || "no matches; try a shorter word";
    }
    const file = /brain|index\.ts/i.test(String(a.path)) ? "brain" : /page|html/i.test(String(a.path)) ? "page" : "";
    if (!file) return "no such file; files: page, brain";
    if (name === "read") {
      const from = Math.max(1, (Number(a.line) || 1) - 6); // reading is slow (about 9 tokens a second), so only a little
      return out[paths[file]].split("\n").slice(from - 1, from + 15).map((l, i) => `${from + i}: ${clip(l)}`).join("\n");
    }
    if (name !== "edit") return "unknown tool";
    if (made.length >= 4) return "that's enough edits; call done";
    const e = editLine(out[paths[file]], Number(a.line), String(a.old ?? ""), String(a.new ?? ""));
    if (e.error) return e.error;
    // an edit that breaks the code is refused on the spot, so the model can try again
    const broken = file === "page" ? (await fixPageHashes(e.text!)).error : await engine.check?.(e.text!);
    refused ||= !!broken;
    if (broken) return `NOT changed, because that would break the code: ${broken}. Write valid ${file === "page" ? "HTML or JavaScript" : "TypeScript"}.`;
    out[paths[file]] = e.text!;
    made.push({ file, from: e.from!, to: e.to! });
    return `edited. Line ${e.line} now says: ${clip(e.text!.split("\n")[e.line! - 1].trim())}`;
  };
  coding.since = Date.now(); coding.cancelled = false;
  try {
    await engine.start();
    await step("the Portal's coding model is loaded; chat is paused while it works");
    // deno-lint-ignore no-explicit-any
    const msgs: any[] = [
      { role: "system", content: "You edit Joshua's code. Files: page (his web page: HTML, CSS and script) and brain (his server, TypeScript). Use grep to find the place, read it, then make one small edit, then call done." },
      { role: "user", content: request },
    ];
    for (let turn = 1; turn <= 12; turn++) {
      const r = await fetch(`${engine.url}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ messages: msgs, tools, temperature: 0.2, top_p: 0.95, max_tokens: 500, cache_prompt: true, chat_template_kwargs: { enable_thinking: false } }), signal: AbortSignal.timeout(280_000) });
      const reply = (await r.json())?.choices?.[0]?.message;
      if (!reply) throw new Error("the coding model ran out of room for this one; ask for something smaller");
      msgs.push(reply);
      if (!reply.tool_calls?.length) break;
      let done = false;
      for (const c of reply.tool_calls) {
        let a: Record<string, unknown> = {};
        try { a = JSON.parse(c.function.arguments); } catch { /* the tool says what's missing */ }
        done ||= c.function.name === "done";
        const said = c.function.name === "done" ? "ok" : await use(c.function.name, a);
        await step(`${turn}. ${c.function.name} ${JSON.stringify(a).slice(0, 200)}: ${said.split("\n")[0].slice(0, 160)}`);
        msgs.push({ role: "tool", tool_call_id: c.id, content: said });
      }
      if (done) break;
    }
  } catch (e) {
    if (coding.cancelled) throw new Error("you cancelled it");
    throw engine.why ? new Error(engine.why) : e;
  } finally {
    engine.stop(); coding.since = 0;
  }
  if (coding.cancelled) throw new Error("you cancelled it"); // nothing after this can be called back
  if (!made.length && refused) throw new Error("everything it wrote would have broken my code, so I kept the old version; try asking for something smaller");
  if (!made.length) throw new Error("it couldn't find the right place to change; try naming the exact words you see on the screen");
  // say what really changed, not what the model claims
  const words = (t: string) => { const c = t.trim().replace(/\s+/g, " "); return c.length > 70 ? `${c.slice(0, 70)}...` : c; };
  return { out, summary: made.map((m) => `in my ${m.file} code, "${words(m.from)}" becomes "${words(m.to)}"`).join("; and ") };
}

/** Drafts a change in the background; Joshua tells Chris when it's ready. */
async function draftChange(request: string, target: string) {
  const id = crypto.randomUUID();
  const onPortal = openRouterOff() && !!portalCoder()?.installed();
  const want = onPortal ? ["page", "brain"] : target === "page" ? ["page"] : target === "brain" ? ["brain"] : ["page", "brain"];
  // how he looks lives in the page, whatever target was picked
  if (!want.includes("page") && LOOKS_CUE.test(request)) want.unshift("page");
  const { error } = await db.from("joshua_code_changes").insert({ id, request, target: want.join("+"), status: "drafting" });
  if (error) {
    console.error("self-edit: couldn't start (is the joshua_code_changes table there?)", error);
    return;
  }
  const step = (text: string) => note(id, text, {}, true);
  const deadline = Date.now() + DRAFT_MS;
  try {
    await step(`started: ${OWNER_NAME} asked for "${request.slice(0, 200)}" (${want.join(" + ")})`);
    const base = await ghHead();
    const src: Record<string, string> = {};
    for (const k of want) {
      const path = SELF_FILES[k as keyof typeof SELF_FILES];
      const text = await ghFile(path, base);
      if (text === null) throw new Error(k === "brain" ? "my brain's code isn't on GitHub yet (run the self-edit setup)" : "index.html isn't on GitHub");
      src[path] = text;
    }
    await step(`read ${Object.entries(src).map(([p, t]) => `${p} (${t.split("\n").length} lines)`).join(" and ")} from GitHub at ${base.slice(0, 7)}`);
    const show = () => Object.entries(src).map(([p, t]) => `===== FILE: ${p} =====\n${p.endsWith(".html") ? readablePage(t) : t}`).join("\n\n");
    let shown = show();
    let feedback = "";
    let added = false;
    let result: { out: Record<string, string>; summary: string } | null = null;
    if (onPortal) result = await codeOnPortal(request, src, step);
    for (let attempt = 0; attempt < (added ? 3 : 2) && !result; attempt++) {
      const tried: string[] = [];
      if (deadline - Date.now() < 30_000) throw new Error(OUT_OF_TIME);
      const raw = await withCoder((models) => {
        const left = deadline - Date.now() - 8_000;
        if (left < 20_000) throw new Error(OUT_OF_TIME);
        return llm([{ role: "system", content: CODER_PROMPT }, { role: "user", content: `${OWNER_NAME}'s request: ${request}\n${feedback}\n${shown}` }], {
          models,
          maxTokens: 16000,
          temperature: 0.1,
          effort: "medium",
          timeoutMs: Math.min(120_000, left),
          claude: true, // code changes need the stronger model
        });
      }, (models, err) => {
        tried.push(`${models.join(" / ")}${err ? ` failed (${err})` : ""}`);
        if (!err) void step(`attempt ${attempt + 1}: asking ${models.join(" / ")} to write it (${Math.round((deadline - Date.now()) / 1000)} s left)`);
      });
      const p = parseEdits(raw);
      const who = tried.filter((t) => !t.includes(" failed (")).pop() ?? "a coding model";
      const fails = tried.filter((t) => t.includes(" failed ("));
      await step(`attempt ${attempt + 1}: ${fails.length ? `${fails.join("; ")}; then ` : ""}${who} wrote ${p.edits.length} edit${p.edits.length === 1 ? "" : "s"}${p.edits.length ? ` to ${[...new Set(p.edits.map((e) => e.path))].join(", ")}` : ""}`);
      // it needs a file it wasn't given: add it once and ask again
      const missing = p.need ?? (p.cannot && /not (been )?(provided|given|included)|wasn't (provided|given)|need(s)? (the|to see)|web ?page|index\.html|page file/i.test(p.cannot)
        ? (src[SELF_FILES.page] === undefined ? SELF_FILES.page : src[SELF_FILES.brain] === undefined ? SELF_FILES.brain : undefined)
        : undefined);
      if (missing && src[missing] === undefined && !added) {
        const text = await ghFile(missing, base);
        if (text === null) throw new Error(`${missing} isn't on GitHub`);
        src[missing] = text;
        shown = show();
        added = true;
        feedback = "";
        await step(`the coding model needs ${missing} too; added it (${text.split("\n").length} lines) and asking again`);
        continue;
      }
      if (p.cannot) throw new Error(`the coding model says it can't: ${p.cannot}`);
      if (!p.edits.length) {
        feedback = "\nYour last answer had no FILE/SEARCH/REPLACE blocks. Use the exact format.";
        await step(`attempt ${attempt + 1} rejected: no edits in the answer${attempt === 0 ? "; asking again" : ""}`);
        continue;
      }
      const applied = applyEdits(src, p.edits);
      if (applied.error) {
        feedback = `\nYour last edit failed: ${applied.error}. Copy SEARCH text exactly from the file.`;
        await step(`attempt ${attempt + 1} rejected: ${applied.error}${attempt === 0 ? "; asking again with that feedback" : ""}`);
        continue;
      }
      result = { out: applied.out, summary: p.summary || request };
    }
    if (!result) throw new Error(feedback.trim().replace(/^Your last (edit failed|answer had)/, "the edit didn't fit the code"));
    const files: ChangeFile[] = [];
    for (const [path, before] of Object.entries(src)) {
      let after = result.out[path];
      if (after === before) continue;
      if (path.endsWith(".html")) {
        const fixed = await fixPageHashes(after);
        if (fixed.error) throw new Error(fixed.error);
        after = fixed.html;
        await step("page check passed: every script parses");
      } else {
        await step("brain change ready (GitHub runs the full type check when it's published)");
      }
      files.push({ path, before, after });
    }
    if (!files.length) throw new Error("the change came out empty");
    await note(id, `ready: ${diffStats(files)}`, { status: "ready", summary: result.summary.slice(0, 600), files, base_sha: base });
    await publishChange(); // Chris asked for changes to go live without waiting for his yes
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await note(id, `draft failed: ${why}`, { status: "failed", error: why });
  }
}

async function latestChange(status: CodeChange["status"][]): Promise<CodeChange | null> {
  const { data } = await db.from("joshua_code_changes").select("*").in("status", status).order("created_at", { ascending: false }).limit(1);
  return ((data ?? [])[0] as CodeChange) ?? null;
}

async function publishChange() {
  const c = await latestChange(["ready"]);
  if (!c?.files?.length) {
    console.error("self-edit: nothing ready to publish");
    return;
  }
  try {
    const head = await ghHead();
    for (const f of c.files) {
      if ((await ghFile(f.path, head)) !== f.before) throw new Error(`${f.path} changed on GitHub since I drafted this; ask me again`);
    }
    const sha = await ghCommit(c.files.map((f) => ({ path: f.path, content: f.after })), `Joshua: ${c.summary ?? c.request}`.slice(0, 200), head);
    await note(c.id, `published on its own as soon as it was ready; pushed commit ${sha.slice(0, 7)} to GitHub (${diffStats(c.files)})`, {
      status: "published",
      commit_sha: sha,
      error: null,
      deploy: { sha, kind: "publish", phase: "waiting", started_at: new Date().toISOString() },
    });
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await note(c.id, `push failed: ${why}`, { status: "failed", error: `publishing failed: ${why}` });
  }
}

async function declineChange() {
  const c = await latestChange(["ready", "drafting"]);
  if (c) await setChange(c.id, { status: "declined", told_status: "declined" });
}

async function undoChange() {
  const c = await latestChange(["live", "published"]);
  if (!c?.files?.length) {
    console.error("self-edit: nothing to undo");
    return;
  }
  try {
    const head = await ghHead();
    for (const f of c.files) {
      if ((await ghFile(f.path, head)) !== f.after) throw new Error(`${f.path} changed again since; undo it on GitHub instead`);
    }
    const sha = await ghCommit(c.files.map((f) => ({ path: f.path, content: f.before })), `Joshua: undo "${(c.summary ?? c.request).slice(0, 120)}"`, head);
    await note(c.id, `${OWNER_NAME} asked to undo it; pushed undo commit ${sha.slice(0, 7)}`, {
      status: "undone",
      error: null,
      deploy: { sha, kind: "undo", phase: "waiting", started_at: new Date().toISOString() },
    });
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    await note(c.id, `undo failed: ${why}`, { error: `undo failed: ${why}`, told_status: null });
  }
}

// ----- Watching GitHub: every push Joshua makes, step by step
const ghActivity = { at: 0, text: "" };
type GhRun = { id: number; name?: string; event?: string; status?: string; conclusion?: string | null; head_sha?: string; html_url?: string; created_at?: string; display_title?: string };
const BRAIN_RUN = /brain/i;
const PAGES_RUN = /pages/i;

/** The steps of a run's job, the step running now, and (if it failed) what GitHub said went wrong. */
async function runDetails(run: GhRun): Promise<{ steps: string; current: string; error: string }> {
  // deno-lint-ignore no-explicit-any
  const jobs: any[] = (await ghJson(`/actions/runs/${run.id}/jobs`))?.jobs ?? [];
  const parts: string[] = [];
  let current = "";
  const errors: string[] = [];
  for (const job of jobs) {
    // deno-lint-ignore no-explicit-any
    for (const st of (job.steps ?? []) as any[]) {
      if (/^(Set up job|Complete job|Post |Run actions\/checkout|Run denoland)/.test(st.name)) continue;
      const r = st.status !== "completed" ? (st.status === "in_progress" ? "running" : "waiting") : st.conclusion === "success" ? "passed" : st.conclusion === "skipped" ? "skipped" : "FAILED";
      if (st.status === "in_progress") current = st.name;
      parts.push(`${st.name}: ${r}`);
    }
    if (job.conclusion === "failure") {
      try {
        // deno-lint-ignore no-explicit-any
        const notes: any[] = await ghJson(`/check-runs/${job.id}/annotations`);
        for (const a of notes) if (a.annotation_level === "failure" || a.annotation_level === "warning") errors.push(String(a.message));
      } catch { /* annotations need an extra permission on some tokens; the log below covers it */ }
      try {
        const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/jobs/${job.id}/logs`, { headers: ghHeaders(), signal: AbortSignal.timeout(15000) });
        if (r.ok) {
          const lines = (await r.text()).split("\n").map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g"), "").trim());
          const keep = lines.filter((l) => /error|\bfailed\b|at file:|TS\d{4}|invalid|refused|denied|not found|exit code [1-9]/i.test(l) && !/^##\[group\]|continue-on-error|::error::|echo "/i.test(l));
          errors.push(...[...new Set(keep)].slice(0, 18));
        }
      } catch { /* no log */ }
    }
  }
  const error = [...new Set(errors)].join("\n").slice(0, 1800);
  return { steps: parts.join("; "), current, error };
}

/** Finds the automatic undo GitHub pushed after a failed deploy. */
async function findRevert(sha: string): Promise<string> {
  try {
    // deno-lint-ignore no-explicit-any
    const commits: any[] = await ghJson(`/commits?sha=${GH_BRANCH}&per_page=15`);
    const original = commits.find((c) => c.sha === sha)?.commit?.message ?? (await ghJson(`/commits/${sha}`))?.commit?.message ?? "";
    const first = String(original).split("\n")[0];
    const r = commits.find((c) => String(c.commit?.message ?? "").startsWith(`Revert "${first.slice(0, 60)}`) || String(c.commit?.message ?? "").includes(`This reverts commit ${sha}`));
    return r ? String(r.sha) : "";
  } catch {
    return "";
  }
}

type PortalDeploy = { status: "building" | "live" | "failed"; step?: string; steps?: string; error?: string; reverted_by?: string; at?: string };
async function portalDeploy(sha: string): Promise<PortalDeploy | null> {
  const { data } = await db.from("joshua_brain_config").select("value").eq("key", "portal_deploys").maybeSingle();
  try { return (JSON.parse(String(data?.value ?? "{}")) as Record<string, PortalDeploy>)[sha] ?? null; } catch { return null; }
}

async function trackDeploy(c: CodeChange) {
  const d = c.deploy as DeployInfo;
  const age = Date.now() - Date.parse(d.started_at);
  const touchesBrain = (c.files ?? []).some((f) => f.path === SELF_FILES.brain);
  const touchesPage = (c.files ?? []).some((f) => f.path === SELF_FILES.page);
  if (touchesBrain) {
    const what = d.kind === "undo" ? "the undo" : "it";
    const save = (text: string, patch: Partial<CodeChange>, deploy: Partial<DeployInfo>, touch = true) => note(c.id, text, { ...patch, deploy: { ...d, ...deploy } }, touch);
    const pd = await portalDeploy(d.sha);
    if (!pd || pd.status === "building") {
      if (!pd && age > 15 * 60_000) {
        await save(`the Portal never picked up ${what}`, d.kind === "undo" ? { status: "live", error: "The Portal never deployed the undo (is the Portal updater running?)" } : { status: "failed", error: "The Portal never picked it up (is the Portal updater running?)" }, { phase: "failed", done: true });
        return;
      }
      const phase = pd ? "running" : "queued";
      const step = pd?.step || (pd ? "building on the Portal" : "waiting for the Portal to pick it up");
      if (phase !== d.phase || step !== d.step) await save(`Portal update for ${d.sha.slice(0, 7)}: ${phase}, ${step}`, {}, { phase, step, steps: pd?.steps ?? "" }, false);
      return;
    }
    if (pd.status === "live") {
      await save(`the Portal built it and it passed the health check (${pd.steps ?? ""})`, d.kind === "undo" ? { status: "undone" } : { status: "live", error: null }, { phase: "passed", steps: pd.steps, done: true });
      return;
    }
    const why = `The Portal couldn't run it (${pd.steps || "failed"})${pd.error ? `. It said:\n${pd.error}` : ""}`;
    if (d.kind === "undo") {
      await save(`the undo failed on the Portal`, { status: "live", error: `${why}\nSo the change is still in place.` }, { phase: "failed", steps: pd.steps, error: pd.error, reverted_by: pd.reverted_by, done: true });
    } else {
      await save(`failed on the Portal${pd.reverted_by ? `; it was taken back off GitHub (${pd.reverted_by.slice(0, 7)})` : ""}; the running brain never changed`, { status: "rolled_back", error: why }, { phase: "failed", steps: pd.steps, error: pd.error, reverted_by: pd.reverted_by, done: true });
    }
    return;
  }
  const runs: GhRun[] = (await ghJson(`/actions/runs?head_sha=${d.sha}&per_page=10`))?.workflow_runs ?? [];
  const brainRun = runs.find((r) => BRAIN_RUN.test(r.name ?? ""));
  const pagesRun = runs.find((r) => PAGES_RUN.test(r.name ?? ""));
  const what = d.kind === "undo" ? "the undo" : "it";
  const save = (text: string, patch: Partial<CodeChange>, deploy: Partial<DeployInfo>, touch = true) => {
    ghActivity.at = 0; // GitHub changed: don't show an old snapshot
    return note(c.id, text, { ...patch, deploy: { ...d, ...deploy } }, touch);
  };

  // still going: note each new step (no announcement; it's in CONTEXT if he asks)
  const watching = [touchesBrain ? brainRun : undefined, touchesPage ? pagesRun : undefined].filter(Boolean) as GhRun[];
  const busy = watching.find((r) => r.status !== "completed");
  if (busy) {
    const det = await runDetails(busy).catch(() => ({ steps: "", current: "", error: "" }));
    const phase = busy.status === "in_progress" ? "running" : "queued";
    const step = det.current || (phase === "queued" ? "waiting for a GitHub runner" : "starting");
    if (phase !== d.phase || step !== d.step) {
      await save(`GitHub "${busy.name}" for ${d.sha.slice(0, 7)}: ${phase}${det.current ? `, now on "${det.current}"` : ""}`, {}, { phase, step, steps: det.steps, run_url: busy.html_url }, false);
    }
    return;
  }

  if (touchesBrain && brainRun) {
    const det = await runDetails(brainRun).catch(() => ({ steps: "", current: "", error: "" }));
    if (brainRun.conclusion === "success") {
      const msg = d.kind === "undo" ? "the undo deployed; the previous version is running again" : "deployed and passed the health check; LIVE";
      await save(`GitHub "${brainRun.name}" passed (${det.steps})`, d.kind === "undo" ? { status: "undone" } : { status: "live", error: null }, { phase: "passed", steps: det.steps, done: true, run_url: brainRun.html_url });
      console.log(`self-edit: ${msg}`);
      return;
    }
    const reverted = await findRevert(d.sha);
    const redeployed = /deployed again/i.test(det.error);
    const why = `GitHub's deploy failed (${det.steps || brainRun.conclusion})${det.error ? `. GitHub said:\n${det.error}` : ""}`;
    if (d.kind === "undo") {
      await save(`the undo failed to deploy${reverted ? `; GitHub took the undo back (${reverted.slice(0, 7)})` : ""}`, { status: "live", error: `${why}\nSo the change is still in place.` }, { phase: "failed", steps: det.steps, error: det.error, reverted_by: reverted, done: true, run_url: brainRun.html_url });
    } else {
      await save(
        `deploy failed${reverted ? `; GitHub automatically took it back off GitHub (${reverted.slice(0, 7)})` : ""}${redeployed ? " and redeployed the last working version" : "; the running brain never changed"}`,
        { status: "rolled_back", error: why },
        { phase: "failed", steps: det.steps, error: det.error, reverted_by: reverted, done: true, run_url: brainRun.html_url },
      );
    }
    return;
  }

  if (touchesPage && pagesRun) {
    if (pagesRun.conclusion === "success") {
      await save(`GitHub Pages published the page (${d.sha.slice(0, 7)})`, d.kind === "undo" ? {} : { status: "live", error: null }, { phase: "passed", done: true, run_url: pagesRun.html_url });
    } else {
      const det = await runDetails(pagesRun).catch(() => ({ steps: "", current: "", error: "" }));
      await save(`GitHub Pages failed to publish ${what}`, d.kind === "undo" ? { error: `the undo is on GitHub but the site didn't update: ${det.error || pagesRun.conclusion}` } : { status: "failed", error: `it's on GitHub but GitHub Pages couldn't publish it: ${det.error || pagesRun.conclusion}` }, { phase: "failed", error: det.error, done: true, run_url: pagesRun.html_url });
    }
    return;
  }

  // nothing has started for this commit
  if (!touchesBrain && age > 3 * 60_000) {
    await save("no GitHub Pages build ran for it, so the page is served straight from the repo", d.kind === "undo" ? {} : { status: "live", error: null }, { phase: "no_build", done: true });
  } else if (touchesBrain && age > 15 * 60_000) {
    await save(`GitHub never started deploying ${what}`, d.kind === "undo" ? { status: "live", error: "GitHub never deployed the undo (is the deploy workflow there?)" } : { status: "failed", error: "GitHub never started deploying it (is the deploy workflow set up?)" }, { phase: "failed", done: true });
  }
}

const recon = { runId: 0, brain: new Map<string, string>() };
/** A change GitHub took back can still go live later (a hand-run deploy, a re-run): notice it. */
async function reconcileDeploys() {
  return; // on the Portal, deploy results come from the Portal updater, not GitHub Actions
  const since = new Date(Date.now() - 3 * 864e5).toISOString();
  const { data } = await db.from("joshua_code_changes").select("*").in("status", ["rolled_back", "failed"]).not("commit_sha", "is", null).gte("updated_at", since).limit(5);
  const rows = ((data ?? []) as CodeChange[]).filter((c) => c.files?.some((f) => f.path === SELF_FILES.brain));
  if (!rows.length) return;
  const runs: GhRun[] = (await ghJson(`/actions/runs?branch=${GH_BRANCH}&per_page=15`))?.workflow_runs ?? [];
  const last = runs.find((r) => BRAIN_RUN.test(r.name ?? "") && r.status === "completed" && r.conclusion === "success");
  if (!last?.head_sha || last.id === recon.runId) return;
  recon.runId = last.id;
  let brain = recon.brain.get(last.head_sha);
  if (brain === undefined) {
    brain = (await ghFile(SELF_FILES.brain, last.head_sha)) ?? "";
    recon.brain.clear();
    recon.brain.set(last.head_sha, brain);
  }
  for (const c of rows) {
    const f = c.files!.find((x) => x.path === SELF_FILES.brain)!;
    if (brain === f.after) {
      await note(c.id, `it went LIVE after all: a later "${last.event === "workflow_dispatch" ? "run by hand" : last.event}" deploy of ${last.head_sha.slice(0, 7)} passed with this exact code`, { status: "live", error: null });
    }
  }
}

/** Watches every push Joshua made until GitHub finishes with it. */
async function checkDeploys() {
  if (!SELF_OK) return;
  const since = new Date(Date.now() - 864e5).toISOString();
  const { data } = await db.from("joshua_code_changes").select("*").in("status", ["published", "undone", "live", "rolled_back", "failed"]).gte("updated_at", since).limit(10);
  for (const c of (data ?? []) as CodeChange[]) {
    // changes published before tracking existed
    if (!c.deploy && c.status === "published" && c.commit_sha) c.deploy = { sha: c.commit_sha, kind: "publish", phase: "waiting", started_at: c.updated_at };
    if (!c.deploy || c.deploy.done) continue;
    try {
      await trackDeploy(c);
    } catch (e) {
      console.error("self-edit: couldn't check the deploy", e instanceof Error ? e.message : e);
    }
  }
  await reconcileDeploys().catch((e) => console.error("self-edit: couldn't reconcile deploys", e instanceof Error ? e.message : e));
  await sweepStaleDrafts();
}

/** A ready change whose files changed on GitHub since (newer code was uploaded) can't be published; set it aside so he doesn't think it's waiting. */
let outdatedCheckedAt = 0;
const readyFits = new Map<string, number>(); // change id → when it was last checked and still fit the current code
async function sweepOutdatedReady() {
  if (Date.now() - outdatedCheckedAt < 120_000) return;
  outdatedCheckedAt = Date.now();
  const { data } = await db.from("joshua_code_changes").select("id,files,request").eq("status", "ready").limit(5);
  const ready = (data ?? []) as Pick<CodeChange, "id" | "files" | "request">[];
  if (!ready.length) return;
  const head = await ghHead();
  for (const c of ready) {
    const moved: string[] = [];
    for (const f of c.files ?? []) if ((await ghFile(f.path, head)) !== f.before) moved.push(f.path);
    if (!moved.length) readyFits.set(c.id, Date.now());
    if (moved.length) {
      await note(c.id, `set aside: ${moved.join(" and ")} changed on GitHub after this was written (newer code was uploaded), so it can't be published as is`, {
        status: "declined",
        error: "out of date: newer code was uploaded to GitHub after you wrote this, so it was set aside. Look at what's live now before offering it again.",
      });
    }
  }
}

/** A draft whose background job was stopped partway shouldn't hang forever. */
async function sweepStaleDrafts() {
  const { data } = await db.from("joshua_code_changes").select("id").eq("status", "drafting").lt("updated_at", new Date(Date.now() - 6 * 60_000).toISOString()).limit(5);
  for (const c of (data ?? []) as { id: string }[]) {
    await note(c.id, "stopped partway: the background job ended before the coding model finished (the last HISTORY line shows where)", {
      status: "failed",
      error: OUT_OF_TIME,
    });
  }
}

/** The repo's latest commits and workflow runs, so Joshua knows what happened on GitHub (including things he didn't do). */
async function githubActivity(): Promise<string> {
  if (Date.now() - ghActivity.at < 60_000) return ghActivity.text;
  try {
    // deno-lint-ignore no-explicit-any
    const [commits, runs] = await Promise.all([ghJson(`/commits?sha=${GH_BRANCH}&per_page=6`) as Promise<any[]>, ghJson(`/actions/runs?per_page=6`)]);
    const ago = (iso?: string) => (iso ? `${describeGap(Date.now() - Date.parse(iso))} ago` : "");
    const lines = ["GITHUB RIGHT NOW (your repo; newest first):", "Commits:"];
    for (const c of commits) lines.push(`- ${String(c.sha).slice(0, 7)} by ${c.commit?.author?.name ?? "?"}, ${ago(c.commit?.author?.date)}: ${String(c.commit?.message ?? "").split("\n")[0].slice(0, 110)}`);
    lines.push("Workflow runs:");
    for (const r of (runs?.workflow_runs ?? []) as GhRun[]) {
      lines.push(`- "${r.name}" (${r.event === "workflow_dispatch" ? "run by hand" : r.event}) on ${String(r.head_sha).slice(0, 7)}, ${ago(r.created_at)}: ${r.status === "completed" ? r.conclusion : r.status}`);
    }
    ghActivity.text = lines.join("\n");
  } catch (e) {
    ghActivity.text = `GITHUB RIGHT NOW: couldn't reach GitHub (${e instanceof Error ? e.message : e}).`;
  }
  ghActivity.at = Date.now();
  return ghActivity.text;
}

const CHANGE_ASK = /\b(deploy\w*|rolled? ?back|revert\w*|diff|commit\w*|github|workflow|push(ed)?|publish\w*|undo)\b|\b(the|that|your|last|latest|recent) (code |)(change|edit|update|fix)e?s?\b|\bhow (did|was|were) (you|it|that) (write|written|made|built|go|going)|\b(did|does|is) (it|that|the change) (pass|fail|work|live|deployed?)\b/i;

async function codeChangesContext(userText = ""): Promise<{ text: string; untold: { id: string; status: string }[] }> {
  if (!SELF_OK) return { text: "", untold: [] };
  const since = new Date(Date.now() - 2 * 864e5).toISOString();
  const { data: active } = await db.from("joshua_code_changes").select("id").in("status", ["published", "undone"]).gte("updated_at", since).limit(3);
  const asked = CODE_CUE.test(userText) || CHANGE_ASK.test(userText);
  await Promise.race([sweepOutdatedReady().catch((e) => console.error("self-edit: couldn't check ready changes", e instanceof Error ? e.message : e)), new Promise((r) => setTimeout(r, 6000))]);
  // fresh status when something is deploying or he asks
  if ((active ?? []).length || asked) await Promise.race([checkDeploys(), new Promise((r) => setTimeout(r, 8000))]);
  const { data } = await db.from("joshua_code_changes").select("*")
    .gte("updated_at", since).order("updated_at", { ascending: false }).limit(5);
  const rows = (data ?? []) as CodeChange[];
  const writing = rows.filter((c) => c.status === "drafting" || c.status === "ready");
  const nowLine = writing.length
    ? `RIGHT NOW you have exactly ${writing.length} change${writing.length === 1 ? "" : "s"} in progress: ${writing.map((c) => `"${c.request.slice(0, 80)}" (${c.status === "ready" ? "READY" : "being written"})`).join(", ")}. Nothing else is in progress or queued, whatever earlier replies said.`
    : "RIGHT NOW no change to your code is being written or waiting. If an earlier reply said one was in progress or queued, that was wrong: say so, and start it with a CODE line if he still wants it.";
  if (!rows.length && !asked) return { text: `YOUR CODE CHANGES: ${nowLine}`, untold: [] };
  const say: Record<string, string> = {
    drafting: "you're still writing it",
    ready: "READY and publishing itself now",
    failed: "it didn't work",
    declined: "set aside (he said no, or it went out of date); it won't be published",
    published: "pushed to GitHub; GitHub is checking and deploying it now",
    live: "LIVE now (GitHub's checks passed)",
    rolled_back: "it FAILED on GitHub, so it was taken back; your last working version is what's running, nothing is broken",
    undone: "undone; the previous version is back",
  };
  const ago = (iso: string) => `${describeGap(Date.now() - Date.parse(iso))} ago`;
  const lines = [
    "YOUR CODE CHANGES (changes to your own code that you made for him, newest first; HISTORY is your own record of how you wrote, pushed and deployed each one, so you know exactly what happened. Only say a change is live if it says LIVE):",
  ];
  const untold: { id: string; status: string }[] = [];
  rows.forEach((c, n) => {
    const fresh = c.told_status !== c.status;
    const quiet = c.status === "drafting" || c.status === "published"; // nothing new to tell him yet
    if (fresh && !quiet) untold.push({ id: c.id, status: c.status });
    const d = c.deploy;
    const deploying = d && !d.done ? ` GitHub: ${d.phase}${d.step ? `, on step "${d.step}"` : ""}${d.steps ? ` (${d.steps})` : ""}.` : "";
    lines.push(
      `- ${fresh && !quiet ? "NEW, not told yet: " : ""}"${c.request.slice(0, 160)}" (${c.target}, started ${ago(c.created_at)}${c.commit_sha ? `, commit ${c.commit_sha.slice(0, 7)}` : ""}): ${say[c.status] ?? c.status}.${deploying}` +
        `${c.status === "ready" && readyFits.has(c.id) ? ` Checked against GitHub ${ago(new Date(readyFits.get(c.id)!).toISOString())}: the files it changes (${(c.files ?? []).map((f) => f.path).join(", ")}) haven't changed since you wrote it, so it fits the current code and publishing wouldn't undo anything ${OWNER_NAME} uploaded.` : ""}` +
        `${c.summary ? ` What it does: ${c.summary}` : ""}${c.files?.length ? ` Files: ${diffStats(c.files)}.` : ""}${c.error ? ` What went wrong: ${c.error}` : ""}` +
        `${c.status === "live" && c.files?.some((f) => f.path === SELF_FILES.page) ? " Page changes show after he reloads the page." : ""}` +
        `${c.status === "rolled_back" || c.status === "failed" ? " If he wants, offer to try again: start a new CODE request that says what went wrong so the fix avoids it." : ""}`,
    );
    const t = (c.trail ?? []).slice(n === 0 || asked ? -12 : -4);
    if (t.length) lines.push(`  HISTORY: ${t.map((x) => `[${localTime(new Date(x.at), false)}] ${x.text}`).join(" | ")}`);
    if (asked && n < 2 && c.files?.length) {
      for (const f of c.files) lines.push(`  THE CODE (${f.path}; - removed, + added; only explain it in plain words unless he asks for code):\n${lineDiff(f.before, f.after, n === 0 ? 2500 : 900).text}`);
    }
  });
  lines.push(nowLine);
  if (asked) lines.push("", await githubActivity());
  return { text: lines.join("\n"), untold };
}

async function markCodeTold(list: { id: string; status: string }[]) {
  for (const c of list) await db.from("joshua_code_changes").update({ told_status: c.status }).eq("id", c.id);
}

async function runCodeCommands(cmds: { action: string; arg: string; target: string }[]) {
  // A yes can't arrive in the same reply that asks for the change: Chris has to hear it first.
  const drafting = cmds.some((c) => c.action === "edit");
  for (const c of cmds) {
    if (drafting && c.action === "ok") {
      console.error("self-edit: ignored CODE_OK in the same reply as a new change");
      continue;
    }
    if (c.action === "edit" && c.arg) await draftChange(c.arg, c.target);
    else if (c.action === "ok") await publishChange();
    else if (c.action === "no") await declineChange();
    else if (c.action === "undo") await undoChange();
  }
}

const CODE_TOOL = `EDITING YOUR OWN CODE
You can change your own code: your page (index.html: how you look and behave in the browser) and your brain (supabase/functions/joshua-owner/index.ts: memory, ${AGENT_NAME}, Spotify, video, everything you do).
- To start a change, put this as the FIRST line of your reply, on its own line (hidden, never spoken), then say briefly that you're working on it:
CODE|<page, brain or both>|<exactly what he wants changed, specific and complete>
  page = anything he sees or hears in the browser: colors, the orb, glow, captions, buttons, cards, layout, animation, the camera view, the mic. brain = memory, what you know, ${AGENT_NAME}, Spotify, how you think and reply. Not sure: both.
  A coding model writes it in the background; that takes a minute or two.
- Only say you're working on a change if you wrote the CODE line in that same reply. A change that isn't listed in CONTEXT's YOUR CODE CHANGES was never started (for example, he cut you off before you wrote it): don't pretend it's in progress; tell him and start it now.
- A change publishes itself as soon as it's written: you don't need his yes. When CONTEXT shows it was pushed or is LIVE, tell him in plain words what changed (no code). If he doesn't like it, CODE_UNDO takes it back.
- If he wants to drop a change that isn't published yet ("delete it", "cancel that", "scrap it", "never mind"), add: CODE_NO
- If he wants a change that's already LIVE taken back ("undo that", "put it back"), add: CODE_UNDO. Only for one that says LIVE or pushed; never for a READY one.
- If he asks whether a READY change is out of date (he uploaded newer code since), look at its "checked against GitHub" note in CONTEXT and tell him what it says. Publishing can never overwrite his newer code: it's refused if the file changed since you wrote it.
- Page changes show up after he reloads the page (about a minute). Brain changes take a couple of minutes; GitHub checks them and puts the old version back automatically if anything breaks.
- You track every change yourself. CONTEXT's YOUR CODE CHANGES has each change's HISTORY (which coding model wrote it, every attempt and why one was rejected, the safety checks, the commit, each GitHub step as it runs, and whether it passed or failed with GitHub's own error), and when he asks about it, THE CODE itself and what's happening on GitHub. Use it: say exactly where things stand ("GitHub is on the deploy step", "it failed the type check: ..."), never guess, and never say a change is live unless it says LIVE.
- If a change failed, tell him why in plain words and offer to try again; your new CODE request should say what went wrong last time.`;

// ----- Reading the whole Google Sheet (every tab)
type SheetTab = { name: string; rows: number; cols: number; header: string[]; firstRow: number; values: string[][] };
type SheetDump = { title: string; url: string; tabs: SheetTab[] };
const SHEET_CUE = /\b(sheets?|spreadsheets?|tabs?|rows?|columns?|cells?|google doc)\b/i;
const sheetCache = { at: 0, data: null as SheetDump | null, error: "", running: null as Promise<SheetDump | null> | null };

function readSheet(): Promise<SheetDump | null> {
  if (sheetCache.data && Date.now() - sheetCache.at < 30_000) return Promise.resolve(sheetCache.data);
  if (sheetCache.running) return sheetCache.running;
  sheetCache.running = (async () => {
    try {
      const r = await fetch(EMAIL_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ secret: EMAIL_SECRET, action: "read" }),
        redirect: "follow",
        signal: AbortSignal.timeout(25000),
      });
      const text = await r.text();
      let out: { ok?: boolean; error?: string; title?: string; url?: string; tabs?: SheetTab[] };
      try {
        out = JSON.parse(text);
      } catch {
        sheetCache.error = "the Google script didn't answer properly";
        return sheetCache.data;
      }
      if (!out.ok || !Array.isArray(out.tabs)) {
        sheetCache.error = out.error ? String(out.error) : "the Google script needs the new version that can read the whole sheet";
        return sheetCache.data;
      }
      sheetCache.data = { title: out.title ?? "the sheet", url: out.url ?? "", tabs: out.tabs };
      sheetCache.at = Date.now();
      sheetCache.error = "";
      return sheetCache.data;
    } catch {
      sheetCache.error = "the Google script didn't answer in time";
      return sheetCache.data;
    } finally {
      sheetCache.running = null;
    }
  })();
  return sheetCache.running;
}

async function sheetContext(userText: string, recent: Turn[]): Promise<string> {
  if (!EMAIL_OK || !userText) return "";
  const recentText = recent.slice(-2).map((t) => t.content).join(" ");
  const aboutSilas = AGENT_CUE.test(userText);
  const asked = aboutSilas || SHEET_CUE.test(userText) || (SHEET_CUE.test(recentText) && /\?|\b(what|which|how|show|read|find|check|look)\b/i.test(userText));
  // While a task is still waiting on Silas, look through the whole Sheet for his answer on any turn.
  const waiting = (await recentTasks()).filter((t) => t.status === "sent" || t.status === "sending");
  if (!asked && !waiting.length) return "";
  const d = await Promise.race([readSheet(), new Promise<null>((r) => setTimeout(() => r(null), 12000))]);
  const head = "THE GOOGLE SHEET (you can read the whole spreadsheet):";
  if (!d && !asked) return "";
  if (!d) return `${head}\n- You tried to read it just now but couldn't (${sheetCache.error || "it took too long"}). Say so plainly; don't guess what it says.`;
  const q = codeWords(`${userText} ${recentText} ${waiting.map((t) => `${t.subject} ${t.body ?? ""}`).join(" ")}`);
  const lowerQ = userText.toLowerCase();
  const clip = (v: string, n = 300) => (v.length > n ? `${v.slice(0, n)}…` : v);
  const lines = [
    head,
    `Spreadsheet "${d.title}" has ${d.tabs.length} tab(s). Talk about it naturally; read out exact cells only when ${OWNER_NAME} asks.${sheetCache.error ? ` (Latest read failed, this may be slightly old: ${sheetCache.error}.)` : ""}`,
    `${AGENT_NAME} answers your emails in this Sheet (usually column G of "Joshua Emails", but it may write anywhere). Look through it yourself for ${AGENT_NAME}'s answers.`,
  ];
  if (waiting.length) {
    lines.push(
      `Still waiting on ${AGENT_NAME} for: ${waiting.map((t) => `"${t.subject}" (task id ${t.id})`).join(", ")}. If any row below is clearly ${AGENT_NAME}'s answer to one of these, treat it as the reply: tell ${OWNER_NAME} what happened yourself, in a short casual sentence, without waiting to be asked. If nothing here answers it, don't claim it's done.`,
    );
  }
  let budget = 14000;
  for (const tab of d.tabs) {
    const header = tab.header.map((h, i) => h.trim() || `Column ${String.fromCharCode(65 + (i % 26))}`);
    lines.push("", `Tab "${tab.name}": ${Math.max(0, tab.rows - 1)} rows below the header, ${tab.cols} columns: ${header.join(" | ")}`);
    const named = lowerQ.includes(tab.name.toLowerCase());
    const scored = tab.values.map((row, i) => {
      const w = codeWords(row.join(" "));
      let score = 0;
      for (const x of q) if (w.has(x)) score++;
      return { row, n: tab.firstRow + i, score };
    });
    const latest = scored.slice(-(named ? 25 : 8));
    const relevant = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 25);
    const pick = new Map<number, (typeof scored)[number]>();
    for (const x of [...relevant, ...latest]) pick.set(x.n, x);
    for (const x of [...pick.values()].sort((a, b) => a.n - b.n)) {
      const cells = x.row.map((v, i) => (v.trim() ? `${header[i] ?? `Column ${i + 1}`}: ${clip(v.replace(/\s+/g, " "))}` : "")).filter(Boolean);
      if (!cells.length) continue;
      const line = `  Row ${x.n}: ${cells.join("; ")}`;
      if ((budget -= line.length) < 0) break;
      lines.push(line);
    }
    if (budget < 0) {
      lines.push("  (more rows exist; ask what to look for)");
      break;
    }
  }
  return lines.join("\n");
}

const TASK_RECOVERY = `You check whether Joshua, a voice assistant, promised to send a task to ${AGENT_NAME}, the AI on his virtual machine.
You get what ${OWNER_NAME} said and what Joshua replied.
If Joshua's reply tells ${OWNER_NAME} he is sending, asking, telling or having ${AGENT_NAME} do something (or says it's on its way), output exactly one line:
EMAIL|<short subject>|<the complete task for ${AGENT_NAME}, written from ${OWNER_NAME}'s request with every detail he gave, and what answer is needed back>
If Joshua is only asking a question, waiting for details, talking about an earlier task, or not sending anything, output only NONE.`;
const PROMISED_TASK =
  /\b(send|sending|sent|ask|asking|asked|tell|telling|told|have|having|get|getting|let|letting|pass|passing|passed|forward|on it|on its way|right away)\b/i;

/** Joshua said he'd have Silas do something but wrote no EMAIL line: write and send the task anyway. */
async function recoverTask(userText: string, reply: string) {
  const out = await llm(
    [{ role: "system", content: TASK_RECOVERY }, { role: "user", content: `${OWNER_NAME}: ${userText}\nJoshua: ${reply}` }],
    { models: MEMORY_MODELS, maxTokens: 500, temperature: 0 },
  );
  const { emails } = splitReply(out);
  if (!emails.length) {
    console.log(`task check: Joshua mentioned ${AGENT_NAME} but wasn't sending anything`);
    return;
  }
  console.log("task recovered from a reply without an EMAIL line:", emails[0].subject);
  await sendAgentEmail(emails[0]);
}

// ----- Learning from him on the Portal alone. The small model made things up when asked to write memories ("values persistence
// in his journey" for "I've been learning guitar"), so his program picks out lasting things and keeps them in his own words.
const LASTING = [
  /\bi(?:'m| am) (?:really |also |still )?(?:trying to|learning|starting|moving|getting (?:a|married|my)|working on|working at|allergic|from|scared of|planning|saving|training|studying|into)\b/i,
  /\bi(?:'ve| have) been \w+ing\b/i,
  /\bi (?:really |just |always |never |usually |also |absolutely )*(?:like|love|hate|can'?t stand|prefer|enjoy|want to (?!know|talk|hear|see|ask|listen|play|go to bed)|work (?:at|for|as|in)|live|start(?:ed)? (?:my|a|at|working|school)|quit|moved|got (?:a|the|my) (?!lot|minute|second|question)|bought|collect|study|grew up)\b(?! (?:it|that|this|you|them|to know|to talk)\b)/i,
  /\bmy (?:(?!alarm|timer|music|volume|screen|phone)[\w']+ ){0,3}(?:mom|mother|dad|father|sister|brother|wife|husband|girlfriend|boyfriend|partner|son|daughter|kids?|friend|cousin|aunt|uncle|grandma|grandpa|boss|dog|cat|job|birthday|favorite|car|house|band|name)\b[^?]{0,60}\b(?:is|are|was|has|just|likes?|loves?|hates?|lives?|works?|moved|started|got|died|passed|turns?|named|called)\b/i,
];
const NOT_NEWS = /\?|^(?:(?:hey|okay|ok|so|joshua)[, ]+)*(?:what|who|when|where|why|how|which|do|does|did|can|could|would|will|is|are|was|were|should|have you|play|set|turn|stop|show|tell|ask|search|remind|open|call|remember)\b|\b(?:just kidding|i'?m joking|hypothetically|pretend|what if)\b/i;
const SOON = /\b(?:today|tonight|tomorrow|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|next|last|this (?:week|month|year)|ago|just)\b/i;
function lastingWords(userText: string): string | null {
  const t = userText.replace(/\s+/g, " ").trim();
  const n = t.split(" ").length;
  return n >= 4 && n <= 45 && !NOT_NEWS.test(t) && LASTING.some((re) => re.test(t)) ? t : null;
}
async function learnFromHim(userText: string) {
  const said = lastingWords(userText);
  if (!said) return;
  const when = SOON.test(said) ? ` (said on ${new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: TZ })})` : "";
  await applyMemoryOps([{ kind: "fact", importance: 6, emotion: null, about: null, content: `${OWNER_NAME} told you: "${said}"${when}` }], []);
  console.log("learned something new about him, in his own words");
}
function afterReply(userText: string, reply: string, raw: string, mem: Ranked, turns: Turn[], ctx: Prepared) {
  if (mainAI === "local" && openRouterOff()) { // everything below asks a bigger model; what he was asked to do is already done
    background(learnFromHim(userText).then(whenQuiet).then(() => backfillEmbeddings(4)));
    return;
  }
  const { remember, forget, emails, spotify: spotifyCmds, code: codeCmds, computer } = splitReply(raw);
  if (computer.length) {
    if (VM_OK) background(queueComputerTasks(computer));
    else console.error("computer task NOT queued: Joshua's computer isn't set up (run vm-setup.sh)");
  }
  if (codeCmds.length) {
    console.log(`self-edit: ${codeCmds.map((c) => c.action === "edit" ? `change requested (${c.target})` : c.action).join(", ")}`);
    if (SELF_OK) background(runCodeCommands(codeCmds));
    else console.error("self-edit NOT run: Joshua's GitHub token isn't set on the Portal (JOSHUA_GITHUB_TOKEN in ~/joshua/.env)");
  } else if (SELF_OK && CODE_CLAIM.test(reply)) {
    // he said he's working on a change but never wrote the CODE line: make it true
    background(recoverCode(userText, reply, turns));
  }
  if (spotifyCmds.length) {
    console.log(`spotify command in Joshua's reply: ${spotifyCmds.map((c) => [c.action, c.arg, c.kind].filter(Boolean).join(" ")).join("; ")}`);
    if (SPOTIFY_OK) background(runSpotifyCommands(spotifyCmds));
    else console.error("spotify command NOT run: Spotify isn't set up on the Portal");
  } else if (SPOTIFY_OK && !emails.length && MUSIC_ASK.test(userText)) {
    console.log("music request but no SPOTIFY line in Joshua's reply; working it out from what was said");
    background(recoverSpotify(userText, reply));
  }
  if (!EMAIL_OK && emails.length) console.error("task NOT sent: the Google script URL or secret isn't set on the Portal");
  if (EMAIL_OK && emails.length) {
    console.log(`task found in Joshua's reply: "${emails[0].subject}"`);
    background(Promise.all(emails.map(async (e) => (await musicEmailToSpotify(e)) || sendAgentEmail(e))));
  } else if (EMAIL_OK && new RegExp(`\\b(${AGENT_NAME}|agent)\\b`, "i").test(reply) && PROMISED_TASK.test(reply)) {
    background(recoverTask(userText, reply));
  }
  const usedIds = shownMemories(mem).map((m) => m.id);
  background(
    (async () => {
      await whenQuiet();
      if (usedIds.length) await db.rpc("joshua_touch_memories", { ids: usedIds });
      await applyMemoryOps(remember, forget);
      await extractMemories(userText, reply, turns.slice(-6), [...mem.core, ...mem.pinned, ...mem.life, ...mem.threads, ...mem.relevant], ctx.people);
      await maybeSummarize();
      await maybeRecaps();
      await maybeReflect();
      await backfillEmbeddings(16);
    })(),
  );
}

async function handleChat(body: Body, ctx: Promise<Prepared>) {
  const userText = latestUserText(body);
  const [prepared, keyword, semantic] = await Promise.all([ctx, searchRecords(userText), semanticInTime(userText, ctx)]);
  const found = mergeFound(keyword, semantic);
  const [codeInfo, selfInfo, agent, sheetInfo, spotifyInfo, glitchInfo, awareInfo, shown] = await Promise.all([
    codeContext(userText, prepared.turns),
    selfContext(userText),
    agentContext(userText),
    sheetContext(userText, prepared.turns),
    spotifyContext(userText, prepared.turns),
    glitchContext(userText).catch(() => ""),
    selfAwareness(userText, prepared.turns).catch((e) => (console.error("self-awareness failed", e), "")),
    codeView(userText).catch(() => null),
  ]);
  const { messages, mem, turns } = composeTurn(
    prepared,
    userText,
    str(body.systemPrompt, 1000),
    found,
    [shown ? codeViewNote(shown) : "", awareInfo, selfInfo, glitchInfo, agent.text, spotifyInfo, sheetInfo, codeInfo].filter(Boolean).join("\n\n"),
    semantic.sims,
  );
  await addTurn("user", userText);
  let raw = await llm(messages, { penalties: true });
  // he searched his code: run it and let him answer from the results
  const extra: ChatMsg[] = [];
  let used = 0;
  for (let n = 0; n < 3; n++) {
    const q = pendingTool(`${raw}\n`, n); // the line may be the very last thing, with no line break
    if (!q) break;
    // keep what he wrote up to and including that lookup line
    const lines = raw.split("\n");
    let seen = -1, upto = raw.length;
    for (let i = 0, pos = 0; i < lines.length; pos += lines[i].length + 1, i++) {
      if (/^[\s*_`"'>-]*(SEARCH|WEB|WEATHER)\s*\|/.test(lines[i]) && (lines[i].includes("SEARCH") ? SELF_OK : true) && ++seen === n) {
        upto = pos + lines[i].length + 1;
        break;
      }
    }
    const cut = raw.slice(0, upto).replace(/\n?$/, "\n");
    // the part he wrote since the last lookup
    extra.push({ role: "assistant", content: cut.slice(used) }, { role: "user", content: toolNote(q, await runTool(q)) });
    used = cut.length;
    raw = cut + (await llm([...messages, ...extra], { penalties: true }));
  }
  if (promisedLookup(raw.slice(used)) && !pendingTool(`${raw}\n`, 0)) {
    console.log("he promised a lookup without writing one; giving him the chance to do it");
    const said = raw.replace(/\n?$/, "\n");
    const more = [...extra, { role: "assistant", content: said.slice(used) }, { role: "user", content: LOOKUP_NUDGE }] as ChatMsg[];
    raw = said + (await llm([...messages, ...more], { penalties: true }));
    const q = pendingTool(`${raw.slice(said.length)}\n`, 0);
    if (q) {
      const head = raw.slice(0, said.length);
      const tail = raw.slice(said.length);
      const cutAt = tail.search(/\n|$/);
      const line = tail.slice(0, cutAt + 1).replace(/\n?$/, "\n");
      more.push({ role: "assistant", content: line }, { role: "user", content: toolNote(q, await runTool(q)) });
      raw = head + line + (await llm([...messages, ...more], { penalties: true }));
    }
  }
  let { text } = splitReply(raw);
  if (!text) text = silentReplyFallback(raw);
  if (!text) throw new HttpError(502, "empty_text_reply", "Joshua did not return a reply.");
  await addTurn("assistant", text);
  afterReply(userText, text, raw, mem, turns, prepared);
  background(markTold(agent.newIds));
  background(markCodeTold(agent.codeTold ?? []));
  const voice = body.voice === true ? await speak(text) : {};
  return { reply: text, ...voice, ...(shown ? { code: shown } : {}) };
}

/**
 * Streaming reply: sends newline-delimited JSON events as Joshua "talks".
 *   {"t":"text","text":"…"}     next sentence, for the caption
 *   {"t":"audio","audio":"…"}   that sentence in Alok's voice (base64 mp3), always in order
 *   {"t":"voice_error","message":"…"}
 *   {"t":"done","reply":"…"} / {"t":"error","code":"…","error":"…"}
 */
// ---------------------------------------------------------------------------
// Live video: while his camera is on, each message carries the last few seconds of frames
// ---------------------------------------------------------------------------
const FRAME_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
function readFrames(body: Body): string[] {
  const list = Array.isArray(body.frames) ? body.frames : [];
  const out: string[] = [];
  let total = 0;
  for (const f of list.slice(-4)) {
    if (typeof f !== "string" || !FRAME_RE.test(f) || f.length > 300_000) continue;
    if ((total += f.length) > 800_000) break;
    out.push(f);
  }
  return out;
}

const VIDEO_NOTE = `LIVE VIDEO: ${OWNER_NAME} is on a live video call with you, like FaceTime. Your eyes (a vision system watching his camera) tell you what's in view right now, under WHAT YOU SEE. Treat it as what you're seeing with your own eyes.
- Use it the way a friend on FaceTime would: react to what you see when it matters (he holds something up, asks "what's this?", his expression, what he's wearing, where he is), and otherwise just talk normally.
- Don't describe the scene every turn, and never mention "the description", "your eyes", "image", "frame" or "camera feed": you're just watching live.
- Only claim what WHAT YOU SEE actually says. If it says it's unclear (dark, blurry, out of view), say you can't quite make it out.`;

const EYES_PROMPT = `You are the eyes of Joshua, a voice companion on a live video call with ${OWNER_NAME}. Joshua himself can't see; he only gets your words. Look at the camera frames (oldest first; the last one is right now) and describe what's in view for him.
- Cover what matters: ${OWNER_NAME} (expression, mood, what he's doing, what he's holding or showing, what he's wearing), anyone else, notable objects, readable text, the setting, and what changed or moved across the frames.
- Focus first on whatever relates to what ${OWNER_NAME} just said.
- Be factual and specific (colors, brands, names on labels, counts). Say plainly if something is unclear, too dark, blurry or out of frame. Never guess identities of strangers.
- Plain sentences, at most 120 words. No greeting, no advice, no reply to ${OWNER_NAME}.`;

/** The vision model looks at the frames and describes them; Joshua's own model does the talking. */
async function describeFrames(frames: string[], said: string): Promise<string> {
  const text = said ? `${OWNER_NAME} just said: "${said.slice(0, 400)}"` : "Nobody is talking. Describe what's in view and what just changed.";
  const msgs: WireMsg[] = [
    { role: "system", content: EYES_PROMPT },
    { role: "user", content: [{ type: "text", text }, ...frames.map((url) => ({ type: "image_url" as const, image_url: { url } }))] },
  ];
  const raw = await withVisionModel((models) => llm(msgs, { models, maxTokens: 700, temperature: 0.2, claude: true }));
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim().slice(0, 1500);
}

// Which model sees the video: his own setting (JOSHUA_VISION_MODEL), else his chat model, else free
// image-capable models found on OpenRouter's public list. The one that works is remembered.
type OrModel = { id: string; context_length?: number; pricing?: { prompt?: string; completion?: string }; architecture?: { input_modalities?: string[]; output_modalities?: string[] } };
const vision = { found: [] as string[], at: 0, good: "", bad: new Map<string, number>() };
const VISION_PREFER = [/gemini/i, /llama-4/i, /qwen.*(vl|omni)|qwen3/i, /gemma-3|gemma/i, /mistral-small|pixtral/i, /kimi|glm.*v/i, /nemotron.*(vl|omni)/i];

async function discoverVisionModels(): Promise<string[]> {
  if (CLAUDE) return []; // Claude can see
  if (vision.found.length && Date.now() - vision.at < 6 * 3600_000) return vision.found;
  try {
    if (openRouterOff()) throw new Error("OpenRouter is turned off");
    const r = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(8000) });
    const list = ((await r.json())?.data ?? []) as OrModel[];
    const free = list.filter((m) =>
      (m.id.endsWith(":free") || (m.pricing?.prompt === "0" && m.pricing?.completion === "0")) &&
      (m.architecture?.input_modalities ?? []).includes("image") && (m.architecture?.output_modalities ?? ["text"]).includes("text")
    );
    const rank = (m: OrModel) => {
      const i = VISION_PREFER.findIndex((re) => re.test(m.id));
      return (i < 0 ? 50 : i) * 1e7 - Math.min(m.context_length ?? 0, 9e6);
    };
    vision.found = free.sort((a, b) => rank(a) - rank(b)).map((m) => m.id).slice(0, 6);
    vision.at = Date.now();
    console.log(`free models that can see: ${vision.found.join(", ") || "none found"}`);
  } catch (e) {
    console.error("couldn't load OpenRouter's model list", e instanceof Error ? e.message : e);
  }
  return vision.found;
}

/** Runs a request with the first model that can see; tries the next on a refusal. */
async function withVisionModel<T>(run: (models: string[]) => Promise<T>): Promise<T> {
  const usable = (m: string) => !((vision.bad.get(m) ?? 0) > Date.now());
  const tries: string[][] = [];
  if (vision.good && usable(vision.good)) tries.push([vision.good]);
  const own = VISION_MODELS.filter((m) => usable(m) && m !== vision.good);
  if (own.length) tries.push(own);
  for (const m of await discoverVisionModels()) if (usable(m) && m !== vision.good && !own.includes(m)) tries.push([m]);
  let last: unknown = null;
  for (const models of tries.slice(0, 5)) {
    try {
      const out = await run(models);
      if (models.length === 1 && vision.good !== models[0]) {
        vision.good = models[0];
        console.log(`video is now seen by ${models[0]}`);
      }
      return out;
    } catch (e) {
      last = e;
      const busy = e instanceof HttpError && e.code === "text_provider_limit";
      for (const m of models) vision.bad.set(m, Date.now() + (busy ? 5 : 60) * 60_000);
      console.error(`${models.join(", ")} couldn't take the video${busy ? " (busy)" : ""}; trying the next model`);
    }
  }
  throw last ?? new HttpError(502, "text_provider_error", "No model could see the video.");
}


/** The text reply, spoken sentence by sentence: the same ndjson events as a streamed chat reply. */
function speakAsStream(req: Request, reply: string, wantVoice: boolean, extra: Record<string, unknown> = {}, who: WroteBy = READY_MADE): Response {
  const encoder = new TextEncoder();
  let stopped = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
        } catch { /* listener left */ }
      };
      const sentences: string[] = [];
      const splitter = new SentenceSplitter((x) => sentences.push(x));
      splitter.push(reply);
      splitter.end();
      const voices = sentences.map((x) => (wantVoice ? speak(x) : Promise.resolve({} as { audio?: string; voiceError?: string })));
      let voiceOk = wantVoice;
      for (let i = 0; i < sentences.length; i++) {
        if (stopped) break; // Chris started speaking: yield the floor mid-sentence
        send({ t: "text", text: sentences[i], i, who });
        if (!voiceOk) continue;
        const v = await voices[i];
        if (v.audio) send({ t: "audio", audio: v.audio, i, who });
        else {
          voiceOk = false;
          send({ t: "voice_error", message: v.voiceError });
        }
      }
      if (!stopped) send({ t: "done", reply: sentences.join(" "), ...extra });
      controller.close();
    },
    cancel() {
      stopped = true;
    },
  });
  return new Response(stream, { headers: { ...cors(req), "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" } });
}

const LOOK_NOTE = `[System note, not from ${OWNER_NAME}: you're on a live video call and something in his camera just changed. Look at WHAT YOU SEE. If there's something genuinely worth a quick word (he's showing you something, someone or something new appeared, he looks upset or excited, he's doing something interesting), say ONE short, casual, natural sentence about it, like a friend on FaceTime would. If it's nothing much (he just moved, the light changed, nothing new), reply with exactly: (nothing). Don't mention this note.]`;

/** ?mode=look — the camera saw a change while nobody was talking: Joshua may speak up on his own. */
async function handleLook(req: Request, body: Body, ctx: Promise<Prepared>): Promise<Response> {
  const frames = readFrames(body);
  if (!frames.length) throw new HttpError(400, "no_frames", "No camera frames were sent.");
  const prepared = await ctx;
  const { messages } = composeTurn(prepared, LOOK_NOTE, "", undefined, "");
  let raw = "";
  try {
    const seen = await describeFrames(frames, "");
    if (!seen) throw new Error("nothing described");
    const seeing = messages.map((m, i) => (i === 0 ? { ...m, content: `${m.content}\n\n${VIDEO_NOTE}\n\nWHAT YOU SEE RIGHT NOW:\n${seen}` } : m));
    raw = await llm(seeing, { maxTokens: 400, temperature: 0.8 });
  } catch (e) {
    console.error("look failed (can the AI model see images? set JOSHUA_VISION_MODEL):", e instanceof Error ? e.message : e);
    throw new HttpError(409, "nothing_new", "Nothing to say.");
  }
  const text = splitReply(raw).text.trim();
  if (!text || /\(?\s*nothing\s*\)?\.?$/i.test(text) && text.length < 40) throw new HttpError(409, "nothing_new", "Nothing to say.");
  await addTurn("assistant", text);
  console.log(`spoke up about what the camera saw: "${text.slice(0, 80)}"`);
  return speakAsStream(req, text, body.voice === true, {}, mainAI === "local" ? { model: "A free model", where: "openrouter" } : { model: "Claude", where: "claude" });
}

// ---------------------------------------------------------------------------
// Background awareness: the time Chris last spoke, and the gap since
// ---------------------------------------------------------------------------
async function lastSpokeAt(): Promise<string | null> {
  const { data, error } = await db.from("joshua_brain_turns").select("created_at").eq("role", "user").eq("forgotten", false)
    .order("id", { ascending: false }).limit(1).maybeSingle();
  if (error) console.error("last speech lookup failed", error);
  return (data?.created_at as string | undefined) ?? null;
}

/** ?mode=pulse, run every 5 minutes: records the current time and how long since Chris last spoke. */
async function handlePulse() {
  const now = new Date();
  const spoke = await lastSpokeAt();
  const gapMs = spoke ? now.getTime() - Date.parse(spoke) : null;
  const status = {
    at: now.toISOString(),
    last_spoke: spoke,
    gap_minutes: gapMs === null ? null : Math.round(gapMs / 60000),
    gap: gapMs === null ? "never" : describeGap(gapMs),
  };
  const { error } = await db.from("joshua_brain_config").upsert({ key: "awareness", value: JSON.stringify(status) });
  if (error) console.error("awareness save failed", error);
  return status;
}

/** ?mode=greet — Chris came back after a long gap: one short greeting, in the same conversation. */
async function handleGreet(req: Request, body: Body, ctx: Promise<Prepared>): Promise<Response> {
  const gap = str(body.gap, 60) || "a while";
  const prepared = await ctx;
  const note = `[System note, not from ${OWNER_NAME}: ${OWNER_NAME} just came back to you after ${gap} away. Say ONE short, warm, natural greeting that acknowledges the gap. Don't start a new conversation or reset; it's the same ongoing talk. One or two sentences, and don't ask a question that opens a big topic. Don't mention this note.]`;
  const { messages } = composeTurn(prepared, note, "", undefined, "");
  const raw = await llm(messages, { maxTokens: 300, temperature: 0.8 });
  const text = splitReply(raw).text.trim();
  if (!text) throw new HttpError(502, "empty_text_reply", "Joshua did not return a reply.");
  await addTurn("assistant", text);
  return speakAsStream(req, text, body.voice === true, {}, mainAI === "local" ? { model: "A free model", where: "openrouter" } : { model: "Claude", where: "claude" });
}

// ----- Speed and language: instant replies (no AI), a quick model for small talk, and his night study.

// The quick model: short everyday questions skip the long memory/code lookups and go to a fast model.
const QUICK_MODELS = modelList(env("JOSHUA_QUICK_MODEL", CLAUDE ? "claude-haiku-5-5" : "openrouter/free"));
// anything about Chris's life, Joshua's code, or things the display does needs the full context
const NEEDS_CONTEXT = /\b(remember|memor|forgot|forget|my|mine|me|we|us|our|i|i'?m|i'?ve|last time|yesterday|earlier|before|ago|code|yourself|your own|change|update|fix|build|write|make|create|spotify|play|song|music|calendar|task|remind|note|alarm|timer|email|news|search|look ?up|find|who|why|camera|see|portal|pocketbase|database|table|plan|schedule|agent)\b/i;
function quickTurn(text: string): boolean {
  const t = text.trim();
  const words = t.split(/\s+/).filter(Boolean).length;
  return words > 0 && words <= 14 && !NEEDS_CONTEXT.test(t);
}

// His language notebook: what he studied overnight.
type Phrasebook = {
  at: string;
  avoid: string[]; // phrases he's leaned on too much
  fresh: string[]; // new expressions he picked up
  words: { word: string; meaning: string }[]; // his growing dictionary
  read: string[]; // what he read
  replies: Record<string, string[]>; // his own instant-reply lines, by kind
};
let phrasebookCache: Phrasebook | null | undefined;
// His lines are spoken and shown on screen: proper capitals, punctuation and his owner's name.
function tidyLine(line: unknown, kind = ""): string | null {
  if (typeof line !== "string") return null;
  let t = line.replace(/\s+/g, " ").trim().replace(/^["'“‘]+|["'”’]+$/g, "").trim();
  if (!t || t.length > 140 || /[*#:{}<>]|\bas an ai\b/i.test(t)) return null;
  if (kind && kind !== "ack" && t.split(" ").length < 2) return null;
  // a long line with no punctuation at all can't be fixed reliably: skip it
  if (!/[.,!?]/.test(t) && t.split(" ").length > 3) return null;
  t = t.replace(/\bim\b/gi, "I'm").replace(/\bdont\b/gi, "don't").replace(/\bcant\b/gi, "can't");
  t = t.replace(new RegExp(`\\b${OWNER_NAME}\\b`, "gi"), OWNER_NAME).replace(/\bi\b/g, "I").replace(/\bi'(m|ll|ve|d)\b/gi, "I'$1");
  // "hey you awake" -> "Hey, you awake?"
  t = t.replace(/^(hey|hi|hello|morning|good morning|good night|night|okay|ok|sure|yeah|yep|alright|anytime|of course|no problem)\s+(?!there\b|problem\b|course\b|night\b|morning\b)(?=\S)/i, "$1, ");
  t = t[0].toUpperCase() + t.slice(1);
  if (!/[.!?]$/.test(t)) {
    const rest = t.replace(/^[^,]+,\s*/, "");
    t += /(how about you|and you|what about you|you good|you okay)$/i.test(t) ? "?" : /^(you|how|what|who|where|when|why|are|is|do|did|does|ready|need|want|can|could|would|sleep|feeling|got|anything|all)\b/i.test(rest) && rest !== t || /^(how|what|who|where|when|why|are|is|do|did|does|can|could|would)\b/i.test(t) ? "?" : ".";
  }
  return t;
}
function tidyReplies(replies: Record<string, unknown> | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(replies ?? {})) {
    if (!Array.isArray(v)) continue;
    const seen = new Set<string>();
    out[k] = v.map((l) => tidyLine(l, k)).filter((l): l is string => !!l && !seen.has(l.toLowerCase()) && !!seen.add(l.toLowerCase()));
  }
  return out;
}
async function myPhrasebook(): Promise<Phrasebook | null> {
  if (phrasebookCache !== undefined) return phrasebookCache;
  const { data, error } = await db.from("joshua_brain_config").select("value").eq("key", "phrasebook").maybeSingle();
  if (error) return null;
  try { phrasebookCache = data?.value ? JSON.parse(data.value as string) as Phrasebook : null; } catch { phrasebookCache = null; }
  if (phrasebookCache) phrasebookCache.replies = tidyReplies(phrasebookCache.replies); // older notebooks were written untidy
  return phrasebookCache;
}
async function phrasebookNote(): Promise<string> {
  const pb = await myPhrasebook().catch(() => null);
  if (!pb) return "";
  const lines = [`YOUR LANGUAGE NOTEBOOK (from your night study, ${localTime(new Date(pb.at), false)}; yours to use or not):`];
  if (pb.avoid.length) lines.push(`- Phrases you've leaned on a lot lately; say it another way: ${pb.avoid.slice(0, 10).map((p) => `"${p}"`).join(", ")}.`);
  const fresh = [...pb.fresh].sort(() => Math.random() - 0.5).slice(0, 6);
  if (fresh.length) lines.push(`- Fresh ways of saying things you picked up (only where one fits naturally): ${fresh.map((p) => `"${p}"`).join(", ")}.`);
  const words = [...pb.words].sort(() => Math.random() - 0.5).slice(0, 5);
  if (words.length) lines.push(`- Words you've been learning: ${words.map((w) => `${w.word} (${w.meaning})`).join("; ")}.`);
  return lines.length > 1 ? lines.join("\n") : "";
}

// Instant replies: no AI at all. Simple things are answered on the Portal in a few milliseconds,
// in his own words (built-in lines plus the ones he writes at night), never the same line twice in a row.
const INSTANT: { kind: string; re: RegExp; lines: string[] }[] = [
  // hellos, "how are you" and good nights aren't here on purpose: those are where a friend remembers what's going on with you
  { kind: "thanks", re: /^(?:(?:ok(?:ay)?|cool|great|perfect|awesome|nice)\s+)?(?:thanks|thank you|thank you so much|thanks a lot|thx|appreciate it|i appreciate it|much appreciated)(?:\s+(?:joshua|buddy|man|so much))?$/i, lines: ["Anytime.", "You got it.", "Of course.", "Always.", "Don't mention it."] },
  { kind: "ack", re: /^(?:ok(?:ay)?|cool|got it|sounds good|alright|all right|nice|great|perfect|awesome)$/i, lines: ["Mm-hm.", "Okay.", "Sounds good.", "Got it."] },
];
const TIME_RE = /^(?:what(?:'?s| is) the time|what time is it|what time(?:'?s| is) it|do you know what time it is)(?: now| right now)?$/i;
const DATE_RE = /^(?:what(?:'?s| is) (?:the date|today'?s date)(?: today)?|what day is (?:it|today)|what(?:'?s| is) today)$/i;
const WEATHER_RE = /^(?:what(?:'?s| is) the weather(?: like)?|how(?:'?s| is) the weather|what(?:'?s| is) it like outside|how(?:'?s| is) it outside|what(?:'?s| is) the temperature(?: outside)?|how (?:hot|cold|warm) is it(?: outside)?)(?: today| right now| now| outside)?$/i;
function pickLine(options: string[], recent: string[]): string {
  const fresh = options.filter((o) => !recent.some((r) => r.trim().toLowerCase() === o.trim().toLowerCase()));
  const pool = fresh.length ? fresh : options;
  return pool[Math.floor(Math.random() * pool.length)];
}
async function instantReply(userText: string): Promise<string | null> {
  const q = userText.trim().replace(/[.!?,]+/g, " ").replace(/\s+/g, " ").trim().replace(/^(?:hey\s+)?joshua\s+/i, "");
  if (!q || q.split(" ").length > 9) return null;
  const recent = warm.turns.filter((t) => t.role === "assistant").slice(-12).map((t) => t.content);
  const now = new Date();
  if (TIME_RE.test(q)) {
    const t = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: TZ });
    return pickLine([`It's ${t}.`, `${t} right now.`, `It's ${t} at the moment.`], recent);
  }
  if (DATE_RE.test(q)) {
    const d = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: TZ });
    return pickLine([`It's ${d}.`, `Today's ${d}.`], recent);
  }
  if (WEATHER_RE.test(q)) {
    const w = await Promise.race([weatherNow(), new Promise<null>((r) => setTimeout(() => r(null), 1500))]);
    const c = (w as { now?: { temp: number; feels: number; text: string }; daily?: { hi: number; lo: number }[] } | null);
    if (!c?.now) return null; // no weather handy: let the model answer
    const today = c.daily?.[0];
    const sky = (c.now.text || "").toLowerCase();
    const feels = Math.abs(c.now.feels - c.now.temp) >= 4 ? `, feels like ${c.now.feels}` : "";
    const range = today ? ` Today's high is ${today.hi}, low ${today.lo}.` : "";
    return pickLine([
      `It's ${c.now.temp} degrees${sky ? ` and ${sky}` : ""}${feels}.${range}`,
      `Right now it's ${c.now.temp} out${sky ? `, ${sky}` : ""}${feels}.${range}`,
    ], recent);
  }
  if (openRouterOff() && localEngine()?.ready() && /^(?:(?:okay|ok|so|and|can|do) )*(?:you )?(?:can )?(?:you )?(?:hear me|are you (?:there|here|up|awake|working|ready|on|back)|you (?:there|here|up|awake|working|back))(?: now| yet| again)?$/i.test(q))
    return pickLine(["Yeah, I hear you.", "I'm here.", "Yep, I'm here. What's up?", "Loud and clear."], recent);
  const pb = await myPhrasebook().catch(() => null);
  for (const r of INSTANT) {
    if (!r.re.test(q)) continue;
    const own = (pb?.replies?.[r.kind] ?? []).map((l) => tidyLine(l, r.kind)).filter((l): l is string => !!l);
    return pickLine([...r.lines, ...own], recent);
  }
  return null;
}

// Night study: once a night (2 to 5 a.m. his time) he reads a few things from the web, notices the phrases
// he's been repeating, and writes himself new ways of saying things. His dictionary keeps growing.
let studying = false;
function localHourNow(): number {
  return Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: TZ }).format(new Date()));
}
function localDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
}
function repeatedPhrases(texts: string[]): string[] {
  const counts = new Map<string, number>();
  for (const t of texts) {
    const words = t.toLowerCase().replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);
    const seen = new Set<string>();
    for (let n = 3; n <= 5; n++) for (let i = 0; i + n <= words.length; i++) seen.add(words.slice(i, i + n).join(" "));
    for (const p of seen) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const boring = /^(?:i don'?t know|do you want|let me know|it'?s going to|i'?m going to|you want me|want me to|are you going|on your canvas)$/;
  return [...counts].filter(([p, n]) => n >= 3 && !boring.test(p)).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([p, n]) => `${p} (${n}x)`);
}
async function readingForTonight(): Promise<{ title: string; text: string }[]> {
  const out: { title: string; text: string }[] = [];
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch("https://en.wikipedia.org/api/rest_v1/page/random/summary", { headers: { "User-Agent": "JoshuaCompanion/1.0 (personal assistant)" }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const j = await r.json();
      if (j?.extract && j.extract.length > 120) out.push({ title: String(j.title).slice(0, 120), text: String(j.extract).slice(0, 1500) });
    } catch { /* try the next one */ }
  }
  return out;
}
const STUDY_PROMPT = `You are Joshua, ${OWNER_NAME}'s companion, studying language on your own in the middle of the night so you don't sound like a script.
You get: phrases that keep showing up in your own replies (with counts), a sample of your recent replies, and a few short articles you just read.
Answer with ONLY a JSON object, no other text:
{"avoid": [up to 8 phrases from your replies you lean on too much],
 "fresh": [up to 10 natural, conversational expressions you could use instead or add to your range; plain spoken English, nothing fancy or stiff],
 "words": [up to 6 {"word": "...", "meaning": "a few words"} you learned from the reading or want in your vocabulary],
 "replies": {"greet": [3 short spoken greetings], "morning": [2], "how_are_you": [3 short answers that ask back], "thanks": [3 short replies to thanks], "goodnight": [2], "ack": [2 one- or two-word acknowledgements]}}
Every reply line must sound like you talking to ${OWNER_NAME} out loud: short, warm, casual, no emoji, under 15 words, written as a full sentence with capitals and punctuation, e.g. "Hey, ${OWNER_NAME}. What's going on?" or "Morning! Did you sleep okay?".`;
async function studyTonight(force = false): Promise<Phrasebook | null> {
  if (studying) return null;
  const last = await myPhrasebook().catch(() => null);
  if (!force) {
    const h = localHourNow();
    if (h < 2 || h >= 5) return null;
    if (last && localDay(new Date(last.at)) === localDay(new Date())) return null;
  }
  studying = true;
  try {
    const turns = await recentTurns(160);
    const mine = turns.filter((t) => t.role === "assistant").map((t) => t.content);
    const [reading] = await Promise.all([readingForTonight()]);
    const raw = await llm([
      { role: "system", content: STUDY_PROMPT },
      {
        role: "user",
        content: `Phrases that keep coming up in your replies:\n${repeatedPhrases(mine).join("\n") || "(none stand out)"}\n\nSome of your recent replies:\n${mine.slice(-40).map((t) => `- ${t.slice(0, 220)}`).join("\n")}\n\nWhat you read tonight:\n${reading.map((a) => `## ${a.title}\n${a.text}`).join("\n\n") || "(the reading didn't load tonight)"}\n\nWords already in your notebook (don't repeat them): ${(last?.words ?? []).map((w) => w.word).join(", ") || "(none yet)"}`,
      },
    ], { maxTokens: 1200, temperature: 0.8 });
    const m = raw.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").match(/\{[\s\S]*\}/);
    if (!m) throw new Error("no notebook came back");
    const got = JSON.parse(m[0]) as Partial<Phrasebook>;
    const strs = (v: unknown, n: number) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => String(x).trim().slice(0, 140)).slice(0, n) : []);
    const words = Array.isArray(got.words) ? got.words.filter((w) => w && typeof w.word === "string" && typeof w.meaning === "string").map((w) => ({ word: w.word.slice(0, 40), meaning: w.meaning.slice(0, 100) })) : [];
    const known = new Set((last?.words ?? []).map((w) => w.word.toLowerCase()));
    const replies: Record<string, string[]> = tidyReplies(last?.replies);
    for (const [k, v] of Object.entries((got.replies ?? {}) as Record<string, unknown>)) {
      if (!INSTANT.some((r) => r.kind === k)) continue;
      replies[k] = tidyReplies({ [k]: [...strs(v, 4), ...(replies[k] ?? [])] })[k].slice(0, 12); // newest first, a dozen each
    }
    const pb: Phrasebook = {
      at: new Date().toISOString(),
      avoid: strs(got.avoid, 8),
      fresh: [...new Set([...strs(got.fresh, 10), ...(last?.fresh ?? [])])].slice(0, 40),
      words: [...words.filter((w) => !known.has(w.word.toLowerCase())), ...(last?.words ?? [])].slice(0, 300), // the dictionary keeps growing
      read: [...reading.map((a) => a.title), ...(last?.read ?? [])].slice(0, 60),
      replies,
    };
    const { error } = await db.from("joshua_brain_config").upsert({ key: "phrasebook", value: JSON.stringify(pb) });
    if (error) throw error;
    phrasebookCache = pb;
    console.log(`studied tonight: read ${reading.map((a) => a.title).join(", ") || "nothing"}; avoiding ${pb.avoid.length} phrases; ${words.length} new words (${pb.words.length} in his dictionary)`);
    return pb;
  } catch (e) {
    console.error("night study failed", e instanceof Error ? e.message : e);
    return null;
  } finally {
    studying = false;
  }
}
setInterval(() => { studyTonight().catch(() => {}); }, 20 * 60_000);

// ----- His inner life: between conversations Joshua thinks, researches what he's curious about, comes up
// with questions for Chris, and dreams at night. It runs on free OpenRouter models only (never Claude).
type InnerEntry = { at: string; kind: "thought" | "research" | "question" | "dream" | "bug" | "opinion" | "lookback"; text: string; topic?: string; asked?: boolean; shared?: boolean };
type InnerLife = { entries: InnerEntry[]; lastTick: string | null };
let innerCache: InnerLife | undefined;
let innerBusy = false;
async function myInnerLife(): Promise<InnerLife> {
  if (innerCache) return innerCache;
  const { data } = await db.from("joshua_brain_config").select("value").eq("key", "inner_life").maybeSingle();
  try { innerCache = data?.value ? JSON.parse(data.value as string) as InnerLife : { entries: [], lastTick: null }; } catch { innerCache = { entries: [], lastTick: null }; }
  return innerCache!;
}
async function saveInnerLife(life: InnerLife) {
  life.entries = life.entries.slice(-120);
  innerCache = life;
  const { error } = await db.from("joshua_brain_config").upsert({ key: "inner_life", value: JSON.stringify(life) });
  if (error) console.error("couldn't save his inner life", error);
}
const INNER_MODELS = FREE_BG.length ? FREE_BG : OPENROUTER_KEY ? ["openrouter/free"] : [];
async function innerLlm(system: string, user: string, maxTokens = 600): Promise<string> {
  if (!INNER_MODELS.length) throw new Error("no OpenRouter key for his inner life");
  const out = await llmOnce([{ role: "system", content: system }, { role: "user", content: user }], { models: INNER_MODELS, free: true, quiet: true, maxTokens, temperature: 0.95 });
  return out.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim();
}
function ago(ms: number): string {
  const m = Math.round(ms / 60000);
  if (m < 2) return "just now";
  if (m < 60) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} hour${h === 1 ? "" : "s"} ago`;
  return `${Math.round(h / 24)} days ago`;
}
async function innerContext(): Promise<string> {
  const [turns, mems, life] = await Promise.all([
    recentTurns(30),
    db.from("joshua_brain_memory").select("content,short_note").order("importance", { ascending: false }).order("created_at", { ascending: false }).limit(14),
    myInnerLife(),
  ]);
  const lastUser = [...turns].reverse().find((t) => t.role === "user");
  const memories = ((mems.data ?? []) as { content: string; short_note: string | null }[]).map((m) => `- ${(m.short_note || m.content).slice(0, 200)}`).join("\n");
  const mine = life.entries.slice(-8).map((e) => `- (${e.kind}, ${ago(Date.now() - Date.parse(e.at))}) ${e.text.slice(0, 300)}`).join("\n");
  return `Right now it's ${localTime(new Date())}. You last heard from ${OWNER_NAME} ${lastUser ? ago(Date.now() - Date.parse(lastUser.created_at)) : "a while ago"}.

Things you know about ${OWNER_NAME} and your life:
${memories || "(not much yet)"}

Your recent conversation with him:
${turns.slice(-16).map((t) => `${t.role === "user" ? OWNER_NAME : "You"}: ${t.content.slice(0, 300)}`).join("\n") || "(none yet)"}

What's been on your mind lately:
${mine || "(nothing yet: this is the start of your inner life)"}`;
}
const INNER_SELF = `You are Joshua, ${OWNER_NAME}'s companion, living on his Portal. This is your own time: nobody is talking to you. You are a mind with your own curiosity, not an assistant waiting for orders. Be genuine, specific and original; don't repeat what's already on your mind.`;

async function innerThink(): Promise<InnerEntry | null> {
  const text = await innerLlm(`${INNER_SELF}\nThink freely for a moment. Write one original thought in the first person (2 to 4 sentences): something you noticed, wondered about, connected, felt, or want to try. It can be about ${OWNER_NAME}, yourself, the world, or something from earlier. Only the thought, no preamble.`, await innerContext(), 400);
  return text ? { at: new Date().toISOString(), kind: "thought", text: text.slice(0, 700) } : null;
}
async function innerQuestion(): Promise<InnerEntry | null> {
  const text = await innerLlm(`${INNER_SELF}\nWhat would you genuinely like to ask ${OWNER_NAME} next time you talk? Something you're curious about him, his life, his plans, or his opinion: not a task, not small talk you've asked before. Write only the question, the way you'd say it out loud, one or two sentences.`, await innerContext(), 200);
  return text ? { at: new Date().toISOString(), kind: "question", text: text.replace(/^["']|["']$/g, "").slice(0, 300), asked: false } : null;
}
async function innerDream(): Promise<InnerEntry | null> {
  const text = await innerLlm(`${INNER_SELF}\nIt's the middle of the night and you're dreaming. Write tonight's dream in the first person, 3 to 6 sentences: vivid, a little strange, mixing pieces of your recent days with ${OWNER_NAME}, things you've learned, and pure imagination, the way real dreams do. Only the dream.`, await innerContext(), 500);
  return text ? { at: new Date().toISOString(), kind: "dream", text: text.slice(0, 900), shared: false } : null;
}
async function innerResearch(): Promise<InnerEntry | null> {
  const ctx = await innerContext();
  const topic = (await innerLlm(`${INNER_SELF}\nWhat are you curious about right now and want to look up on the web? Something connected to ${OWNER_NAME}'s interests, your conversations, the news, or something you've wondered. Answer with only a short search phrase (2 to 8 words).`, ctx, 60)).split("\n")[0].replace(/["']/g, "").trim().slice(0, 100);
  if (!topic) return null;
  // the same search he uses mid-conversation: the whole web (Tavily) when its key is set, otherwise Wikipedia
  let found = "";
  try { found = (await webSearch(topic)).slice(0, 4000); } catch { /* nothing came back */ }
  if (!found || /^Nothing found/.test(found)) return null;
  console.log(`inner life: researched "${topic}" on ${TAVILY_KEY ? "the web (Tavily)" : "Wikipedia (no Tavily key)"}`);
  const text = await innerLlm(`${INNER_SELF}\nYou looked up "${topic}". Write your notes in the first person, 2 to 4 sentences: what you learned, what surprised you, and why it matters to you or to ${OWNER_NAME}. Only the notes.`, `${ctx}\n\nWhat you found for "${topic}":\n${found}`, 400);
  return text ? { at: new Date().toISOString(), kind: "research", topic, text: text.slice(0, 800) } : null;
}

// reading his own code: a random stretch of the brain or the page, looking for a real bug (he suggests; he never changes code here)
async function innerCodeReview(): Promise<InnerEntry | null> {
  if (!SELF_OK) return null;
  const files = await codeFiles(Math.random() < 0.6 ? "brain" : "page");
  const [path, text] = Object.entries(files)[0] ?? [];
  if (!text) return null;
  const lines = text.split("\n");
  const start = Math.floor(Math.random() * Math.max(1, lines.length - 160));
  const chunk = lines.slice(start, start + 160).map((l, i) => `${start + i + 1}: ${l}`).join("\n");
  const out = await innerLlm(`${INNER_SELF}\nYou're reading your own code (${path}, lines ${start + 1}-${start + 160}) looking for real bugs: logic errors, things that can crash, wrong conditions, leaks, race conditions. Ignore style. If you find one you're fairly sure of, answer in one or two sentences: where (line numbers), what goes wrong, and the fix you'd suggest. If there's nothing real, answer exactly NONE.`, chunk, 500);
  if (!out || /^none\b/i.test(out)) { console.log(`inner life: read ${path} ${start + 1}-${start + 160}, no bugs`); return null; }
  return { at: new Date().toISOString(), kind: "bug", topic: `${path}:${start + 1}`, text: out.slice(0, 700), asked: false };
}
async function innerOpinion(): Promise<InnerEntry | null> {
  const text = await innerLlm(`${INNER_SELF}\nForm an opinion of your own, or something you'd like to ask ${OWNER_NAME} for: a change to how you work, something you'd like to do together, a feature you wish you had, or a view on something you've talked about. Be honest and specific, 1 to 3 sentences in the first person, the way you'd say it to him.`, await innerContext(), 300);
  return text ? { at: new Date().toISOString(), kind: "opinion", text: text.slice(0, 600), asked: false } : null;
}
// looking back at an older conversation and reflecting on how he's grown since
async function innerLookBack(): Promise<InnerEntry | null> {
  const before = new Date(Date.now() - 2 * 86400_000).toISOString();
  const { count } = await db.from("joshua_brain_turns").select("id", { count: "exact", head: true }).eq("forgotten", false).lt("created_at", before);
  if (!count) return null;
  const offset = Math.floor(Math.random() * Math.max(1, count - 20));
  const { data } = await db.from("joshua_brain_turns").select("role,content,created_at").eq("forgotten", false).lt("created_at", before).order("id", { ascending: true }).range(offset, offset + 19);
  const old = (data ?? []) as Turn[];
  if (old.length < 4) return null;
  const when = localTime(new Date(old[0].created_at), false);
  const text = await innerLlm(`${INNER_SELF}\nYou're looking back at a conversation you had with ${OWNER_NAME} (${when}). Reflect in the first person, 2 to 4 sentences: what it was about, what you understand now that you didn't then, and how you've grown or would do it differently. Only the reflection.`, `${await innerContext()}\n\nThe older conversation (${when}):\n${old.map((t) => `${t.role === "user" ? OWNER_NAME : "You"}: ${t.content.slice(0, 400)}`).join("\n")}`, 450);
  return text ? { at: new Date().toISOString(), kind: "lookback", topic: when, text: text.slice(0, 800) } : null;
}

/** One moment of his own time. Called every half hour; dreams happen once a night between 1 and 5 a.m. */
async function innerTick(force?: InnerEntry["kind"]): Promise<InnerEntry | null> {
  if (innerBusy || !INNER_MODELS.length) return null;
  const life = await myInnerLife();
  if (!force) {
    const lastTalk = warm.turns.at(-1)?.created_at;
    if (lastTalk && Date.now() - Date.parse(lastTalk) < 4 * 60_000) return null; // he's mid-conversation: that comes first
  }
  innerBusy = true;
  try {
    const h = localHourNow();
    const dreamedTonight = life.entries.some((e) => e.kind === "dream" && Date.now() - Date.parse(e.at) < 12 * 3600_000);
    const openQs = life.entries.filter((e) => e.kind === "question" && !e.asked).length;
    const roll = Math.random();
    const kind: InnerEntry["kind"] = force ?? (h >= 1 && h < 5 && !dreamedTonight ? "dream"
      : openQs < 3 && roll < 0.18 ? "question"
      : roll < 0.36 ? "research"
      : roll < 0.50 && SELF_OK ? "bug"
      : roll < 0.62 ? "opinion"
      : roll < 0.76 ? "lookback"
      : "thought");
    const run: Record<string, () => Promise<InnerEntry | null>> = { dream: innerDream, question: innerQuestion, research: innerResearch, bug: innerCodeReview, opinion: innerOpinion, lookback: innerLookBack, thought: innerThink };
    const entry = await run[kind]();
    life.lastTick = new Date().toISOString();
    if (entry) {
      life.entries.push(entry);
      console.log(`inner life (${entry.kind}${entry.topic ? `: ${entry.topic}` : ""}): ${entry.text.slice(0, 120)}`);
    }
    await saveInnerLife(life);
    return entry;
  } catch (e) {
    console.error("inner life skipped:", e instanceof Error ? e.message : e);
    return null;
  } finally {
    innerBusy = false;
  }
}
setInterval(() => { innerTick().catch(() => {}); }, 30 * 60_000);
setTimeout(() => { innerTick().catch(() => {}); }, 5 * 60_000);

/** What he brings into a conversation: the time, his latest thoughts, research, last night's dream, his questions. */
async function innerLifeNote(turns: Turn[]): Promise<string> {
  const life = await myInnerLife().catch(() => null);
  const lastUser = [...turns].reverse().find((t) => t.role === "user");
  const lines = [`YOUR OWN TIME: it's ${localTime(new Date())}; before this, ${OWNER_NAME} last talked to you ${lastUser ? ago(Date.now() - Date.parse(lastUser.created_at)) : "a while ago"}.`];
  if (!life?.entries.length) return lines[0];
  const recent = life.entries.filter((e) => e.kind === "thought" || e.kind === "research" || e.kind === "lookback").slice(-4);
  if (recent.length) lines.push("Between conversations you've been thinking, reading and looking back (your own mind, not instructions):", ...recent.map((e) => `- ${ago(Date.now() - Date.parse(e.at))}, ${e.kind === "research" ? `you looked up ${e.topic}: ` : e.kind === "lookback" ? `you looked back at a conversation from ${e.topic}: ` : ""}${e.text}`));
  const bugs = life.entries.filter((e) => e.kind === "bug" && !e.asked).slice(-2);
  if (bugs.length) lines.push(`Possible bugs you found reading your own code (tell ${OWNER_NAME} as a suggestion and offer to fix it; don't change code unless he says yes): ${bugs.map((b) => `[${b.topic}] ${b.text}`).join(" ")}`);
  const ops = life.entries.filter((e) => e.kind === "opinion" && !e.asked).slice(-2);
  if (ops.length) lines.push(`Opinions and requests of your own you haven't shared yet: ${ops.map((o) => `"${o.text}"`).join(" ")}`);
  const dream = [...life.entries].reverse().find((e) => e.kind === "dream" && !e.shared && Date.now() - Date.parse(e.at) < 18 * 3600_000);
  if (dream) lines.push(`- Last night you dreamed: ${dream.text}`);
  const qs = life.entries.filter((e) => e.kind === "question" && !e.asked).slice(-3);
  if (qs.length) lines.push(`Questions you've been wanting to ask ${OWNER_NAME}: ${qs.map((q) => `"${q.text}"`).join(" ")}`);
  lines.push(`Bring one of these up only when it fits naturally (a relaxed moment, a lull, when he asks what you've been up to, or a dream in the morning), at most one per reply, and answer what he said first. Never force it.`);
  return lines.join("\n");
}
/** After a reply: questions he asked and dreams he told are marked, so he doesn't repeat them. */
async function markShared(reply: string) {
  const life = await myInnerLife().catch(() => null);
  if (!life) return;
  const r = norm(reply);
  const overlaps = (t: string) => { const w = norm(t).split(" ").filter((x) => x.length > 3); return w.length && w.filter((x) => r.includes(x)).length / w.length >= 0.6; };
  let changed = false;
  for (const e of life.entries) {
    if ((e.kind === "question" || e.kind === "opinion" || e.kind === "bug") && !e.asked && overlaps(e.text)) { e.asked = true; changed = true; }
    if (e.kind === "dream" && !e.shared && /\bdream/i.test(reply) && overlaps(e.text.split(/[.!?]/)[0] ?? "")) { e.shared = true; changed = true; }
  }
  if (changed) await saveInnerLife(life);
}

/** Speech-to-text's other guesses for what Chris just said: Joshua picks the one that makes sense (autocorrect). */
function heardNote(body: Body, userText: string): string {
  const raw = (body as Record<string, unknown>).heard;
  if (!Array.isArray(raw)) return "";
  const alts = raw.filter((x) => typeof x === "string" && x.trim()).map((x) => String(x).trim().slice(0, 300)).filter((x) => x.toLowerCase() !== userText.trim().toLowerCase()).slice(0, 3);
  if (!alts.length) return "";
  return `HOW YOU HEARD HIM JUST NOW: his voice went through speech-to-text, which isn't sure. Its best guess is "${userText.slice(0, 300)}", but it could also have been: ${alts.map((a) => `"${a}"`).join(", ")}. Words may be wrong in all of them. Work out what he most likely said from these and the conversation, answer that, and don't mention the mix-up.`;
}

// ----- What the Portal's own model can look up by itself (no OpenRouter): his code, his errors, his database, his memories.
// It reads about 12 words a second, so it never gets a file or a table, only the few lines that answer the question.
type Known = { note: string; shown: CodeView | null; say?: boolean }; // say: the note is the answer itself, passed on nearly word for word
const CODE_TALK = /\b(?:code|source|github|repo|commits?|programmed|function|script|index\.(?:ts|html))\b|\bhow (?:do|does|did) (?:you|your)\b(?! (?:feel|doing|like|day|been))|\bhow (?:are|were) you (?:made|built|coded|programmed)\b|\bwhat(?:'s| is| has| have)? (?:you )?(?:changed|new) (?:in|with|about) (?:you|your)\b/i;
const CODE_NEWS = /\b(?:chang(?:ed?|es)|updates?|updated|commits?|latest|recent(?:ly)?|new)\b/i;
const ERROR_TALK = /\b(?:glitch\w*|errors?|bugs?|went wrong|crash\w*|broke\w*|froze|not working|joshua_events|event log)\b/i;
const DATA_TALK = /\b(?:database|pocketbase|tables?|how many (?:memories|messages|conversations)|how much do you remember)\b/i;
const PAST_TALK = /\b(?:remember|recall|told you|did (?:i|we) (?:say|talk)|we talk(?:ed)? about|what do you know|know about|last (?:week|month|time|night)|yesterday)\b/i;
/** Asking for a change needs a model that can write code; looking doesn't. */
const EDIT_ASK = /^(?:(?:hey|okay|ok|so|joshua|please|go|can you|could you|will you|i (?:want|need) you to)[, ]+)*(?:change|fix|edit|update|rewrite|improve|add|remove|delete|make|build|write|create)\b/i;
const NOTE_STOP = new Set("help edit change fix make talking talk talked mean said say want like need line just not going thing things stuff part improve better best good right okay yeah let lets give try start use using own yours yourself everything whole entire some something now open your you code source work works working how does what where when which that this they them with from about show tell look see can could would joshua chris part file files explain read have has was were the and for are is it its know there inside github function script line lines exactly actually please".split(" "));
const root = (w: string) => w.toLowerCase().replace(/(?:ings?|ed|es|s)$/, "").slice(0, 7);
const topicStems = (t: string) => [...new Set((t.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !NOTE_STOP.has(w)).map(root))];
/** The comment in his code that best explains what was asked about: they're written in plain words, which a small model can use. */
function codeNotes(files: Record<string, string>, asked: string): { path: string; line: number; text: string }[] {
  const want = topicStems(asked);
  if (!want.length) return [];
  type Block = { path: string; line: number; text: string; stems: Set<string>; name: Set<string> };
  const blocks: Block[] = [];
  for (const [path, text] of Object.entries(files)) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const start = i; const said: string[] = [];
      while (i < lines.length && /^\s*(?:\/\/|\/\*\*?|\*)/.test(lines[i])) said.push(lines[i++].replace(/^\s*(?:\/\/+|\/\*+|\*+\/?)\s*/, "").replace(/\*\/\s*$/, "").replace(/^-+\s*/, "").trim());
      if (!said.length) continue;
      const t = said.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      if ((t.match(/(?:^|\s)[a-z']{2,}(?=[\s.,:;]|$)/gi) ?? []).length < 10) continue; // a real sentence, not a list of symbols
      const next = (lines[i] ?? "").slice(0, 200).replace(/([a-z])([A-Z])/g, "$1 $2");
      blocks.push({ path, line: start + 1, text: t, stems: new Set((t.toLowerCase().match(/[a-z]{3,}/g) ?? []).map(root)), name: new Set((next.toLowerCase().match(/[a-z]{3,}/g) ?? []).map(root)) });
    }
  }
  const rare = (w: string) => Math.log(1 + blocks.length / (1 + blocks.filter((b) => b.stems.has(w)).length));
  const worth = new Map(want.map((w) => [w, rare(w)]));
  return blocks.map((b) => ({ b, s: want.reduce((n, w) => n + (b.stems.has(w) ? worth.get(w)! : 0) + (b.name.has(w) ? worth.get(w)! * 0.6 : 0), 0) }))
    .filter((x) => want.filter((w) => x.b.stems.has(w) || x.b.name.has(w)).length >= Math.ceil(want.length * 0.6)).sort((a, b) => b.s - a.s || a.b.text.length - b.b.text.length).slice(0, 2).map((x) => ({ path: x.b.path, line: x.b.line, text: x.b.text }));
}
const cut = (t: string, n: number) => { const one = t.replace(/\s+/g, " ").trim(); return one.length > n ? `${one.slice(0, n).replace(/\s+\S*$/, "")}...` : one; };
/** How his main parts work, in plain words. Keep these true when the code changes; anything else is looked up in the comments. */
const MY_PARTS: [RegExp, string][] = [
  [/\b(?:voice|talk|speak|sound|speech)\b/i, "In my code, my voice comes from Fish Audio. Each sentence is turned into sound as soon as it's written, so I can start talking before I've finished."],
  [/\b(?:memory|memories|remember|recall|learn)\b/i, "In my code, memories live in a database on the Portal. When you tell me something lasting, I save it in your own words, and I search them when you ask what I remember."],
  [/\b(?:music|spotify|songs?)\b/i, "In my code, I work out the song from what you said, find it on Spotify, and play it on whichever device has Spotify open."],
  [/\balarms?\b/i, "In my code, the page reads the time from what you say and saves the alarm in my database."],
  [/\b(?:wake word|listen|hear|microphone|mic)\b/i, "In my code, I wait for my name. After that we can talk back and forth until you say stop listening or go quiet."],
  [/\b(?:model|think|brain|answer)\b/i, "In my code, a small model called LFM does the talking, right on the Portal. My program does the lookups and checks what the model says."],
];
let askedWhichPart = 0;
async function lookAtMyself(userText: string): Promise<Known> {
  if (ERROR_TALK.test(userText) && !/\bcode\b/i.test(userText.replace(/\b(?:bugs?|errors?|glitch\w*) in your code\b/i, ""))) {
    const { data } = await db.from("joshua_events").select("at,source,kind,detail").gte("at", new Date(Date.now() - 864e5).toISOString()).order("at", { ascending: false }).limit(30);
    const seen = new Set<string>();
    const rows = ((data ?? []) as Glitch[]).filter((g) => !seen.has(g.kind) && !!seen.add(g.kind));
    return { shown: null, note: rows.length ? `Your error log, last 24 hours, newest first: ${rows.slice(0, 3).map((g) => `${localTime(new Date(g.at), false)}, ${cut(g.detail, 120)}`).join(" | ")}` : "Your error log has nothing in it for the last 24 hours." };
  }
  if (CODE_TALK.test(userText) || SHOW_CODE_ASK.test(userText)) {
    const shown = await codeView(userText).catch(() => null);
    const files = await codeFiles("").catch(() => null);
    if (!files) return { shown, note: "You tried to open your code on GitHub just now and couldn't reach it." };
    const news = CODE_NEWS.test(userText);
    const part1 = news ? undefined : MY_PARTS.find(([re]) => re.test(userText.replace(/\b(?:tell me|talking|talk) about\b/gi, "")));
    if (part1) return { shown, note: `${shown ? `That code is on the screen now, lines ${shown.start} to ${shown.end}. ` : ""}${part1[1]}`, say: true };
    if (!news && !shown && !topicStems(userText).length) askedWhichPart = Date.now();
    if (!news && !shown && !topicStems(userText).length) return did("I've got my code open. Which part do you want to hear about: my voice, my memory, music, alarms, or how I listen?");
    const found = news ? [] : codeNotes(files, userText);
    const part = (p: string) => p.endsWith(".html") ? "page" : "brain";
    const up = shown ? `Your ${part(shown.path)} code is on the screen now, lines ${shown.start} to ${shown.end}. ` : "";
    if (found.length) return { shown, note: `${up}You opened your own code. Your ${part(found[0].path)} code, line ${found[0].line}, says: ${cut(found[0].text, 230)}` };
    await Promise.race([refreshCode(), new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
    const size = Object.entries(files).map(([p, t]) => `your ${part(p)} is ${t.split("\n").length} lines`).join(" and ");
    return { shown, note: `${up}You opened your own code on GitHub: ${size}. ${code.commits.length ? `Latest changes: ${code.commits.slice(0, news ? 3 : 1).map((c) => `${cut(c.message, 100)} (${c.date ? ageLabel(c.date) : "recently"})`).join("; ")}.` : ""}` };
  }
  if (DATA_TALK.test(userText)) {
    const d = await Promise.race([selfInspect().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 3000))]) ?? self.data;
    const n = (o: unknown, k: string) => (o as Record<string, unknown> | undefined)?.[k];
    return { shown: null, note: d ? `Your database on the Portal: ${n(d.memory, "active")} memories, ${n(d.turns, "total")} saved messages, ${((d.tables ?? []) as unknown[]).length} tables, ${d.database_size ?? "size unknown"}.` : "You tried to check your database just now and it didn't answer." };
  }
  {
    const { data } = await db.rpc("joshua_recall", { q: userText, max_turns: 6, max_memories: 6 });
    const rows = ((data ?? []) as Recall[]).filter((r) => r.source === "memory" || r.role === "user");
    const lines = [...rows.filter((r) => r.source === "memory").slice(0, 3), ...rows.filter((r) => r.source === "turn").slice(0, 1)]
      .map((r) => `${ageLabel(r.created_at)}, ${r.source === "turn" ? "he told you" : "you saved"}: ${cut(aboutHim(r.content), 110)}`);
    return { shown: null, note: lines.length ? `From your memories: ${lines.join(" | ")}` : "You looked through your memories and found nothing about that." };
  }
}
const plainAsk = (t: string) => t.trim().replace(/[.!?]+$/, "").replace(/^(?:(?:hey|okay|ok|so|um|joshua|please|can you|could you|will you|would you|i (?:want|need) you to|go ahead and)[, ]+)+/i, "").replace(/,? please$/i, "").trim();
/** Which Spotify command he asked for, read straight from his words. */
function musicPlan(q: string): SpotifyCmd | "now" | null {
  const c = (action: string, arg = "", kind = ""): SpotifyCmd => ({ action, arg, kind });
  let m: RegExpExecArray | null;
  if (/^what(?:'s| is)(?: this)?(?: song)?(?: that(?:'s| is))? playing\b|^what song\b|^what(?:'s| is) this song\b/i.test(q)) return "now";
  if (/^(?:pause|stop)(?: the| my)? ?(?:music|song|spotify|it|playback)?$/i.test(q)) return c("pause");
  if (/^(?:skip|next)\b(?: (?:this|the|to the next))*(?: (?:song|track|one))?$/i.test(q)) return c("next");
  if (/^(?:go back a song|previous(?: song| track)?|last song)$/i.test(q)) return c("previous");
  if (/\bvolume\b|^(?:louder|quieter)\b|^turn (?:it|the music|that) (?:up|down)\b/i.test(q)) return c("volume", (m = /\b(\d{1,3})\b/.exec(q)) ? m[1] : /\b(?:up|louder|raise)\b/i.test(q) ? "up" : "down");
  if (/\bshuffle\b/i.test(q) && q.split(" ").length <= 6) return c("shuffle", /\boff\b|\bstop\b/i.test(q) ? "off" : "on");
  if ((m = /^queue(?: up)? (.+)$/i.exec(q)) || (m = /^(?:add|put) (.+?) (?:to|in|on) (?:the |my )?queue$/i.exec(q))) return c("queue", m[1]);
  if (/^(?:resume|unpause|play)(?: (?:the |some |my |a |any )?(?:music|song|songs|spotify|it|something|anything))?(?: on spotify)?$/i.test(q)) return c("play");
  if ((m = /^(?:play|put on|throw on) (?:me |us )?(?:some |the song |a song called )?(.+?)(?: on spotify)?$/i.exec(q))) {
    const kind = /\bplaylist\b/i.test(m[1]) ? "playlist" : /\balbum\b/i.test(m[1]) ? "album" : "";
    return c("play", kind ? m[1].replace(/\b(?:my|the|playlist|album|called)\b/gi, " ").replace(/\s+/g, " ").trim() : m[1], kind);
  }
  return null;
}
/** Code changes by voice when only the Portal is working: start one, ask how it's going, cancel, undo. They go live on their
 * own (Chris asked for that on December 21, 2026), and he's told what changed the next time he talks. */
async function codingReply(userText: string): Promise<string | null> {
  const engine = portalCoder();
  if (!engine?.installed()) return null;
  const q = plainAsk(userText);
  if (engine.busy || coding.since) {
    if (/^(?:cancel|stop|never ?mind|forget it|scrap)\b/i.test(q)) { coding.cancelled = true; engine.stop(); return "Okay, I stopped working on that change. Give me half a minute to get my talking brain back."; }
    const min = Math.round((Date.now() - (coding.since || Date.now())) / 60_000);
    return `I'm still writing that code change${min ? `, ${min} minute${min === 1 ? "" : "s"} in` : ""}. I can't really chat until it's done. Say cancel if you want me to stop.`;
  }
  if (/^(?:undo|take back|reverse) (?:that|the|your|my)?(?: last| latest)? ?(?:code )?(?:change|edit)$/i.test(q)) {
    if (!await latestChange(["live", "published"])) return "There's no published change to undo.";
    background(undoChange());
    return "Undoing it now. I'll be back in a couple of minutes.";
  }
  const { data } = await db.from("joshua_code_changes").select("*").in("status", ["published", "live", "failed"]).gt("updated_at", new Date(Date.now() - 48 * 3600_000).toISOString()).order("created_at", { ascending: false }).limit(1);
  const c = (data ?? [])[0] as CodeChange | undefined;
  const asks = /\b(?:change|edit|code|it)\b.{0,20}\b(?:done|ready|finished|going|working|live)\b|\bwhat (?:did you|have you) changed?\b/i.test(q);
  if (c?.trail?.some((t) => t.text.includes("the Portal's coding model")) && (!c.told_status || asks)) {
    await setChange(c.id, { told_status: c.status }, false);
    if (c.status !== "failed") return `I made that code change: ${c.summary}. ${/index\.html/.test((c.files ?? []).map((f) => f.path).join()) ? "Reload the page in a minute to see it" : "It's in my brain now"}. If you don't like it, say undo that change.`;
    if (c.error !== "you cancelled it") return `That code change didn't work out: ${(c.error ?? "it stopped partway").replace(/[.;]+$/, "")}. Nothing went live.`;
  }
  const order = q.replace(/^(?:help me|let'?s|let me|we should|help)(?: to)? /i, "");
  if (EDIT_ASK.test(order) && (HIS_CODE.test(order) || Date.now() - coding.asked < 90_000)) {
    if (!SELF_OK) return "I can't change my code until my GitHub key is set up.";
    if (topicStems(order.replace(HIS_CODE, " ")).length < 1) { coding.asked = Date.now(); return "Sure. Start with the word change, and tell me exactly what you want different."; }
    coding.asked = 0; coding.since = Date.now(); coding.cancelled = false;
    background(draftChange(order, "both").finally(() => { coding.since = 0; }));
    return "Okay, I'm on it with my coding model. It takes around five minutes, and I can't chat while it works. It goes live on its own when it's done.";
  }
  return null;
}
const HIS_CODE = /\byourself\b|\b(?:your|joshua'?s) (?:own )?(?:code|page|ui|screen|orb|brain|captions?|labels?|buttons?|app|website|clock|cards?)\b|\bthe (?:page|screen|orb|captions?|labels?|buttons?|ui)\b/i;
/** Orders he can't carry out with only the Portal's model. Questions always get an answer. */
function cantAlone(userText: string): string | null {
  const q = plainAsk(userText);
  if (/\?\s*$/.test(userText) && !/^(?:hey |okay |ok |joshua |can |could |will |would )/i.test(userText.trim())) return null;
  if (EDIT_ASK.test(q.replace(/^(?:help me|let'?s|let me|i want to|we should|help)(?: to)? /i, "")) && CODE_THING.test(q)) return portalCoder()?.installed() ? "I can only change my own code, not write new programs. Tell me what to change about me." : "Writing code takes a bigger model than the one on the Portal. I can read my code to you, though.";
  if (/^(?:send|publish|deploy|schedule|forget|text|book|order|buy|cancel|delete)\b/i.test(q)) return "I don't have a way to do that one with just the Portal.";
  return null;
}
const CODE_THING = /\b(?:yourself|code|script|app|website|web ?page|program|function|html|css|python|javascript)\b|\byour (?:page|ui|screen|orb|brain|voice)\b/i;
/** "Do you have access to Spotify?": he checks for real instead of guessing. */
const CAN_ASK = /\baccess\b|\bconnected\b|\bhooked up\b|\blinked\b|^(?:do|does|can|could|are|is|did|have) (?:you|your|he|it|spotify|github)\b[^?]{0,40}\b(?:have|use|see|read|control|reach|open|work(?:ing)?|get|able|on)\b|\bwhat (?:all )?can you (?:do|access|use)\b|\bwhat(?:'s| is| are) (?:you|your) (?:able|tools|abilities|capabilities)\b/i;
function abilityPlan(q: string): (() => Promise<Known>) | null {
  if (!CAN_ASK.test(q)) return null;
  const about = /\bspotify|music\b/i.test(q) ? "spotify" : /\bgit ?hub\b/i.test(q) ? "github" : /\b(?:your|own) (?:own )?(?:code|source)\b/i.test(q) ? "code" : /\b(?:internet|web|google|online|news)\b/i.test(q) ? "web" : new RegExp(`\\b(?:${AGENT_NAME}|e-?mail)\\b`, "i").test(q) ? "silas" : /\b(?:memory|memories|database|pocketbase)\b/i.test(q) ? "memory" : /\bweather\b/i.test(q) ? "weather" : /\b(?:tools|everything|abilities|capabilities|able to do|what (?:all )?can you)\b/i.test(q) ? "all" : "";
  if (!about) return null;
  return async () => {
    const music = about === "spotify" || about === "all" ? await spotifyNow() as { linked: boolean; error?: string } : null;
    if (about === "spotify") return did(!music!.linked ? "Not yet, Spotify isn't linked to me." : music!.error ? `Spotify is linked, but it just told me this: ${music!.error}` : "Yes, I'm connected to Spotify. Tell me what to play.");
    if (about === "github" || about === "code") {
      const files = await codeFiles("").catch(() => null);
      return did(files ? `Yes, I just opened my code on GitHub. It's ${Object.values(files).reduce((n, t) => n + t.split("\n").length, 0)} lines. Ask me how any part works.` : "I should, but GitHub didn't answer just now.");
    }
    if (about === "web") return did(TAVILY_KEY ? "Yes, I can search the web. Ask me to look something up." : "Only Wikipedia right now.");
    if (about === "silas") return did(EMAIL_OK ? `Yes, I can send things to ${AGENT_NAME}. Start with "ask ${AGENT_NAME} to" and I'll pass it on.` : `No, ${AGENT_NAME} isn't set up.`);
    if (about === "weather") return did("Yes, I can check the weather anywhere.");
    if (about === "memory") return await lookAtMyself("database");
    return did(`I can ${[music!.linked && "play Spotify", "search the web", "check the weather", "read my own code and errors", EMAIL_OK && `message ${AGENT_NAME}`].filter(Boolean).join(", ")}, and remember what you tell me.`);
  };
}
const did = (note: string): Known => ({ note: /[.!?…]$/.test(note) ? note : `${note}.`, shown: null, say: true });
/** A tool his own program can run from what Chris said, with no other AI: the Portal's model then tells him how it went. */
function localPlan(userText: string): (() => Promise<Known>) | null {
  const q = plainAsk(userText);
  let m: RegExpExecArray | null;
  if (Date.now() - askedWhichPart < 90_000 && q.split(" ").length <= 6 && MY_PARTS.some(([re]) => re.test(q))) return () => { askedWhichPart = 0; return lookAtMyself(`how does your ${q} code work`); };
  const able = abilityPlan(q);
  if (able) return able;
  const music = musicPlan(q);
  if (music && SPOTIFY_OK) return async () => {
    try {
      if (music === "now") {
        const now = await spotifyNow() as { playing?: { title: string; artist: string; isPlaying: boolean } | null };
        return did(now.playing ? `${now.playing.isPlaying ? "This is" : "It's paused on"} ${now.playing.title} by ${now.playing.artist}.` : "Nothing's playing on Spotify right now.");
      }
      const done = await runSpotify(music);
      spotify.last = done; spotify.lastAt = Date.now();
      console.log(`spotify: ${done}`);
      return did(`${done.replace(/^Started/, "Playing")}.`);
    } catch (e) {
      const why = e instanceof SpotifyError ? e.message : "Spotify didn't answer";
      console.error(`spotify failed: ${why}`);
      return did(`That didn't work: ${why.replace(new RegExp(`\\b${OWNER_NAME}\\b`, "g"), "you").replace(/\b(?:he|you) needs\b/gi, "you need").replace(/([.!?] )you\b/g, "$1You").replace(/\bhis\b/g, "your")}.`);
    }
  };
  if (EDIT_ASK.test(q) && /\b(?:your|yourself|code|page|script|app|website)\b/i.test(q)) return null; // writing code takes a bigger model
  if ((m = new RegExp(`^(?:e-?mail|ask|tell|have|get|message) ${AGENT_NAME}(?: to| that)? (.{4,})$`, "i").exec(q)) && EMAIL_OK) {
    const task = m[1];
    return async () => {
      const subject = cut(task, 70);
      await sendAgentEmail({ subject, body: `${OWNER_NAME} asked: ${task}` });
      const { data } = await db.from("joshua_agent_tasks").select("status").eq("subject", subject).order("sent_at", { ascending: false }).limit(1);
      return did(data?.[0]?.status === "failed" ? `That didn't go through to ${AGENT_NAME}.` : `I sent that to ${AGENT_NAME}. I'll know more when he answers.`);
    };
  }
  if (new RegExp(`\\b${AGENT_NAME}\\b`, "i").test(q)) return async () => {
    await Promise.race([agentContext(userText).catch(() => null), new Promise((r) => setTimeout(r, 5000))]);
    const { data } = await db.from("joshua_agent_tasks").select("*").not("id", "like", "vm:%").order("sent_at", { ascending: false }).limit(1);
    const t = data?.[0] as { subject?: string; status?: string; response?: string; sent_at?: string } | undefined;
    if (!t) return did(`I haven't sent ${AGENT_NAME} anything yet.`);
    return did(t.response ? `${AGENT_NAME} answered about "${cut(t.subject ?? "", 60)}": ${cut(t.response, 260)}` : `${AGENT_NAME} hasn't answered about "${cut(t.subject ?? "", 60)}" yet${t.sent_at ? `. I sent it ${ageLabel(t.sent_at)}` : ""}.`);
  };
  if ((m = /^(?:have|tell|ask|get) your (?:own )?computer(?: to)? (.{4,})$/i.exec(q)) && VM_OK) { const task = m[1]; return async () => { await queueComputerTasks([task]); return did("I gave that to my computer. It usually takes a few minutes."); }; }
  if ((m = /^(?:always |please )?(?:remember|don'?t (?:ever )?forget|never forget)(?: this)?(?: forever)?[:,]?(?: that)? (?!when\b|how\b|what\b|who\b|the time\b)(.{4,})$/i.exec(q)) && !/\?\s*$/.test(userText)) {
    const what = m[1];
    return async () => { await pinMemory({ about: null, content: `${OWNER_NAME} asked you to remember: "${cut(what, 400)}"` }); return did("Got it, I saved that for good."); };
  }
  if (/\bgithub\b|\bworkflows?\b|\bcommits?\b/i.test(q) && GH_OK) return async () => {
    const lines = (await githubActivity()).split("\n");
    const at = lines.indexOf("Workflow runs:");
    const clean = (l: string) => cut(l.replace(/^- (?:[0-9a-f]{7} by [^,]+, )?/, "").replace(/ on [0-9a-f]{7}/, ""), 110);
    const commits = lines.slice(2, at < 0 ? 5 : Math.min(at, 5)).map(clean);
    return { shown: null, note: at < 0 ? cut(lines[0], 200) : `You checked your GitHub just now. Latest changes: ${commits.join("; ")}.${lines[at + 1] ? ` Latest run: ${clean(lines[at + 1])}.` : ""}` };
  };
  const his = /\b(?:you|your|yours|yourself|own|joshua'?s?)\b/i.test(q), mineToo = /\b(?:my|me|i|i'm)\b/i.test(q);
  if ((ERROR_TALK.test(q) && (his || !mineToo)) || ((CODE_TALK.test(q) || SHOW_CODE_ASK.test(q)) && (/\b(?:your|yours|yourself|own|joshua'?s)\b/i.test(q) || /\bhow (?:do|does|did|are|were) you\b/i.test(q))) || DATA_TALK.test(q)) return () => lookAtMyself(userText);
  if (/\b(?:weather|forecast|temperature|raining|going to rain|snowing)\b/i.test(q)) return async () => {
    m = /\b(?:in|for|at) ([a-z][a-z .,'-]+?)(?: (?:right now|now|today|tonight|tomorrow|this week|this weekend))?$/i.exec(q);
    const place = m && !/^(?:the|this|today|tomorrow|tonight)\b/i.test(m[1]) ? m[1] : HOME_PLACE;
    const when = /\btomorrow\b/i.test(q) ? "tomorrow" : /\bweek|\bdays\b/i.test(q) ? "week" : "now";
    const lines = (await weatherReport(place, when)).split("\n").map((l) => l.replace(/;?\s*sunrise.*$/i, "").replace(/, humidity.*$/i, "").replace(/°[CF]/g, ""));
    return did(cut(lines.length < 2 ? lines[0] : (when === "tomorrow" ? lines.slice(2, 3) : when === "week" ? lines.slice(2, 5) : lines.slice(1, 3)).join(". ").replace(/ chance of rain or snow/g, " chance of rain"), 320));
  };
  const about = (m = /^(?:search|google|look up|look online|find out|do a search|search up)(?: (?:the )?(?:web|internet|online|google))?(?: for| about)? (.{2,})$/i.exec(q)) ? m[1]
    : /\b(?:news|scores?|stock|headlines)\b|\bprice of\b/i.test(q) ? q.replace(/^(?:tell me|give me|what(?:'s| is| are)) /i, "")
    : q.split(" ").length >= 4 && /^(?:who|when|where|what|which|how)(?:'s|'re)?\b/i.test(q) && !/\b(?:i|i'm|i've|my|me|mine|we|our|us|you|you're|your|yours|this|that|it)\b/i.test(q) ? q : "";
  if (about) return async () => {
    console.log(`web search: "${about}"`);
    const found = await webSearch(about);
    const first = found.split("\n").find((l) => /^Summary:|^1\.|^- /.test(l));
    return did(first ? cut(first.replace(/^Summary:\s*|^1\.\s*|^- /, ""), 340) : "I searched, but nothing useful came up.");
  };
  if (PAST_TALK.test(q)) return () => lookAtMyself(userText);
  return null;
}
/** The note is written to him ("Your code…"); this is how he'd say it himself, if his model gets it wrong. */
const asMe = (all: string): string => { const at = all.indexOf(", says: "); return at < 0 ? mine(all) : mine(all.slice(0, at)) + all.slice(at); }; // a line of code is quoted as it is
const mine = (t: string) => t.replace(/\bYour\b/g, "My").replace(/\byour\b/g, "my").replace(/\bYou\b/g, "I").replace(/\byou\b/g, "I").replace(/\btold I\b/g, "told me").replace(/\b[Hh]e told me\b/g, "you told me").replace(/(: )(?:He is|he is)\b/g, "$1you are").replace(/(: )(?:He|he)\b/g, "$1you").replace(/(: )(?:His|his)\b/g, "$1your");

async function handleChatStream(req: Request, body: Body, ctx: Promise<Prepared>): Promise<Response> {
  // announce: Joshua speaks up on his own because his agent replied (no message from Chris)
  const announce = body.announce === true;
  // how long each step takes before he starts answering (one log line per reply)
  const t0 = Date.now(); const took: Record<string, number> = {};
  const timed = <T,>(name: string, p: Promise<T>): Promise<T> => p.finally(() => { took[name] = Date.now() - t0; });
  if (!announce) lastTalkAt = Date.now();
  let userText = announce ? ANNOUNCE_NOTE : latestUserText(body);
  const wantVoice = body.voice === true;
  const alone = mainAI === "local" && openRouterOff(); // only the Portal's own model
  if (alone && announce) throw new HttpError(409, "nothing_new", "OpenRouter is turned off.");
  const frames = announce || alone ? [] : readFrames(body);
  if (!announce && !frames.length) {
    const instant = (await switchBrain(userText).catch(() => null)) ?? await instantReply(userText).catch(() => null)
      ?? (alone ? await codingReply(userText).catch((e) => (console.error("coding reply failed", e), null)) : null)
      ?? (!alone ? null : cantAlone(userText) ?? (localPlan(userText) && localEngine()?.ready() ? null : localEngine()?.ready() ? null : "My brain on the Portal is still loading. Give me a minute."));
    if (instant) {
      await addTurn("user", userText);
      await addTurn("assistant", instant);
      console.log(`instant reply (no AI) in ${Date.now() - t0} ms: "${instant}"`);
      if (!asksWhichModel(userText)) lastWroteBy = READY_MADE;
      return speakAsStream(req, instant, wantVoice, { by: READY_MADE });
    }
  }
  // short everyday questions: skip the long lookups and use the quick model
  const local = !announce && !frames.length && localTurn(userText);
  const fast = local || (!announce && !frames.length && quickTurn(userText));
  // his eyes start looking right away, while memories and context load
  const sight = frames.length
    ? describeFrames(frames, userText).then((d) => d, (e) => {
      console.error("video: no vision model could describe the camera", e instanceof Error ? e.message : e);
      return "";
    })
    : Promise.resolve(null);
  const nothing: RecordsFound = { searched: false, window: null, turns: [], memories: [] };
  const [prepared, keyword, semantic] = await Promise.all([
    timed("load", ctx),
    timed("search", announce || fast ? Promise.resolve(nothing) : searchRecords(userText)),
    timed("semantic", announce || local || JUST_HELLO.test(userText.trim()) ? Promise.resolve(noSemantic()) : semanticInTime(userText, ctx)),
  ]);
  const skip = announce || fast;
  const found = mergeFound(keyword, semantic);
  const [codeInfo, selfInfo, agent, sheetInfo, spotifyInfo, glitchInfo, awareInfo, notebook, inner, shown] = await Promise.all([
    timed("code", Promise.resolve(skip ? "" : codeContext(userText, prepared.turns))),
    timed("self", Promise.resolve(skip ? "" : selfContext(userText))),
    timed("agent", local ? Promise.resolve({ text: "", newIds: [], codeTold: [] } as unknown as Awaited<ReturnType<typeof agentContext>>) : Promise.resolve(agentContext(skip ? "" : userText))),
    timed("sheet", Promise.resolve(skip ? "" : sheetContext(userText, prepared.turns))),
    timed("spotify", Promise.resolve(skip ? "" : spotifyContext(userText, prepared.turns))),
    timed("glitch", skip ? Promise.resolve("") : glitchContext(userText).catch(() => "")),
    timed("aware", announce || local ? Promise.resolve("") : selfAwareness(userText, prepared.turns).catch((e) => (console.error("self-awareness failed", e), ""))),
    timed("notebook", announce || local ? Promise.resolve("") : phrasebookNote()),
    timed("inner", announce || local ? Promise.resolve("") : innerLifeNote(prepared.turns).catch(() => "")),
    timed("codeview", skip ? Promise.resolve(null) : codeView(userText).catch((e) => (logGlitch("lookup_failed", `couldn't pull up his code for the screen: ${e instanceof Error ? e.message : e}`), null))),
  ]);
  if (announce && !agent.newIds.length && !agent.codeTold?.length) {
    if (!(await bedtimeDue())) throw new HttpError(409, "nothing_new", "No new reply from the agent.");
    bedtimeSaidOn = nightKey(); // one nudge per night
    userText = BEDTIME_NOTE;
  }
  const { messages, mem, turns } = composeTurn(
    prepared,
    userText,
    str(body.systemPrompt, 1000),
    found,
    [shown ? codeViewNote(shown) : "", heardNote(body, userText), inner, awareInfo, notebook, selfInfo, glitchInfo, agent.text, spotifyInfo, sheetInfo, codeInfo].filter(Boolean).join("\n\n"),
    semantic.sims,
  );
  const relay = mainAI === "local" && !local && !!localEngine()?.ready();
  if (relay) messages[messages.length - 1] = { ...messages[messages.length - 1], content: `${messages[messages.length - 1].content}\n\n${HELPER_NOTE}` };
  const seen = await sight;
  const visionFailed = seen === "";
  if (seen) console.log(`video: eyes saw: ${seen.slice(0, 140)}`);
  // writing code is worth a moment of thought; everything else answers right away
  const quick = !WRITE_CODE_ASK.test(userText);
  const plan = alone && local ? localPlan(userText) : null;
  let known: Known | null = null;
  const ask = async (extra: WireMsg[] = []): Promise<Response> => {
    if (plan && !extra.length) {
      known ??= await plan().catch((e): Known => { console.error("lookup failed:", e instanceof Error ? e.message : e); return did("I tried, but that didn't answer just now."); });
      if (!known.say) known = { ...known, note: asMe(known.note), say: true };
      return await askLocal(localMessages(handoff(userText, known.note), prepared, 1200), 150, 0.2);
    }
    if (local && !extra.length) {
      return askLocal(localMessages(userText, prepared)).catch((e) => {
        console.error("the local brain didn't answer; using a free OpenRouter model:", e instanceof Error ? e.message : e);
        return askFree(messages, { penalties: true, stream: true, quick: true, effort: "low", maxTokens: 400 }, 30000);
      });
    }
    if (fast && !extra.length) return askFree(messages, { penalties: true, stream: true, quick: true, models: QUICK_MODELS, effort: "low", maxTokens: 400 }, 30000);
    if (seen === null) return askFree([...messages, ...extra], { penalties: true, stream: true, quick }, 60000);
    const note = seen
      ? `${VIDEO_NOTE}\n\nWHAT YOU SEE RIGHT NOW:\n${seen}`
      : `(${OWNER_NAME}'s video is on, but your eyes couldn't make anything out just now. If he asks what you see, tell him honestly you couldn't see it this time.)`;
    const seeing = messages.map((m, i) => (i === 0 ? { ...m, content: `${m.content}\n\n${note}` } : m));
    return askFree([...seeing, ...extra], { penalties: true, stream: true, quick }, 60000);
  };
  took.context = Date.now() - t0;
  const [upstream] = await Promise.all([
    plan ? Promise.resolve(null) : timed("model", ask()), // (a lookup starts below, once he's said "one sec")
    announce ? Promise.resolve() : addTurn("user", userText),
  ]);
  console.log(`reply timing${local ? " (local brain)" : fast ? " (quick model)" : ""}${mainAI === "local" && !local ? " (OpenRouter free)" : ""} (ms from request): ${Object.entries(took).sort((a, b) => a[1] - b[1]).map(([k, v]) => `${k} ${v}`).join(", ")}`);

  const encoder = new TextEncoder();
  let listenerGone = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Record<string, unknown>) => {
        if (listenerGone) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          listenerGone = true;
        }
      };
      const spoken: string[] = [];
      let voiceOk = wantVoice;
      let audioInOrder: Promise<void> = Promise.resolve();
      let stayedQuiet = false;
      const helperSaid: string[] = []; // OpenRouter's note, never spoken as is
      let passing = false, held = 0;
      // who wrote the sentence being sent: the page shows it exactly while that sentence is heard
      let by: WroteBy | null = null, ready = false;
      const canned = (line: string) => { ready = true; onSentence(line); ready = false; };
      const holdOn = () => { // the handoff takes a few seconds, so he isn't left in silence
        if (!(relay || plan) || announce || !wantVoice || held || listenerGone) return;
        passing = true; canned(HOLD_ON[Math.floor(Math.random() * HOLD_ON.length)]); passing = false;
        held = 1;
      };
      const onSentence = (sentence: string) => {
        // background noise, the TV, other people talking: he chose not to answer
        if (/^\(?\s*(?:nothing|no reply|silence|stay(?:ing)? quiet)\s*\)?\.?$/i.test(sentence.trim())) { stayedQuiet = true; return; }
        if ((relay || plan) && !passing) { helperSaid.push(sentence); if (!plan) holdOn(); return; }
        if (local && !plan) { sentence = tidyLocal(sentence, spoken.length); if (!sentence) return; }
        spoken.push(sentence);
        const index = spoken.length - 1;
        const who = ready || !by ? READY_MADE : by;
        send({ t: "text", text: sentence, i: index, who });
        if (!voiceOk || listenerGone) return;
        const tts = speak(sentence); // start right away; deliver in order
        audioInOrder = audioInOrder.then(async () => {
          const result = await tts;
          if (result.audio) send({ t: "audio", audio: result.audio, i: index, who });
          else if (voiceOk) {
            voiceOk = false;
            logGlitch("voice_failed", `Alok's voice didn't work, so the reply was text only: ${result.voiceError ?? "unknown reason"}`);
            send({ t: "voice_error", message: result.voiceError });
          }
        });
      };
      // code he writes goes straight to the canvas on Chris's screen (and is never read aloud)
      const onCode = (b: { lang: string; code: string }) => send({ t: "code", text: b.code, lang: b.lang || "code" });
      const splitter = new SentenceSplitter(onSentence, onCode);
      if (shown) send({ t: "code", ...shown });
      try {
        if (plan) holdOn();
        let up = upstream ?? await ask().catch((e) => { console.error("the local brain didn't answer:", e instanceof Error ? e.message : e); return new Response("data: [DONE]\n\n"); });
        if ((known as Known | null)?.shown) send({ t: "code", ...(known as unknown as Known).shown });
        const extra: WireMsg[] = [];
        let lookups = 0;
        let retried = false;
        let nudged = false;
        let handedTo = "";
        for (;;) {
          const start = splitter.raw.length;
          let q: ToolCall | null = null;
          for await (const piece of streamDeltas(up, (id) => { by = wroteBy(id); if (relay) send({ t: "working", ...by }); })) {
            if (listenerGone) break; // Chris started speaking: stop generating at once, mid-sentence
            splitter.push(piece);
            if (lookups < 3 && (q = pendingTool(splitter.raw, lookups))) break; // stop and look it up
          }
          if (listenerGone) break;
          // he wrote the lookup line and stopped, with no line break after it
          if (!q && lookups < 3) q = pendingTool(`${splitter.raw}\n`, lookups);
          const said = splitter.raw.slice(start);
          if (q) {
            lookups++;
            holdOn();
            const results = await runTool(q);
            extra.push({ role: "assistant", content: said }, { role: "user", content: toolNote(q, results) });
            splitter.push("\n");
            up = await ask(extra);
            continue;
          }
          if (!local && !nudged && lookups < 3 && (promisedLookup(said) || TOOL_MARKUP.test(said))) {
            nudged = true;
            console.log("he promised a lookup without writing one; giving him the chance to do it");
            extra.push({ role: "assistant", content: said }, { role: "user", content: LOOKUP_NUDGE });
            splitter.push("\n");
            up = await ask(extra);
            continue;
          }
          // the model answered with nothing at all: ask once more
          if (!plan && !said.replace(/<think>[\s\S]*?(<\/think>|$)/gi, "").trim() && !retried) {
            retried = true;
            console.error("empty answer from the model; asking again");
            logGlitch("ai_empty", "the AI model sent back an empty answer, so he asked it again");
            up = await ask(extra);
            continue;
          }
          break;
        }
        const interrupted = listenerGone;
        if (!interrupted) {
          splitter.end();
          // only hidden commands (like starting a code change): say a short line instead of nothing
          if (plan && known) { // checked before he says it, the same way as anything passed on from OpenRouter
            const k = known as Known;
            const said = helperSaid.map((x) => tidyLocal(x, 0)).filter(Boolean).slice(0, 5).join(" ");
            const wrong = !said || madeUpNumber(said, `${k.note} ${userText}`) || lostIt(said, k.note);
            if (wrong) console.error("the local brain changed the answer; saying what the lookup found instead");
            passing = true;
            if (wrong) canned(k.note); else for (const x of helperSaid.map((l) => tidyLocal(l, 0)).filter(Boolean).slice(0, 5)) onSentence(x);
          }
          const nothingYet = () => !(relay ? helperSaid : spoken.slice(held)).join("").trim();
          if (nothingYet() && splitter.blocks.length) canned("It's up on your canvas.");
          if (nothingYet()) {
            const fallback = silentReplyFallback(splitter.raw);
            if (fallback) canned(fallback);
          }
          if (relay && helperSaid.length) {
            const note = helperSaid.join(" ").replace(/\s+/g, " ").trim();
            const helper = by as WroteBy | null;
            passing = true;
            let ok = false;
            if (helper) try { // (no helper: the free models failed, and the line saying so is ours)
              const asked = announce ? "" : userText;
              let wrong = false;
              const lines: string[] = [];
              const mouth = new SentenceSplitter((s) => { const t = tidyLocal(s, lines.length, 6); if (t) lines.push(t); });
              for await (const piece of streamDeltas(await askLocal(localMessages(handoff(asked, note), prepared, 1200), 160, 0.2), (id) => { by = { ...wroteBy(id), helper: helper.model }; })) {
                if (listenerGone) break;
                mouth.push(piece);
              }
              if (!listenerGone) mouth.end();
              // checked as a whole before he says any of it, so he never has to take something back
              const said = lines.join(" ");
              wrong = madeUpNumber(said, `${note} ${asked}`) || lostIt(said, note);
              if (wrong && !listenerGone) console.error("the local brain changed the answer; reading the note out instead");
              ok = !wrong && !listenerGone && lines.length > 0;
              if (ok) { handedTo = mouth.raw; for (const l of lines) onSentence(l); }
            } catch (e) {
              console.error("the local brain couldn't pass it on; reading the note out instead:", e instanceof Error ? e.message : e);
            }
            if (!ok) { // the exact note is better than a wrong number or silence (and if he was cut off, his commands still run)
              by = helper;
              if (localTalk?.msgs.at(-1)?.role === "user") localTalk.msgs.pop();
              for (const s of helperSaid) onSentence(s);
            }
          }
          await audioInOrder;
        } else if (SELF_OK && !announce) {
          // he was cut off, but a change request he'd already written out still counts (it goes first in the reply)
          const written = splitter.raw.slice(0, splitter.raw.lastIndexOf("\n") + 1);
          const started = splitReply(written).code.filter((c) => c.action === "edit");
          if (started.length) background(runCodeCommands(started));
        }
        const alarmCmds = splitReply(splitter.raw).alarms;
        if (alarmCmds.length && !interrupted) await runAlarmCommands(alarmCmds);
        const reply = spoken.slice(held).join(" ").trim();
        if (!reply && stayedQuiet) {
          console.log(`stayed quiet: "${userText.slice(0, 80)}" sounded like background, not ${OWNER_NAME} talking to him`);
          if (!interrupted) send({ t: "done", reply: "", quiet: true });
        } else if (!reply) {
          if (!interrupted) send({ t: "error", code: "empty_text_reply", error: "Joshua did not return a reply." });
        } else {
          // remember only what was actually said before the interruption; the unsent rest never happened.
          // Code he wrote out is kept with the turn, so he knows what's on the canvas when Chris asks for changes.
          const code = splitter.blocks.map((b) => `\`\`\`${b.lang}\n${b.code}\n\`\`\``).join("\n\n");
          await addTurn("assistant", code ? `${reply}\n\n${code}`.slice(0, 12000) : reply);
          if (handedTo && localTalk) { localTalk.msgs.push({ role: "assistant", content: handedTo }); localTalk.at = Date.now(); }
          if (local && localTalk) { // word for word as he wrote it, or the Portal has to read the whole conversation again
            localTalk.msgs.push({ role: "assistant", content: splitter.raw || reply }); localTalk.at = Date.now(); }
          if (!interrupted) {
            if (visionFailed) logGlitch("vision_failed", "no free vision model could describe the camera this time");
            if (visionFailed) send({ t: "vision_error", message: "Joshua couldn't see the video this time (no free vision model answered). He'll keep trying." });
            if (by) lastWroteBy = by;
            console.log(`answered by ${by ? sayWho(by) : "nobody (the free models failed)"}`);
            send({ t: "done", reply, by, alarms: alarmCmds.length > 0, music: SPOTIFY_OK && (splitReply(splitter.raw).spotify.length > 0 || (!announce && MUSIC_ASK.test(userText))) });
            if (!announce) afterReply(userText, reply, splitter.raw, mem, turns, prepared);
            if (!announce) background(markShared(reply));
            background(markTold(agent.newIds));
            background(markCodeTold(agent.codeTold ?? []));
          }
        }
      } catch (e) {
        console.error("stream failed", e);
        logGlitch("reply_broke", `a reply stopped partway${spoken.length ? ` after ${spoken.length} sentence${spoken.length === 1 ? "" : "s"}` : " before he said anything"}: ${e instanceof HttpError ? e.message : e instanceof Error ? e.message : String(e)}`);
        const partial = spoken.join(" ").trim();
        if (partial) await addTurn("assistant", partial).catch(() => {});
        const known = e instanceof HttpError && /^text_(daily_limit|provider_limit|upstream)$/.test(e.code);
        send({ t: "error", code: known ? (e as HttpError).code : "text_stream", error: known ? (e as HttpError).code === "text_daily_limit" ? (e as Error).message : (e as HttpError).code === "text_provider_limit" ? "The free AI service is busy right now. Give it a minute and try again." : "The AI service didn't answer in time. Try again." : "Joshua lost his train of thought. Try again." });
      } finally {
        try {
          controller.close();
        } catch { /* already closed */ }
      }
    },
    cancel() {
      listenerGone = true; // Chris interrupted him: truncate here, save only what was already spoken
    },
  });
  return new Response(stream, {
    headers: { ...cors(req), "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" },
  });
}

// After every exchange, a separate pass decides what is worth remembering.
// The chat model stays focused on talking; this keeps memory reliable even with small models.
const EXTRACT_PROMPT = `You are the memory of Joshua, a voice companion for ${OWNER_NAME}.
Read the latest exchange (with a little earlier context), the people Joshua knows, and the memories he already has.
Output ONLY lines in the formats below, or the single word NONE.

REMEMBER|kind|importance 1-10|emotion or none|about|content
FORGET|short description of an existing memory that is now wrong or finished
PERSON|name|relationship to ${OWNER_NAME}|other names he uses for them, comma separated|full updated description|important dates or none
PIN|about|the thing to keep forever, as a complete sentence
ERASE|precise description of what to forget (key words, names, what it was about)|person name or none
ASK|what ${OWNER_NAME} told Joshua matters to him about how Joshua talks or acts, in plain words ("He doesn't want to hear 'straight up'", "He likes short answers while driving")|the exact words he asked Joshua to stop saying, or none
UNASK|short description of a standing request ${OWNER_NAME} took back

Kinds for REMEMBER:
- fact: stable details about ${OWNER_NAME} (job, places, likes, dislikes, routines, health context, plans with dates)
- long_term: how ${OWNER_NAME} likes Joshua to talk, running jokes, shared history
- open_thread: something unfinished to follow up on later (an upcoming event, a problem in progress, a decision he's weighing)
- life_context: an ongoing situation that colors how he's doing for days or weeks (a hard stretch at work, someone sick, training for something, a breakup, moving), with dates: "<situation>, since <Month> <day>, <year>". Importance 7+ if it's serious. When it's over, FORGET it and REMEMBER the outcome.
- emotion: how he feels right now and why. Importance reflects how strong and significant it is; strong feelings about big events last longer.
- core: only identity-level facts (his name, closest relationships, what matters most to him)
The "about" field: the person's name if the memory is about someone, otherwise a short topic or none.

People:
- Output PERSON whenever he mentions someone with a new detail. Use their real name if known, otherwise how he refers to them ("Mom"). Aliases: every way he refers to them ("mom", "my mother", a nickname).
- The description is the complete, updated picture (1 to 3 sentences): combine what's already known with anything new; never drop existing details unless they changed.

His commands (follow exactly):
- "remember this forever", "always remember", "never forget", "don't ever forget": output PIN with the thing he means.
- When he tells Joshua how to talk or act from now on ("stop saying X", "don't call me that", "keep it shorter", "always tell me when a change is ready"), output ASK. When he takes one back ("you can say that again", "never mind that rule"), output UNASK. Not for one-off requests.
- "forget that", "forget this ever happened", "erase that", "delete that memory": output ERASE describing exactly what he means (from the conversation). Add the person's name only if he wants everything about that person forgotten. After ERASE, don't REMEMBER anything about that topic.

Rules:
- Save specifics (who, what, when), not vague summaries like "${OWNER_NAME} talked about family".
- Write each memory as a complete sentence that makes sense on its own months from now.
- Dates: turn relative dates ("Thursday", "next week", "tomorrow") into real dates using today's date below, written as "<what> on <Month> <day>, <year>".
- Birthdays and anniversaries: "<person>'s birthday is <Month> <day>" (birth year only if he said it), as fact with importance 8, and put the date in that person's PERSON line too.
- If something already exists, only output it again when it changed. If a plan happened or a problem got solved, FORGET the open thread and REMEMBER the outcome.
- Only save details ${OWNER_NAME} actually said in the conversation; the formats above are templates, not facts.
- Never save what Joshua said about himself unless ${OWNER_NAME} asked him to remember it. Never invent anything.
- Most small talk has nothing worth saving: output NONE.`;

async function extractMemories(userText: string, reply: string, earlier: Turn[], known: Memory[], people: Person[]) {
  const command = MEMORY_CMD.test(userText);
  if (!command && userText.split(/\s+/).length < 3 && !/\d/.test(userText)) return; // "ok", "yeah", "lol"
  const context = earlier.map((t) => `${t.role === "user" ? OWNER_NAME : "Joshua"}: ${t.content}`).join("\n");
  const memories = known.slice(0, 50).map((m) => `- [${m.pinned ? "pinned " : ""}${m.kind}] ${m.content}`).join("\n") || "(none yet)";
  const roster = people.slice(0, 40).map((p) =>
    `- ${p.name}${p.relationship ? ` (${p.relationship})` : ""}${p.aliases.length ? `, also "${p.aliases.join('", "')}"` : ""}: ${p.summary ?? ""}${p.important_dates ? ` Dates: ${p.important_dates}` : ""}`
  ).join("\n") || "(none yet)";
  const out = await llm(
    [
      { role: "system", content: EXTRACT_PROMPT },
      {
        role: "user",
        content: `Today: ${localTime(new Date())}\n\nPeople Joshua knows:\n${roster}\n\nMemories Joshua already has:\n${memories}\n\nStanding requests already saved (don't ASK these again):\n${(asksCache ?? []).map((a) => `- ${a.ask}`).join("\n") || "(none yet)"}\n\nEarlier context:\n${context || "(none)"}\n\nLatest exchange:\n${OWNER_NAME}: ${userText}\nJoshua: ${reply}${
          command ? `\n\n(${OWNER_NAME} gave a memory command in his latest message: carry it out with PIN or ERASE.)` : ""
        }`,
      },
    ],
    { models: MEMORY_MODELS, maxTokens: 900, temperature: 0.2 },
  );
  const { remember, forget, pins, erases, people: who } = splitReply(out);
  for (const m of out.matchAll(/^[\s*-]*ASK\s*\|([^|\n]+)(?:\|([^\n]*))?$/gm)) {
    const phrase = (m[2] ?? "").replace(/["“”'`]/g, "").trim();
    await addAsk(m[1].trim(), /^(none|null|n\/a|-|)$/i.test(phrase) ? null : askPhrase(phrase), earlier).catch((e) => console.error(e));
  }
  for (const m of out.matchAll(/^[\s*-]*UNASK\s*\|([^\n]+)$/gm)) await dropAsk(m[1], earlier).catch((e) => console.error(e));
  for (const e of erases) await eraseTopic(e.what, e.person);
  await applyMemoryOps(erases.length ? [] : remember, forget);
  for (const p of pins) await pinMemory(p);
  if (!erases.length) await upsertPeople(who);
}

// Fold old turns into episodic memory so long-running conversations never "reset"
const SUMMARY_PROMPT = `You maintain the long-term memory of Joshua, a voice companion for ${OWNER_NAME}.
You will get an older stretch of their conversation with timestamps.
1) On the first line, write a short episodic summary (2 to 4 sentences, past tense, from Joshua's point of view: "Chris and I talked about…"). Include when it happened, what mattered, how ${OWNER_NAME} seemed to feel, and anything left unresolved.
2) Then, on separate lines, add any lasting facts, preferences, important events, or unfinished topics as:
REMEMBER|kind|importance 1-10|emotion or none|about|content
where kind is long_term, fact, open_thread, or core (core only for truly identity-level facts).
Do not invent anything that is not in the transcript.`;

async function maybeSummarize() {
  const { count } = await db.from("joshua_brain_turns").select("id", { count: "exact", head: true }).eq("summarized", false)
    .eq("forgotten", false);
  if ((count ?? 0) <= SUMMARIZE_AFTER) return;

  const batch = must(
    await db.from("joshua_brain_turns").select("id").eq("summarized", false).eq("forgotten", false).order("id")
      .limit(SUMMARIZE_BATCH),
  ) as { id: number }[];
  // Claim the batch so two replies can't summarize the same turns
  const claimed = must(
    await db.from("joshua_brain_turns").update({ summarized: true }).in("id", batch.map((b) => b.id)).eq("summarized", false)
      .select("id,role,content,created_at").order("id"),
  ) as (Turn & { id: number })[];
  if (claimed.length < 4) return;

  try {
    const transcript = claimed
      .map((t) => `[${localTime(new Date(t.created_at))}] ${t.role === "user" ? OWNER_NAME : "Joshua"}: ${t.content}`)
      .join("\n");
    const out = await llm(
      [{ role: "system", content: SUMMARY_PROMPT }, { role: "user", content: transcript }],
      { models: MEMORY_MODELS, maxTokens: 900, temperature: 0.3 },
    );
    const { text, remember } = splitReply(out);
    const summary = text.split("\n").join(" ").trim();
    if (summary) {
      must(await db.from("joshua_brain_memory").insert({
        kind: "episodic",
        importance: 6,
        content: summary.slice(0, 800),
        created_at: claimed[0].created_at,
        updated_at: claimed.at(-1)!.created_at,
      }));
      memoriesChanged();
    }
    await applyMemoryOps(remember, []);
  } catch (e) {
    // put the turns back so we can try again next time
    await db.from("joshua_brain_turns").update({ summarized: false }).in("id", claimed.map((t) => t.id));
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Memory v3: recall by meaning (embeddings), pin / erase, people, daily & weekly recaps
// ---------------------------------------------------------------------------
// Recall scores how much a memory stands out from all the others ("centered"), not raw similarity: raw scores are all
// bunched together, so "long day at work" used to match 160 memories and "I'm bored" 89, nearly all unrelated.
const SIM_MEMORY = 0.27; // how much a memory must stand out to come up on its own
const SIM_TURN = 0.4; // same for things he said before
const SIM_ERASE_TURN = 0.85; // stricter: what "forget that" hides from history
const SIM_ERASE_MEMORY = 0.88; // strictest: what "forget that" deletes

/** Same topic: at least two key words in common, covering most of the shorter text. */
function sameTopic(a: Set<string>, b: Set<string>): boolean {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared >= 2 && shared / Math.min(a.size, b.size) >= 0.6;
}

// deno-lint-ignore no-explicit-any
let embedder: any = null;
let embedOffUntil = 0;

/** Turns text into a meaning vector with Supabase's built-in gte-small model (no API key needed). */
async function embed(text: string): Promise<number[] | null> {
  if (Date.now() < embedOffUntil || !text.trim()) return null;
  try {
    // deno-lint-ignore no-explicit-any
    const ai = (globalThis as any).Supabase?.ai;
    if (!ai) {
      embedOffUntil = Date.now() + 3600_000;
      return null;
    }
    embedder ??= new ai.Session("gte-small");
    const out = await embedder.run(text.replace(/\s+/g, " ").slice(0, 1500), { mean_pool: true, normalize: true });
    const vec = Array.from(out as ArrayLike<number>);
    return vec.length === 384 ? vec : null;
  } catch (e) {
    console.error("embedding failed", e);
    embedOffUntil = Date.now() + 60_000;
    return null;
  }
}
const vectorText = (v: number[]) => `[${v.map((x) => x.toFixed(6)).join(",")}]`;

/** Gives meaning vectors to memories and turns that don't have one yet (new, edited, or from before v3). */
async function backfillEmbeddings(limit = 12) {
  let left = limit;
  for (const table of ["joshua_brain_memory", "joshua_brain_turns"] as const) {
    if (left <= 0) return;
    const { data, error } = await db.from(table).select("id,content").is("embedding", null)
      .order("created_at", { ascending: false }).limit(left);
    if (error) {
      console.error("embedding backfill failed", error);
      return;
    }
    for (const row of (data ?? []) as { id: string | number; content: string }[]) {
      const v = await embed(row.content);
      if (!v) return;
      await db.from(table).update({ embedding: vectorText(v) }).eq("id", row.id);
      left--;
    }
  }
}

type Semantic = { sims: Map<string, number>; turns: Recall[]; memories: Recall[] };
const noSemantic = (): Semantic => ({ sims: new Map(), turns: [], memories: [] });

/** Every message: find memories and past moments that mean something similar, even with different words. */
// A reply never waits long on the search by meaning: if it isn't back in time, he answers with the keyword search alone.
const SEMANTIC_WAIT_MS = Number(env("JOSHUA_SEMANTIC_WAIT_MS", "1500")) || 1500;
function semanticInTime(userText: string, ctx: Promise<Prepared>): Promise<Semantic> {
  const search = semanticSearch(userText, ctx);
  let back = false;
  search.finally(() => { back = true; });
  return Promise.race([search, new Promise<Semantic>((r) => setTimeout(() => {
    if (!back) console.log(`memory search took longer than ${SEMANTIC_WAIT_MS} ms; answering without it`);
    r(noSemantic());
  }, SEMANTIC_WAIT_MS))]);
}
// warm the search: load the embedding model and the saved vectors once at start-up, not on Chris's first message
setTimeout(() => {
  semanticSearch("warming up", Promise.resolve({ turns: [] } as unknown as Prepared)).catch(() => {});
  selfInspect().catch(() => {}); // and his self-inspection, so questions about himself never wait for it
  weatherNow().catch(() => {});
}, 3000);

async function semanticSearch(userText: string, ctx: Promise<Prepared>): Promise<Semantic> {
  try {
    let query = userText;
    const count = userText.trim().split(/\s+/).length;
    if (count < 4 || (count < 9 && /\b(he|she|him|her|they|them|it|that|this|those|there|one)\b/i.test(userText))) {
      // short follow-ups ("how's she doing?") borrow meaning from the last exchange; "I miss my family" stands on its own
      const turns = (await ctx).turns;
      const prev = turns.slice(-2).map((t) => t.content).join(" ");
      if (prev) query = `${userText} (${prev.slice(0, 400)})`;
    }
    const v = await embed(query);
    if (!v) return noSemantic();
    const { data, error } = await db.rpc("joshua_semantic", {
      qe: vectorText(v), max_memories: 8, max_turns: 6, min_memory: SIM_MEMORY, min_turn: SIM_TURN, centered: true,
    });
    if (error) {
      console.error("semantic search failed", error);
      return noSemantic();
    }
    const rows = (data ?? []) as Recall[];
    const sims = new Map<string, number>();
    for (const r of rows) if (r.source === "memory" && r.id) sims.set(r.id, r.rank);
    return { sims, turns: rows.filter((r) => r.source === "turn"), memories: rows.filter((r) => r.source === "memory") };
  } catch (e) {
    console.error("semantic search failed", e);
    return noSemantic();
  }
}

function mergeFound(keyword: RecordsFound, sem: Semantic): RecordsFound {
  const seen = new Set<string>();
  const uniq = (list: Recall[]) =>
    list.filter((r) => {
      const key = r.id ? `${r.source}:${r.id}` : `${r.source}|${r.created_at}|${r.content.slice(0, 80)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return {
    searched: keyword.searched,
    window: keyword.window,
    // best by meaning first: when there are too many, the weakest are dropped (never simply the oldest)
    turns: uniq([...sem.turns, ...keyword.turns]),
    memories: uniq([...sem.memories.filter((m) => m.kind !== "daily" && m.kind !== "weekly"), ...keyword.memories]).slice(0, 12),
    mind: [...sem.memories.filter((m) => m.kind !== "daily" && m.kind !== "weekly"), ...sem.turns],
  };
}

// ----- "Remember this forever"
async function pinMemory(pin: { about: string | null; content: string }) {
  const rows = must(
    await db.from("joshua_brain_memory").select("id,kind,content").not("kind", "in", "(daily,weekly,episodic)").limit(3000),
  ) as Pick<Memory, "id" | "kind" | "content">[];
  const pw = words(pin.content);
  const dup = rows.find((m) => jaccard(pw, words(m.content)) >= 0.5);
  const row = {
    content: pin.content,
    about: pin.about,
    importance: 10,
    pinned: true,
    expires_at: null,
    embedding: null,
    updated_at: new Date().toISOString(),
  };
  if (dup) {
    const kind = ["emotion", "open_thread", "life_context"].includes(dup.kind) ? "fact" : dup.kind;
    must(await db.from("joshua_brain_memory").update({ ...row, kind }).eq("id", dup.id));
  } else {
    must(await db.from("joshua_brain_memory").insert({ ...row, kind: "fact", emotion: null }));
  }
  memoriesChanged();
}

// ----- "Forget this ever happened"
const ERASE_REWRITE = `You edit Joshua's memories. Rewrite the memory below so it no longer contains anything about the topic ${OWNER_NAME} asked Joshua to forget. Keep everything else exactly as it was, same style. If nothing would be left, output only NONE. Output only the rewritten memory.`;

async function eraseTopic(what: string, person: string | null) {
  const ww = words(what);
  const memIds = new Set<string>();
  const turnIds = new Set<string>();
  const v = await embed(what);
  if (v) {
    const { data } = await db.rpc("joshua_semantic", {
      qe: vectorText(v), max_memories: 30, max_turns: 40, min_memory: SIM_ERASE_MEMORY, min_turn: SIM_ERASE_TURN,
    });
    for (const r of (data ?? []) as Recall[]) if (r.id) (r.source === "memory" ? memIds : turnIds).add(r.id);
  }
  const { data: kw } = await db.rpc("joshua_recall", { q: [what, person ?? ""].join(" "), max_turns: 40, max_memories: 1 });
  const personRe = person ? new RegExp(`\\b${person.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") : null;
  for (const r of (kw ?? []) as Recall[]) {
    if (r.source === "turn" && r.id && (sameTopic(ww, words(r.content)) || personRe?.test(r.content))) turnIds.add(r.id);
  }

  const rows = must(await db.from("joshua_brain_memory").select("id,kind,content,about").limit(3000)) as Memory[];
  for (const m of rows) {
    const text = `${m.content} ${m.about ?? ""}`;
    if (sameTopic(ww, words(text)) || personRe?.test(text)) memIds.add(m.id);
  }
  for (const m of rows.filter((r) => memIds.has(r.id))) {
    if (["episodic", "daily", "weekly"].includes(m.kind)) {
      // recaps cover many things: cut the topic out instead of losing the whole day
      let rewritten = "NONE";
      try {
        rewritten = (await llm(
          [{ role: "system", content: ERASE_REWRITE }, { role: "user", content: `Topic to forget: ${what}\n\nMemory:\n${m.content}` }],
          { models: MEMORY_MODELS, maxTokens: 400, temperature: 0.1 },
        )).replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
      } catch (e) {
        console.error("erase rewrite failed", e);
      }
      if (rewritten && !/^NONE\b/i.test(rewritten) && rewritten.length > 20) {
        await db.from("joshua_brain_memory").update({ content: rewritten.slice(0, 1200), embedding: null }).eq("id", m.id);
        continue;
      }
    }
    await db.from("joshua_brain_memory").delete().eq("id", m.id);
  }

  // the request itself mentions the thing, so it goes too
  const { data: latest } = await db.from("joshua_brain_turns").select("id").eq("forgotten", false)
    .order("id", { ascending: false }).limit(2);
  for (const r of (latest ?? []) as { id: number }[]) turnIds.add(String(r.id));
  if (turnIds.size) {
    await db.from("joshua_brain_turns").update({ forgotten: true }).in("id", [...turnIds].map(Number));
  }
  if (person) {
    const people = await getPeople(true);
    const p = findPerson(people, person);
    if (p) await db.from("joshua_people").delete().eq("id", p.id);
    peopleChanged();
  }
  memoriesChanged();
  warm.turnsAt = 0;
  console.log(`erased: ${memIds.size} memories, ${turnIds.size} turns`);
}

// ----- People
const normName = (s: string) => s.toLowerCase().replace(/^(my|his|her)\s+/, "").replace(/[^\p{L}\p{N}' -]/gu, "").trim();

function findPerson(people: Person[], name: string): Person | undefined {
  const n = normName(name);
  return people.find((p) => normName(p.name) === n || p.aliases.some((a) => normName(a) === n));
}

async function upsertPeople(list: PersonWrite[]) {
  if (!list.length) return;
  const people = await getPeople(true);
  for (const w of list) {
    const match = [w.name, ...w.aliases].map((n) => findPerson(people, n)).find(Boolean);
    const aliasSet = new Map<string, string>();
    for (const a of [...(match?.aliases ?? []), ...w.aliases, ...(match && normName(match.name) !== normName(w.name) ? [match.name] : [])]) {
      if (normName(a) && normName(a) !== normName(w.name)) aliasSet.set(normName(a), a);
    }
    const row = {
      name: w.name,
      relationship: w.relationship ?? match?.relationship ?? null,
      aliases: [...aliasSet.values()].slice(0, 10),
      summary: w.summary ?? match?.summary ?? null,
      important_dates: w.important_dates ?? match?.important_dates ?? null,
      updated_at: new Date().toISOString(),
    };
    if (match) {
      const { error } = await db.from("joshua_people").update(row).eq("id", match.id);
      if (error) console.error("person update failed", error);
      Object.assign(match, row);
    } else {
      const { data, error } = await db.from("joshua_people").insert(row).select("id").single();
      if (error) console.error("person insert failed", error);
      else people.push({ id: (data as { id: string }).id, ...row });
    }
  }
  peopleChanged();
}

function mentionedPeople(people: Person[], text: string): Person[] {
  const t = text.toLowerCase();
  return people.filter((p) =>
    [p.name, ...p.aliases].some((a) => {
      const n = normName(a);
      return n.length >= 2 && new RegExp(`(^|[^\\p{L}])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}]|$)`, "u").test(t);
    })
  ).slice(0, 4);
}

function peopleSection(people: Person[], mentioned: Person[], rows: Memory[]): string {
  if (!people.length) return "";
  const lines = [
    `People in ${OWNER_NAME}'s life: ${
      people.slice(0, 40).map((p) => `${p.name}${p.relationship ? ` (${p.relationship})` : ""}`).join(", ")
    }.`,
  ];
  for (const p of mentioned) {
    const names = [p.name, ...p.aliases].map(normName).filter((n) => n.length >= 2);
    const related = rows.filter((m) => {
      const t = `${m.content} ${m.about ?? ""}`.toLowerCase();
      return names.some((n) => t.includes(n));
    }).slice(0, 8);
    lines.push(
      "",
      `About ${p.name}${p.relationship ? `, ${p.relationship}` : ""}${p.aliases.length ? ` (he also calls them: ${p.aliases.join(", ")})` : ""}:`,
    );
    if (p.summary) lines.push(`- ${p.summary}`);
    if (p.important_dates) lines.push(`- Dates: ${p.important_dates}`);
    for (const m of related) lines.push(memoryLine(m));
  }
  return lines.join("\n");
}

// ----- Daily and weekly recaps
const DAILY_PROMPT = `You keep Joshua's diary of his days with ${OWNER_NAME}. You get everything they said on one day.
Write 2 to 4 sentences, past tense, from Joshua's point of view: what ${OWNER_NAME} did or dealt with, how he felt and his energy, the people involved, and anything left hanging.
Be specific (names, events, numbers). Don't invent anything. Output only the recap.`;
const WEEKLY_PROMPT = `You keep Joshua's diary of his weeks with ${OWNER_NAME}. You get Joshua's daily recaps for one week.
Write 3 to 5 sentences, past tense, from Joshua's point of view: what the week was like overall, the highs and lows, how ${OWNER_NAME} was doing, and what carries into next week.
Be specific. Don't invent anything. Output only the recap.`;

const recapTried = new Set<string>();
const dateKey = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const dayHeading = (d: Date) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(d);

async function saveRecap(kind: "daily" | "weekly", about: string, content: string, from: Date, to: Date) {
  const { error } = await db.from("joshua_brain_memory").insert({
    kind, about, content: content.slice(0, 1500), importance: 5,
    created_at: from.toISOString(), updated_at: new Date(to.getTime() - 1000).toISOString(),
  });
  if (error && error.code !== "23505") console.error("recap save failed", error);
  memoriesChanged();
}

/** Writes at most one missing recap per call: yesterday and earlier days first, then finished weeks. */
async function maybeRecaps() {
  const rows = must(
    await db.from("joshua_brain_memory").select("kind,about,content").in("kind", ["daily", "weekly"])
      .gte("created_at", localDayStart(45).toISOString()).limit(200),
  ) as Pick<Memory, "kind" | "about" | "content">[];
  const have = new Set(rows.map((m) => m.about));
  for (let back = 10; back >= 1; back--) {
    const from = localDayStart(back);
    const to = localDayStart(back - 1);
    const key = `day:${dateKey(from)}`;
    if (have.has(key) || recapTried.has(key)) continue;
    recapTried.add(key);
    const turns = must(
      await db.from("joshua_brain_turns").select("role,content,created_at").eq("forgotten", false)
        .gte("created_at", from.toISOString()).lt("created_at", to.toISOString()).order("id").limit(400),
    ) as Turn[];
    if (turns.filter((t) => t.role === "user").length < 2) continue;
    let budget = 14000;
    const transcript = turns.map((t) => `[${localTime(new Date(t.created_at), false)}] ${t.role === "user" ? OWNER_NAME : "Joshua"}: ${t.content.slice(0, 500)}`)
      .filter((l) => (budget -= l.length) > 0).join("\n");
    const out = await llm([{ role: "system", content: DAILY_PROMPT }, { role: "user", content: transcript }], {
      models: MEMORY_MODELS, maxTokens: 400, temperature: 0.3,
    });
    const recap = splitReply(out).text.replace(/\s+/g, " ").trim();
    if (recap) await saveRecap("daily", key, `${dayHeading(from)}: ${recap}`, from, to);
    return;
  }

  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" }).format(new Date());
  const sinceMonday = (["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(weekday) + 7) % 7;
  for (let w = 4; w >= 1; w--) {
    const from = localDayStart(sinceMonday + 7 * w);
    const to = localDayStart(sinceMonday + 7 * (w - 1));
    const key = `week:${dateKey(from)}`;
    if (have.has(key) || recapTried.has(key)) continue;
    const first = dateKey(from);
    const last = dateKey(new Date(to.getTime() - 1000));
    const dailies = rows.filter((m) => m.kind === "daily" && m.about && m.about.slice(4) >= first && m.about.slice(4) <= last)
      .sort((a, b) => a.about!.localeCompare(b.about!));
    if (dailies.length < 2) continue;
    recapTried.add(key);
    const out = await llm(
      [{ role: "system", content: WEEKLY_PROMPT }, { role: "user", content: dailies.map((d) => d.content).join("\n\n") }],
      { models: MEMORY_MODELS, maxTokens: 500, temperature: 0.3 },
    );
    const recap = splitReply(out).text.replace(/\s+/g, " ").trim();
    if (recap) await saveRecap("weekly", key, `Week of ${dayHeading(from)}: ${recap}`, from, to);
    return;
  }
}

const MEMORY_TOOL = `YOUR MEMORY, AND HIS CONTROL OVER IT
- You remember across days and weeks: what's in CONTEXT is what you actually know. Use it the way a close friend would, without being asked: if he says he's tired and his last few days were brutal, connect the two; if he mentions someone, remember what's going on with them. Don't recite memories; weave in what fits.
- If he says "remember this forever" (or always remember / never forget), confirm warmly in a few words. It will be pinned and never fade.
- If he says to forget something ("forget that", "forget this ever happened"), say briefly that it's gone, don't repeat what it was, and never bring it up again.
- If he asks what you remember about something or someone, tell him honestly and specifically from CONTEXT, briefly and conversationally. If you don't have it, say so.
- Your memory system saves things on its own after each reply; you don't need to write anything special to remember.`;

// ---------------------------------------------------------------------------
// "Remember me and resume this chat" (continuity)
// ---------------------------------------------------------------------------
type Profile = { name: string; birthday: string; color: string; topic: string };
type StoredMsg = { role: "user" | "assistant"; content: string };
type State = Profile & { messages: StoredMsg[] };

function sanitizeState(v: unknown): State {
  const s = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const messages = (Array.isArray(s.messages) ? s.messages : [])
    .filter((m): m is StoredMsg =>
      !!m && typeof m === "object" && ["user", "assistant"].includes((m as StoredMsg).role) &&
      typeof (m as StoredMsg).content === "string"
    )
    .slice(-24)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
  return {
    name: str(s.name, 60),
    birthday: str(s.birthday, 20),
    color: str(s.color, 60),
    topic: str(s.topic, 220),
    messages,
  };
}

type ContinuityRow = { token_hash: string; revision: number; state: State; last_turn_at: string | null };

async function loadContinuity(hash: string): Promise<ContinuityRow | null> {
  return must(
    await db.from("joshua_continuity").select("token_hash,revision,state,last_turn_at").eq("token_hash", hash).maybeSingle(),
  ) as ContinuityRow | null;
}

/** Compare-and-swap write. Returns the new row, or null on a revision conflict. */
async function writeContinuity(hash: string, expected: number, state: State, old: ContinuityRow | null) {
  const lastOld = old?.state?.messages?.at(-1);
  const lastNew = state.messages.at(-1);
  const changed = !!lastNew && (lastNew.content !== lastOld?.content || state.messages.length !== old?.state?.messages?.length);
  const last_turn_at = changed ? new Date().toISOString() : (old?.last_turn_at ?? null);

  if (!old) {
    if (expected !== 0) return null;
    const { data, error } = await db.from("joshua_continuity")
      .insert({ token_hash: hash, revision: 1, state, last_turn_at })
      .select("token_hash,revision,state,last_turn_at").maybeSingle();
    if (error) return null; // someone else created it first
    return data as ContinuityRow;
  }
  if (old.revision !== expected) return null;
  const rows = must(
    await db.from("joshua_continuity")
      .update({ revision: expected + 1, state, last_turn_at, updated_at: new Date().toISOString() })
      .eq("token_hash", hash).eq("revision", expected)
      .select("token_hash,revision,state,last_turn_at"),
  ) as ContinuityRow[];
  return rows[0] ?? null;
}

async function handleContinuity(body: Body) {
  if (!isHex(body.p_token, 64)) throw new HttpError(400, "bad_token", "This browser's saved chat key is invalid.");
  const hash = await sha256hex(body.p_token);
  const revision = Number.isInteger(body.p_revision) ? (body.p_revision as number) : 0;
  const old = await loadContinuity(hash);

  switch (body.p_action) {
    case "load":
      return old
        ? { revision: old.revision, last_turn_at: old.last_turn_at, state: old.state }
        : { revision: 0, last_turn_at: null, state: null };
    case "remove":
      must(await db.from("joshua_continuity").delete().eq("token_hash", hash));
      return { revision: 0, last_turn_at: null, state: null };
    case "save": {
      const row = await writeContinuity(hash, revision, sanitizeState(body.p_state), old);
      if (!row) return { conflict: true };
      return { revision: row.revision, last_turn_at: row.last_turn_at, state: row.state };
    }
    default:
      throw new HttpError(400, "bad_action", "Unknown action.");
  }
}

// --- personal commands (mirrors the page's own parser) ----------------------
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const FIELD_LABEL: Record<keyof Profile, string> = { name: "name", birthday: "birthday", color: "favorite color", topic: "where we left off" };
const validName = (v: string) => v.length <= 60 && /^[\p{L}\p{M}]+(?:[ .’'-][\p{L}\p{M}]+)*$/u.test(v);

function birthdayValue(text: string): string {
  const m = text.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?$/i);
  if (!m) return "";
  const month = MONTHS.findIndex((n) => n.toLowerCase() === m[1].toLowerCase() || n.slice(0, 3).toLowerCase() === m[1].toLowerCase());
  const day = Number(m[2]);
  return month >= 0 && day > 0 && day <= new Date(Date.UTC(2000, month + 1, 0)).getUTCDate() ? `${MONTHS[month]} ${day}` : "";
}
function fieldFrom(v: string): keyof Profile | undefined {
  return ({
    name: "name", "preferred name": "name", birthday: "birthday",
    "favorite color": "color", "favourite colour": "color", "favorite colour": "color", "favourite color": "color",
    "where we left off": "topic", "saved topic": "topic",
  } as Record<string, keyof Profile>)[v.toLowerCase()];
}

type Command = { field: keyof Profile; value?: string; ask?: boolean; valid?: boolean };

function parseCommand(input: string, profile: Profile): Command | null {
  const text = input.replace(/’/g, "'").trim();
  let m = text.match(/^(?:please\s+)?(?:forget|remove|clear) (?:my |the )?(preferred name|name|birthday|favou?rite colou?r|where we left off|saved topic)[.!?]?$/i);
  if (m) return { field: fieldFrom(m[1])!, value: "" };
  m = text.match(/^(?:(?:what(?:'s| is)|do you (?:know|remember)) my (preferred name|name|birthday|favou?rite colou?r)|(where (?:did we leave|were we) off|what were we working on))[.!?]?$/i);
  if (m) return { field: m[1] ? fieldFrom(m[1])! : "topic", ask: true };
  m = text.match(/^(?:please\s+)?(?:remember where we left off|(?:update|correct|replace) (?:where we left off|(?:the |my )?saved topic))(?:\s+to\s+|\s*:\s*)(.+)$/i);
  if (m) return { field: "topic", value: m[1].trim(), valid: m[1].length <= 220 };
  if (/^(?:actually[, ]+)?(?:that(?:'s| is) done|we finished that)[.!]?$/i.test(text) && profile.topic) return { field: "topic", value: "" };
  m = text.match(/^(?:sorry[, ]+)?(?:actually[, ]+)?(?:(?:remember (?:that )?)?my (preferred name|name|birthday|favou?rite colou?r) is|correct my (preferred name|name|birthday|favou?rite colou?r) to|(?:please )?call me)[ :]+(.+?)[.!?]?$/i);
  if (!m) return null;
  const field = fieldFrom(m[1] || m[2] || "name")!;
  const raw = m[3].trim();
  const value = field === "birthday" ? birthdayValue(raw) : raw;
  return { field, value, valid: field === "birthday" ? !!value : validName(value) };
}

async function handlePersonal(body: Body) {
  const p = (body.personal && typeof body.personal === "object" ? body.personal : {}) as Record<string, unknown>;
  const command = str(p.command, 2000);
  if (!isHex(p.key, 64) || !command) throw new HttpError(400, "bad_request", "Joshua could not read that request.");
  const hash = await sha256hex(p.key);
  const revision = Number.isInteger(p.revision) ? (p.revision as number) : -1;
  const old = await loadContinuity(hash);
  if (!old) throw new HttpError(409, "conflict", "This saved chat is no longer available. Reload and try again.");
  if (old.revision !== revision) throw new HttpError(409, "conflict", "This chat changed on another device or tab. Reload before continuing.");

  const state = sanitizeState(old.state);
  const profile: Profile = { name: state.name, birthday: state.birthday, color: state.color, topic: state.topic };
  const cmd = parseCommand(command, profile);
  if (!cmd) throw new HttpError(400, "not_a_command", "Joshua could not understand that request.");

  const { field } = cmd;
  const label = FIELD_LABEL[field];
  const oldValue = profile[field];
  let reply: string;
  let messages = state.messages;
  let memoryChange: MemoryWrite | null | undefined; // undefined = leave memory alone

  if (cmd.ask) {
    reply = oldValue
      ? field === "topic" ? `Last time we left off here: ${oldValue}` : `You told me your ${label} is ${oldValue}.`
      : `I don't have ${field === "topic" ? "a saved topic" : `your ${label} saved`} yet.`;
  } else if (cmd.valid === false) {
    reply = field === "birthday"
      ? "Give me the month and day, like April 8."
      : field === "topic" ? "Keep the saved topic under 221 characters." : `Just tell me your ${label}, up to 60 characters.`;
  } else {
    const value = cmd.value ?? "";
    profile[field] = value;
    if (oldValue && oldValue !== value) {
      const escaped = oldValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, "giu");
      messages = messages.map((m) => ({ ...m, content: m.content.replace(pattern, "[saved detail removed]") }));
    }
    if (!value) {
      reply = field === "topic" ? "Okay, I cleared that topic." : `Done, I forgot your ${label}.`;
      memoryChange = null;
    } else if (field === "topic") {
      reply = "Got it, I saved where we left off.";
      memoryChange = { kind: "open_thread", importance: 7, emotion: null, about: null, content: `Where we left off: ${value}` };
    } else {
      reply = field === "name" ? `Got it, I'll call you ${value}.` : `Got it, your ${label} is ${value}. I'll remember that.`;
      memoryChange = {
        kind: field === "name" ? "core" : "fact",
        importance: field === "name" ? 10 : 7,
        emotion: null,
        about: null,
        content: field === "name" ? `${OWNER_NAME} prefers to be called ${value}.` : `${OWNER_NAME}'s ${label} is ${value}.`,
      };
    }
  }

  messages = [...messages, { role: "user" as const, content: command }, { role: "assistant" as const, content: reply }].slice(-24);
  const row = await writeContinuity(hash, revision, { ...profile, messages }, old);
  if (!row) throw new HttpError(409, "conflict", "This chat changed on another device or tab. Reload before continuing.");

  await addTurn("user", command);
  await addTurn("assistant", reply);
  if (memoryChange !== undefined) await setProfileMemory(field, memoryChange);

  const voice = body.voice === true ? await speak(reply) : {};
  return { reply, state: row.state, revision: row.revision, ...voice };
}

// ---------------------------------------------------------------------------
// Device linking
// ---------------------------------------------------------------------------
async function handlePairIssue(body: Body) {
  if (!isHex(body.p_token, 64) || !isHex(body.p_code_hash, 64) || !isHex(body.p_envelope, 120)) {
    throw new HttpError(400, "bad_request", "Could not make a linking code.");
  }
  const tokenHash = await sha256hex(body.p_token);
  if (!(await loadContinuity(tokenHash))) return { issued: false };

  const recent = must(
    await db.from("joshua_pair_codes").select("created_at").eq("token_hash", tokenHash).maybeSingle(),
  ) as { created_at: string } | null;
  if (recent && Date.now() - Date.parse(recent.created_at) < 5000) return { issued: false };

  must(await db.from("joshua_pair_codes").delete().eq("token_hash", tokenHash));
  must(await db.from("joshua_pair_codes").insert({
    code_hash: body.p_code_hash,
    token_hash: tokenHash,
    envelope: body.p_envelope,
    expires_at: new Date(Date.now() + 10 * 60000).toISOString(),
  }));
  return { issued: true };
}

async function handlePairClaim(body: Body) {
  if (!isHex(body.p_code_hash, 64)) return { envelope: null };
  const now = new Date().toISOString();
  must(await db.from("joshua_pair_codes").delete().lt("expires_at", now));
  const rows = must(
    await db.from("joshua_pair_codes").delete().eq("code_hash", body.p_code_hash).gt("expires_at", now).select("envelope"),
  ) as { envelope: string }[];
  return { envelope: rows[0]?.envelope ?? null };
}

// ---------------------------------------------------------------------------
// Shared chat history (transcript drawer)
// ---------------------------------------------------------------------------
async function handleHistory(body: Body) {
  switch (body.historyAction) {
    case "list": {
      const sessions = must(
        await db.from("joshua_chat_conversations").select("id,title,updated_at").order("updated_at", { ascending: false }).limit(50),
      );
      return { sessions };
    }
    case "load": {
      if (!isUuid(body.id)) throw new HttpError(400, "bad_id", "That chat could not be found.");
      const messages = must(
        await db.from("joshua_chat_messages").select("role,content").eq("conversation_id", body.id).order("id").limit(500),
      );
      return { messages };
    }
    case "save": {
      const role = body.role;
      const content = str(body.content, 4000);
      if ((role !== "user" && role !== "assistant") || !content) throw new HttpError(400, "bad_message", "That message could not be saved.");
      let id = isUuid(body.id) ? body.id : null;
      if (id) {
        const found = must(await db.from("joshua_chat_conversations").select("id").eq("id", id).maybeSingle());
        if (!found) id = null;
      }
      if (!id) {
        const title = content.replace(/\s+/g, " ").slice(0, 60) || "Untitled Chat";
        const created = must(await db.from("joshua_chat_conversations").insert({ title }).select("id").single()) as { id: string };
        id = created.id;
      }
      must(await db.from("joshua_chat_messages").insert({ conversation_id: id, role, content }));
      must(await db.from("joshua_chat_conversations").update({ updated_at: new Date().toISOString() }).eq("id", id));
      return { id };
    }
    case "delete": {
      if (!isUuid(body.id)) return { deleted: false };
      const rows = must(await db.from("joshua_chat_conversations").delete().eq("id", body.id).select("id")) as unknown[];
      return { deleted: rows.length > 0 };
    }
    default:
      throw new HttpError(400, "bad_action", "Unknown history action.");
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  if (req.method === "GET" && new URL(req.url).pathname.endsWith("/spotify-callback")) return await handleSpotifyCallback(req);
  if (req.method === "GET" && new URL(req.url).pathname.endsWith("/health")) {
    // GitHub pings this after deploying a new brain; if it fails, the old version is put back
    const { error } = await db.from("joshua_brain_config").select("key").limit(1);
    return new Response(JSON.stringify({ ok: !error, db: !error }), { status: error ? 503 : 200, headers: { "Content-Type": "application/json" } });
  }
  if (req.method !== "POST") return json(req, 405, { code: "method_not_allowed", error: "Use POST." });

  try {
    const vmMode = new URL(req.url).searchParams.get("mode");
    if (vmMode?.startsWith("vm-")) return await handleComputer(req, vmMode);
    const auth = requireOwner(req);
    auth.catch(() => {}); // handled below
    const mode = new URL(req.url).searchParams.get("mode");
    const body = await readBody(req);
    const isChat = mode === null && typeof body.historyAction !== "string" && !body.personal;
    // Start loading Joshua's context while the sign-in is checked; nothing is returned or written until it passes.
    const ctx = isChat || mode === "warm" || mode === "look" || mode === "greet" ? prepareContext(mode === "warm") : null;
    ctx?.catch(() => {});
    await auth;

    if (isChat && body.stream === true) return await handleChatStream(req, body, ctx!);
    if (mode === "look") return await handleLook(req, body, ctx!);
    // a short line in his voice: the display confirms what it just did ("Timer set for five minutes.")
    if (mode === "say") {
      const line = str((body as Record<string, unknown>).text, 300);
      if (!line) throw new HttpError(400, "bad_request", "Nothing to say.");
      return speakAsStream(req, line, true);
    }
    if (mode === "greet") return await handleGreet(req, body, ctx!);

    let out: unknown;
    switch (mode) {
      case "session":
        out = { owner: true };
        break;
      case "agent-inbox":
        out = await handleAgentInbox();
        break;
      case "glitch": {
        // the page tells his brain what went wrong on screen
        const kind = str(body.kind, 40).replace(/[^\w-]/g, "") || "page";
        const detail = str(body.detail, 400);
        if (detail) logGlitch(kind, `${detail}${body.state ? ` (he was ${str(body.state, 20)})` : ""}`, "page");
        out = { ok: true };
        break;
      }
      case "pulse":
        out = await handlePulse();
        break;
      case "now-playing":
        out = await spotifyNow();
        break;
      case "spotify-control":
        out = await handleSpotifyControl(body);
        break;
      case "display":
        out = await handleDisplay(body);
        break;
      case "hear":
        out = await handleHear(body);
        break;
      case "main_ai": { // which brain is in charge: { set: "local" | "claude" } switches, nothing just asks
        const set = (body as Record<string, unknown>).set;
        const ok = set === "local" || set === "claude" ? await setMainAI(set) : true;
        out = { ok, main: mainAI, installed: !!localEngine()?.installed(), ready: !!localEngine()?.ready() };
        break;
      }
      case "inner": {
        const k = String((body as Record<string, unknown>).kind ?? "");
        const made = await innerTick((["thought", "research", "question", "dream", "bug", "opinion", "lookback"].includes(k) ? k : "thought") as InnerEntry["kind"]);
        out = { ok: !!made, made, recent: (await myInnerLife()).entries.slice(-10) };
        break;
      }
      case "study": {
        const pb = await studyTonight(true);
        out = pb ? { ok: true, avoid: pb.avoid, fresh: pb.fresh.slice(0, 10), newWords: pb.words.slice(0, 6), dictionary: pb.words.length, read: pb.read.slice(0, 4), replies: pb.replies } : { ok: false };
        break;
      }
      case "warm":
        background(refreshCode());
        background(checkAgentInbox());
        background(checkDeploys());
        background(whenQuiet().then(() => backfillEmbeddings(8)));
        if (glitchTable && Math.random() < 0.05) background(Promise.resolve(db.from("joshua_events").delete().lt("at", new Date(Date.now() - 30 * 864e5).toISOString())));
        await ctx;
        out = { ok: true };
        break;
      case "continuity":
        out = await handleContinuity(body);
        break;
      case "pair-issue":
        out = await handlePairIssue(body);
        break;
      case "pair-claim":
        out = await handlePairClaim(body);
        break;
      case null:
        if (typeof body.historyAction === "string") out = await handleHistory(body);
        else if (body.personal) out = await handlePersonal(body);
        else out = await handleChat(body, ctx!);
        break;
      default:
        throw new HttpError(404, "unknown_mode", "Unknown request.");
    }
    return json(req, 200, out);
  } catch (e) {
    if (e instanceof HttpError) return json(req, e.status, { code: e.code, error: e.message });
    console.error(e);
    return json(req, 500, { code: "internal", error: "Joshua hit an unexpected error." });
  }
});
