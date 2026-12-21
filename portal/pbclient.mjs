// A supabase-js compatible client backed by PocketBase.
// Implements the parts of the query builder Joshua's brain uses, plus his database functions (rpc).
import fs from "node:fs";
import crypto from "node:crypto";

const META = JSON.parse(fs.readFileSync(new URL("./meta.json", import.meta.url), "utf8"));

// ---------------------------------------------------------------- PocketBase connection
export class PB {
  constructor({ url, email, password }) {
    this.url = url.replace(/\/+$/, "");
    this.email = email;
    this.password = password;
    this.token = null;
    this.tokenAt = 0;
  }
  async login() {
    const r = await fetch(`${this.url}/api/collections/_superusers/auth-with-password`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identity: this.email, password: this.password }),
    });
    if (!r.ok) throw new Error(`PocketBase login failed (${r.status})`);
    this.token = (await r.json()).token;
    this.tokenAt = Date.now();
  }
  async req(method, path, body, retry = true) {
    if (!this.token || Date.now() - this.tokenAt > 6 * 3600_000) await this.login();
    const r = await fetch(this.url + path, {
      method,
      headers: { Authorization: this.token, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (r.status === 401 && retry) { this.token = null; return this.req(method, path, body, false); }
    const text = await r.text();
    const data = text ? JSON.parse(text) : null;
    if (!r.ok) {
      const e = new Error(data?.message || `PocketBase ${r.status}`);
      e.status = r.status; e.details = data?.data; throw e;
    }
    return data;
  }
}

// ---------------------------------------------------------------- value conversion
const pad = (n) => String(n).padStart(15, "0");
const toPbDate = (v) => {
  if (v == null || v === "") return "";
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return String(v);
  return d.toISOString().replace("T", " ");
};
const fromPbDate = (v) => (v ? v.replace(" ", "T") : null);
const encId = (v) => String(v).replace(/:/g, "_");
const decId = (v) => String(v).replace(/_/g, ":");
const hashId = (vals) => crypto.createHash("sha256").update(vals.map(String).join("\u0000")).digest("hex").slice(0, 40);

function pbIdFor(table, row) {
  const m = META[table];
  if (m.idMode === "hash") return hashId(m.pk.map((k) => row[k]));
  if (row.id == null) return undefined;
  return m.idMode === "int" ? pad(row.id) : encId(row.id);
}

function toRecord(table, row) {
  const m = META[table];
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "id") continue;
    const c = m.columns[k];
    if (!c) continue; // unknown or dropped (e.g. fts)
    if (c.kind === "date") out[k] = toPbDate(v);
    else if (c.kind === "vector") out[k] = v == null ? null : typeof v === "string" ? JSON.parse(v) : Array.from(v);
    else if (c.kind === "json") out[k] = v === undefined ? null : v;
    else if (c.kind === "text") out[k] = v == null ? "" : String(v);
    else out[k] = v;
  }
  return out;
}

function fromRecord(table, rec) {
  const m = META[table];
  const row = {};
  if (m.idMode === "int") row.id = Number(rec.id);
  else if (m.idMode === "text") row.id = decId(rec.id);
  for (const [k, c] of Object.entries(m.columns)) {
    if (k === "id" || !(k in rec)) continue;
    let v = rec[k];
    if (c.kind === "date") v = fromPbDate(v);
    else if (c.kind === "text" && v === "" && c.nullable) v = null;
    else if (c.kind === "vector") v = Array.isArray(v) && v.length ? `[${v.join(",")}]` : null;
    else if (c.kind === "json" && v === "" ) v = null;
    row[k] = v;
  }
  return row;
}

// ---------------------------------------------------------------- filters
const q = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

function literal(table, col, val) {
  const m = META[table];
  if (col === "id" && m.idMode === "int") return q(pad(val));
  if (col === "id" && m.idMode === "text") return q(encId(val));
  const c = m.columns[col];
  if (val === null) return "null";
  if (c?.kind === "date") return q(toPbDate(val));
  if (c?.kind === "int" || c?.kind === "float") return String(Number(val));
  if (c?.kind === "bool") return val === true || val === "true" ? "true" : "false";
  return q(val);
}

function isNullExpr(table, col, neg) {
  const c = META[table].columns[col];
  const empties = c?.kind === "json" || c?.kind === "vector" ? [`${col} = null`, `${col} = "[]"`, `${col} = ""`] : [`${col} = ""`, `${col} = null`];
  if (!neg) return `(${empties.join(" || ")})`;
  return `(${empties.map((e) => e.replace(" = ", " != ")).join(" && ")})`;
}

