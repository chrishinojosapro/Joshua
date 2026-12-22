import { pipeline, env } from "@huggingface/transformers";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
env.backends.onnx.wasm.wasmPaths = here + "/";
env.backends.onnx.wasm.numThreads = 1;
let p = null;
export async function embedText(text, { cacheDir, pooling = "mean", normalize = true } = {}) {
  if (cacheDir) env.cacheDir = cacheDir;
  p ??= pipeline("feature-extraction", "Supabase/gte-small", { dtype: "fp32", device: "cpu" });
  const out = await (await p)(text, { pooling, normalize });
  return out.data;
}

// Speech to text for the Portal app (the Portal has no speech recognizer of its own): Whisper tiny (English), offline.
let asr = null;
export async function transcribe(pcm, { cacheDir } = {}) {
  if (cacheDir) env.cacheDir = cacheDir;
  asr ??= pipeline("automatic-speech-recognition", "Xenova/whisper-tiny.en", { dtype: "q8", device: "cpu" });
  const out = await (await asr)(pcm, { chunk_length_s: 30 });
  return String(out?.text ?? "").trim();
}
