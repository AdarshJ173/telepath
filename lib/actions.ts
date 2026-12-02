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
    }
    el.focus();
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      setNativeValue(el, text);
    } else {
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
      if (el.isConnected && currentText(el) === before && !btn && !form) throw new Error('typed, but could not find how to send/submit');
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


  return { reveal, get, click, type, key, clickText, settle };
}
