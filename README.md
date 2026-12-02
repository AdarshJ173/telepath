<p align="center">
  <img src="docs/banner.svg" alt="Telepath: your browser, at the speed of speech" width="100%">
</p>

<p align="center">
  <a href="#install"><img alt="Zen | Firefox | Chromium" src="https://img.shields.io/badge/browsers-Zen%20%C2%B7%20Firefox%20%C2%B7%20Chrome%20%C2%B7%20Brave%20%C2%B7%20Edge%20%C2%B7%20Arc-FF2D78"></a>
  <img alt="Manifest" src="https://img.shields.io/badge/WebExtensions-MV2%20%2B%20MV3-7B2FF7">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-22c55e"></a>
</p>

**Telepath is a voice-first browser controller.** Press `Ctrl+Shift+Space` and talk:
*"answer every question on this quiz and submit"*, *"message Prashlesh on WhatsApp saying hi"*,
*"read the left pane and fill the form on the right"*, *"close all YouTube tabs and open GitHub, HN and Linear"*.
Telepath keeps listening until you press the hotkey again, and does the work in front of you.

Most AI browser agents work like a slow, one-fingered typist: screenshot, think, click, wait, screenshot again,
for 3 to 8 seconds per step. Telepath is built around three ideas instead:

| | Typical browser agent | Telepath |
|---|---|---|
| **Perception** | Screenshot + vision model after you speak | A compact text map of every visible pane, read while you are still talking. Screenshots only as a fallback |
| **Planning** | One action per LLM call | One call returns a **parallel action graph**. Actions start **while the plan is still streaming** |
| **Simple commands** | LLM round-trip | A deterministic router handles tab and navigation commands in **under 1 ms**, with no network |
| **Browsers** | Chrome only (`chrome.debugger`/CDP) | Pure WebExtensions APIs: **Zen/Firefox and every Chromium browser** from one codebase |

---

## What it can do

