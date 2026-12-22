// Stand-ins for the Supabase Edge Runtime globals the brain expects (Deno.env, Deno.serve, Supabase.ai).
globalThis.__joshuaHandler ??= null;
globalThis.Deno ??= {
  env: { get: (k) => process.env[k] },
  serve: (a, b) => { globalThis.__joshuaHandler = typeof a === "function" ? a : b; return { finished: new Promise(() => {}) }; },
};
// gte-small embeddings, the same model Supabase runs, via transformers.js on WebAssembly (./embed.mjs, loaded on first use).
let embedMod = null;
// One at a time: two calls at once during startup each loaded their own copy of the model, about 700 MB apiece for a moment,
// and Android closed everything (December 21, 2026: Chris spoke while he was still starting).
let embedLine = Promise.resolve();
const inLine = (job) => { const mine = embedLine.then(job); embedLine = mine.catch(() => {}); return mine; };
globalThis.Supabase ??= {
  ai: {
    Session: class {
      constructor(model) { this.model = model; }
      async run(text, opts = {}) {
        return inLine(async () => {
          embedMod ??= await import(new URL("./embed.mjs", import.meta.url).href);
          return await embedMod.embedText(text, { cacheDir: process.env.JOSHUA_MODEL_DIR, pooling: opts.mean_pool === false ? "none" : "mean", normalize: opts.normalize !== false });
        });
      }
    },
  },
};

// Speech to text (Whisper tiny, offline) for the Portal app, from the same ./embed.mjs bundle.
globalThis.JoshuaSpeech ??= {
  async transcribe(pcm) {
    const nativeUrl = process.env.JOSHUA_NATIVE_WHISPER_URL;
    if (nativeUrl) {
      try {
        const bytes = new Uint8Array(44 + pcm.length * 2);
        const view = new DataView(bytes.buffer);
        const tag = (offset, value) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i); };
        tag(0, "RIFF"); view.setUint32(4, 36 + pcm.length * 2, true); tag(8, "WAVE"); tag(12, "fmt ");
        view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
        view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
        tag(36, "data"); view.setUint32(40, pcm.length * 2, true);
        for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767))), true);
        const form = new FormData();
        form.set("file", new Blob([bytes], { type: "audio/wav" }), "speech.wav");
        form.set("response_format", "json");
        form.set("temperature", "0");
        const response = await fetch(`${nativeUrl}/inference`, { method: "POST", body: form, signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw new Error(`native Whisper returned ${response.status}`);
        const result = await response.json();
        return String(result?.text ?? result?.transcription ?? "").trim();
      } catch (e) {
        console.warn("native Whisper unavailable; using the local WASM fallback:", e instanceof Error ? e.message : e);
      }
    }
    embedMod ??= await import(new URL("./embed.mjs", import.meta.url).href);
    return embedMod.transcribe(pcm, { cacheDir: process.env.JOSHUA_MODEL_DIR });
  },
};
