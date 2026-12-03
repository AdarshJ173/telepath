// Formatting-preserving text insertion for every kind of editor.
// Typing character by character lets editors "help" (auto-indent, auto-close brackets, autolists), which wrecks
// code and structure. A paste is inserted verbatim by every editor, and carries rich formatting as HTML.

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Small, dependency-free Markdown → HTML for pasting into rich editors (Docs, Gmail, Notion, Slack...). */
export function mdToHtml(md: string): string {
  const inline = (s: string) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<b>${a ?? b}</b>`)
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  const lists: { tag: string; indent: number }[] = [];
  const closeLists = (to = -1) => { while (lists.length && lists[lists.length - 1]!.indent > to) out.push(`</${lists.pop()!.tag}>`); };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const fence = l.match(/^\s*```(\w*)/);
    if (fence) {
      closeLists();
      const code: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i]!);
      out.push(`<pre style="font-family:monospace"><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?[\s:-]+\|/.test(lines[i + 1] ?? '')) {
      closeLists();
      const row = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = row(l); i++;
      const body: string[][] = [];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1]!)) body.push(row(lines[++i]!));
      out.push(`<table border="1" style="border-collapse:collapse"><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table>`);
      continue;
    }
    const li = l.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      const indent = li[1]!.replace(/\t/g, '  ').length, tag = /\d/.test(li[2]!) ? 'ol' : 'ul';
      closeLists(indent);
      if (lists.length && lists[lists.length - 1]!.indent === indent && lists[lists.length - 1]!.tag !== tag) out.push(`</${lists.pop()!.tag}>`);
      if (!lists.length || lists[lists.length - 1]!.indent < indent) { lists.push({ tag, indent }); out.push(`<${tag}>`); }
      out.push(`<li>${inline(li[3]!.replace(/^\[( |x)\]\s*/i, (m) => (/x/i.test(m) ? '☑ ' : '☐ ')))}</li>`);
      continue;
    }
    closeLists();
    const h = l.match(/^(#{1,6})\s+(.*)$/);
    if (h) out.push(`<h${h[1]!.length}>${inline(h[2]!)}</h${h[1]!.length}>`);
    else if (/^\s*>\s?/.test(l)) out.push(`<blockquote>${inline(l.replace(/^\s*>\s?/, ''))}</blockquote>`);
    else if (/^\s*(---|\*\*\*)\s*$/.test(l)) out.push('<hr>');
    else if (!l.trim()) out.push('<br>');
    else out.push(`<p>${inline(l)}</p>`);
  }
  closeLists();
  return out.join('');
}

/** Markdown → readable plain text (for plain fields and the text/plain flavour). */
export function mdToPlain(md: string): string {
  return md.replace(/^\s*```\w*\s*$/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '').replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)');
}

/** Code editors: Monaco (Colab, VS Code web), CodeMirror 5/6 (Jupyter, Replit), Ace, CodeMirror-like data hints. */
export function codeEditorOf(el: Element | null): HTMLElement | null {
  return el?.closest<HTMLElement>('.monaco-editor,.cm-editor,.CodeMirror,.ace_editor,.jp-CodeMirrorEditor,.codecell,[data-mode-id],[data-language]') ?? null;
}

/** Strip a wrapping ``` fence the model may add around code. */
export function unfence(t: string): string {
  const m = t.match(/^\s*```[\w+-]*\n([\s\S]*?)\n?```\s*$/);
  return m ? m[1]! : t;
}

/** Dispatch a paste carrying text (and HTML). Returns false if the page did not take it. */
export function pasteInto(target: HTMLElement, text: string, html?: string): boolean {
  try {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    if (html) dt.setData('text/html', html);
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
    // Firefox ignores clipboardData in the constructor: attach it.
    if (!ev.clipboardData) Object.defineProperty(ev, 'clipboardData', { value: dt });
    target.dispatchEvent(ev);
    return ev.defaultPrevented; // editors that handle paste themselves call preventDefault
  } catch { return false; }
}
