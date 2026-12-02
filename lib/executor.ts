// Parallel DAG executor ("ten fingers"). Every node starts the instant its deps resolve.
import type { Action, Dag, DagNode, Target, IndexedEl } from './types';
import { searchUrl, toUrl } from './router';
import { synthesize } from './llm';

type Tab = Browser.tabs.Tab;
const isFirefox = import.meta.env.BROWSER === 'firefox';

export interface RunCtx {
  activeTabId: number;
  windowId: number;
  signal?: AbortSignal;
  onNodeDone?: (id: string, ok: boolean, info?: string) => void;
}

interface NodeOut { tabId?: number; text?: string }

// ---------- tab matching ----------
function hostOf(u?: string) { try { return new URL(u!).hostname.replace(/^www\./, ''); } catch { return ''; } }

export function scoreTab(t: Tab, q: string): number {
  const query = q.toLowerCase().replace(/\b(tab|tabs|the|my|all|window)\b/g, '').trim();
  if (!query) return 0;
  const title = (t.title ?? '').toLowerCase();
  const url = (t.url ?? '').toLowerCase();
  const host = hostOf(t.url);
  let s = 0;
  if (host === query || host.startsWith(query + '.') || host.split('.').includes(query)) s += 10;
  if (host.includes(query.replace(/\s+/g, ''))) s += 6;
  if (title.includes(query)) s += 5;
  if (url.includes(query.replace(/\s+/g, ''))) s += 3;
  for (const w of query.split(/\s+/)) if (w.length > 1 && (title.includes(w) || url.includes(w))) s += 1;
  return s;
}

async function allTabs(): Promise<Tab[]> { return browser.tabs.query({}); }

export async function matchTabs(q: string): Promise<Tab[]> {
  const tabs = await allTabs();
  const scored = tabs.map((t) => [scoreTab(t, q), t] as const).filter(([s]) => s >= 3);
  return scored.sort((a, b) => b[0] - a[0]).map(([, t]) => t);
}

// ---------- content messaging ----------
const CONTENT_FILE = '/content-scripts/content.js';

async function ensureContent(tabId: number): Promise<void> {
  try {
    const r = await browser.tabs.sendMessage(tabId, { type: 'ping' }, { frameId: 0 });
    if (r === 'pong') return;
  } catch { /* not injected */ }
  await browser.scripting.executeScript({ target: { tabId, allFrames: true }, files: [CONTENT_FILE] });
}

async function frames(tabId: number): Promise<number[]> {
  try {
    const f = await browser.webNavigation.getAllFrames({ tabId });
    return f?.map((x) => x.frameId) ?? [0];
  } catch { return [0]; }
}

/** Send to the top frame first; for element ops fall back to every frame in parallel (first success wins). */
export async function toContent<T = unknown>(tabId: number, msg: Record<string, unknown>, allFrames = false): Promise<T> {
  await ensureContent(tabId);
  const top = await browser.tabs.sendMessage(tabId, msg, { frameId: 0 }) as { ok: boolean; error?: string; data?: T };
  if (top?.ok || !allFrames) {
    if (!top?.ok) throw new Error(top?.error ?? 'content script failed');
    return top.data as T;
  }
  const ids = (await frames(tabId)).filter((f) => f !== 0);
  if (!ids.length) throw new Error(top?.error ?? 'not found');
  return Promise.any(ids.map(async (frameId) => {
    const r = await browser.tabs.sendMessage(tabId, msg, { frameId }) as { ok: boolean; error?: string; data?: T };
    if (!r?.ok) throw new Error(r?.error);
    return r.data as T;
  })).catch(() => { throw new Error(top?.error ?? 'element not found in any frame'); });
}

function waitLoad(tabId: number, timeout = 15000): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; browser.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); } };
    const l = (id: number, info: Browser.tabs.OnUpdatedInfo) => { if (id === tabId && info.status === 'complete') finish(); };
    const t = setTimeout(finish, timeout);
    browser.tabs.onUpdated.addListener(l);
    browser.tabs.get(tabId).then((t) => { if (t.status === 'complete' && t.url !== 'about:blank') finish(); }).catch(finish);
  });
}

