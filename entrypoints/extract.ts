// Tier 3 extractor, injected on demand only (keeps the always-on content script tiny).
import Defuddle from 'defuddle';
export default defineUnlistedScript(() => {
  let body = '';
  try {
    const r = new Defuddle(document.cloneNode(true) as Document, { markdown: true } as any).parse();
    body = (r.content || '').replace(/<[^>]+>/g, '');
  } catch {}
  if (body.length < 200) {
    const root = (document.querySelector('article, main, [role=main]') ?? document.body).cloneNode(true) as HTMLElement;
    root.querySelectorAll('script,style,noscript,svg,nav,footer,aside,iframe').forEach((n) => n.remove());
    body = root.textContent || '';
  }
  body = body.replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  (window as any).__tenfingersExtract = `# ${document.title}\n${location.href}\n\n${body.slice(0, 14000)}`;
});
