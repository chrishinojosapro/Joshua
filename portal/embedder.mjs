import { pipeline, env } from "@huggingface/transformers";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
env.backends.onnx.wasm.wasmPaths = here + "/";
env.backends.onnx.wasm.numThreads = 1;
let p = null;
export async function embedText(text, { cacheDir, pooling = "mean", normalize = true } = {}) {
  if (cacheDir) env.cacheDir = cacheDir;
  p ??= await pipeline("feature-extraction", "Supabase/gte-small", { dtype: "fp32", device: "cpu" });
  const out = await p(text, { pooling, normalize });
  return out.data;
}
