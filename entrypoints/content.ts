import { mountCapsule, type Capsule } from '../lib/capsule';
import type { IndexedEl } from '../lib/types';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  runAt: 'document_idle',
  main() {
    const w = window as any;
    if (w.__tenfingers) return; // guard against double injection
    w.__tenfingers = true;

    // ---------- Tier 1: live interactive-element map, kept hot by MutationObserver ----------
    const SEL = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
    let els: Element[] = [];
    let map: IndexedEl[] = [];
    let dirty = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function collect(root: Document | ShadowRoot, out: Element[]) {
      root.querySelectorAll(SEL).forEach((e) => out.push(e));
      // pierce open shadow roots
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let n = walker.nextNode() as Element | null; n; n = walker.nextNode() as Element | null)
        if (n.shadowRoot) collect(n.shadowRoot, out);
    }

    function visible(e: Element): boolean {
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const s = getComputedStyle(e);
      return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
    }

    function label(e: Element): string {
      const h = e as HTMLInputElement;
      const t = e.getAttribute('aria-label') || (e as HTMLElement).innerText || h.placeholder || e.getAttribute('title')
        || (h.type === 'submit' || h.type === 'button' ? h.value : '') || e.querySelector('img[alt]')?.getAttribute('alt') || h.name || '';
      return t.replace(/\s+/g, ' ').trim().slice(0, 80);
    }

    function rebuild() {
      const all: Element[] = []; collect(document, all);
      const seen = new Set<Element>();
      const vis = all.filter((e) => !seen.has(e) && seen.add(e) && visible(e));
      const vh = innerHeight;
      // viewport elements first
      vis.sort((a, b) => {
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        const ia = ra.bottom > 0 && ra.top < vh ? 0 : 1, ib = rb.bottom > 0 && rb.top < vh ? 0 : 1;
        return ia - ib || ra.top - rb.top || ra.left - rb.left;
      });
      els = vis;
      map = vis.map((e, i) => {
        const x: IndexedEl = { i, tag: e.tagName.toLowerCase(), text: label(e) };
        const role = e.getAttribute('role'); if (role) x.role = role;
        const type = e.getAttribute('type'); if (type) x.type = type;
        if (e instanceof HTMLAnchorElement && e.href && !e.href.startsWith('javascript:')) x.href = e.href;
        if ((e as HTMLElement).isContentEditable) x.type = 'editable';
        return x;
      });
      dirty = false;
    }

    const schedule = () => {
      dirty = true; clearTimeout(timer);
      timer = setTimeout(() => (w.requestIdleCallback ?? setTimeout)(() => dirty && rebuild()), 250);
    };
    new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'disabled'] });
    addEventListener('scroll', schedule, { passive: true });
    schedule();
    const index = () => { if (dirty) rebuild(); return map; };

    // ---------- element resolution ----------
    function find(t: { index?: number; text?: string }): HTMLElement {
      rebuild();
      if (t.index !== undefined && els[t.index]) {
        const e = els[t.index];
        if (!t.text || score(map[t.index].text, t.text) > 0) return e as HTMLElement;
      }
      if (t.text) {
        let best = -1, bi = -1;
        map.forEach((m, i) => { const s = score(m.text, t.text!); if (s > best) { best = s; bi = i; } });
        if (best > 0) return els[bi] as HTMLElement;
      }
      throw new Error(`No element "${t.text ?? t.index}"`);
    }
    function score(have: string, want: string): number {
      const a = have.toLowerCase(), b = want.toLowerCase().trim();
      if (!a) return 0;
      if (a === b) return 100;
      if (a.startsWith(b)) return 60;
      if (a.includes(b)) return 40;
      const words = b.split(/\s+/).filter((x) => x.length > 1);
      const hit = words.filter((x) => a.includes(x)).length;
      return hit && hit >= Math.ceil(words.length * 0.6) ? 10 + hit : 0;
    }

    // ---------- Tier 2: framework-safe actuation ----------
    function click(e: HTMLElement) {
      e.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = e.getBoundingClientRect();
      const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window };
      e.dispatchEvent(new PointerEvent('pointerdown', o)); e.dispatchEvent(new MouseEvent('mousedown', o));
      e.focus?.();
      e.dispatchEvent(new PointerEvent('pointerup', o)); e.dispatchEvent(new MouseEvent('mouseup', o));
      e.click();
    }

    function type(e: HTMLElement, text: string, submit: boolean) {
      e.scrollIntoView({ block: 'center' }); e.focus();
      if (e instanceof HTMLInputElement || e instanceof HTMLTextAreaElement) {
        // Native prototype setter bypasses React/Vue value tracking.
        const proto = e instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(e, text);
        e.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
        e.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (e instanceof HTMLSelectElement) {
        const opt = [...e.options].find((o) => o.text.toLowerCase().includes(text.toLowerCase()) || o.value === text);
        if (opt) e.value = opt.value;
        e.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        // contenteditable (Gmail, Slate, ProseMirror, Lexical): execCommand goes through their beforeinput handlers.
        const sel = getSelection(); const range = document.createRange();
        range.selectNodeContents(e); sel?.removeAllRanges(); sel?.addRange(range);
        if (!document.execCommand('insertText', false, text)) e.textContent = text;
      }
      if (submit) {
        const form = (e as HTMLInputElement).form ?? e.closest('form');
        const k = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
        const notCancelled = e.dispatchEvent(new KeyboardEvent('keydown', k));
        e.dispatchEvent(new KeyboardEvent('keypress', k)); e.dispatchEvent(new KeyboardEvent('keyup', k));
        if (notCancelled && form) { try { form.requestSubmit(); } catch { form.submit(); } }
      }
    }

    // ---------- Vimium-style hints ----------
    let hintHost: HTMLElement | undefined;
    function hints() {
      hintHost?.remove();
      index();
      hintHost = document.createElement('tenfingers-hints');
      const sr = hintHost.attachShadow({ mode: 'closed' });
      const vh = innerHeight;
      let html = '<style>b{position:fixed;z-index:2147483647;font:bold 11px/1 monospace;padding:2px 4px;background:#facc15;color:#111;border-radius:3px;box-shadow:0 1px 3px #0006;pointer-events:none}</style>';
      els.forEach((e, i) => {
        const r = e.getBoundingClientRect();
        if (r.bottom < 0 || r.top > vh) return;
        html += `<b style="left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top)}px">${i}</b>`;
      });
      sr.innerHTML = html;
      document.documentElement.appendChild(hintHost);
      let buf = '';
      const onKey = (ev: KeyboardEvent) => {
        if (/^\d$/.test(ev.key)) {
          ev.preventDefault(); ev.stopPropagation(); buf += ev.key;
          const n = Number(buf);
          // fire when no longer index starts with buf
          if (!els.some((_, i) => i !== n && String(i).startsWith(buf))) { done(); if (els[n]) click(els[n] as HTMLElement); }
        } else if (ev.key === 'Enter' && buf) { ev.preventDefault(); done(); const e = els[Number(buf)]; if (e) click(e as HTMLElement); }
        else { done(); }
      };
      const done = () => { hintHost?.remove(); hintHost = undefined; removeEventListener('keydown', onKey, true); clearTimeout(t); };
      const t = setTimeout(done, 10000);
      setTimeout(() => addEventListener('keydown', onKey, true), 50);
    }

    // ---------- capsule (top frame only) ----------
    let capsule: Capsule | undefined, capsuleHost: HTMLElement | undefined;
    function toggleCapsule(t0?: number) {
      if (capsule) { capsule.close(); return; }
      capsuleHost = document.createElement('tenfingers-capsule');
      document.documentElement.appendChild(capsuleHost);
      capsule = mountCapsule({
        host: capsuleHost, t0,
        onClose: () => { capsuleHost?.remove(); capsule = undefined; capsuleHost = undefined; },
      });
    }

    // ---------- message bus ----------
    browser.runtime.onMessage.addListener((msg: any, _s, sendResponse) => {
      const reply = (p: Promise<unknown> | unknown) =>
        Promise.resolve(p).then((data) => sendResponse({ ok: true, data }), (e) => sendResponse({ ok: false, error: (e as Error).message }));
      switch (msg.type) {
        case 'ping': sendResponse('pong'); return;
        case 'toggle-capsule': if (window === top) toggleCapsule(msg.t0); sendResponse({ ok: true }); return;
        case 'index': reply(index()); return true;
        case 'click': reply((() => { click(find(msg.target)); })()); return true;
        case 'type': reply((() => { type(find(msg.target), msg.text, msg.submit); })()); return true;
        case 'hints': reply(hints()); return true;
        case 'scroll': {
          const h = innerHeight * 0.8;
          const d = msg.direction;
          if (d === 'top') scrollTo({ top: 0, behavior: 'smooth' });
          else if (d === 'bottom') scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
          else scrollBy({ top: d === 'up' ? -h : h, behavior: 'smooth' });
          sendResponse({ ok: true }); return;
        }
      }
    });
  },
});
