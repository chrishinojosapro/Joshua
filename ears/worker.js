// Turns speech into words on this device. The sound goes nowhere else.
import { env, AutoProcessor, WhisperForConditionalGeneration } from './transformers.js';
const here = new URL('./', import.meta.url).href;
env.allowRemoteModels = false; env.allowLocalModels = true; env.localModelPath = new URL('./', import.meta.url).pathname; env.useBrowserCache = true;
Object.assign(env.backends.onnx.wasm, { numThreads: 1, proxy: false, wasmPaths: { mjs: here + 'ort-wasm-simd-threaded.mjs', wasm: here + 'ort-wasm-simd-threaded.wasm' } });
let processor, model, got = {};
async function ear(pcm, max_new_tokens) { const x = await processor(pcm); x.input_features = x.input_features.slice(null, null, [0, 1000]); const out = await model.generate({ ...x, max_new_tokens }); return processor.batch_decode(out, { skip_special_tokens: true })[0].trim(); } // the encoder file is shortened from 30 seconds to 10, which is three times quicker
const ready = (async () => {
  const progress_callback = p => { if (p.status === 'progress' && p.total) { got[p.file] = p.loaded; postMessage({ loaded: Object.values(got).reduce((a, b) => a + b, 0) }); } };
  [processor, model] = await Promise.all([AutoProcessor.from_pretrained('model', {}), WhisperForConditionalGeneration.from_pretrained('model', { dtype: 'q8', device: 'wasm', progress_callback })]);
  await ear(new Float32Array(16000), 4); postMessage({ ready: true });
})().catch(e => postMessage({ failed: String(e?.message || e).slice(0, 200) }));
let line = ready;
onmessage = e => { const { id, pcm } = e.data; line = line.then(async () => { const t = Date.now(); try { const text = await ear(pcm, Math.min(200, 20 + Math.round(pcm.length / 16000 * 8))); postMessage({ id, text, ms: Date.now() - t }); } catch (x) { postMessage({ id, text: '', error: String(x?.message || x).slice(0, 200) }); } }); };
