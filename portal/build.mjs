// Compiles Joshua's brain (supabase/functions/joshua-owner/index.ts) for Node on the Portal.
// Usage: node portal/build.mjs <out dir>
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.argv[2] || path.join(here, "dist"));
const alias = {
  "jsr:@supabase/supabase-js@2": path.join(here, "pbclient.mjs"),
  "jsr:@std/encoding@1/base64": path.join(here, "base64.mjs"),
  "npm:@anthropic-ai/sdk@1.21.0": "@anthropic-ai/sdk",
};
fs.mkdirSync(out, { recursive: true });
await esbuild.build({
  entryPoints: [path.join(here, "..", "supabase/functions/joshua-owner/index.ts")],
  bundle: true, platform: "node", format: "esm", target: "node20",
  outfile: path.join(out, "brain.mjs"),
  inject: [path.join(here, "runtime.mjs")],
  external: ["./embed.mjs"],
  plugins: [{
    name: "deno-specifiers",
    setup(b) {
      b.onResolve({ filter: /^(jsr|npm):/ }, async (a) => {
        const to = alias[a.path];
        if (!to) throw new Error(`no mapping for ${a.path} (add it in portal/build.mjs)`);
        if (path.isAbsolute(to)) return { path: to };
        return b.resolve(to, { kind: a.kind, resolveDir: here });
      });
    },
  }],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "warning",
});
for (const f of ["server.mjs", "meta.json"]) fs.copyFileSync(path.join(here, f), path.join(out, f));
console.log(`built ${path.join(out, "brain.mjs")}`);
