# Contributing to Telepath

1. `npm install`, then `npm run dev` (Chromium) or `npm run dev:firefox` (Gecko/Zen) for hot reload.
2. Keep the content script small: it runs on every frame of every page. Load heavy code on demand (see `extract.ts`, `ring/`).
3. Never use Chrome-only APIs (`chrome.debugger`, CDP) on a path Zen/Firefox needs. Guard browser-specific code with `import.meta.env.BROWSER`.
4. Every planner-prompt change costs latency on every call. Measure before and after.
5. Run `npm run check` and test on one Gecko and one Chromium browser before opening a PR.
6. Never commit `.env` or a build that contains your key.
