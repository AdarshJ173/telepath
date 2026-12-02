import { snapshot, idOf, isInteractive } from '../lib/snapshot';
import { makeActions } from '../lib/actions';
import { Ui } from '../lib/ui';
import type { UiState } from '../lib/types';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  runAt: 'document_idle',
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

    // ---------- hotkey chord: Ctrl+Shift+Space, then T → text capsule ----------
    let chordUntil = 0;
    addEventListener('keydown', (e) => {
      if (Date.now() < chordUntil && (e.code === 'KeyT' || e.key.toLowerCase() === 't')) {
        e.preventDefault(); e.stopImmediatePropagation();
        chordUntil = 0;
        browser.runtime.sendMessage({ type: 'text-chord' });
      }
    }, true);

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
        case 'hotkey': if (isTop) chordUntil = Date.now() + 1600; sendResponse({ ok: true }); return;
        case 'open-text': if (isTop) openText(); sendResponse({ ok: true }); return;
      }
    });

    idOf(document.documentElement); // warm the id map
  },
});
