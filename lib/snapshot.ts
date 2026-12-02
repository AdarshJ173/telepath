import { mediaLines } from './media';
// Serializes the live page into compact, model-readable text: headings, readable text and
// every interactive element as `[id] role "label" {state}`, in document order.
// IDs are stable per element for the life of the page (WeakMap), so they survive re-renders.

const ids = new WeakMap<Element, number>();
const byId = new Map<number, WeakRef<Element>>();
let nextId = 1;

export function idOf(el: Element): number {
  let id = ids.get(el);
  if (!id) { id = nextId++; ids.set(el, id); byId.set(id, new WeakRef(el)); }
  return id;
}
export function elById(id: number): Element | undefined {
  const el = byId.get(id)?.deref();
  return el && el.isConnected ? el : undefined;
}

/** Open shadow roots directly; closed ones through the extension-only DOM API (Firefox and Chromium). */
function shadowOf(el: Element): ShadowRoot | null {
  if ((el as HTMLElement).shadowRoot) return (el as HTMLElement).shadowRoot;
  if (!el.tagName.includes('-')) return null; // only custom elements can host closed roots
  const g = globalThis as any;
  try { return g.browser?.dom?.openOrClosedShadowRoot?.(el) ?? g.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? null; } catch { return null; }
}

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'PATH', 'DEFS', 'TENFINGERS-UI']);
const ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox', 'radio', 'option',
  'switch', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem', 'row', 'gridcell', 'listitem']);
const BLOCK = /^(block|flex|grid|list-item|table|table-row|table-cell|flow-root)$/;

export function isInteractive(el: Element, style: CSSStyleDeclaration, parentPointer: boolean): boolean {
  const tag = el.tagName;
  if (tag === 'A') return (el as HTMLAnchorElement).hasAttribute('href') || el.hasAttribute('onclick') || style.cursor === 'pointer';
  if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
  if (tag === 'INPUT') return (el as HTMLInputElement).type !== 'hidden';
  if ((el as HTMLElement).isContentEditable && !(el.parentElement as HTMLElement | null)?.isContentEditable) return true;
  const role = el.getAttribute('role');
  if (role && ROLES.has(role)) {
    // list items/rows only count when they're actually clickable
    if (role === 'listitem' || role === 'row' || role === 'gridcell') return style.cursor === 'pointer' || el.hasAttribute('tabindex');
    return true;
  }
  if (el.hasAttribute('onclick') || el.hasAttribute('jsaction')) return true;
  const ti = el.getAttribute('tabindex');
  if (ti !== null && ti !== '-1') return true;
  // Framework click handlers leave no attribute; cursor:pointer at the top of a pointer region is the tell.
  return style.cursor === 'pointer' && !parentPointer;
}

function clean(s: string | null | undefined, max = 120): string {
  return (s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function labelOf(el: Element): string {
  const h = el as HTMLInputElement;
  const aria = el.getAttribute('aria-label');
  if (aria) return clean(aria);
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const t = by.split(/\s+/).map((i) => el.ownerDocument.getElementById(i)?.textContent ?? '').join(' ');
    if (t.trim()) return clean(t);
  }
  if ((h.labels?.length ?? 0) > 0) return clean([...h.labels!].map((l) => l.innerText).join(' '));
  const inner = clean(textOf(el), 160);
  if (inner) return inner;
  // Icon-only controls: the meaning lives on a descendant (svg aria-label, <title>, img alt) or a tooltip attr.
  const d = el.querySelector('[aria-label]')?.getAttribute('aria-label')
    || el.querySelector('svg title, title')?.textContent
    || el.getAttribute('data-tooltip') || el.getAttribute('data-tooltip-content') || el.getAttribute('data-tip')
    || el.getAttribute('aria-description') || el.querySelector('[title]')?.getAttribute('title');
  if (d && d.trim()) return clean(d);
  return clean(h.placeholder || el.getAttribute('title') || el.querySelector('img[alt]')?.getAttribute('alt')
    || (h.type === 'submit' || h.type === 'button' ? h.value : '') || el.getAttribute('data-icon') || h.name || '');
}

/** Visible text with a space between every text node (innerText glues adjacent inline spans together). */
function textOf(el: Element): string {
  let out = '';
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n && out.length < 400; n = w.nextNode()) {
    const p = n.parentElement;
    if (p && (p.tagName === 'SCRIPT' || p.tagName === 'STYLE')) continue;
    out += ' ' + n.nodeValue;
  }
  return out;
}

function roleOf(el: Element): string {
  const r = el.getAttribute('role');
  if (r) return r;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    const t = (el as HTMLInputElement).type;
    return t === 'checkbox' || t === 'radio' ? t : t === 'submit' || t === 'button' ? 'button' : `input:${t}`;
  }
  if ((el as HTMLElement).isContentEditable) return 'textbox(editable)';
  if (tag === 'a') return 'link';
  if (tag === 'textarea') return 'textarea';
  if (tag === 'select') return 'select';
  if (tag === 'button' || tag === 'summary') return 'button';
  return 'clickable';
}

