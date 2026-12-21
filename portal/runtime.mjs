// Stand-ins for the Supabase Edge Runtime globals the brain expects (Deno.env, Deno.serve, Supabase.ai).
globalThis.__joshuaHandler ??= null;
globalThis.Deno ??= {
  env: { get: (k) => process.env[k] },
  serve: (a, b) => { globalThis.__joshuaHandler = typeof a === "function" ? a : b; return { finished: new Promise(() => {}) }; },
};
// gte-small embeddings, the same model Supabase runs, via transformers.js on WebAssembly (./embed.mjs, loaded on first use).
let embedMod = null;
globalThis.Supabase ??= {
  ai: {
    Session: class {
      constructor(model) { this.model = model; }
      async run(text, opts = {}) {
        embedMod ??= await import(new URL("./embed.mjs", import.meta.url).href);
        return embedMod.embedText(text, { cacheDir: process.env.JOSHUA_MODEL_DIR, pooling: opts.mean_pool === false ? "none" : "mean", normalize: opts.normalize !== false });
      }
    },
  },
};
