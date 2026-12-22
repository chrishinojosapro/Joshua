# Joshua on the Portal Go

Joshua's brain and data run on Chris's Portal Go (Android, Termux). His page is on GitHub Pages
(https://chrishinojosapro.github.io/Joshua/) and finds the Portal through `portal.json` on the
`portal-address` branch, which the Portal keeps up to date.

On the Portal:

| Path | What |
| --- | --- |
| `~/pb/` | PocketBase (Joshua's database). Dashboard: `<portal address>/_/` |
| `~/joshua/` | the running brain (`brain.mjs`, `server.mjs`), settings and keys in `.env`, embedding model |
| `~/joshua/repo/` | a clone of this repo; the updater builds from it |
| `~/pb/start.sh` | starts everything; Termux:Boot runs it at boot |

How a change goes live: a commit to `main` that touches the brain or this folder is picked up within a
minute by `updater.mjs`, built with `build.mjs`, started on port 8081 and health-checked, then swapped in.
If it fails, the old brain keeps running and the commit is reverted on GitHub. Results are written to
`joshua_brain_config.portal_deploys`, which Joshua reads to track his own changes. Page changes are
published by GitHub Pages.

Files here: `pbclient.mjs` (supabase-js style client on PocketBase, plus `db.schema` for table changes),
`runtime.mjs` (Deno/Supabase globals for Node), `server.mjs` (one port for brain + PocketBase),
`meta.json` / `collections.json` (the tables that came from Supabase), `import.mjs` (data import),
`embedder.mjs` (gte-small embeddings on WebAssembly; built to `~/joshua/embed.mjs`).

## The local brain

`server.mjs` runs LFM2.5 1.2B with llama.cpp when local mode is on ("switch to the local brain"). It loads about 20 seconds after a
start, only with 950 MB available, and rests for 5 minutes if less than 350 MB is left; OpenRouter's free models answer meanwhile.
`touch ~/joshua/.local-ai-off` keeps it from loading at all. The Portal's other apps are turned off to make room for it.

### The coding model

With OpenRouter off, "change your page to ..." runs `~/models/LFM3-1.7B-Agentic-Coding-Q4_K_M.gguf` (made on the Portal from the
Q8_0 file with `llama-quantize --allow-requantize`). It works with four tools (grep, read, edit, done) on copies of `index.html` and
`index.ts`. The chat model is unloaded meanwhile, because both don't fit. A finished change is
pushed to GitHub and goes live on its own; "undo that change" takes it back.