function condToPb(table, { col, op, val, neg }) {
  switch (op) {
    case "eq": return `${col} ${neg ? "!=" : "="} ${literal(table, col, val)}`;
    case "neq": return `${col} ${neg ? "=" : "!="} ${literal(table, col, val)}`;
    case "gt": return neg ? `${col} <= ${literal(table, col, val)}` : `${col} > ${literal(table, col, val)}`;
    case "gte": return neg ? `${col} < ${literal(table, col, val)}` : `${col} >= ${literal(table, col, val)}`;
    case "lt": return neg ? `${col} >= ${literal(table, col, val)}` : `${col} < ${literal(table, col, val)}`;
    case "lte": return neg ? `${col} > ${literal(table, col, val)}` : `${col} <= ${literal(table, col, val)}`;
    case "like": case "ilike": {
      let pat = String(val).replace(/\*/g, "%");
      if (col === "id" && META[table].idMode === "text") pat = encId(pat);
      return `${col} ${neg ? "!~" : "~"} ${q(pat)}`;
    }
    case "is":
      if (val === null || val === "null") return isNullExpr(table, col, neg);
      return `${col} ${neg ? "!=" : "="} ${val === true || val === "true" ? "true" : "false"}`;
    case "in": {
      let arr = val;
      if (typeof arr === "string") arr = arr.replace(/^\(|\)$/g, "").split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
      if (!arr.length) return neg ? "1 = 1" : "1 = 0";
      return `(${arr.map((v) => `${col} ${neg ? "!=" : "="} ${literal(table, col, v)}`).join(neg ? " && " : " || ")})`;
    }
    default: throw new Error(`filter ${op} not supported`);
  }
}

// PostgREST logic string, e.g. "a.is.null,a.gt.2026-01-01,and(b.eq.x,c.is.null)"
function splitTop(s) {
  const parts = []; let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}
function parseLogic(table, s) {
  return splitTop(s).map((p) => {
    const m = /^(and|or)\((.*)\)$/s.exec(p.trim());
    if (m) return `(${parseLogic(table, m[2]).join(m[1] === "and" ? " && " : " || ")})`;
    const [col, ...rest] = p.trim().split(".");
    let op = rest.shift(); let neg = false;
    if (op === "not") { neg = true; op = rest.shift(); }
    let val = rest.join(".");
    if (op === "in") val = val.replace(/^\(|\)$/g, "").split(",");
    return condToPb(table, { col, op, val, neg });
  });
}

