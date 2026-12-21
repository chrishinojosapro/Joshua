// Creates Joshua's collections in PocketBase and copies every exported row in.
// Usage: node import.mjs <export data dir>   (PB_URL, PB_EMAIL, PB_PASSWORD from the environment)
import fs from "node:fs";
import path from "node:path";
import { PB, toRecord, pbIdFor, META } from "./pbclient.mjs";

const dataDir = process.argv[2];
const pb = new PB({ url: process.env.PB_URL, email: process.env.PB_EMAIL, password: process.env.PB_PASSWORD });
const collections = JSON.parse(fs.readFileSync(new URL("./collections.json", import.meta.url), "utf8"));

await pb.req("PUT", "/api/collections/import", { collections, deleteMissing: false });
console.log(`collections ready: ${collections.length}`);
await pb.req("PATCH", "/api/settings", { batch: { enabled: true, maxRequests: 100, timeout: 60, maxBodySize: 0 } });

const SKIP_COLS = { joshua_config: ["supabase_secret_key"] }; // the old Supabase key isn't needed on the Portal
let total = 0;
for (const table of Object.keys(META)) {
  const file = path.join(dataDir, `${table}.json`);
  if (!fs.existsSync(file)) { console.log(`${table}: no export file`); continue; }
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  // start clean so a re-run doesn't duplicate anything
  for (;;) {
    const r = await pb.req("GET", `/api/collections/${table}/records?perPage=200&fields=id&skipTotal=1`);
    if (!r.items.length) break;
    await pb.req("POST", "/api/batch", { requests: r.items.map((it) => ({ method: "DELETE", url: `/api/collections/${table}/records/${encodeURIComponent(it.id)}` })) });
  }
  let batch = [], size = 0, done = 0;
  const flush = async () => {
    if (!batch.length) return;
    await pb.req("POST", "/api/batch", { requests: batch });
    done += batch.length; batch = []; size = 0;
  };
  for (const row of rows) {
    for (const c of SKIP_COLS[table] ?? []) row[c] = null;
    const body = toRecord(table, row);
    const id = pbIdFor(table, row);
    if (id) body.id = id;
    const n = JSON.stringify(body).length;
    if (batch.length >= 50 || size + n > 8_000_000) await flush();
    batch.push({ method: "POST", url: `/api/collections/${table}/records`, body });
    size += n;
  }
  await flush();
  const check = await pb.req("GET", `/api/collections/${table}/records?perPage=1&fields=id`);
  console.log(`${table.padEnd(28)} exported ${String(rows.length).padStart(5)}  in PocketBase ${String(check.totalItems).padStart(5)}${check.totalItems === rows.length ? "" : "  <-- MISMATCH"}`);
  total += check.totalItems;
}
console.log(`\nDone: ${total} rows in PocketBase.`);
