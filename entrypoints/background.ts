import { route } from '../lib/router';
import { planStep, transcribe, prewarm } from '../lib/llm';
import { setCodeInPage } from '../lib/pageapi';
import { runDag, DagRunner, ensureContent, toFrame, frameIds, waitLoad, FRAME_STRIDE, type NodeOut } from '../lib/executor';
import { getSettings } from '../lib/settings';
import type { Dag, UiState } from '../lib/types';
import { log, initBgLog, pushLine, getLog, clearLog } from '../lib/log';

const RESTRICTED = /^(about:|chrome:|edge:|brave:|opera:|vivaldi:|moz-extension:|chrome-extension:|view-source:|file:|data:|https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|addons\.mozilla\.org|microsoftedge\.microsoft\.com))/;
const isFirefox = import.meta.env.BROWSER === 'firefox';
const MAX_TURNS = 30;            // long tasks; real stop conditions are done, stuck, stall or the time budget
const TASK_BUDGET_MS = 5 * 60_000;
const PAGE_ACTIONS = new Set(['click', 'type', 'select', 'key', 'drag', 'scroll']);

export default defineBackground({ persistent: true, main() {
  initBgLog();
  log('bg', 'started', navigator.userAgent);
  // ================= state =================
  let listening = false;
  let busy = false;
  let errorUntil = 0;
  let lastText = '';           // transcript / status for the full UI
  let lastAnswer = '';
  let stage: 'idle' | 'hearing' | 'transcribing' | 'planning' | 'acting' | 'sleeping' = 'idle';
  const setStage = (st: typeof stage) => { if (stage !== st) { stage = st; pushUi(); } };
  let lastNormalWindow: number | undefined;
  let textWindowId: number | undefined;
  let hotkeyAt = 0;
  let listeningToggledByHotkey = false;
  const queue: string[] = [];
  let ctrl: AbortController | undefined;

  browser.windows.onFocusChanged.addListener(async (wid) => {
    if (wid < 0 || wid === textWindowId) return;
    try { if ((await browser.windows.get(wid)).type === 'normal') { lastNormalWindow = wid; pushUi(); } } catch {}
  });
  browser.windows.onRemoved.addListener((wid) => { if (wid === textWindowId) textWindowId = undefined; });

  async function focusedTab() {
    const q = lastNormalWindow !== undefined ? { active: true, windowId: lastNormalWindow } : { active: true, lastFocusedWindow: true };
    let [t] = await browser.tabs.query(q);
    if (!t) [t] = await browser.tabs.query({ active: true, currentWindow: true });
    return t;
  }

  // ================= UI broadcast =================
  let uiTab: number | undefined;
  async function uiState(): Promise<UiState> {
    const { uiLevel } = await getSettings();
    const phase: UiState['phase'] = Date.now() < errorUntil ? 'error' : busy ? 'busy' : listening ? 'listening' : 'off';
    const orb: UiState['orb'] = phase === 'error' ? 'working'
      : stage === 'hearing' ? 'listening'
      : stage === 'transcribing' ? 'connecting'
      : stage === 'planning' ? 'solving'
      : stage === 'acting' ? 'working'
      : stage === 'sleeping' ? 'breathing'
      : busy ? 'searching' : 'breathing';
    return { level: uiLevel, phase, orb, text: lastText || undefined, answer: lastAnswer || undefined, until: stage === 'sleeping' ? sleepUntil : undefined };
  }
  async function pushUi() {
    const s = await uiState();
    setBadge(s.phase);
    const t = await focusedTab();
    if (uiTab !== undefined && uiTab !== t?.id) browser.tabs.sendMessage(uiTab, { type: 'ui', state: { ...s, phase: 'off' } }, { frameId: 0 }).catch(() => {});
    if (t?.id !== undefined && t.url && !RESTRICTED.test(t.url)) {
      uiTab = t.id;
      const id = t.id;
      browser.tabs.sendMessage(id, { type: 'ui', state: s }, { frameId: 0 }).catch(async () => {
        // Tab was open before Telepath loaded: inject, then draw.
        try { await ensureContent(id); await browser.tabs.sendMessage(id, { type: 'ui', state: s }, { frameId: 0 }); }
        catch (e) { log('ui', 'cannot draw on tab', id, (e as Error).message); }
      });
    }
  }
  const action: any = (browser as any).action ?? (browser as any).browserAction;
  function setBadge(phase: UiState['phase']) {
    const color = { off: '#00000000', listening: '#22c55e', busy: '#facc15', error: '#ef4444' }[phase];
    action?.setBadgeText({ text: phase === 'off' ? '' : ' ' });
    action?.setBadgeBackgroundColor({ color });
  }
  browser.tabs.onActivated.addListener(() => pushUi());
  browser.tabs.onUpdated.addListener((id, info) => { if (info.status === 'complete' && (listening || busy)) pushUi(); });
  browser.storage.onChanged.addListener((ch) => { if (ch.settings) pushUi(); });
  function flashError(msg: string) {
    log('error', msg);
    action?.setTitle?.({ title: `Telepath: ${msg}` });
    errorUntil = Date.now() + 2500; lastText = msg; pushUi();
    setTimeout(pushUi, 2600);
  }

  // ================= microphone host =================
  //   Chromium   → offscreen document (invisible), one-time grant page.
  //   Zen/Firefox → native Rust host via Native Messaging (no tab, no window, no browser prompt);
  //                 if it isn't installed, a small popup window that minimizes itself once capture starts.
  // Gecko only *starts* getUserMedia in a visible document and Zen ignores tabs.hide, so no pure-extension
  // approach can be fully invisible there.
  const MIC_URL = browser.runtime.getURL('/mic.html');

  function waitMsg(type: string, ms: number, pred: (m: any) => boolean = () => true): Promise<any> {
    return new Promise((resolve, reject) => {
      const l = (m: any) => { if (m?.type === type && pred(m)) { browser.runtime.onMessage.removeListener(l); clearTimeout(t); resolve(m); } };
      const t = setTimeout(() => { browser.runtime.onMessage.removeListener(l); reject(new Error('timeout ' + type)); }, ms);
      browser.runtime.onMessage.addListener(l);
    });
  }

  function onSpeech(speaking: boolean) {
    if (!listening) return;
    if (speaking) { if (!busy) speculate(); setStage('hearing'); }
    else if (stage === 'hearing') setStage('transcribing');
  }

  // ---- Zen/Firefox path 1: native Rust host (no tab, no window, no browser permission) ----
  let native: Browser.runtime.Port | undefined;
  let nativeMissing = false;
  function nativeConnect(): Promise<boolean> {
    if (native) return Promise.resolve(true);
    if (nativeMissing) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
      let port: Browser.runtime.Port;
      try { port = browser.runtime.connectNative('telepath_audio'); } catch (e) { log('mic', 'native unavailable', (e as Error).message); nativeMissing = true; return done(false); }
      port.onMessage.addListener((m: any) => {
        switch (m?.type) {
          case 'ready': native = port; log('mic', 'native host ready', m.version); done(true); break;
          case 'state': log('mic', 'native', m.listening ? `on: "${m.device ?? ''}" @ ${m.rate ?? '?'} Hz` : 'off'); break;
          case 'speech': onSpeech(!!m.speaking); break;
          case 'utterance':
            log('mic', 'utterance', `${m.ms}ms`, listening ? '' : '(ignored: not listening)');
            if (listening) handleUtterance(m.audio);
            break;
          case 'log': log('native', m.msg); break;
          case 'error': log('native', 'ERROR', m.message); flashError(`Microphone: ${m.message}`); break;
        }
      });
      port.onDisconnect.addListener(() => {
        const err = (port as any).error?.message ?? browser.runtime.lastError?.message ?? '';
        if (native === port) { native = undefined; log('mic', 'native host disconnected', err); if (listening) { listening = false; pushUi(); } }
        else { nativeMissing = /not found|No such|not allowed|missing/i.test(err) || !err; log('mic', 'native host not installed → popup-window fallback', err); }
        done(false);
      });
      setTimeout(() => done(!!native), 1500);
    });
  }

  // ---- Zen/Firefox path 2: a small popup window, minimized right after capture starts ----
  // (Gecko only starts getUserMedia in a visible document, and Zen ignores tabs.hide.)
  let micWinId: number | undefined;
  browser.windows.onRemoved.addListener((id) => { if (id === micWinId) { micWinId = undefined; log('mic', 'mic window was closed'); } });
  async function popupMicOn(): Promise<boolean> {
    if (micWinId !== undefined) {
      try { await browser.windows.get(micWinId); } catch { micWinId = undefined; }
    }
    const prev = await browser.windows.getLastFocused().catch(() => undefined);
    const isNew = micWinId === undefined;
    if (isNew) {
      const ready = waitMsg('mic-ready', 6000).catch(() => null);
      const w = await browser.windows.create({ url: MIC_URL, type: 'popup', width: 260, height: 120, focused: true });
      micWinId = w?.id;
      await ready;
      log('mic', 'mic window created', micWinId);
    }
    const state = waitMsg('mic-state', 60000, (m) => m.state !== 'pending').catch(() => ({ state: 'timeout' }));
    browser.runtime.sendMessage({ type: 'mic-start', target: 'mic' }).catch(() => {});
    const r: any = await state;
    if (isNew && micWinId !== undefined) {
      await browser.windows.update(micWinId, { state: 'minimized' }).catch(() => {});
      if (prev?.id !== undefined) await browser.windows.update(prev.id, { focused: true }).catch(() => {});
    }
    log('mic', 'popup host state', r.state, r.error ?? '');
    return r.state === 'on';
  }

  // ---- Chromium: offscreen document (invisible) + one-time grant page ----
  async function chromeMicOn(): Promise<boolean> {
    const off = (globalThis as any).chrome.offscreen;
    if (!(await off.hasDocument?.())) {
      const ready = waitMsg('mic-ready', 5000);
      await off.createDocument({ url: 'mic.html', reasons: ['USER_MEDIA'], justification: 'Voice commands' });
      await ready;
      log('mic', 'offscreen host created');
    }
    const ask = () => {
      const st = waitMsg('mic-state', 4000, (m) => m.state !== 'pending').catch(() => ({ state: 'timeout' }));
      browser.runtime.sendMessage({ type: 'mic-start', target: 'mic' }).catch(() => {});
      return st;
    };
    if ((await ask() as any).state === 'on') return true;
    const granted = waitMsg('mic-granted', 60000).then(() => true, () => false);
    log('mic', 'opening one-time grant page');
    await browser.tabs.create({ url: MIC_URL + '?grant=1', active: true });
    return (await granted) && (await ask() as any).state === 'on';
  }

  async function micOn(): Promise<boolean> {
    let ok = false;
    if (!isFirefox) ok = await chromeMicOn();
    else if (await nativeConnect()) { native!.postMessage({ cmd: 'start' }); ok = true; }
    else ok = await popupMicOn();
    if (!ok) flashError('Microphone did not start: see the debug log');
    return ok;
  }
  function micOff() {
    native?.postMessage({ cmd: 'stop' });
    browser.runtime.sendMessage({ type: 'mic-stop', target: 'mic' }).catch(() => {});
    stage = 'idle';
  }

  async function setListening(on: boolean) {
    if (on === listening) return;
    log('listen', on ? 'ON' : 'OFF');
    if (on) { liveDirty = true; setTimeout(() => warm('listen'), 0); }
    listening = on; lastAnswer = ''; lastText = on ? 'Listening…' : '';
    pushUi();
    if (on) { if (!(await micOn())) { listening = false; pushUi(); } }
    else { micOff(); if (busy || queue.length) halt(); }
  }

  // ================= hotkeys =================
  // Two signals can arrive for one key press (the browser command and our page-level listener, which
  // also beats site shortcuts). Whichever comes first acts; the twin within 600 ms is ignored.
  const lastTrigger: Record<string, number> = {};
  function once(kind: string) {
    const now = Date.now();
    if (now - (lastTrigger[kind] ?? 0) < 600) return false;
    lastTrigger[kind] = now;
    return true;
  }
  async function onListenHotkey(source: string) {
    if (!once('listen')) return;
    log('hotkey', 'listen via', source);
    hotkeyAt = Date.now();
    prewarm();
    // A running task is halted by the hotkey, whatever state the mic is in. Pressing it while busy = full stop.
    if (busy || queue.length) { halt(); if (listening) await setListening(false); return; }
    listeningToggledByHotkey = !listening;
    await setListening(!listening);
  }
  function onTextHotkey(source: string) {
    if (!once('text')) return;
    log('hotkey', 'text via', source);
    prewarm();
    openText();
  }
  browser.commands.onCommand.addListener((cmd) => {
    if (cmd === 'toggle-listening') onListenHotkey('command');
    else if (cmd === 'text-input') onTextHotkey('command');
  });

  async function openText() {
    speculate(); // read the page while the user types
    const t = await focusedTab();
    if (t?.id !== undefined && t.url && !RESTRICTED.test(t.url)) {
      try { await ensureContent(t.id); await browser.tabs.sendMessage(t.id, { type: 'open-text' }, { frameId: 0 }); return; } catch {}
    }
    // Restricted page: small popup window with the same capsule.
    const width = 640, height = 70;
    let left: number | undefined, top: number | undefined;
    try {
      const w = t?.windowId !== undefined ? await browser.windows.get(t.windowId) : await browser.windows.getLastFocused();
      left = Math.round((w.left ?? 0) + ((w.width ?? width) - width) / 2);
      top = Math.round((w.top ?? 0) + (w.height ?? 800) - height - 80);
    } catch {}
    const w = await browser.windows.create({ url: browser.runtime.getURL('/text.html'), type: 'popup', width, height, left, top, focused: true });
    textWindowId = w?.id;
  }

  // ================= messages =================
  browser.runtime.onMessage.addListener((msg: any, sender) => {
    switch (msg?.type) {
      case 'log': pushLine(msg.line); return;
      case 'get-log': return Promise.resolve({ log: getLog() });
      case 'clear-log': clearLog(); return Promise.resolve({ ok: true });
      case 'dom-dirty':
        invalidate('dom');
        return;
      case 'set-code': {
        // Set a code editor's text through its own API in the page's world (no clipboard, no prompts, one undo step).
        const tabId = sender.tab?.id;
        if (tabId === undefined) return Promise.resolve({ ok: false });
        return browser.scripting.executeScript({
          target: { tabId, frameIds: [sender.frameId ?? 0] }, world: 'MAIN' as any, func: setCodeInPage, args: [msg.text],
        }).then((r) => { const ok = !!r?.[0]?.result; log('type', ok ? 'code set via editor API' : 'no editor API found, falling back'); return { ok }; }, (e) => { log('type', 'set-code failed', (e as Error).message); return { ok: false }; });
      }
      case 'page-hotkey':
        if (msg.kind === 'listen') onListenHotkey('page'); else onTextHotkey('page');
        return;
      case 'text':
        if (sender.tab?.windowId === textWindowId || sender.url?.includes('/text.html')) { /* popup capsule */ }
        enqueue(msg.text, 'text');
        return;
      case 'utterance':
        log('mic', 'utterance', Math.round((msg.audio?.length ?? 0) * 0.75 / 1024) + 'KB', listening ? '' : '(ignored: not listening)');
        if (listening) handleUtterance(msg.audio);
        return;
      case 'mic-speech':
        onSpeech(!!msg.speaking);
        return;
      case 'set-listening':
        return setListening(!!msg.on).then(() => ({ ok: listening === !!msg.on }));
      case 'get-status':
        return Promise.resolve({ listening, busy });
      case 'open-text':
        openText();
        return;
    }
  });

  // ================= speech =================
  const JUNK = /^(you|uh+|um+|hmm+|mm+|ah+|oh+|okay|ok|bye|thank you\.?|thanks( for watching)?\.?|so|yeah|the|a|i|\W*)$/i;
  async function handleUtterance(audio: string) {
    try {
      if (!busy) setStage('transcribing');
      const t0 = performance.now();
      const text = (await transcribe(audio)).trim();
      log('stt', `${Math.round(performance.now() - t0)}ms`, JSON.stringify(text));
      if (!busy && stage === 'transcribing') setStage('idle');
      const plain = text.replace(/[^\p{L}\p{N}\s']/gu, '').trim();
      if (plain.length < 2 || JUNK.test(plain)) { log('stt', 'ignored as noise/filler'); setStage('idle'); return; }
      if (/^(stop|cancel|never ?mind|abort|halt)$/i.test(plain)) { halt(); return; }
      if (/^(stop listening|go to sleep|turn off)$/i.test(plain)) { setListening(false); return; }
      enqueue(text, 'voice');
    } catch (e) { flashError((e as Error).message); }
  }

  /** Hard stop: abort the running task (in-flight LLM stream, waits, next turns) and drop anything queued. */
  function halt() {
    log('halt', 'task stopped by user');
    queue.length = 0;
    ctrl?.abort();
    busy = false; stage = 'idle'; lastText = 'Stopped'; lastAnswer = '';
    pushUi();
  }

  function enqueue(text: string, src: 'voice' | 'text') {
    log('cmd', src, JSON.stringify(text));
    if (queue.length >= 3) queue.shift();
    queue.push(text);
    if (!busy) drain();
  }

  async function drain() {
    while (queue.length) {
      const text = queue.shift()!;
      busy = true; lastText = text; lastAnswer = ''; stage = 'planning'; pushUi();
      ctrl = new AbortController();
      try {
        const answer = await runCommand(text, ctrl.signal);
        if (ctrl.signal.aborted) continue;
        lastAnswer = answer ?? '';
        busy = false; stage = 'idle'; lastText = listening ? 'Listening…' : '';
        pushUi();
        if (!listening) setTimeout(() => { if (!busy && !listening) { lastAnswer = ''; pushUi(); } }, lastAnswer ? 12000 : 800);
      } catch (e) {
        busy = false; stage = 'idle';
        if (!ctrl.signal.aborted) flashError((e as Error).message);
      }
    }
  }

  // ================= perception: visible panes (split view aware) =================
  interface Pane { tab: Browser.tabs.Tab; x: number; w: number; focused: boolean }
  async function visiblePanes(focused: Browser.tabs.Tab): Promise<Pane[]> {
    const candidates = (await browser.tabs.query({ windowId: focused.windowId })).filter((t) => !(t as any).hidden && !t.discarded && t.url && !RESTRICTED.test(t.url));
    const infos = await Promise.all(candidates.map(async (t) => {
      try {
        const r = await Promise.race([
          browser.tabs.sendMessage(t.id!, { type: 'pane' }, { frameId: 0 }) as Promise<any>,
          new Promise((res) => setTimeout(() => res(null), 120)),
        ]) as any;
        return r?.ok && r.data.visible ? { tab: t, x: r.data.x, w: r.data.w, focused: t.id === focused.id } : null;
      } catch { return null; }
    }));
    const panes = infos.filter(Boolean) as Pane[];
    if (!panes.some((p) => p.focused) && focused.url && !RESTRICTED.test(focused.url)) panes.push({ tab: focused, x: 0, w: 0, focused: true });
    return panes.sort((a, b) => a.x - b.x);
  }

  async function tabSnapshot(tabId: number, prefix: string, maxChars: number): Promise<string> {
    await ensureContent(tabId);
    const frames = await frameIds(tabId);
    const parts = await Promise.all(frames.map(async (f) => {
      try {
        return await Promise.race([
          toFrame<string>(tabId, f, { type: 'snapshot', base: f * FRAME_STRIDE, prefix, maxChars: f === 0 ? maxChars : 4000 }),
          new Promise<string>((r) => setTimeout(() => r(''), 1500)),
        ]);
      } catch { return ''; }
    }));
    return parts.map((p, i) => (i === 0 || !p ? p : `--- embedded frame ---\n${p}`)).filter(Boolean).join('\n');
  }

  async function buildContext(focused: Browser.tabs.Tab | undefined): Promise<{ ctx: string; panes: Pane[] }> {
    const tabs = (await browser.tabs.query({})).filter((t) => !(t as any).hidden);
    const panes = focused ? await visiblePanes(focused) : [];
    const pos = (p: Pane, i: number) => panes.length === 1 ? 'FOCUSED' : panes.length === 2 ? (i === 0 ? 'LEFT' : 'RIGHT') : `PANE ${i + 1} of ${panes.length} (left→right)`;
    const paneOf = new Map(panes.map((p, i) => [p.tab.id, pos(p, i) + (p.focused ? ', focused' : '')]));
    // Most recently used first, so "the tab I was on / watching" = the top non-active rows. Flags tell what each tab is doing.
    const now = Date.now();
    const ago = (ms: number) => ms < 60e3 ? `${Math.round(ms / 1e3)}s` : ms < 3600e3 ? `${Math.round(ms / 60e3)}m` : `${Math.round(ms / 3600e3)}h`;
    const byRecent = [...tabs].sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || ((b as any).lastAccessed ?? 0) - ((a as any).lastAccessed ?? 0));
    let prevMarked = false;
    const list = byRecent.slice(0, 60).map((t) => {
      const flags = [
        t.id === focused?.id ? 'ACTIVE' : '',
        !prevMarked && t.id !== focused?.id && t.windowId === focused?.windowId ? (prevMarked = true, 'PREVIOUS (tab the user was on before)') : '',
        t.audible ? 'PLAYING AUDIO' : '', t.mutedInfo?.muted ? 'muted' : '', t.pinned ? 'pinned' : '',
        t.windowId !== focused?.windowId ? `window ${t.windowId}` : '',
        (t as any).lastAccessed && !t.active ? `used ${ago(now - (t as any).lastAccessed)} ago` : '',
        paneOf.get(t.id) ?? '',
      ].filter(Boolean).join(', ');
      return `${t.id} | ${(t.title ?? '').slice(0, 60)} | ${(t.url ?? '').slice(0, 90)}${flags ? `  <- ${flags}` : ''}`;
    });
    const budget = panes.length > 1 ? 14000 : 24000;
    const snaps = await Promise.all(panes.map(async (p, i) => {
      const prefix = p.focused ? '' : `t${p.tab.id}:`;
      const snap = await tabSnapshot(p.tab.id!, prefix, budget).catch(() => '(unreadable)');
      return `=== TAB ${p.tab.id} [${pos(p, i)}${p.focused ? ', focused' : ''}] ${p.tab.title ?? ''}\nURL: ${p.tab.url}\n${snap}`;
    }));
    const splitNote = panes.length > 1
      ? `\nSPLIT VIEW: ${panes.length} tabs are visible side by side (${panes.map((p, i) => `${pos(p, i)}=tab ${p.tab.id}`).join(', ')}). "left"/"right" refer to these panes. Elements of the focused pane are [n]; elements of other panes are [t<tabId>:n] - use them as-is.\n`
      : '';
    return { ctx: `OPEN TABS, most recently used first (id | title | url | state):\n${list.join('\n')}\n${splitNote}\n${snaps.join('\n\n') || '(active page is a browser page with no content access)'}`, panes };
  }

  async function screenshot(windowId: number): Promise<string | undefined> {
    try { return await browser.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 60 }); } catch { return undefined; }
  }

  // ================= live browser state =================
  // Telepath keeps an up-to-date picture of what you are looking at (focused tab, split panes, their
  // snapshots) while it is active. Tab/window events and page DOM changes mark it dirty and it is rebuilt
  // in the background, so a command normally starts with perception already done (0 ms).
  let live: { tabId?: number; at: number; p: Promise<{ ctx: string; panes: any[] }> } | undefined;
  let liveDirty = true;
  let warmTimer: ReturnType<typeof setTimeout> | undefined;
  const active = () => listening || busy;
  function invalidate(why: string) {
    liveDirty = true;
    if (!active()) return;
    clearTimeout(warmTimer);
    warmTimer = setTimeout(() => warm(why), 120);
  }
  async function warm(_why = '') {
    const t = await focusedTab();
    liveDirty = false;
    live = { tabId: t?.id, at: Date.now(), p: buildContext(t) };
    live.p.catch(() => { live = undefined; liveDirty = true; });
  }
  async function liveContext(t?: Browser.tabs.Tab) {
    if (live && !liveDirty && live.tabId === t?.id && Date.now() - live.at < 30000) {
      const c = await live.p.catch(() => undefined);
      // Only the focused pane streams change notifications; with a split view, trust the cache briefly.
      if (c && (c.panes.length <= 1 || Date.now() - live.at < 1500)) {
        log('ctx', `cached (${Date.now() - live.at}ms old, ${c.panes.length} pane${c.panes.length > 1 ? 's' : ''})`);
        return c;
      }
    }
    const t0 = performance.now();
    const r = await buildContext(t);
    log('ctx', `built in ${Math.round(performance.now() - t0)}ms`);
    return r;
  }
  for (const ev of [browser.tabs.onActivated, browser.tabs.onCreated, browser.tabs.onRemoved, browser.tabs.onMoved, browser.tabs.onAttached, browser.tabs.onDetached] as any[])
    ev.addListener(() => invalidate('tabs'));
  browser.tabs.onUpdated.addListener((_id, info) => { if (info.status || info.url || info.title) invalidate('tab update'); });
  browser.windows.onFocusChanged.addListener(() => invalidate('window'));

  // ================= speculation =================
  // While the user is still speaking, read the visible panes so planning can start the instant the transcript lands.
  let specCtx: { tabId?: number; at: number; p: Promise<{ ctx: string; panes: any[] }> } | undefined;
  async function speculate() {
    prewarm();
    if (liveDirty || !live) warm('speech');
  }
  function takeSpeculative(tabId?: number) {
    const s = specCtx; specCtx = undefined;
    return s && s.tabId === tabId && Date.now() - s.at < 15000 ? s.p : undefined;
  }

  // ================= time =================
  // Free "time tool": the clock is stated on every turn, so the model never spends a call asking for it.
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  function nowLine(taskStart: number, slept: number) {
    const d = new Date();
    const off = -d.getTimezoneOffset();
    const utc = `UTC${off >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`;
    const run = Math.round((Date.now() - taskStart) / 1000);
    return `NOW: ${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })} ${d.toLocaleTimeString('en-GB', { hour12: false })} (${tz}, ${utc}); task running ${run}s${slept ? ` (${Math.round(slept / 1000)}s of it asleep)` : ''}\n`;
  }
  let sleepTicker: ReturnType<typeof setInterval> | undefined;
  let sleepUntil: number | undefined;
  function onSleep(until: number | undefined, reason?: string) {
    clearInterval(sleepTicker);
    sleepUntil = until;
    if (until === undefined) { if (stage === 'sleeping') setStage('acting'); return; }
    const show = () => {
      const left = Math.max(0, Math.round((until - Date.now()) / 1000));
      lastText = `Sleeping ${left >= 60 ? `${Math.floor(left / 60)}m ${left % 60}s` : `${left}s`}${reason ? ` · ${reason}` : ''}`;
      pushUi();
    };
    stage = 'sleeping'; show();
    log('sleep', `up to ${Math.round((until - Date.now()) / 1000)}s`, reason ?? '');
    sleepTicker = setInterval(show, 15000);
  }

  // ================= the agent loop =================
  async function runCommand(text: string, signal: AbortSignal): Promise<string | undefined> {
    const tab = await focusedTab();
    const windowId = tab?.windowId ?? (await browser.windows.getLastFocused()).id!;

    // Layer 0: deterministic router (<1 ms, no network)
    const routed = route(text);
    if (routed) {
      // (fallback plans fall through to the agent below when nothing matched)
      log('router', JSON.stringify(routed.nodes));
      const out = await runDag(routed, { activeTabId: tab?.id ?? -1, windowId, signal });
      const failed = routed.nodes.filter((n) => !out.has(n.id));
      if (!failed.length) return undefined;
      // Never fail on the fast path: anything it couldn't do instantly goes to the agent, which sees every tab.
      log('router', 'no instant match, handing to the agent');
    }

    // Layer 1: observe → plan → act → re-observe until done.
    let history = '';
    let wantLook = false;
    let retriedEmpty = false;
    let lastSig = '', repeats = 0;
    let answer: string | undefined;
    let goal = '', expect = '';
    let actionTurns = 0, verifying = false, verified = 0;
    let lastCtx = '', stall = 0;
    const started = Date.now();
    let slept = 0; // sleeping is free: it never counts against the active-time budget
    for (let turn = 1; turn <= MAX_TURNS; turn++) {
      if (signal.aborted) throw new Error('aborted');
      if (Date.now() - started - slept > TASK_BUDGET_MS) break;
      const cur = (await focusedTab()) ?? tab;
      const { ctx, panes } = turn === 1 ? await liveContext(cur) : await buildContext(cur);
      const sparse = panes.length === 0 || /\(canvas:/.test(ctx) && ctx.length < 1500;
      const shot = wantLook || sparse ? await screenshot(cur?.windowId ?? windowId) : undefined;
      const results: string[] = [];
      setStage('planning');
      const runner = new DagRunner({
        activeTabId: cur?.id ?? -1, windowId: cur?.windowId ?? windowId, signal, onSleep,
        onNodeDone: (id, ok, info) => results.push(`${id}: ${ok ? 'ok' + (info ? ` (${String(info).slice(0, 120)})` : '') : 'FAILED - ' + info}`),
      });
      // Actions start executing while the model is still streaming the rest of the plan.
      // Unchanged page across several turns with nothing working = stalled; stop instead of burning steps.
      const pageSig = ctx.replace(/, used \d+[smh] ago/g, '');
      const pageChanged = turn === 1 || pageSig !== lastCtx;
      if (turn > 1) history += `→ after turn ${turn - 1}: the page ${pageChanged ? 'CHANGED' : 'did NOT change'}.\n`;
      stall = pageChanged ? 0 : stall + 1; lastCtx = pageSig;
      if (stall >= 4) throw new Error('stuck: the page stopped changing');
      const head = nowLine(started, slept) + (goal ? `GOAL: ${goal}\n` : '') + (expect ? `LAST EXPECTATION: ${expect}\n` : '')
        + (verifying ? `VERIFY NOW: you said the task is done. Check the page above against GOAL. If it is truly achieved return {"nodes":[],"done":true}. If not, continue with the next steps (done:false).\n` : '')
        + (turn > 3 ? `(turn ${turn})\n` : '');
      const dag: Dag = await planStep(text, ctx, head + history, shot, signal, (n) => { setStage('acting'); runner.add(n); });
      if (dag.goal && !goal) goal = String(dag.goal).slice(0, 300);
      expect = dag.expect ? String(dag.expect).slice(0, 200) : '';
      const wasVerifying = verifying; verifying = false;
      for (const n of dag.nodes) runner.add(n); // anything the stream parser missed
      const out = await runner.finish();
      if (signal.aborted) throw new Error('aborted');
      const sleptNow = [...out.values()].reduce((a, o: NodeOut) => a + (o.slept ?? 0), 0);
      slept += sleptNow;
      if (sleptNow) { stall = 0; lastCtx = ''; } // the world moved on while we slept
      log('plan', `turn ${turn}`, JSON.stringify({ nodes: dag.nodes, done: dag.done }).slice(0, 600), '→', results.join('; '));
      if (!dag.nodes.length) {
        if (dag.done === true || retriedEmpty) { if (wasVerifying) log('plan', 'goal verified'); return dag.say ?? answer; }
        // The model found nothing to do in the text snapshot: retry once with eyes (screenshot).
        retriedEmpty = true; wantLook = true;
        history += `turn ${turn}: you returned no actions. Use the screenshot to find the target, or scroll.\n`;
        continue;
      }
      wantLook = [...out.values()].some((o: NodeOut) => o.look);
      const answers = [...out.values()].map((o) => o.answer).filter(Boolean);
      if (answers.length) answer = answers.join('\n');
      const anyFailed = results.some((r) => r.includes('FAILED'));
      if (anyFailed) wantLook = true; // after a failure the next turn also gets a screenshot (tier-4 fallback)
      // Same failing plan again? Tell the model, and give up after the second repeat instead of looping.
      const sig = JSON.stringify(dag.nodes.map(({ id, ...rest }: any) => rest));
      // Same step again is fine while it keeps changing the page (scroll until found, "next" in a carousel).
      // Same step on an unchanged page, or the same failure, is a loop.
      if (sig === lastSig && !sleptNow && (anyFailed || !pageChanged)) {
        if (++repeats >= 2) throw new Error(`stuck: ${results.find((r) => r.includes('FAILED'))?.replace(/^.*FAILED - /, '') ?? 'repeating the same step'}`);
        history += `NOTE: you repeated the exact same action${anyFailed ? ' and it failed again' : ''}. If the goal is already met, return done:true. Otherwise do something DIFFERENT (another element, look, or answer).\n`;
      } else repeats = 0;
      lastSig = sig;

      if (dag.nodes.some((n) => PAGE_ACTIONS.has(n.action))) actionTurns++;
      if (answers.length && !anyFailed && dag.nodes.every((n) => n.action === 'answer')) return answer;
      history += `turn ${turn}: ${JSON.stringify({ nodes: dag.nodes, done: dag.done })}\nresults: ${results.join('; ')}\n`;
      // Stop only on an explicit done:true. One-shot commands finish instantly; multi-step tasks get one
      // self-check turn ("is the goal really achieved?") before we believe them. A real miss resumes the work.
      if (dag.done === true && !anyFailed && !wantLook) {
        // Check when the outcome was never observed: multi-turn work, or a turn whose later steps ran on UI that
        // changed mid-turn (depends_on a page action) or produced something visual (drag). Single clicks stay instant.
        const unseen = dag.nodes.some((n) => n.action === 'drag' || (PAGE_ACTIONS.has(n.action) && n.depends_on?.length));
        const needsCheck = (actionTurns >= 2 || unseen) && verified < 2;
        if (!needsCheck) return answer;
        verifying = true; verified++;
        log('plan', 'verifying goal before finishing');
      }
      // Keep the prompt bounded on long tasks: the oldest turns are summarized away.
      if (history.length > 6000) history = '…(earlier turns trimmed)\n' + history.slice(-5000).replace(/^[^\n]*\n/, '');

      // Let the page react (navigation, dialogs, SPA renders) before looking again.
      const touched = new Set<number>([cur?.id ?? -1, ...[...out.values()].map((o) => o.tabId ?? -1)].filter((x) => x >= 0));
      await Promise.all([...touched].map(async (id) => {
        await waitLoad(id, 8000);
        try { await ensureContent(id); await toFrame(id, 0, { type: 'settle', quiet: 220, max: 2000 }); } catch {}
      }));
    }
    if (answer) return answer;
    throw new Error(goal ? `ran out of steps before: ${goal}` : 'stopped after too many steps');
  }

  pushUi();
} });
