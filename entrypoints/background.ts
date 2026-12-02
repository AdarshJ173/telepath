import { route } from '../lib/router';
import { planStep, transcribe, prewarm } from '../lib/llm';
import { runDag, DagRunner, ensureContent, toFrame, frameIds, waitLoad, FRAME_STRIDE, type NodeOut } from '../lib/executor';
import { getSettings } from '../lib/settings';
import type { Dag, UiState } from '../lib/types';
import { Vad } from '../lib/vad';

const RESTRICTED = /^(about:|chrome:|edge:|brave:|opera:|vivaldi:|moz-extension:|chrome-extension:|view-source:|file:|data:|https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|addons\.mozilla\.org|microsoftedge\.microsoft\.com))/;
const isFirefox = import.meta.env.BROWSER === 'firefox';
const MAX_TURNS = 8;

export default defineBackground({ persistent: true, main() {
  // ================= state =================
  let listening = false;
  let busy = false;
  let errorUntil = 0;
  let lastText = '';           // transcript / status for the full UI
  let lastAnswer = '';
  let stage: 'idle' | 'hearing' | 'transcribing' | 'planning' | 'acting' = 'idle';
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
      : busy ? 'searching' : 'breathing';
    return { level: uiLevel, phase, orb, text: lastText || undefined, answer: lastAnswer || undefined };
  }
  async function pushUi() {
    const s = await uiState();
    setBadge(s.phase);
    const t = await focusedTab();
    if (uiTab !== undefined && uiTab !== t?.id) browser.tabs.sendMessage(uiTab, { type: 'ui', state: { ...s, phase: 'off' } }, { frameId: 0 }).catch(() => {});
    if (t?.id !== undefined && t.url && !RESTRICTED.test(t.url)) {
      uiTab = t.id;
      browser.tabs.sendMessage(t.id, { type: 'ui', state: s }, { frameId: 0 }).catch(() => {});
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
  browser.storage.onChanged.addListener(() => pushUi());
  function flashError(msg: string) {
    errorUntil = Date.now() + 2500; lastText = msg; pushUi();
    setTimeout(pushUi, 2600);
  }

  // ================= microphone host =================
  // Zen/Firefox: the mic runs inside this (persistent) background page, so no tab is ever involved after a
  //   one-time grant. If Gecko refuses background capture, a single hidden extension tab is used instead
  //   (found again on later toggles, never duplicated).
  // Chromium: an offscreen document (a visible page is needed once to grant permission).
  let micTabId: number | undefined;
  let micReady: Promise<void> | undefined;
  let bgVad: Vad | undefined;
  let bgMicBroken = false;
  const MIC_URL = browser.runtime.getURL('/mic.html');

  function waitMsg(type: string, ms: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const l = (m: any) => { if (m?.type === type) { browser.runtime.onMessage.removeListener(l); clearTimeout(t); resolve(m); } };
      const t = setTimeout(() => { browser.runtime.onMessage.removeListener(l); reject(new Error('timeout ' + type)); }, ms);
      browser.runtime.onMessage.addListener(l);
    });
  }

  const vadCallbacks = {
    onUtterance: (audio: string) => { if (listening) handleUtterance(audio); },
    onSpeech: (speaking: boolean) => onSpeech(speaking),
  };
  function onSpeech(speaking: boolean) {
    if (!listening) return;
    if (speaking) { if (!busy) speculate(); setStage('hearing'); }
    else if (stage === 'hearing') setStage('transcribing');
  }

  /** Try to capture in the background page; resolves false quickly if Gecko won't allow it here. */
  async function bgMicStart(): Promise<boolean> {
    if (bgVad) { bgVad.resume(); return true; }
    if (bgMicBroken) return false;
    let late = false;
    const attempt = Vad.start(vadCallbacks).then((v) => { if (late) { v.stop(); throw new Error('late'); } return v; });
    const timeout = new Promise<never>((_, rej) => setTimeout(() => { late = true; rej(new Error('timeout')); }, 2500));
    try { bgVad = await Promise.race([attempt, timeout]); return true; }
    catch { return false; }
  }

  /** One-time visible grant page. It closes itself; we return the user to their tab. */
  async function grantOnce(): Promise<boolean> {
    const { micGranted } = await browser.storage.local.get('micGranted');
    const prev = await focusedTab();
    const granted = waitMsg('mic-granted', 60000).then(() => true, () => false);
    await browser.tabs.create({ url: MIC_URL + '?grant=1', active: true });
    const ok = await granted;
    if (prev?.id !== undefined) browser.tabs.update(prev.id, { active: true }).catch(() => {});
    if (ok && !micGranted) await browser.storage.local.set({ micGranted: true });
    return ok;
  }

  async function findMicTab(): Promise<number | undefined> {
    if (micTabId !== undefined) { try { await browser.tabs.get(micTabId); return micTabId; } catch { micTabId = undefined; } }
    const t = (await browser.tabs.query({})).find((x) => x.url?.startsWith(MIC_URL) && !x.url.includes('grant'));
    return (micTabId = t?.id);
  }

  async function ensureMicHost() {
    if (!isFirefox) {
      const off = (globalThis as any).chrome.offscreen;
      if (!(await off.hasDocument?.())) {
        const ready = waitMsg('mic-ready', 5000);
        await off.createDocument({ url: 'mic.html', reasons: ['USER_MEDIA'], justification: 'Voice commands' });
        await ready;
      }
      return;
    }
    if (await findMicTab()) return;
    const ready = waitMsg('mic-ready', 5000);
    const t = await browser.tabs.create({ url: MIC_URL, active: false });
    micTabId = t.id;
    try { await (browser.tabs as any).hide?.(t.id); } catch {}
    await ready.catch(() => {});
  }

  async function hostMicStart(): Promise<boolean> {
    micReady ??= ensureMicHost().finally(() => { micReady = undefined; });
    await micReady;
    const st = waitMsg('mic-state', 4000).catch(() => ({ state: 'timeout' }));
    browser.runtime.sendMessage({ type: 'mic-start', target: 'mic' }).catch(() => {});
    return (await st as any).state === 'on';
  }

  async function micOn(): Promise<boolean> {
    if (isFirefox) {
      if (await bgMicStart()) return true;
      if (await grantOnce() && await bgMicStart()) return true;
      bgMicBroken = true;                 // Gecko refused background capture: use the hidden host tab
      if (await hostMicStart()) return true;
    } else {
      if (await hostMicStart()) return true;
      if (await grantOnce() && await hostMicStart()) return true;
    }
    flashError('Microphone blocked: allow it for Telepath');
    return false;
  }
  function micOff() {
    bgVad?.pause();
    browser.runtime.sendMessage({ type: 'mic-stop', target: 'mic' }).catch(() => {});
    stage = 'idle';
  }

  async function setListening(on: boolean) {
    if (on === listening) return;
    listening = on; lastAnswer = ''; lastText = on ? 'Listening…' : '';
    pushUi();
    if (on) { if (!(await micOn())) { listening = false; pushUi(); } }
    else micOff();
  }

  // ================= hotkeys =================
  browser.commands.onCommand.addListener(async (cmd) => {
    if (cmd === 'toggle-listening') {
      hotkeyAt = Date.now();
      prewarm();
      listeningToggledByHotkey = !listening;
      const t = await focusedTab();
      if (t?.id !== undefined && t.url && !RESTRICTED.test(t.url)) {
        ensureContent(t.id).then(() => browser.tabs.sendMessage(t.id!, { type: 'hotkey' }, { frameId: 0 })).catch(() => {});
      }
      await setListening(!listening);
    } else if (cmd === 'text-input') {
      prewarm();
      openText();
    }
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
      case 'text-chord':
        prewarm();
        // Ctrl+Shift+Space then T: that hotkey press meant "type", so undo the listening toggle it caused.
        if (Date.now() - hotkeyAt < 1500 && listeningToggledByHotkey) setListening(false);
        openText();
        return;
      case 'text':
        if (sender.tab?.windowId === textWindowId || sender.url?.includes('/text.html')) { /* popup capsule */ }
        enqueue(msg.text, 'text');
        return;
      case 'utterance':
        if (listening) handleUtterance(msg.audio);
        return;
      case 'mic-speech':
        onSpeech(!!msg.speaking);
        return;
      case 'set-listening':
        setListening(!!msg.on);
        return Promise.resolve({ ok: true });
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
      const text = (await transcribe(audio)).trim();
      if (!busy && stage === 'transcribing') setStage('idle');
      const plain = text.replace(/[^\p{L}\p{N}\s']/gu, '').trim();
      if (plain.length < 2 || JUNK.test(plain)) return; // noise / hallucinated filler: ignore silently
      if (/^(stop|cancel|never ?mind|abort)$/i.test(plain)) { ctrl?.abort(); queue.length = 0; lastText = 'Cancelled'; pushUi(); return; }
      if (/^(stop listening|go to sleep|turn off)$/i.test(plain)) { setListening(false); return; }
      enqueue(text, 'voice');
    } catch (e) { flashError((e as Error).message); }
  }

  function enqueue(text: string, _src: 'voice' | 'text') {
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
    const list = tabs.slice(0, 60).map((t) => `${t.id} | ${(t.title ?? '').slice(0, 60)} | ${(t.url ?? '').slice(0, 90)}${paneOf.has(t.id) ? `  <- ${paneOf.get(t.id)}` : ''}`);
    const budget = panes.length > 1 ? 14000 : 24000;
    const snaps = await Promise.all(panes.map(async (p, i) => {
      const prefix = p.focused ? '' : `t${p.tab.id}:`;
      const snap = await tabSnapshot(p.tab.id!, prefix, budget).catch(() => '(unreadable)');
      return `=== TAB ${p.tab.id} [${pos(p, i)}${p.focused ? ', focused' : ''}] ${p.tab.title ?? ''}\nURL: ${p.tab.url}\n${snap}`;
    }));
    const splitNote = panes.length > 1
      ? `\nSPLIT VIEW: ${panes.length} tabs are visible side by side (${panes.map((p, i) => `${pos(p, i)}=tab ${p.tab.id}`).join(', ')}). "left"/"right" refer to these panes. Elements of the focused pane are [n]; elements of other panes are [t<tabId>:n] - use them as-is.\n`
      : '';
    return { ctx: `OPEN TABS (id | title | url):\n${list.join('\n')}\n${splitNote}\n${snaps.join('\n\n') || '(active page is a browser page with no content access)'}`, panes };
  }

  async function screenshot(windowId: number): Promise<string | undefined> {
    try { return await browser.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 60 }); } catch { return undefined; }
  }

  // ================= speculation =================
  // While the user is still speaking, read the visible panes so planning can start the instant the transcript lands.
  let specCtx: { tabId?: number; at: number; p: Promise<{ ctx: string; panes: any[] }> } | undefined;
  async function speculate() {
    prewarm();
    const t = await focusedTab();
    specCtx = { tabId: t?.id, at: Date.now(), p: buildContext(t) };
    specCtx.p.catch(() => { specCtx = undefined; });
  }
  function takeSpeculative(tabId?: number) {
    const s = specCtx; specCtx = undefined;
    return s && s.tabId === tabId && Date.now() - s.at < 15000 ? s.p : undefined;
  }

  // ================= the agent loop =================
  async function runCommand(text: string, signal: AbortSignal): Promise<string | undefined> {
    const tab = await focusedTab();
    const windowId = tab?.windowId ?? (await browser.windows.getLastFocused()).id!;

    // Layer 0: deterministic router (<1 ms, no network)
    const routed = route(text);
    if (routed) {
      const out = await runDag(routed, { activeTabId: tab?.id ?? -1, windowId, signal });
      const failed = routed.nodes.filter((n) => !out.has(n.id));
      if (failed.length === routed.nodes.length) throw new Error('could not do that');
      return undefined;
    }

    // Layer 1: observe → plan → act → re-observe until done.
    let history = '';
    let wantLook = false;
    let answer: string | undefined;
    for (let turn = 1; turn <= MAX_TURNS; turn++) {
      if (signal.aborted) throw new Error('aborted');
      const cur = (await focusedTab()) ?? tab;
      const spec = turn === 1 ? takeSpeculative(cur?.id) : undefined;
      const { ctx, panes } = spec ? await spec : await buildContext(cur);
      const sparse = panes.length === 0 || /\(canvas:/.test(ctx) && ctx.length < 1500;
      const shot = wantLook || sparse ? await screenshot(cur?.windowId ?? windowId) : undefined;
      const results: string[] = [];
      setStage('planning');
      const runner = new DagRunner({
        activeTabId: cur?.id ?? -1, windowId: cur?.windowId ?? windowId, signal,
        onNodeDone: (id, ok, info) => results.push(`${id}: ${ok ? 'ok' : 'FAILED - ' + info}`),
      });
      // Actions start executing while the model is still streaming the rest of the plan.
      const dag: Dag = await planStep(text, ctx, history, shot, signal, (n) => { setStage('acting'); runner.add(n); });
      for (const n of dag.nodes) runner.add(n); // anything the stream parser missed
      const out = await runner.finish();
      if (!dag.nodes.length) return dag.say ?? answer;
      wantLook = [...out.values()].some((o: NodeOut) => o.look);
      const answers = [...out.values()].map((o) => o.answer).filter(Boolean);
      if (answers.length) answer = answers.join('\n');
      const anyFailed = results.some((r) => r.includes('FAILED'));

      // Stop only on an explicit done:true. If the model didn't say, take one more (cheap) look to verify.
      if (dag.done === true && !anyFailed && !wantLook) return answer;
      if (answers.length && !anyFailed && dag.nodes.every((n) => n.action === 'answer')) return answer;
      history += `turn ${turn}: ${JSON.stringify({ nodes: dag.nodes, done: dag.done })}\nresults: ${results.join('; ')}\n`;

      // Let the page react (navigation, dialogs, SPA renders) before looking again.
      const touched = new Set<number>([cur?.id ?? -1, ...[...out.values()].map((o) => o.tabId ?? -1)].filter((x) => x >= 0));
      await Promise.all([...touched].map(async (id) => {
        await waitLoad(id, 8000);
        try { await ensureContent(id); await toFrame(id, 0, { type: 'settle', quiet: 220, max: 2000 }); } catch {}
      }));
    }
    if (answer) return answer;
    throw new Error('stopped after too many steps');
  }

  pushUi();
} });
