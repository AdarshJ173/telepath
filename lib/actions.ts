import { codeEditorOf, unfence, pasteInto, mdToHtml, mdToPlain } from './format';
// In-page actuation: framework-safe clicks, typing, keys, verification. Shared by the content script and tests.
import { elById } from './snapshot';

export function makeActions() {
  function reveal(el: Element) {
    const r = el.getBoundingClientRect();
    // Scroll the target into the user's view, so they see where the agent works. No highlight.
    if (r.top < 60 || r.bottom > innerHeight - 60 || r.left < 0 || r.right > innerWidth)
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

  function get(id: number): HTMLElement {
    // (may actually be an SVGElement; every caller handles both)
    const el = elById(id);
    if (!el) throw new Error(`element [${id}] is gone (page changed)`);
    return el as HTMLElement;
  }

  function pointerSeq(el: Element) {
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, view: window, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    el.dispatchEvent(new PointerEvent('pointerover', o)); el.dispatchEvent(new MouseEvent('mouseover', o));
    el.dispatchEvent(new PointerEvent('pointerdown', o)); el.dispatchEvent(new MouseEvent('mousedown', o));
    (el as HTMLElement).focus?.({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 })); el.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0 }));
  }

  /** Works for HTML and SVG elements (SVG has no .click()), overlays, and pointer-driven frameworks. */
  async function click(el: Element) {
    reveal(el);
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    // Prefer what is actually on top at the centre when it belongs to the target (icon inside a button, label, etc.).
    let hit = document.elementFromPoint(cx, cy);
    if (!(hit && (el.contains(hit) || hit.contains(el))) || el instanceof HTMLInputElement) hit = el;
    // Climb out of SVG internals (<path>, <use>) to the nearest HTML element that still belongs to the target.
    let target: Element = hit;
    while (!(target instanceof HTMLElement) && target.parentElement && target !== el) target = target.parentElement;
    if (!(target instanceof HTMLElement)) target = (el.closest('a,button,[role],[tabindex],[onclick]') ?? el);
    pointerSeq(target);
    if (typeof (target as HTMLElement).click === 'function') (target as HTMLElement).click();
    else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, view: window }));
  }

  function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, text);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const currentText = (el: HTMLElement) =>
    (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) ? el.value : el.innerText.trim();

  function key(el: Element, key: string) {
    const codes: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Backspace: 8, ' ': 32 };
    const k = { key, code: key === ' ' ? 'Space' : key, keyCode: codes[key] ?? 0, which: codes[key] ?? 0, bubbles: true, cancelable: true, composed: true };
    const ok = el.dispatchEvent(new KeyboardEvent('keydown', k));
    el.dispatchEvent(new KeyboardEvent('keypress', k));
    el.dispatchEvent(new KeyboardEvent('keyup', k));
    return ok;
  }

  /** Find a send/submit control near a field when Enter didn't submit. */
  function findSend(field: HTMLElement): HTMLElement | null {
    const re = /\b(send|submit|post|reply|search|go|save|done|ok|comment|tweet)\b/i;
    let scope: HTMLElement | null = field;
    for (let i = 0; i < 7 && scope; i++, scope = scope.parentElement) {
      const cands = scope.querySelectorAll<HTMLElement>('button, [role=button], input[type=submit], [aria-label], [data-icon], [data-testid]');
      for (const c of cands) {
        if (c === field || c.contains(field)) continue;
        const t = [c.getAttribute('aria-label'), c.getAttribute('data-icon'), c.getAttribute('data-testid'), c.getAttribute('title'), (c as HTMLInputElement).value, c.innerText].join(' ');
        if (re.test(t) && c.getBoundingClientRect().width > 0) return c;
      }
    }
    return null;
  }

  async function type(el: HTMLElement, text: string, submit: boolean) {
    reveal(el);
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) {
      // Model picked a wrapper: use the editable inside it.
      const inner = el.querySelector<HTMLElement>('input:not([type=hidden]),textarea,[contenteditable=""],[contenteditable=true]');
      if (inner) el = inner;
      else {
        // Editors that type into a hidden frame (Google Docs, some WYSIWYGs): follow focus into same-origin iframes.
        let a: Element | null = document.activeElement;
        try { while (a instanceof HTMLIFrameElement && a.contentDocument) a = a.contentDocument.activeElement; } catch {}
        if (a && a !== document.body && ((a as HTMLElement).isContentEditable || a instanceof HTMLTextAreaElement)) el = a as HTMLElement;
      }
    }
    const code = codeEditorOf(el);
    const sample = (t: string) => (t.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 24);
    const norm = (t: string) => t.replace(/\u00a0/g, ' ');
    if (code) {
      // Code editor: paste verbatim so auto-indent / auto-close can't mangle it. Replace existing content.
      text = unfence(text);
      const input = code.querySelector<HTMLElement>('textarea, .cm-content, [contenteditable="true"]') ?? el;
      input.focus();
      const mac = /Mac/.test(navigator.platform);
      // Select all first so we replace, not append. Editors read the legacy keyCode, which synthetic events lack.
      const selAll = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true, composed: true });
      Object.defineProperties(selAll, { keyCode: { value: 65 }, which: { value: 65 } });
      input.dispatchEvent(selAll);
      try { if (input.isContentEditable) document.execCommand('selectAll'); } catch {}
      // 1) The editor's own API, run in the page (exact, every browser, no clipboard prompt).
      code.setAttribute('data-telepath-code', '');
      let viaApi = false;
      try { viaApi = !!(await browser.runtime.sendMessage({ type: 'set-code', text }) as any)?.ok; } catch {}
      code.removeAttribute('data-telepath-code');
      if (viaApi) { /* done */ }
      // 2) Firefox drops synthetic clipboard data and the editor would ask the real clipboard ("Paste" prompt): type the block.
      else if (/Firefox/.test(navigator.userAgent)) { try { document.execCommand('insertText', false, text); } catch {} }
      // 3) Chromium: a synthetic paste is inserted verbatim. Handled (preventDefault) = success, never re-insert.
      else if (!pasteInto(input, text)) {
        await sleep(150);
        // Editor ignored the synthetic paste: insert as one block (one edit, far less auto-indent damage).
        if (!norm(code.textContent ?? '').includes(sample(text).slice(0, 12))) { try { document.execCommand('insertText', false, text); } catch {} }
      }
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      // Plain fields keep the exact text (Markdown stays Markdown: GitHub, Reddit... render it themselves).
      el.focus();
      setNativeValue(el, text);
    } else if (/\n|\*\*|^#{1,6}\s|```|^\s*([-*+]|\d+[.)])\s|\|.*\|/m.test(text)) {
      // Rich editor + structured text: paste as real formatting (headings, lists, bold, code, tables, links).
      el.focus();
      const sel = getSelection(); const range = document.createRange();
      range.selectNodeContents(el); sel?.removeAllRanges(); sel?.addRange(range);
      const plain = mdToPlain(text);
      pasteInto(el, plain, mdToHtml(text));
      await sleep(80);
      if (!norm(el.innerText).includes(sample(plain))) {
        try { document.execCommand('insertHTML', false, mdToHtml(text)); } catch {}
        if (!norm(el.innerText).includes(sample(plain))) { try { document.execCommand('insertText', false, plain); } catch {} }
      }
    } else {
      el.focus();
      // contenteditable (WhatsApp/Lexical, Slack/Quill, Gmail, ProseMirror): selection + insertText runs their beforeinput path.
      const sel = getSelection(); const range = document.createRange();
      range.selectNodeContents(el); sel?.removeAllRanges(); sel?.addRange(range);
      let ok = false;
      try { ok = document.execCommand('insertText', false, text); } catch {}
      if (!ok || !el.innerText.includes(text.slice(0, 20))) {
        el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, inputType: 'insertText', data: text }));
        if (!el.innerText.includes(text.slice(0, 20))) el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }));
      }
    }
    if (!submit) return;
    await nextFrame();
    const before = currentText(el);
    const notCancelled = key(el, 'Enter');
    const form = (el as HTMLInputElement).form ?? el.closest('form');
    if (notCancelled && form && el instanceof HTMLInputElement) { try { form.requestSubmit(); } catch { form.submit(); } return; }
    // Verify: if the text is still sitting in the field, Enter didn't send. Try the nearby send button.
    await sleep(180);
    if (el.isConnected && currentText(el) && currentText(el) === before) {
      const btn = findSend(el);
      if (btn) { await click(btn); await sleep(150); }
      else if (form) { try { form.requestSubmit(); } catch { form.submit(); } }
      // No form and no send button: a live-filter field (search-as-you-type). Typing itself was the action.
    }
  }

  function clickText(text: string): HTMLElement {
    const want = text.toLowerCase().trim();
    let best: HTMLElement | null = null, bestScore = 0;
    const all = document.querySelectorAll<HTMLElement>('a,button,input,select,textarea,summary,[role],[onclick],[tabindex],[contenteditable]');
    for (const el of all) {
      const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
      const t = (el.getAttribute('aria-label') || el.innerText || (el as HTMLInputElement).value || el.getAttribute('title') || '').toLowerCase().trim();
      if (!t) continue;
      const s = t === want ? 100 : t.startsWith(want) ? 60 : t.includes(want) ? 40 - Math.min(30, t.length / 10) : 0;
      if (s > bestScore) { bestScore = s; best = el; }
    }
    if (!best) throw new Error(`nothing labelled "${text}"`);
    return best;
  }

  /** Resolve once the DOM has been quiet for `quiet` ms (or `max` elapsed). */
  function settle(quiet = 250, max = 2500): Promise<void> {
    return new Promise((resolve) => {
      let t = setTimeout(done, quiet);
      const hard = setTimeout(done, max);
      const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, quiet); });
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      function done() { mo.disconnect(); clearTimeout(t); clearTimeout(hard); resolve(); }
    });
  }

  /** Page text including open shadow roots and same-origin iframes are handled per frame by the caller. */
  function pageText(): string {
    let t = document.body?.innerText ?? '';
    const walk = (root: Document | ShadowRoot) => root.querySelectorAll('*').forEach((e) => {
      const sr = (e as HTMLElement).shadowRoot; if (sr) { t += '\n' + (sr.textContent ?? ''); walk(sr); }
    });
    if (t.length < 200000) walk(document);
    const fields = [...document.querySelectorAll<HTMLInputElement>('input,textarea')].map((i) => i.value).join(' ')
      + ' ' + [...document.querySelectorAll('[aria-label],[title],[placeholder],img[alt]')].slice(0, 3000)
        .map((e) => e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('placeholder') || e.getAttribute('alt')).join(' ');
    return (t + ' ' + fields + ' ' + document.title).toLowerCase().replace(/\s+/g, ' ');
  }

  /** Wait for text to appear (`want`) or disappear (`gone`); with neither, wait for the page to go quiet.
   * Event-driven (MutationObserver), so it returns the instant the condition holds. */
  function waitFor(want: string | undefined, gone: string | undefined, ms: number): Promise<string> {
    const w = want?.toLowerCase().trim(), g = gone?.toLowerCase().trim();
    if (!w && !g) return settle(500, ms).then(() => 'quiet');
    const ok = () => { const t = pageText(); return (!w || t.includes(w)) && (!g || !t.includes(g)); };
    if (ok()) return Promise.resolve('met');
    return new Promise((resolve, reject) => {
      let pending = false;
      const check = () => { pending = false; if (ok()) finish(true); };
      const mo = new MutationObserver(() => { if (!pending) { pending = true; setTimeout(check, 120); } });
      mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
      const poll = setInterval(check, 700); // catches canvas/shadow changes the observer can't see
      const hard = setTimeout(() => finish(false), ms);
      function finish(met: boolean) {
        mo.disconnect(); clearInterval(poll); clearTimeout(hard);
        met ? resolve('met') : reject(new Error(`timed out after ${ms}ms waiting for ${w ? `"${want}"` : ''}${g ? ` "${gone}" to disappear` : ''}`));
      }
    });
  }

  /** Press-move-release through points given as fractions (0..1) of the element's box: drawing, sliders, drag&drop. */
  async function drag(el: Element, points: [number, number][]) {
    if (!Array.isArray(points) || points.length < 2) throw new Error('drag needs at least 2 points');
    reveal(el);
    await nextFrame();
    const r = el.getBoundingClientRect();
    const at = ([fx, fy]: [number, number]) => {
      const x = r.left + Math.min(Math.max(+fx, 0), 1) * r.width, y = r.top + Math.min(Math.max(+fy, 0), 1) * r.height;
      return { x, y, target: (document.elementFromPoint(x, y) ?? el) as Element };
    };
    const fire = (t: Element, type: string, x: number, y: number, buttons: number) => {
      const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y, button: 0, buttons, view: window };
      if (type.startsWith('pointer')) t.dispatchEvent(new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true, pressure: buttons ? 0.5 : 0 }));
      else t.dispatchEvent(new MouseEvent(type, init));
    };
    // Interpolate so apps that sample moves (canvas brushes) get a smooth stroke.
    const path: { x: number; y: number; target: Element }[] = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = at(points[i]!), b = at(points[i + 1]!);
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 6));
      for (let k = 0; k < steps; k++) {
        const x = a.x + (b.x - a.x) * k / steps, y = a.y + (b.y - a.y) * k / steps;
        path.push({ x, y, target: k === 0 ? a.target : (document.elementFromPoint(x, y) ?? el) });
      }
    }
    path.push(at(points[points.length - 1]!));
    const s = path[0]!;
    fire(s.target, 'pointerover', s.x, s.y, 0); fire(s.target, 'pointerdown', s.x, s.y, 1); fire(s.target, 'mousedown', s.x, s.y, 1);
    for (let i = 1; i < path.length; i++) {
      const p = path[i]!;
      fire(p.target, 'pointermove', p.x, p.y, 1); fire(p.target, 'mousemove', p.x, p.y, 1);
      if (i % 4 === 0) await nextFrame();
    }
    const e = path[path.length - 1]!;
    fire(e.target, 'pointerup', e.x, e.y, 0); fire(e.target, 'mouseup', e.x, e.y, 0);
  }

  return { reveal, get, click, type, key, clickText, settle, waitFor, drag };
}
