import { snapshot, idOf, isInteractive } from '../lib/snapshot';
import { makeActions } from '../lib/actions';
import { Ui } from '../lib/ui';
import type { UiState } from '../lib/types';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  // document_start: our key listener must be registered before the page's own scripts so that
  // Telepath's shortcuts win over site shortcuts (Instagram, YouTube, Docs...).
  runAt: 'document_start',
  main() {
    const w = window as any;
    if (w.__tenfingers) return; // guard against double injection
    w.__tenfingers = true;
    const isTop = window === window.top;
    let ui: Ui | undefined;
    const getUi = () => (ui ??= new Ui());

    const act = makeActions((el) => (isTop ? getUi().flash(el) : flashInFrame(el)));
    const { click, type, key, clickText, settle, get, reveal } = act;
    const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
    function flashInFrame(el: Element) {
      const r = el.getBoundingClientRect();
      const f = document.createElement('div');
      Object.assign(f.style, { position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', border: '2px solid #facc15', borderRadius: '6px',
        left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
      document.documentElement.appendChild(f); setTimeout(() => f.remove(), 700);
    }

    // ---------- Vimium-style hints ----------
    let hintHost: HTMLElement | undefined;
    function hints() {
      hintHost?.remove();
      const els: HTMLElement[] = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      for (let n = walker.nextNode() as HTMLElement | null; n; n = walker.nextNode() as HTMLElement | null) {
        const r = n.getBoundingClientRect();
        if (r.bottom < 0 || r.top > innerHeight || r.width < 4 || r.height < 4) continue;
        const st = getComputedStyle(n);
        if (st.visibility === 'hidden') continue;
        if (isInteractive(n, st, getComputedStyle(n.parentElement ?? n).cursor === 'pointer' && n.parentElement !== document.body)) els.push(n);
      }
      hintHost = document.createElement('tenfingers-ui');
      const sr = hintHost.attachShadow({ mode: 'closed' });
      sr.innerHTML = '<style>b{position:fixed;z-index:2147483647;font:bold 11px/1 ui-monospace,monospace;padding:2px 4px;background:#facc15;color:#111;border-radius:3px;box-shadow:0 1px 3px #0006;pointer-events:none}</style>'
        + els.map((e, i) => { const r = e.getBoundingClientRect(); return `<b style="left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top)}px">${i}</b>`; }).join('');
      document.documentElement.appendChild(hintHost);
      let buf = '';
      const finish = () => { hintHost?.remove(); hintHost = undefined; removeEventListener('keydown', onKey, true); clearTimeout(timer); };
      const onKey = (ev: KeyboardEvent) => {
        if (/^\d$/.test(ev.key)) {
          ev.preventDefault(); ev.stopImmediatePropagation(); buf += ev.key;
          if (!els.some((_, i) => String(i) !== buf && String(i).startsWith(buf))) { finish(); const e = els[Number(buf)]; if (e) click(e); }
        } else if (ev.key === 'Enter' && buf) { ev.preventDefault(); finish(); const e = els[Number(buf)]; if (e) click(e); }
        else finish();
      };
      const timer = setTimeout(finish, 10000);
      setTimeout(() => addEventListener('keydown', onKey, true), 50);
    }

    // ---------- shortcuts: Telepath wins over the page ----------
    // Ctrl+Shift+Space        toggle listening
    // Ctrl+Shift+Space then T  (T within 1.6 s, with or without Ctrl+Shift still held) → text capsule
    // Alt+Shift+T             text capsule
    // We stop the page from ever seeing these keys. We do NOT preventDefault the Space press, so the
    // browser's own extension command still fires; the background de-duplicates the two signals.
    let chordUntil = 0;
    const isSpaceCombo = (e: KeyboardEvent) => e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.code === 'Space' || e.key === ' ');
    const isT = (e: KeyboardEvent) => e.code === 'KeyT' || e.key.toLowerCase() === 't';
    const onKey = (e: KeyboardEvent) => {
      if (!isTop && e.type === 'keydown' && isSpaceCombo(e)) { e.stopImmediatePropagation(); browser.runtime.sendMessage({ type: 'page-hotkey', kind: 'listen' }); return; }
      if (isSpaceCombo(e)) {
        e.stopImmediatePropagation();
        if (e.type === 'keydown' && !e.repeat) { chordUntil = Date.now() + 1600; browser.runtime.sendMessage({ type: 'page-hotkey', kind: 'listen' }); }
        return;
      }
      if (Date.now() < chordUntil && isT(e)) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (e.type === 'keydown') { chordUntil = 0; browser.runtime.sendMessage({ type: 'text-chord' }); }
        return;
      }
      if (e.altKey && e.shiftKey && !e.ctrlKey && isT(e)) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (e.type === 'keydown' && !e.repeat) browser.runtime.sendMessage({ type: 'page-hotkey', kind: 'text' });
      }
    };
    for (const t of ['keydown', 'keypress', 'keyup'] as const) window.addEventListener(t, onKey, true);

    function openText() {
      getUi().openText((text) => browser.runtime.sendMessage({ type: 'text', text }));
    }

    // ---------- message bus ----------
    browser.runtime.onMessage.addListener((msg: any, _s, sendResponse) => {
      const reply = (fn: () => unknown) => {
        Promise.resolve().then(fn).then((data) => sendResponse({ ok: true, data }), (e) => sendResponse({ ok: false, error: (e as Error).message }));
        return true;
      };
      switch (msg.type) {
        case 'ping': sendResponse('pong'); return;
        case 'pane': // where is this tab on screen? (split view / side-by-side windows)
          if (!isTop) return;
          sendResponse({ ok: true, data: {
            visible: document.visibilityState === 'visible',
            x: w.mozInnerScreenX ?? window.screenX, y: w.mozInnerScreenY ?? window.screenY,
            w: innerWidth, h: innerHeight, focused: document.hasFocus(),
          } });
          return;
        case 'snapshot':
          if (!isTop && (innerWidth < 60 || innerHeight < 40)) { sendResponse({ ok: true, data: '' }); return; }
          return reply(() => snapshot({ base: msg.base ?? 0, prefix: msg.prefix ?? '', maxChars: msg.maxChars ?? 24000 }));
        case 'settle': return reply(() => settle(msg.quiet, msg.max));
        case 'click': return reply(async () => {
          for (const id of msg.ids as number[]) { await click(get(id)); await nextFrame(); }
        });
        case 'click-text': return reply(() => click(clickText(msg.text)));
        case 'type': return reply(() => type(get(msg.id), msg.text, msg.submit));
        case 'select': return reply(() => {
          const el = get(msg.id) as HTMLSelectElement;
          reveal(el);
          const want = String(msg.option).toLowerCase();
          if (el instanceof HTMLSelectElement) {
            const opt = [...el.options].find((o) => o.text.toLowerCase().trim() === want) ?? [...el.options].find((o) => o.text.toLowerCase().includes(want) || o.value === msg.option);
            if (!opt) throw new Error(`no option "${msg.option}"`);
            Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, opt.value);
            el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
          } else return click(el); // custom dropdown: open it; next turn picks the option
        });
        case 'key': return reply(() => { key(document.activeElement ?? document.body, msg.key); });
        case 'scroll': return reply(() => {
          const d = msg.direction;
          // Scroll the biggest scrollable area under the viewport centre (SPAs rarely scroll the window).
          let s: Element | null = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
          while (s && !(s.scrollHeight > s.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(s).overflowY))) s = s.parentElement;
          const t: any = s ?? window;
          const h = (s?.clientHeight ?? innerHeight) * 0.8;
          if (d === 'top') t.scrollTo({ top: 0, behavior: 'smooth' });
          else if (d === 'bottom') t.scrollTo({ top: s ? s.scrollHeight : document.documentElement.scrollHeight, behavior: 'smooth' });
          else t.scrollBy({ top: d === 'up' ? -h : h, behavior: 'smooth' });
        });
        case 'hints': return reply(() => hints());
        // ---- UI (top frame only) ----
        case 'ui': if (isTop) getUi().render(msg.state as UiState); sendResponse({ ok: true }); return;
        case 'hotkey': if (isTop) chordUntil = Math.max(chordUntil, Date.now() + 1600); sendResponse({ ok: true }); return;
        case 'open-text': if (isTop) openText(); sendResponse({ ok: true }); return;
      }
    });

    idOf(document.documentElement); // warm the id map
  },
});