// ---------------------------------------------------------------- query builder
class Query {
  constructor(client, table) {
    this.c = client; this.t = table;
    this.action = "select"; this.cols = "*"; this.filters = []; this.orders = [];
    this.lim = null; this.mode = null; this.countOpt = null; this.head = false;
    this.values = null; this.opts = {}; this.returning = false;
  }
  select(cols = "*", opts = {}) {
    if (this.action === "select") { this.cols = cols; this.countOpt = opts.count ?? null; this.head = !!opts.head; }
    else { this.returning = true; this.cols = cols; }
    return this;
  }
  insert(values, opts = {}) { this.action = "insert"; this.values = values; this.opts = opts; return this; }
  upsert(values, opts = {}) { this.action = "upsert"; this.values = values; this.opts = opts; return this; }
  update(values) { this.action = "update"; this.values = values; return this; }
  delete() { this.action = "delete"; return this; }
  _f(col, op, val, neg = false) { this.filters.push(() => condToPb(this.t, { col, op, val, neg })); return this; }
  eq(c, v) { return this._f(c, "eq", v); }
  neq(c, v) { return this._f(c, "neq", v); }
  gt(c, v) { return this._f(c, "gt", v); }
  gte(c, v) { return this._f(c, "gte", v); }
  lt(c, v) { return this._f(c, "lt", v); }
  lte(c, v) { return this._f(c, "lte", v); }
  like(c, v) { return this._f(c, "like", v); }
  ilike(c, v) { return this._f(c, "ilike", v); }
  is(c, v) { return this._f(c, "is", v); }
  in(c, v) { return this._f(c, "in", v); }
  not(c, op, v) { return this._f(c, op, v, true); }
  match(obj) { for (const [k, v] of Object.entries(obj)) this.eq(k, v); return this; }
  filter(c, op, v) { return this._f(c, op, v); }
  or(s) { this.filters.push(() => `(${parseLogic(this.t, s).join(" || ")})`); return this; }
  order(col, { ascending = true } = {}) { this.orders.push(`${ascending ? "" : "-"}${col}`); return this; }
  limit(n) { this.lim = n; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybe"; return this; }
  then(res, rej) { return this._run().then(res, rej); }
  catch(rej) { return this._run().catch(rej); }

  _filterStr() { return this.filters.map((f) => f()).join(" && "); }
  _fields() {
    if (this.cols === "*" || !this.cols) return "";
    const want = this.cols.split(",").map((s) => s.trim()).filter(Boolean);
    const m = META[this.t];
    const f = new Set(["id", ...want.filter((w) => w !== "id"), ...(m.idMode === "hash" ? m.pk : [])]);
    return [...f].join(",");
  }
  _pick(row) {
    if (this.cols === "*" || !this.cols) return row;
    const out = {};
    for (const k of this.cols.split(",").map((s) => s.trim())) if (k in row) out[k] = row[k];
    return out;
  }
  async _list({ limit = this.lim, fields = this._fields(), withTotal = false } = {}) {
    const rows = []; let page = 1; let total = null;
    const per = Math.min(limit ?? 500, 500);
    for (;;) {
      const p = new URLSearchParams({ page: String(page), perPage: String(per) });
      const f = this._filterStr(); if (f) p.set("filter", f);
      if (this.orders.length) p.set("sort", this.orders.join(","));
      if (fields) p.set("fields", fields);
      if (!withTotal) p.set("skipTotal", "1");
      const r = await this.c.pb.req("GET", `/api/collections/${this.t}/records?${p}`);
      if (withTotal) total = r.totalItems;
      rows.push(...r.items);
      if (r.items.length < per || (limit != null && rows.length >= limit) || withTotal) break;
      page++;
    }
    return { rows: limit != null ? rows.slice(0, limit) : rows, total };
  }
  _shape(rows) {
    if (this.mode === "single") {
      if (rows.length !== 1) return { data: null, error: { message: `expected 1 row, got ${rows.length}`, code: "PGRST116" } };
      return { data: rows[0], error: null };
    }
    if (this.mode === "maybe") {
      if (rows.length > 1) return { data: null, error: { message: "multiple rows", code: "PGRST116" } };
      return { data: rows[0] ?? null, error: null };
    }
    return { data: rows, error: null };
  }
  async _run() {
    try {
      if (!META[this.t]) await syncMeta(this.c.pb, true);
      if (!META[this.t]) throw Object.assign(new Error(`unknown table ${this.t}`), { status: 404 });
      const out = await this[`_${this.action}`]();
      return { status: 200, statusText: "OK", count: null, ...out };
    } catch (e) {
      return { data: null, count: null, status: e.status ?? 500, error: { message: e.message, details: e.details ?? null, code: String(e.status ?? "") } };
    }
  }
  async _select() {
    if (this.head && this.countOpt) {
      const { total } = await this._list({ limit: 1, fields: "id", withTotal: true });
      return { data: null, count: total, error: null };
    }
    const { rows, total } = await this._list({ limit: this.mode ? Math.min(this.lim ?? 2, 2) : this.lim, withTotal: !!this.countOpt });
    const out = this._shape(rows.map((r) => this._pick(fromRecord(this.t, r))));
    return { ...out, count: total };
  }
  async _writeOne(row, upsert) {
    const m = META[this.t];
    row = { ...row };
    const existingId = pbIdFor(this.t, row);
    if (upsert && existingId) {
      try {
        const cur = await this.c.pb.req("GET", `/api/collections/${this.t}/records/${encodeURIComponent(existingId)}`);
        if (this.opts.ignoreDuplicates) return fromRecord(this.t, cur);
        const rec = await this.c.pb.req("PATCH", `/api/collections/${this.t}/records/${encodeURIComponent(existingId)}`, toRecord(this.t, row));
        return fromRecord(this.t, rec);
      } catch (e) { if (e.status !== 404) throw e; }
    }
    // defaults for missing columns
    for (const [k, c] of Object.entries(m.columns)) {
      if (row[k] !== undefined || !c.default) continue;
      if (c.default.now) row[k] = new Date().toISOString();
      else if (c.default.uuid) row[k] = crypto.randomUUID();
      else if ("value" in c.default) row[k] = structuredClone(c.default.value);
    }
    if (m.idMode === "int" && row.id == null) row.id = await this.c.nextId(this.t);
    const body = toRecord(this.t, row);
    const id = pbIdFor(this.t, row);
    if (id) body.id = id;
    const rec = await this.c.pb.req("POST", `/api/collections/${this.t}/records`, body);
    return fromRecord(this.t, rec);
  }
  async _insert() {
    const list = Array.isArray(this.values) ? this.values : [this.values];
    const out = [];
    for (const r of list) out.push(await this._writeOne(r, false));
    this.c.touched(this.t);
    return this._ret(out);
  }
  async _upsert() {
    const list = Array.isArray(this.values) ? this.values : [this.values];
    const out = [];
    for (const r of list) out.push(await this._writeOne(r, true));
    this.c.touched(this.t);
    return this._ret(out);
  }
  async _update() {
    const { rows } = await this._list({ limit: null, fields: "id" });
    const body = toRecord(this.t, this.values);
    const out = [];
    for (const r of rows) out.push(fromRecord(this.t, await this.c.pb.req("PATCH", `/api/collections/${this.t}/records/${encodeURIComponent(r.id)}`, body)));
    if (rows.length) this.c.touched(this.t);
    return this._ret(out);
  }
  async _delete() {
    const { rows } = await this._list({ limit: null, fields: this.returning ? "" : "id" });
    for (const r of rows) await this.c.pb.req("DELETE", `/api/collections/${this.t}/records/${encodeURIComponent(r.id)}`);
    if (rows.length) this.c.touched(this.t);
    return this._ret(rows.map((r) => fromRecord(this.t, r)));
  }
  _ret(rows) {
    if (!this.returning) return { data: null, error: null };
    return this._shape(rows.map((r) => this._pick(r)));
  }
}

// ---------------------------------------------------------------- text search helpers (stand-in for Postgres full text search)
const STOP = new Set("a an and are as at be been but by can could did do does for from had has have he her him his how i if in into is it its just me my no not of on or our she so than that the their them then there these they this to too us was we were what when where which who why will with would you your about am any all also".split(" "));
const stem = (w) => w.replace(/(ies)$/, "y").replace(/(ing|edly|ed|ly|es|s)$/, "") || w;
export function terms(text) {
  const out = new Set();
  for (const w of String(text ?? "").toLowerCase().match(/[a-z0-9']+/g) ?? []) {
    const c = w.replace(/'s$/, "").replace(/'/g, "");
    if (c.length < 2 || STOP.has(c)) continue;
    out.add(stem(c));
  }
  return [...out].slice(0, 12);
}
function rank(text, ts) {
  const words = (String(text).toLowerCase().match(/[a-z0-9']+/g) ?? []).map((w) => stem(w.replace(/'s$/, "").replace(/'/g, "")));
  if (!words.length) return 0;
  let hits = 0; const seen = new Set();
  for (const w of words) if (ts.includes(w)) { hits++; seen.add(w); }
  if (!seen.size) return 0;
  return (seen.size / ts.length) * 0.08 + Math.min(hits, 10) * 0.01 / Math.log2(2 + words.length / 20);
}

// ---------------------------------------------------------------- schema: learn collections from PocketBase, and let Joshua change them
const KIND_FROM_PB = { text: "text", email: "text", url: "text", editor: "text", select: "text", relation: "text", number: "float", bool: "bool", date: "date", autodate: "date", json: "json" };
const BASE_TABLES = new Set(Object.keys(META)); // the tables that came over from Supabase
let metaSyncedAt = 0;
export async function syncMeta(pb, force = false) {
  if (!force && Date.now() - metaSyncedAt < 60_000) return;
  metaSyncedAt = Date.now();
  const r = await pb.req("GET", "/api/collections?perPage=500");
  for (const col of r.items ?? r) {
    if (col.system || col.type !== "base") continue;
    const m = META[col.name] ?? (META[col.name] = { pk: ["id"], idMode: "text", columns: {}, learned: true });
    for (const f of col.fields) {
      if (f.name === "id" || m.columns[f.name]) continue;
      let kind = KIND_FROM_PB[f.type] ?? "text";
      if (f.type === "number" && f.onlyInt) kind = "int";
      if (f.type === "json" && /embedding/.test(f.name)) kind = "vector";
      m.columns[f.name] = { kind, nullable: true, default: f.type === "autodate" ? undefined : undefined };
    }
  }
}
const SCHEMA_TYPES = { text: "text", uuid: "text", int: "int", integer: "int", number: "float", float: "float", bool: "bool", boolean: "bool", date: "date", timestamp: "date", timestamptz: "date", json: "json", jsonb: "json", vector: "vector", array: "json" };
function pbField(name, spec) {
  const type = SCHEMA_TYPES[String(typeof spec === "string" ? spec : spec.type).toLowerCase()];
  if (!type) throw new Error(`unknown column type for ${name}: ${JSON.stringify(spec)} (use text, int, number, bool, date, json or vector)`);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name) || name === "id") throw new Error(`bad column name "${name}" (lowercase letters, digits and _ ; id is automatic)`);
  const base = { name, required: false, hidden: false, presentable: false };
  const field = type === "text" ? { ...base, type: "text", max: 20_000_000 }
    : type === "int" ? { ...base, type: "number", onlyInt: true }
    : type === "float" ? { ...base, type: "number" }
    : type === "bool" ? { ...base, type: "bool" }
    : type === "date" ? { ...base, type: "date" }
    : { ...base, type: "json", maxSize: 50_000_000 };
  const def = typeof spec === "object" ? spec.default : undefined;
  const meta = { kind: type, nullable: !(typeof spec === "object" && spec.nullable === false), default: def === "now" ? { now: true } : def === "uuid" ? { uuid: true } : def !== undefined ? { value: def } : undefined };
  return { field, meta };
}
function makeSchema(pb) {
  const getCol = (name) => pb.req("GET", `/api/collections/${encodeURIComponent(name)}`);
  const guard = (table, opts, what) => {
    if (BASE_TABLES.has(table) && opts?.confirm !== true) throw new Error(`${what} on ${table} (one of Joshua's original tables) needs { confirm: true }`);
  };
  const schema = {
    /** Every table with its columns: [{ name, columns: { col: kind } }] */
    async tables() {
      await syncMeta(pb, true);
      return Object.entries(META).map(([name, m]) => ({ name, columns: Object.fromEntries(Object.entries(m.columns).map(([k, c]) => [k, c.kind])) }));
    },
    /** Creates the table if it's missing, and adds any missing columns. Never removes anything.
     *  columns: { name: "text" | "int" | "number" | "bool" | "date" | "json" | "vector" | { type, default: "now" | "uuid" | value, nullable } } */
    async ensureTable(name, columns = {}, { indexes = [] } = {}) {
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`bad table name "${name}"`);
      const specs = Object.entries(columns).map(([k, v]) => [k, pbField(k, v)]);
      let col = null;
      try { col = await getCol(name); } catch (e) { if (e.status !== 404) throw e; }
      if (!col) {
        await pb.req("POST", "/api/collections", {
          name, type: "base", fields: specs.map(([, s]) => s.field), indexes,
          listRule: null, viewRule: null, createRule: null, updateRule: null, deleteRule: null,
        });
      } else {
        const have = new Set(col.fields.map((f) => f.name));
        const add = specs.filter(([k]) => !have.has(k));
        if (add.length || indexes.length) {
          await pb.req("PATCH", `/api/collections/${encodeURIComponent(name)}`, {
            fields: [...col.fields, ...add.map(([, s]) => s.field)],
            ...(indexes.length ? { indexes: [...new Set([...(col.indexes ?? []), ...indexes])] } : {}),
          });
        }
      }
      const m = META[name] ?? (META[name] = { pk: ["id"], idMode: "text", columns: {}, learned: true });
      for (const [k, s] of specs) if (!m.columns[k]) m.columns[k] = s.meta;
      return { table: name, columns: Object.keys(m.columns) };
    },
    async addColumn(table, column, type) { return schema.ensureTable(table, { [column]: type }); },
    async renameColumn(table, from, to, opts) {
      guard(table, opts, "renameColumn");
      const col = await getCol(table);
      const f = col.fields.find((x) => x.name === from);
      if (!f) throw new Error(`${table} has no column ${from}`);
      f.name = to;
      await pb.req("PATCH", `/api/collections/${encodeURIComponent(table)}`, { fields: col.fields });
      const m = META[table]; if (m?.columns[from]) { m.columns[to] = m.columns[from]; delete m.columns[from]; }
      return { ok: true };
    },
    async dropColumn(table, column, opts) {
      guard(table, opts, "dropColumn");
      const col = await getCol(table);
      await pb.req("PATCH", `/api/collections/${encodeURIComponent(table)}`, { fields: col.fields.filter((f) => f.name !== column) });
      if (META[table]) delete META[table].columns[column];
      return { ok: true };
    },
    async dropTable(name, opts) {
      guard(name, opts, "dropTable");
      await pb.req("DELETE", `/api/collections/${encodeURIComponent(name)}`);
      delete META[name];
      return { ok: true };
    },
  };
  return schema;
}

// ---------------------------------------------------------------- client
export function createClient(_url, _key, _opts) {
  const pb = new PB({ url: process.env.PB_URL || "http://127.0.0.1:8090", email: process.env.PB_EMAIL, password: process.env.PB_PASSWORD });
  const counters = {};
  const vecCache = {};
  const client = {
    pb,
    touched(table) { delete vecCache[table]; },
    async nextId(table) {
      if (counters[table] == null) {
        const r = await pb.req("GET", `/api/collections/${table}/records?perPage=1&sort=-id&fields=id&skipTotal=1`);
        counters[table] = r.items.length ? Number(r.items[0].id) : 0;
      }
      return ++counters[table];
    },
    from: (table) => new Query(client, table),
    schema: makeSchema(pb),
    ready: () => syncMeta(pb, true),
    async rpc(name, args = {}) {
      try {
        const fn = RPC[name];
        if (!fn) throw new Error(`function ${name} not available`);
        return { data: await fn(client, args), error: null };
      } catch (e) {
        return { data: null, error: { message: e.message, code: "rpc" } };
      }
    },
    auth: {
      async getUser(token) {
        try {
          const r = await fetch(`${pb.url}/api/collections/users/auth-refresh`, { method: "POST", headers: { Authorization: token } });
          if (!r.ok) return { data: { user: null }, error: { message: "invalid token", status: r.status } };
          const { record } = await r.json();
          return { data: { user: { id: record.id, email: record.email, email_confirmed_at: record.verified ? record.updated || "verified" : null } }, error: null };
        } catch (e) {
          return { data: { user: null }, error: { message: e.message } };
        }
      },
    },
    // Saved vectors stay in memory; after 10 minutes they're reloaded in the background, so a reply never waits for it.
    async vectors(table) {
      const hit = vecCache[table];
      if (hit) {
        if (Date.now() - hit.at > 10 * 60_000 && !hit.loading) {
          hit.loading = client.loadVectors(table).catch((e) => console.error("vector refresh failed", e?.message ?? e)).finally(() => { if (vecCache[table]) vecCache[table].loading = null; });
        }
        return hit.rows;
      }
      return client.loadVectors(table);
    },
    async loadVectors(table) {
      const filter = table === "joshua_brain_turns" ? `forgotten = false` : `(expires_at = "" || expires_at > ${q(toPbDate(new Date()))})`;
      const fields = table === "joshua_brain_turns" ? "id,role,content,created_at,embedding" : "id,kind,content,created_at,updated_at,embedding";
      const rows = [];
      for (let page = 1; ; page++) {
        const p = new URLSearchParams({ page: String(page), perPage: "500", filter, fields, skipTotal: "1", sort: "id" });
        const r = await pb.req("GET", `/api/collections/${table}/records?${p}`);
        for (const it of r.items) if (Array.isArray(it.embedding) && it.embedding.length) {
          const v = Float32Array.from(it.embedding); let n = 0; for (const x of v) n += x * x;
          rows.push({ ...fromRecord(table, { ...it, embedding: null }), vec: v, norm: Math.sqrt(n) || 1 });
        }
        if (r.items.length < 500) break;
      }
      vecCache[table] = { at: Date.now(), rows };
      return rows;
    },
    async followUp(turnId) {
      const p = new URLSearchParams({ perPage: "1", sort: "id", fields: "content", skipTotal: "1", filter: `id > ${q(pad(turnId))} && forgotten = false` });
      const r = await pb.req("GET", `/api/collections/joshua_brain_turns/records?${p}`);
      return r.items[0]?.content ?? null;
    },
  };
  return client;
}

// Search by how much a row stands out: the average of all rows is taken out first, because gte-small gives everything
// a similar score (0.74 for unrelated text). Only things he said, in more than a few words, count as past moments.
function meanOf(rows) {
  const m = new Float32Array(rows[0]?.vec.length ?? 0);
  for (const r of rows) for (let i = 0; i < m.length; i++) m[i] += r.vec[i] / r.norm / rows.length;
  return m;
}
const centers = new WeakMap(); // rows array -> its average and each row's length once centered
function centerOf(rows) {
  let c = centers.get(rows);
  if (!c || c.n !== rows.length) {
    const mean = meanOf(rows);
    const norms = rows.map((r) => { let n = 0; for (let i = 0; i < mean.length; i++) { const d = r.vec[i] / r.norm - mean[i]; n += d * d; } return Math.sqrt(n) || 1; });
    c = { n: rows.length, mean, norms };
    centers.set(rows, c);
  }
  return c;
}
async function centeredSearch(c, v, { max_memories, max_turns, min_memory, min_turn }) {
  let vn = 0; for (const x of v) vn += x * x; vn = Math.sqrt(vn) || 1;
  const top = (rows, min, max, ok = () => true) => {
    if (rows.length < 20) return []; // too few to know what's ordinary
    const { mean, norms } = centerOf(rows);
    const query = v.map((x, i) => x / vn - mean[i]);
    let qn = 0; for (const x of query) qn += x * x; qn = Math.sqrt(qn) || 1;
    const out = [];
    rows.forEach((r, k) => {
      if (!ok(r)) return;
      let d = 0; for (let i = 0; i < query.length; i++) d += query[i] * (r.vec[i] / r.norm - mean[i]);
      const s = d / (qn * norms[k]);
      if (s >= min) out.push({ r, s });
    });
    out.sort((a, b) => b.s - a.s);
    const seen = new Set(); // he often says the same thing twice
    return out.filter(({ r }) => { const k = r.content.trim().toLowerCase(); return !seen.has(k) && !!seen.add(k); }).slice(0, max);
  };
  const mems = top(await c.vectors("joshua_brain_memory"), min_memory, max_memories);
  const turns = top(await c.vectors("joshua_brain_turns"), min_turn, max_turns, (r) => r.role === "user" && r.content.trim().split(/\s+/).length >= 6);
  const follows = await Promise.all(turns.map(({ r }) => c.followUp(r.id).catch(() => null)));
  return [
    ...mems.map(({ r, s }) => ({ source: "memory", id: r.id, kind: r.kind, role: null, content: r.content, follow_up: null, created_at: r.updated_at || r.created_at, rank: s })),
    ...turns.map(({ r, s }, i) => ({ source: "turn", id: String(r.id), kind: null, role: r.role, content: r.content, follow_up: follows[i], created_at: r.created_at, rank: s })),
  ];
}

// ---------------------------------------------------------------- database functions
const RPC = {
  async joshua_recall(c, { q: text, since = null, until = null, max_turns = 12, max_memories = 10 }) {
    const ts = terms(text);
    const out = [];
    const turnLimit = Math.max(1, Math.min(max_turns, 40));
    const memLimit = Math.max(1, Math.min(max_memories, 40));
    if (ts.length || since) {
      const f = ["forgotten = false"];
      if (ts.length) f.push(`(${ts.map((t) => `content ~ ${q(t)}`).join(" || ")})`);
      if (since) f.push(`created_at >= ${q(toPbDate(since))}`);
      if (until) f.push(`created_at < ${q(toPbDate(until))}`);
      const p = new URLSearchParams({ perPage: "500", sort: "-created_at", fields: "id,role,content,created_at", skipTotal: "1", filter: f.join(" && ") });
      const r = await c.pb.req("GET", `/api/collections/joshua_brain_turns/records?${p}`);
      const scored = r.items.map((it) => ({ it, rank: ts.length ? rank(it.content, ts) : 0 }))
        .filter((x) => !ts.length || x.rank > 0)
        .sort((a, b) => b.rank - a.rank || (b.it.created_at > a.it.created_at ? 1 : -1))
        .slice(0, turnLimit);
      for (const { it, rank: rk } of scored) {
        out.push({ source: "turn", kind: null, role: it.role, content: it.content, follow_up: await c.followUp(Number(it.id)), created_at: fromPbDate(it.created_at), rank: rk, id: String(Number(it.id)) });
      }
    }
    if (ts.length) {
      const now = q(toPbDate(new Date()));
      const f = `(expires_at = "" || expires_at > ${now}) && (${ts.map((t) => `(content ~ ${q(t)} || about ~ ${q(t)})`).join(" || ")})`;
      const p = new URLSearchParams({ perPage: "500", fields: "id,kind,content,about,created_at,updated_at", skipTotal: "1", filter: f });
      const r = await c.pb.req("GET", `/api/collections/joshua_brain_memory/records?${p}`);
      const scored = r.items.map((it) => ({ it, rank: rank(`${it.content} ${it.about ?? ""}`, ts) })).filter((x) => x.rank > 0)
        .sort((a, b) => b.rank - a.rank).slice(0, memLimit);
      for (const { it, rank: rk } of scored) {
        out.push({ source: "memory", kind: it.kind, role: null, content: it.content, follow_up: null, created_at: fromPbDate(it.updated_at || it.created_at), rank: rk, id: it.id });
      }
    }
    return out;
  },

  async joshua_semantic(c, { qe, max_memories = 12, max_turns = 12, min_memory = 0.78, min_turn = 0.8, centered = false }) {
    const v = Float32Array.from(typeof qe === "string" ? JSON.parse(qe) : qe);
    if (centered) return centeredSearch(c, v, { max_memories, max_turns, min_memory, min_turn });
    let qn = 0; for (const x of v) qn += x * x; qn = Math.sqrt(qn) || 1;
    const sim = (r) => { let d = 0; for (let i = 0; i < v.length; i++) d += v[i] * r.vec[i]; return d / (qn * r.norm); };
    const out = [];
    const mems = (await c.vectors("joshua_brain_memory")).map((r) => ({ r, s: sim(r) })).filter((x) => x.s >= min_memory)
      .sort((a, b) => b.s - a.s).slice(0, Math.max(1, Math.min(max_memories, 40)));
    for (const { r, s } of mems) out.push({ source: "memory", id: r.id, kind: r.kind, role: null, content: r.content, follow_up: null, created_at: r.updated_at || r.created_at, rank: s });
    const turns = (await c.vectors("joshua_brain_turns")).map((r) => ({ r, s: sim(r) })).filter((x) => x.s >= min_turn)
      .sort((a, b) => b.s - a.s).slice(0, Math.max(1, Math.min(max_turns, 40)));
    const follows = await Promise.all(turns.map(({ r }) => c.followUp(r.id).catch(() => null)));
    turns.forEach(({ r, s }, i) => out.push({ source: "turn", id: String(r.id), kind: null, role: r.role, content: r.content, follow_up: follows[i], created_at: r.created_at, rank: s }));
    return out;
  },

  async joshua_touch_memories(c, { ids = [] }) {
    const now = toPbDate(new Date());
    for (const id of ids) {
      try { await c.pb.req("PATCH", `/api/collections/joshua_brain_memory/records/${encodeURIComponent(id)}`, { last_recalled_at: now, "recall_count+": 1 }); }
      catch (e) { if (e.status !== 404) throw e; }
    }
    return null;
  },

  async joshua_self_inspect(c) {
    const cols = await c.pb.req("GET", `/api/collections?perPage=200`);
    const tables = [];
    for (const col of cols.items.filter((x) => !x.system && x.type === "base")) {
      const r = await c.pb.req("GET", `/api/collections/${col.name}/records?perPage=1&fields=id`);
      tables.push({ name: col.name, rows: r.totalItems, rls: col.listRule === null, columns: col.fields.map((f) => `${f.name} ${f.type}`) });
    }
    const all = async (table, fields, filter = "") => {
      const out = [];
      for (let page = 1; ; page++) {
        const p = new URLSearchParams({ page: String(page), perPage: "500", fields, skipTotal: "1" });
        if (filter) p.set("filter", filter);
        const r = await c.pb.req("GET", `/api/collections/${table}/records?${p}`);
        out.push(...r.items); if (r.items.length < 500) break;
      }
      return out;
    };
    const now = new Date().toISOString().replace("T", " ");
    const mem = await all("joshua_brain_memory", "kind,content,created_at,expires_at,recall_count");
    const active = mem.filter((m) => !m.expires_at || m.expires_at > now);
    const byKind = {}; for (const m of active) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
    const turns = await all("joshua_brain_turns", "role,summarized,created_at");
    const dates = turns.map((t) => t.created_at).sort();
    const cfg = await all("joshua_brain_config", "key,value");
    const users = await c.pb.req("GET", `/api/collections/users/records?perPage=1&fields=id`).catch(() => ({ totalItems: 0 }));
    let size = null;
    try { size = `${(fs.statSync(process.env.PB_DATA_FILE || "").size / 1048576).toFixed(1)} MB`; } catch { /* unknown */ }
    return {
      tables,
      functions: Object.keys(RPC).map((n) => `${n}(...)`),
      extensions: ["pocketbase"],
      memory: {
        total: mem.length, active: active.length, by_kind: byKind,
        oldest: fromPbDate(mem.map((m) => m.created_at).sort()[0] ?? ""), newest: fromPbDate(mem.map((m) => m.created_at).sort().at(-1) ?? ""),
        most_recalled: active.filter((m) => m.recall_count > 0).sort((a, b) => b.recall_count - a.recall_count).slice(0, 3).map((m) => m.content.slice(0, 120)),
      },
      turns: {
        total: turns.length, from_owner: turns.filter((t) => t.role === "user").length,
        not_yet_summarized: turns.filter((t) => !t.summarized).length,
        first: fromPbDate(dates[0] ?? ""), last: fromPbDate(dates.at(-1) ?? ""),
        days_talked: new Set(dates.map((d) => d.slice(0, 10))).size,
      },
      config_keys: cfg.map((r) => ({ key: r.key, chars: String(r.value).length })).sort((a, b) => a.key.localeCompare(b.key)),
      buckets: [],
      signed_up_users: users.totalItems,
      database_size: size,
      postgres_version: "none (PocketBase / SQLite on the Portal Go)",
      checked_at: new Date().toISOString(),
    };
  },

  async joshua_cron_jobs() {
    return (globalThis.__joshuaJobs ?? []).map((j) => ({ name: j.name, schedule: j.schedule, command: j.command, active: true }));
  },
};

export { toRecord, fromRecord, pbIdFor, META, makeSchema };
