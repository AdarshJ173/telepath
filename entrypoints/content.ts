import { snapshot, idOf, isInteractive } from '../lib/snapshot';
import { makeActions } from '../lib/actions';
import { Ui } from '../lib/ui';
import { mainMedia, mediaState, controlMedia } from '../lib/media';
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

    const act = makeActions();
    const { click, type, key, clickText, settle, get, reveal, waitFor, drag } = act;
    const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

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
    // Ctrl+Shift+Space  toggle continuous listening
    // Ctrl+Shift+/      one-shot text capsule (the "/" key by Right Shift; numpad "/" works too)
    // Alt+Shift+T       text capsule (also a browser command, so it works on pages we can't script)
    // The page never sees these keys. The Space press is not preventDefault'ed so the browser's own
    // command still fires; the background de-duplicates the two signals.
    const isSpaceCombo = (e: KeyboardEvent) => e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.code === 'Space' || e.key === ' ');
    const isSlashCombo = (e: KeyboardEvent) => e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey
      && (e.code === 'Slash' || e.code === 'NumpadDivide' || e.key === '/' || e.key === '?');
    const isT = (e: KeyboardEvent) => e.code === 'KeyT' || e.key.toLowerCase() === 't';
    const onKey = (e: KeyboardEvent) => {
      if (isSpaceCombo(e)) {
        e.stopImmediatePropagation();
        if (e.type === 'keydown' && !e.repeat) browser.runtime.sendMessage({ type: 'page-hotkey', kind: 'listen' });
        return;
      }
      if (isSlashCombo(e) || (e.altKey && e.shiftKey && !e.ctrlKey && isT(e))) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (e.type === 'keydown' && !e.repeat) browser.runtime.sendMessage({ type: 'page-hotkey', kind: 'text' });
      }
    };
    for (const t of ['keydown', 'keypress', 'keyup'] as const) window.addEventListener(t, onKey, true);

    function openText() {
      getUi().openText((text) => browser.runtime.sendMessage({ type: 'text', text }));
    }

    // ---------- live perception: tell the background when the visible page changed ----------
    let telepathActive = false;
    let dirtyTimer: ReturnType<typeof setTimeout> | undefined;
    const markDirty = () => {
      if (!telepathActive || document.visibilityState !== 'visible' || dirtyTimer) return;
      dirtyTimer = setTimeout(() => { dirtyTimer = undefined; browser.runtime.sendMessage({ type: 'dom-dirty' }).catch(() => {}); }, 350);
    };
    new MutationObserver(markDirty).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-checked', 'aria-selected', 'aria-expanded', 'aria-label', 'value', 'checked', 'disabled', 'hidden'] });
    addEventListener('scroll', markDirty, { passive: true, capture: true });
    document.addEventListener('visibilitychange', markDirty);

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
        case 'wait': return reply(() => waitFor(msg.for, msg.gone, msg.ms ?? 8000));
        case 'drag': return reply(() => drag(get(msg.id), msg.points));
        case 'media': return reply(() => controlMedia(msg));
        // Cheap state probe used while sleeping: no snapshot, no LLM.
        case 'probe': return reply(() => {
          const m = mainMedia();
          const text = msg.for || msg.gone ? (document.body?.innerText ?? '').toLowerCase() : '';
          return {
            url: location.href,
            media: m ? mediaState(m) : null,
            found: msg.for ? text.includes(String(msg.for).toLowerCase()) : undefined,
            gone: msg.gone ? !text.includes(String(msg.gone).toLowerCase()) : undefined,
          };
        });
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
        case 'ui':
          telepathActive = (msg.state as UiState).phase !== 'off';
          if (isTop) getUi().render(msg.state as UiState);
          sendResponse({ ok: true }); return;
        case 'open-text': if (isTop) openText(); sendResponse({ ok: true }); return;
      }
    });

    idOf(document.documentElement); // warm the id map
  },
});