// ---------- executor ----------
export async function runDag(dag: Dag, ctx: RunCtx): Promise<Map<string, NodeOut>> {
  const out = new Map<string, NodeOut>();
  const started = new Map<string, Promise<NodeOut>>();
  const byId = new Map(dag.nodes.map((n) => [n.id, n]));

  const subst = (s: string) => s.replace(/\$([\w-]+)/g, (m, k) => out.get(k)?.text ?? m);

  const resolveTab = async (ref: unknown, fallbackActive = true): Promise<number | undefined> => {
    if (typeof ref === 'number') return ref;
    if (ref === undefined || ref === null || ref === 'active') return fallbackActive ? ctx.activeTabId : undefined;
    if (typeof ref === 'string') {
      if (/^\d+$/.test(ref)) return Number(ref);
      if (ref.startsWith('$')) return out.get(ref.slice(1))?.tabId;
      if (ref.startsWith('~open:')) {
        const url = ref.slice(6); const h = hostOf(url);
        const hit = (await allTabs()).find((t) => hostOf(t.url) === h && (new URL(url).pathname === '/' || t.url?.startsWith(url)));
        return hit?.id;
      }
      if (ref.startsWith('~')) return (await matchTabs(ref.slice(1)))[0]?.id;
      if (ref === 'new') return undefined;
    }
    return ctx.activeTabId;
  };

  const exec = async (n: DagNode): Promise<NodeOut> => {
    const a = n as Action & { tab?: unknown; match?: string };
    switch (a.action) {
      case 'navigate':
      case 'search': {
        const url = a.action === 'search' ? searchUrl(a.query, a.engine) : a.url;
        const tabRef = a.tab ?? 'new';
        if (tabRef === 'new') {
          const isNewtab = url === 'about:newtab';
          const t = await browser.tabs.create({ url: isNewtab ? undefined : url, active: !a.background, windowId: ctx.windowId });
          return { tabId: t.id };
        }
        const id = await resolveTab(tabRef);
        await browser.tabs.update(id!, { url });
        return { tabId: id };
      }
      case 'activate': {
        let id = await resolveTab(a.tab, false);
        if (id === undefined && typeof a.tab === 'string' && a.tab.startsWith('~open:')) {
          const t = await browser.tabs.create({ url: a.tab.slice(6), windowId: ctx.windowId });
          return { tabId: t.id };
        }
        const site = typeof a.tab === 'string' && a.tab.startsWith('~') ? toUrl(a.tab.slice(1)) : null;
        if (id === undefined && site) return { tabId: (await browser.tabs.create({ url: site, windowId: ctx.windowId })).id };
        if (id === undefined) throw new Error(`No tab matches "${String(a.tab).replace(/^~/, '')}"`);
        const t = await browser.tabs.update(id, { active: true });
        if (t?.windowId !== undefined) await browser.windows.update(t.windowId, { focused: true });
        return { tabId: id };
      }
      case 'close': {
        if (a.others) {
          const tabs = await browser.tabs.query({ windowId: ctx.windowId, pinned: false });
          await browser.tabs.remove(tabs.filter((t) => t.id !== ctx.activeTabId).map((t) => t.id!));
          return {};
        }
        const ids = a.match ? (await matchTabs(a.match)).map((t) => t.id!) : [(await resolveTab(a.tab))!];
        if (!ids.length) throw new Error(`No tabs match "${a.match}"`);
        await browser.tabs.remove(ids);
        return { text: `closed ${ids.length}` };
      }
      case 'reopen': {
        const s = await browser.sessions.getRecentlyClosed({ maxResults: 1 });
        const sid = s[0]?.tab?.sessionId ?? s[0]?.window?.sessionId;
        if (sid) await browser.sessions.restore(sid);
        return {};
      }
      case 'reload': case 'back': case 'forward': case 'duplicate':
      case 'pin': case 'unpin': case 'mute': case 'unmute': {
        const ids = a.match ? (await matchTabs(a.match)).map((t) => t.id!) : [(await resolveTab(a.tab))!];
        await Promise.all(ids.map((id) => {
          switch (a.action) {
            case 'reload': return browser.tabs.reload(id);
            case 'back': return browser.tabs.goBack(id);
            case 'forward': return browser.tabs.goForward(id);
            case 'duplicate': return browser.tabs.duplicate(id);
            case 'pin': return browser.tabs.update(id, { pinned: true });
            case 'unpin': return browser.tabs.update(id, { pinned: false });
            case 'mute': return browser.tabs.update(id, { muted: true });
            case 'unmute': return browser.tabs.update(id, { muted: false });
          }
        }));
        return { tabId: ids[0] };
      }
      case 'group': {
        const tabs = await matchTabs(a.match);
        if (!tabs.length) throw new Error(`No tabs match "${a.match}"`);
        if (isFirefox || !(browser.tabs as any).group) {
          // Gecko/Zen: no tabGroups API for extensions; move matches together instead.
          await browser.tabs.move(tabs.map((t) => t.id!), { windowId: ctx.windowId, index: -1 });
        } else {
          const gid = await (browser.tabs as any).group({ tabIds: tabs.map((t) => t.id!), createProperties: { windowId: ctx.windowId } });
          await (browser as any).tabGroups?.update(gid, { title: a.title ?? a.match });
        }
        return { text: `grouped ${tabs.length}` };
      }
      case 'wait_load': {
        const id = await resolveTab(a.tab);
        await waitLoad(id!);
        return { tabId: id };
      }
      case 'extract': {
        const id = await resolveTab(a.tab);
        if (id === undefined) throw new Error('No tab to read');
        await waitLoad(id);
        await browser.scripting.executeScript({ target: { tabId: id }, files: ['/extract.js' as any] });
        const [r] = await browser.scripting.executeScript({ target: { tabId: id }, func: () => (window as any).__tenfingersExtract as string });
        return { tabId: id, text: r?.result as string };
      }
      case 'scroll': case 'click': case 'type': case 'hints': {
        const id = await resolveTab(a.tab);
        if (id === undefined) throw new Error('No tab to act on');
        if (id !== ctx.activeTabId) await waitLoad(id);
        const payload: Record<string, unknown> = { type: a.action };
        if (a.action === 'scroll') payload.direction = a.direction;
        if (a.action === 'click' || a.action === 'type') payload.target = normTarget(a.target);
        if (a.action === 'type') { payload.text = subst(a.text); payload.submit = !!a.submit; }
        const elementOp = a.action === 'click' || a.action === 'type';
        let data: string | undefined;
        // Element may not exist yet (dialog opening, SPA render): retry for ~2.5s.
        for (let tries = 0; ; tries++) {
          try { data = await toContent<string>(id, payload, elementOp); break; }
          catch (e) { if (!elementOp || tries >= 8 || ctx.signal?.aborted) throw e; await new Promise((r) => setTimeout(r, 300)); }
        }
        return { tabId: id, text: typeof data === 'string' ? data : undefined };
      }
      case 'synthesize': {
        const text = await synthesize(subst(a.prompt), ctx.signal);
        return { text };
      }
      default:
        throw new Error(`Unknown action ${(a as Action).action}`);
    }
  };

  const start = (id: string): Promise<NodeOut> => {
    const existing = started.get(id);
    if (existing) return existing;
    const node = byId.get(id);
    if (!node) return Promise.reject(new Error(`Unknown dependency ${id}`));
    const p = (async () => {
      await Promise.all((node.depends_on ?? []).map(start));
      if (ctx.signal?.aborted) throw new Error('aborted');
      try {
        const r = await exec(node);
        out.set(id, r);
        ctx.onNodeDone?.(id, true, r.text);
        return r;
      } catch (e) {
        ctx.onNodeDone?.(id, false, (e as Error).message);
        throw e;
      }
    })();
    started.set(id, p);
    return p;
  };

  const results = await Promise.allSettled(dag.nodes.map((n) => start(n.id)));
  const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
  if (failed && results.every((r) => r.status === 'rejected')) throw failed.reason;
  return out;
}

function normTarget(t: Target): { index?: number; text?: string } {
  if (typeof t === 'number') return { index: t };
  if (typeof t === 'string') return /^\d+$/.test(t) ? { index: Number(t) } : { text: t };
  return t ?? {};
}

export type { IndexedEl };