- **Continuous voice.** One hotkey starts a hands-free session. Adaptive voice detection ignores fans, traffic and music, and drops hallucinated filler ("thank you", "uh"). Say *"stop"* to cancel a command, *"stop listening"* to end the session.
- **Type instead.** Press `Ctrl+Shift+/` (or `Alt+Shift+T`) for a one-shot text box, focused instantly. `Enter` sends, `Shift+Enter` adds a new line.
- **Sees split view.** Zen split view, Chrome split view and side-by-side windows are detected automatically. The model is told what is LEFT and what is RIGHT, gets both pages, and can read from one pane and act in the other.
- **Multi-step, verified.** Open a chat, wait for it to render, find the composer, type, send, and confirm the text left the box. If Enter doesn't send, Telepath finds the send button itself.
- **Works with framework-heavy UIs.** React/Vue controlled inputs (native value setters), Lexical/Slate/ProseMirror/Quill editors (`beforeinput` path), custom dropdowns, `cursor:pointer` divs with no semantic role, open shadow DOM, and iframes (every frame is indexed).
- **You can follow along.** It scrolls whatever it works on into view, so you always see where it is acting.
- **Always-ready perception.** While active, Telepath keeps a live model of the browser: every window, tab and workspace, which tabs are visible side by side, and a fresh snapshot of each visible pane. A command usually starts with perception already done (0 ms).
- **Deep element discovery.** Semantic controls, `cursor:pointer` divs, bare clickable SVG icons, icon-only buttons named from their inner `aria-label` / `<title>` / tooltip, open **and closed** shadow DOM, and every iframe. When the text map isn't enough (empty plan, a failed action, canvas apps), the next step automatically adds a screenshot.
- **Three indicator levels**, chosen in the toolbar popup:
  - **Full**: transcript, status and answers in a capsule.
  - **Minimal**: a bare [Thinking Orb](https://libraries.dev/orbs.html) whose animation follows the stage (waiting, hearing you, transcribing, planning, acting).
  - **Dot**: a single dot in the top-left corner.
  - Colors: green = listening, yellow = working, red = error.

## How it works

```mermaid
flowchart LR
    subgraph Capture
      K["Ctrl+Shift+Space"] --> M["Mic host<br/>(offscreen doc / hidden tab)"]
      M -->|"adaptive VAD<br/>16 kHz WAV"| STT["AssemblyAI Universal-3.6 Pro"]
      T["Text capsule"] --> Q
      STT --> Q[Command queue]
    end
    M -. "speech started" .-> SPEC["Speculative perception<br/>(snapshot every visible pane)"]
    Q --> R{"Router<br/>&lt;1 ms"}
    R -->|"tabs / nav / scroll"| X
    R -->|"everything else"| P["Planner, streamed + hedged<br/>MiMo v2.6 Flash, reasoning off"]
    SPEC --> P
    P -->|"each node as it streams"| X["Parallel DAG executor"]
    X --> C1["Tab A content script"] & C2["Tab B content script"] & C3["Tab APIs"]
    X -->|"not done yet"| O["Settle + re-observe"] --> P
```

### The observe → act loop

```mermaid
sequenceDiagram
    autonumber
    participant U as You
    participant B as Background
    participant L as Planner (LLM)
    participant P as Page(s)
    U->>B: "send hi to Prashlesh on WhatsApp"
    Note over B,P: snapshot already built while you spoke
    B->>L: visible panes + command
    L-->>B: {click [14]} … done:false   (streamed)
    B->>P: click chat row (runs before the stream ends)
    P-->>B: DOM settles (≈220 ms quiet)
    B->>L: new snapshot + "n1: ok"
    L-->>B: {type [41] "hi" submit} done:true
    B->>P: type into Lexical editor → Enter → verify → click send if needed
```

### What the model actually sees

The page is turned into compact, ordered text instead of a screenshot. Labels come from `<label for>`,
wrapping labels, `aria-labelledby` and visible text, and state such as checked or expanded is included.
Element IDs stay stable while the page re-renders.

```text
SPLIT VIEW: 2 tabs are visible side by side (LEFT=tab 12, RIGHT=tab 19).
=== TAB 12 [LEFT, focused] Intro to Programming
1. Which of the following variable declarations is valid?
[4] radio "var hello: Int? = ''" {unchecked}
[6] radio "val hello = 'hello'" {unchecked}
3. Which are valid ways to update a variable? Choose as many…
[10] checkbox "total++" {unchecked}
[36] button "Submit answers"
=== TAB 19 [RIGHT] WhatsApp
[t19:14] clickable "Prashlesh P. S 3:09 pm Baithe ho"
[t19:41] textbox(editable) "Type a message" value=""
```

This format alone took the Android quiz from **3/10 to 10/10**. The old format gave the model unlabeled
radio buttons with no question text.

## Speed

<p align="center"><img src="docs/benchmark.svg" alt="Planner latency by model, median milliseconds. MiMo v2.6 Flash 878, DeepSeek v4.1 Flash 1051, Gemini 3.1 Flash Lite 1147, GPT-5.6 Luna 1522, Inkling 2 Mini 1578, Qwen 3.8 Flash 2281, Claude Haiku 5.5 3403" width="860"></p>

All of these models scored 10/10 on the quiz benchmark, so the default is simply the fastest one that
reads images and runs with reasoning disabled. Medians are from 1–6 runs per model on the real OpenRouter API.
Models that force reasoning on (Gemini 3.8 Flash, Grok 4.7) were left out on purpose.

Latency tricks used:

| Technique | Saves |
|---|---|
| Deterministic router for tab, navigation and scroll commands | the entire LLM call (about 1 s → under 1 ms) |
| Speculative perception: snapshot every visible pane when speech *starts* | snapshot time, which now runs alongside STT |
| Streaming plan parser: execute each node the moment its JSON closes | the rest of the generation |
| Hedged request: if the planner hasn't streamed after 900 ms, race a backup model and abort the loser | tail latency (3.5 s spikes → about 1.5 s) |
| TLS pre-warm on hotkey and speech start | one handshake |
| Parallel DAG: independent nodes run concurrently across tabs and frames | N−1 sequential waits |
| Settle detection (DOM quiet for 220 ms) instead of fixed sleeps | dead time between steps |
| Content script ~38 KB, no React. The Readability extractor is injected only on demand | page-load cost on every site |

## Install

```bash
git clone https://github.com/AdarshJ173/telepath && cd telepath
npm install
echo "OPENROUTER_API_KEY=sk-or-..." > .env   # optional: you can paste the key in the popup instead
npm run build            # → .output/chrome-mv3
npm run build:firefox    # → .output/firefox-mv2
```

- **Chrome / Brave / Edge / Arc:** open `chrome://extensions`, turn on Developer mode, choose *Load unpacked*, and pick `.output/chrome-mv3`.
- **Zen / Firefox:** open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on*, and pick `.output/firefox-mv2/manifest.json`.
- **Microphone, Chrome / Brave / Edge:** the first `Ctrl+Shift+Space` opens a one-time page. Click *Allow*. After that the mic runs invisibly in an offscreen document.
- **Microphone, Zen / Firefox (recommended):** install the tiny native mic host once. It needs Rust (`cargo`):
  ```bash
  npm run native:install
  ```
  Then reload the extension. Telepath records from your OS default mic through Native Messaging, so there's no tab, no window and no browser prompt, on every page and workspace. Without it, Telepath falls back to a small popup window that minimizes itself after the mic starts. Gecko only *starts* `getUserMedia` in a visible document, and Zen ignores `tabs.hide`, so an extension alone can't be fully invisible there.

> **Security note:** a key in `.env` is compiled into your local build so the extension works without setup.
> Never publish a build made with your key. To share a build, leave `.env` empty and paste the key in the popup instead.

## Shortcuts

| Keys | Action |
|---|---|
| `Ctrl+Shift+Space` | Start / stop continuous listening |
| `Ctrl+Shift+/` | One-shot text command (Telepath takes it over from websites) |
| `Alt+Shift+T` | One-shot text command (also works on `about:` pages) |
| say "stop" | Cancel the running command |
| say "stop listening" | End the voice session |

Shortcuts can be changed at `about:addons` → ⚙ → *Manage Extension Shortcuts* (Firefox/Zen) or `chrome://extensions/shortcuts`.

## Project layout

```
entrypoints/
  background.ts   orchestrator: listening state, queue, agent loop, split-pane perception, UI broadcast
  content.ts      per-frame agent: snapshot, actions, indicator, text capsule, hotkey chord
  mic/            mic host for Chrome (offscreen document) + one-time grant page; Zen/Firefox capture in the background page
  popup/          settings: indicator level, models, key, mic grant
  text/           text capsule for restricted pages
  extract.ts      Defuddle article extractor, injected on demand
native/
  telepath-audio-host/  Rust (cpal) mic host for Zen/Firefox: adaptive VAD + 16 kHz WAV over Native Messaging
lib/
  router.ts       deterministic Layer-0 commands
  snapshot.ts     DOM → model-readable text with stable element ids
  actions.ts      framework-safe click / type / submit-verification / keys
  executor.ts     streaming parallel DAG runner
  llm.ts          OpenRouter: streamed + hedged planner, transcription, pre-warm
  prompt.ts       the planner contract
  vad.ts          adaptive noise-floor VAD + anti-aliased 16 kHz WAV
```

## Configuration

Everything is set in the toolbar popup:
- **Indicator level:** Full, Minimal or Dot.
- **Planner model:** MiMo v2.6 Flash by default. Presets are DeepSeek v4.1 Flash, Gemini 3.1 Flash Lite and GPT-5.6 Luna, or any OpenRouter model id.
- **Speech-to-text model:** AssemblyAI Universal-3.6 Pro.
- **OpenRouter key.**

## Roadmap

- [ ] Rust/WASM router and an optional native Rust sidecar for local streaming STT (Moonshine / whisper-rs)
- [ ] Action-macro cache: replay verified plans per site with no LLM call
- [ ] Set-of-Marks overlay for the screenshot fallback on canvas-heavy apps
- [ ] Streaming STT partials, so planning starts before you finish the sentence

## Contributing

PRs are welcome. Run `npm run check` (strict TypeScript) and test on both a Gecko and a Chromium browser. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Uses [WXT](https://wxt.dev), [Defuddle](https://github.com/kepano/defuddle) and [thinking-orbs](https://libraries.dev/orbs.html).
