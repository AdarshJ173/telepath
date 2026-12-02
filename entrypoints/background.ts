import { route } from '../lib/router';
import { plan, transcribe } from '../lib/llm';
import { runDag, toContent } from '../lib/executor';
import type { Dag, IndexedEl, Progress } from '../lib/types';

const RESTRICTED = /^(about:|chrome:|edge:|brave:|moz-extension:|chrome-extension:|view-source:|https:\/\/chrome\.google\.com\/webstore|https:\/\/addons\.mozilla\.org|https:\/\/chromewebstore\.google\.com)/;

export default defineBackground(() => {
  // Track the last focused *normal* window so the popup capsule acts on the right tab.
  let lastNormalWindow: number | undefined;
  let popupWindowId: number | undefined;
  browser.windows.onFocusChanged.addListener(async (wid) => {
    if (wid < 0 || wid === popupWindowId) return;
    try { const w = await browser.windows.get(wid); if (w.type === 'normal') lastNormalWindow = wid; } catch {}
  });
  browser.windows.onRemoved.addListener((wid) => { if (wid === popupWindowId) popupWindowId = undefined; });

  async function activeTab() {
    const q = lastNormalWindow !== undefined ? { active: true, windowId: lastNormalWindow } : { active: true, lastFocusedWindow: true };
    let [t] = await browser.tabs.query(q);
    if (!t) [t] = await browser.tabs.query({ active: true });
    return t;
  }

  // ---------- hotkey ----------
  browser.commands.onCommand.addListener(async (cmd) => {
    if (cmd !== 'toggle-capsule') return;
    const t0 = Date.now();
    const tab = await activeTab();
    if (tab?.id !== undefined && tab.url && !RESTRICTED.test(tab.url)) {
      try {
        await browser.tabs.sendMessage(tab.id, { type: 'toggle-capsule', t0 }, { frameId: 0 });
        return;
      } catch {
        try {
          await browser.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ['/content-scripts/content.js'] });
          await browser.tabs.sendMessage(tab.id, { type: 'toggle-capsule', t0 }, { frameId: 0 });
          return;
        } catch { /* fall through to popup */ }
      }
    }
    openPopupCapsule(tab?.windowId);
  });

  async function openPopupCapsule(windowId?: number) {
    if (popupWindowId !== undefined) {
      try { await browser.windows.update(popupWindowId, { focused: true }); return; } catch { popupWindowId = undefined; }
    }
    let left: number | undefined, top: number | undefined;
    const width = 620, height = 96;
    try {
      const w = windowId !== undefined ? await browser.windows.get(windowId) : await browser.windows.getLastFocused();
      left = Math.round((w.left ?? 0) + ((w.width ?? width) - width) / 2);
      top = Math.round((w.top ?? 0) + (w.height ?? 800) - height - 60);
    } catch {}
    const w = await browser.windows.create({ url: browser.runtime.getURL('/capsule.html'), type: 'popup', width, height, left, top, focused: true });
    popupWindowId = w?.id;
  }

  // ---------- command pipeline ----------
  browser.runtime.onConnect.addListener((port) => {
    if (port.name !== 'capsule') return;
    let ctrl: AbortController | undefined;
    const send = (p: Progress) => { try { port.postMessage(p); } catch {} };
    port.onDisconnect.addListener(() => ctrl?.abort());
    port.onMessage.addListener(async (msg: { type: string; text?: string; audio?: string }) => {
      if (msg.type === 'cancel') { ctrl?.abort(); return; }
      ctrl = new AbortController();
      try {
        let text = msg.text ?? '';
        if (msg.type === 'audio' && msg.audio) {
          send({ phase: 'transcribing' });
          text = await transcribe(msg.audio);
          send({ phase: 'transcript', text });
          if (!text) { send({ phase: 'done', text: 'Heard nothing' }); return; }
        }
        await runCommand(text, send, ctrl.signal);
      } catch (e) {
        send({ phase: 'error', text: (e as Error).message });
      }
    });
  });

  async function runCommand(text: string, send: (p: Progress) => void, signal: AbortSignal) {
    const t0 = performance.now();
    const tab = await activeTab();
    const ctx = { activeTabId: tab?.id ?? -1, windowId: tab?.windowId ?? (await browser.windows.getLastFocused()).id! };

    let dag: Dag | null = route(text);
    let source: Progress['source'] = 'router';
    if (!dag) {
      const key = cacheKey(text, tab?.url);
      const cached = (await browser.storage.local.get(key))[key] as Dag | undefined;
      if (cached) { dag = cached; source = 'cache'; }
      else {
        send({ phase: 'planning' });
        dag = await plan(text, await buildContext(tab), signal);
        source = 'llm';
      }
    }
    const routedMs = Math.round(performance.now() - t0);
    const total = dag.nodes.length;
    let done = 0, failed = 0;
    let lastText = '';
    send({ phase: 'running', done, total, source, ms: routedMs });
    const out = await runDag(dag, {
      ...ctx, signal,
      onNodeDone: (_id, ok, info) => {
        done++; if (!ok) { failed++; lastText = info ?? 'failed'; }
        send({ phase: 'running', done, total, source, ms: routedMs });
      },
    });
    // Cache successful LLM plans that don't depend on volatile tab ids / element indexes.
    if (source === 'llm' && !failed && isPortable(dag)) {
      await browser.storage.local.set({ [cacheKey(text, tab?.url)]: dag });
    }
    const synth = dag.nodes.filter((n) => n.action === 'synthesize').map((n) => out.get(n.id)?.text).filter(Boolean).pop();
    const ms = Math.round(performance.now() - t0);
    if (failed === total) send({ phase: 'error', text: lastText, ms, source });
    else send({ phase: 'done', text: synth ?? dag.say ?? (failed ? `${failed} failed: ${lastText}` : undefined), done, total, ms, source });
  }

  function cacheKey(text: string, url?: string) {
    let host = ''; try { host = new URL(url!).hostname; } catch {}
    return 'plan:' + host + ':' + text.toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim();
  }

  function isPortable(dag: Dag) {
    return dag.nodes.every((n) => {
      const a = n as any;
      if (typeof a.tab === 'number') return false;
      if (a.target && typeof a.target === 'object' && !a.target.text) return false;
      if (typeof a.target === 'number') return false;
      return !['extract', 'synthesize'].includes(a.action);
    });
  }

  async function buildContext(tab?: Browser.tabs.Tab): Promise<string> {
    const tabs = await browser.tabs.query({});
    const lines = tabs.slice(0, 80).map((t) =>
      `${t.id}${t.active && t.id === tab?.id ? '*' : ''} | ${(t.title ?? '').slice(0, 70)} | ${(t.url ?? '').slice(0, 100)}`);
    let els = '';
    if (tab?.id !== undefined && tab.url && !RESTRICTED.test(tab.url)) {
      try {
        const idx = await Promise.race([
          toContent<IndexedEl[]>(tab.id, { type: 'index' }),
          new Promise<IndexedEl[]>((r) => setTimeout(() => r([]), 300)),
        ]);
        els = idx.slice(0, 200).map((e) =>
          `[${e.i}] ${e.tag}${e.role ? ':' + e.role : ''}${e.type ? '(' + e.type + ')' : ''} "${e.text}"${e.href ? ' -> ' + e.href.slice(0, 80) : ''}`).join('\n');
      } catch {}
    }
    return `OPEN TABS (id | title | url, * = active):\n${lines.join('\n')}\n\nACTIVE TAB ELEMENTS:\n${els || '(none)'}`;
  }

  // Popup capsule asks for these
  browser.runtime.onMessage.addListener((msg: { type: string }) => {
    if (msg.type === 'popup-ready') return Promise.resolve({ ok: true });
  });
});
