# TenFingers: Phase 1 + 2 build

A voice-first browser controller that runs many actions in parallel. One WXT codebase builds for Zen/Firefox (MV2) and Chromium (MV3).

## Run
```
npm install
npm run build            # → .output/chrome-mv3   (chrome://extensions → Load unpacked)
npm run build:firefox    # → .output/firefox-mv2  (Zen/Firefox: about:debugging → Load Temporary Add-on → manifest.json)
npm run dev / dev:firefox  # hot reload
```
The OpenRouter key is read from `.env` at build time (either a bare key or `OPENROUTER_API_KEY=`). You can override it in the extension options.
**Note:** the key ends up inside the built bundle. Don't publish builds.

Hotkey: **Ctrl+Shift+Space**. The capsule opens and starts listening. Press any key to switch to typing, Enter to run, Esc to close.

## Pipeline
| Layer | File | Latency |
|---|---|---|
| Deterministic router (open/close/switch/search/scroll/click/pin/mute/group/hints, multi-command) | `lib/router.ts` | <1 ms |
| Plan cache (domain + normalized command) | `entrypoints/background.ts` | ~1 ms |
| LLM DAG planner: `deepseek/deepseek-v4.1-flash-1017` | `lib/llm.ts` | ~1.5–5 s |
| Parallel DAG executor (each node starts once its deps are done) | `lib/executor.ts` | — |
| Live DOM index (MutationObserver, open shadow roots, all frames) | `entrypoints/content.ts` | 0–5 ms read |
| React/Vue-safe typing (native prototype setter, execCommand for editors) | `entrypoints/content.ts` | — |
| Defuddle extractor, injected only when needed | `entrypoints/extract.ts` | — |
| STT: `assemblyai/universal-3-6-pro` via OpenRouter `/audio/transcriptions` | `lib/llm.ts`, `lib/capsule.ts` | ~1.5 s |
| Popup capsule for restricted pages (about:, chrome://, stores) | `entrypoints/capsule/` | — |

## Not built yet
Rust/WASM router (the TS router already runs in under 1 ms), Tier 4 screenshot + vision fallback, MAIN-world framework hooks, streaming STT, and the native Rust sidecar.