function stateOf(el: Element): string {
  const s: string[] = [];
  const h = el as HTMLInputElement;
  if (h.type === 'checkbox' || h.type === 'radio') s.push(h.checked ? 'checked' : 'unchecked');
  const ac = el.getAttribute('aria-checked'); if (ac) s.push(ac === 'true' ? 'checked' : 'unchecked');
  if (el.getAttribute('aria-selected') === 'true') s.push('selected');
  const ex = el.getAttribute('aria-expanded'); if (ex) s.push(ex === 'true' ? 'expanded' : 'collapsed');
  if (h.disabled || el.getAttribute('aria-disabled') === 'true') s.push('disabled');
  if (el === document.activeElement) s.push('focused');
  let v = '';
  if (el.tagName === 'SELECT') {
    const sel = el as HTMLSelectElement;
    v = ` value="${clean(sel.selectedOptions[0]?.text, 60)}" options=[${[...sel.options].slice(0, 15).map((o) => clean(o.text, 40)).join(' | ')}]`;
  } else if ((el.tagName === 'INPUT' && !/checkbox|radio|submit|button/.test(h.type)) || el.tagName === 'TEXTAREA') {
    v = ` value="${clean(h.value, 80)}"`;
  } else if ((el as HTMLElement).isContentEditable) {
    v = ` value="${clean((el as HTMLElement).innerText, 80)}"`;
  }
  return (s.length ? ` {${s.join(',')}}` : '') + v;
}

export interface SnapOpts { base: number; prefix: string; maxChars: number }

export function snapshot(opts: SnapOpts): string {
  const lines: string[] = [];
  let buf = '';
  let size = 0;
  let truncated = false;
  const vh = innerHeight;
  const flush = () => {
    const t = buf.replace(/\s+/g, ' ').trim();
    if (t) push(t.length > 300 ? t.slice(0, 300) + '…' : t);
    buf = '';
  };
  const push = (l: string) => {
    if (size + l.length > opts.maxChars) { truncated = true; return; }
    lines.push(l); size += l.length + 1;
  };
  const consumedLabels = new Set<Element>();
  let foldMarked = false;

  const walk = (node: Node, parentPointer: boolean, suppressText: boolean) => {
    if (truncated) return;
    if (node.nodeType === Node.TEXT_NODE) {
      if (!suppressText) buf += ' ' + node.nodeValue;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    const el = node as Element;
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (SKIP.has(el.tagName)) return;
      if (el.tagName === 'SVG' || el.tagName === 'svg') {
        // Icons inside buttons are named via the button's label. A bare <svg> can itself be the control.
        const st = getComputedStyle(el);
        const ownClick = el.hasAttribute('onclick') || el.getAttribute('role') === 'button' || (st.cursor === 'pointer' && !parentPointer);
        if (ownClick && st.display !== 'none' && st.visibility !== 'hidden') {
          flush();
          const lbl = clean(el.getAttribute('aria-label') || el.querySelector('title')?.textContent || el.getAttribute('data-testid') || 'icon');
          push(`[${opts.prefix}${opts.base + idOf(el)}] clickable "${lbl.replace(/"/g, "'")}" (icon)`);
        }
        return;
      }
      if (el.getAttribute('aria-hidden') === 'true' && !el.querySelector('input,button,a,[role]')) return;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' && el.children.length === 0) return;
      if (style.display === 'contents') { for (const c of el.childNodes) walk(c, parentPointer, suppressText); return; }
      const r = (el as HTMLElement).getBoundingClientRect?.();
      const zero = r && r.width === 0 && r.height === 0 && style.overflow !== 'visible';
      if (zero && !el.children.length) return;
      const block = BLOCK.test(style.display) || /^H[1-6]$/.test(el.tagName);
      if (block) flush();
      if (!foldMarked && r && r.top > vh && size > 0) { flush(); push('--- below the visible area ---'); foldMarked = true; }

      // A label's text is printed on its control's line; don't print it twice.
      if (el.tagName === 'LABEL' && (consumedLabels.has(el) || (el as HTMLLabelElement).control)) suppressText = true;
      const pointer = style.cursor === 'pointer';
      let childSuppress = suppressText;
      if (style.visibility !== 'hidden' && !(r && r.width < 1 && r.height < 1 && el.tagName !== 'INPUT') && isInteractive(el, style, parentPointer)) {
        flush();
        const h = el as HTMLInputElement;
        h.labels?.forEach((l) => consumedLabels.add(l));
        const label = labelOf(el);
        const id = opts.base + idOf(el);
        push(`[${opts.prefix}${id}] ${roleOf(el)} "${label.replace(/"/g, "'")}"${stateOf(el)}`);
        // Text inside a labeled control is already in its label; nested controls still get their own line.
        childSuppress = true;
      }
      if (/^H[1-6]$/.test(el.tagName) && !suppressText) { buf += '#'.repeat(Number(el.tagName[1])) + ' '; }
      if (el.tagName === 'IFRAME') { flush(); push(`(iframe: ${clean((el as HTMLIFrameElement).title || (el as HTMLIFrameElement).src, 80)})`); return; }
      if (el.tagName === 'IMG' && !childSuppress) { const alt = clean(el.getAttribute('alt'), 80); if (alt) buf += ` [img: ${alt}]`; }
      if (el.tagName === 'CANVAS') { flush(); push('(canvas: visual content, use look to see it)'); }
      if (el.tagName === 'SLOT') { for (const c of (el as HTMLSlotElement).assignedNodes({ flatten: true })) walk(c, pointer, childSuppress); }
      const root = shadowOf(el);
      if (root) { for (const c of root.childNodes) walk(c, pointer, childSuppress); }
      else for (const c of el.childNodes) walk(c, pointer, childSuppress);
      if (block) flush();
      return;
    }
    for (const c of node.childNodes) walk(c, parentPointer, suppressText);
  };
  walk(document.body ?? document.documentElement, false, false);
  flush();
  if (truncated) lines.push('… (page truncated; scroll or ask to look further)');
  const media = mediaLines();
  return (media.length ? media.join('\n') + '\n' : '') + lines.join('\n');
}
