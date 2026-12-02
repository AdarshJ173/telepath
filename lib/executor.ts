// Parallel DAG executor ("ten fingers"). Every node starts the instant its deps resolve.
import type { Action, Dag, DagNode, ElRef } from './types';
import { searchUrl, toUrl } from './router';
import { synthesize } from './llm';

type Tab = Browser.tabs.Tab;
const isFirefox = import.meta.env.BROWSER === 'firefox';
export const FRAME_STRIDE = 100000;

export interface RunCtx {
  activeTabId: number;
  windowId: number;
  signal?: AbortSignal;
  onNodeDone?: (id: string, ok: boolean, info?: string) => void;
  /** Sleep started/updated: wake time (ms epoch) and why; undefined = awake again. */
  onSleep?: (until: number | undefined, reason?: string) => void;
}

export interface NodeOut { tabId?: number; text?: string; answer?: string; look?: boolean; slept?: number }

// ---------- tab matching ----------
export function hostOf(u?: string) { try { return new URL(u!).hostname.replace(/^www\./, ''); } catch { return ''; } }

export function scoreTab(t: Tab, q: string): number {
  const query = q.toLowerCase().replace(/\b(tab|tabs|the|my|all|window|it|this|that|them|these|those)\b/g, '').trim();
  if (query.length < 2) return 0;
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

export async function matchTabs(q: string): Promise<Tab[]> {
  const tabs = (await browser.tabs.query({})).filter((t) => !(t as any).hidden);
  return tabs.map((t) => [scoreTab(t, q), t] as const).filter(([s]) => s >= 3).sort((a, b) => b[0] - a[0]).map(([, t]) => t);
}

// ---------- content messaging ----------
export async function ensureContent(tabId: number): Promise<void> {
  try {
    if (await browser.tabs.sendMessage(tabId, { type: 'ping' }, { frameId: 0 }) === 'pong') return;
  } catch { /* not injected yet */ }
  await browser.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['/content-scripts/content.js'] });
}

export async function frameIds(tabId: number): Promise<number[]> {
  try { return (await browser.webNavigation.getAllFrames({ tabId }))?.map((f) => f.frameId) ?? [0]; } catch { return [0]; }
}

export async function toFrame<T = unknown>(tabId: number, frameId: number, msg: Record<string, unknown>): Promise<T> {
  const r = await browser.tabs.sendMessage(tabId, msg, { frameId }) as { ok: boolean; error?: string; data?: T } | undefined;
  if (!r) throw new Error('no response from page');
  if (!r.ok) throw new Error(r.error ?? 'page action failed');
  return r.data as T;
}

export function waitLoad(tabId: number, timeout = 15000): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; browser.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); } };
    const l = (id: number, info: Browser.tabs.OnUpdatedInfo) => { if (id === tabId && info.status === 'complete') finish(); };
    const t = setTimeout(finish, timeout);
    browser.tabs.onUpdated.addListener(l);
    browser.tabs.get(tabId).then((t) => { if (t.status === 'complete' && t.url !== 'about:blank') finish(); }).catch(finish);
  });
}

/** Resolve an element ref to (tab, frame, local id). "t19:45" = tab 19, element 45. */
function parseEl(ref: ElRef, defaultTab: number): { tabId: number; frameId: number; local: number } {
  let tabId = defaultTab, n: number;
  const s = String(ref).replace(/[\[\]\s]/g, '');
  const m = s.match(/^t(\d+):(\d+)$/);
  if (m) { tabId = Number(m[1]); n = Number(m[2]); } else n = Number(s);
  if (!Number.isFinite(n)) throw new Error(`bad element id ${ref}`);
  return { tabId, frameId: Math.floor(n / FRAME_STRIDE), local: n % FRAME_STRIDE };
}

const isIdRef = (r: unknown) => typeof r === 'number' || /^\[?(t\d+:)?\d+\]?$/.test(String(r));

// ---------- executor ----------
/** Run a complete DAG. */
export function runDag(dag: Dag, ctx: RunCtx): Promise<Map<string, NodeOut>> {
  const r = new DagRunner(ctx);
  for (const n of dag.nodes) r.add(n);
  return r.finish();
}

/**
 * Streaming DAG runner: nodes can be added while the LLM is still generating.
 * A node fires the instant it arrives and its dependencies are satisfied.
 */
export class DagRunner {
  private out = new Map<string, NodeOut>();
  private started = new Map<string, Promise<NodeOut>>();
  private byId = new Map<string, DagNode>();
  private arrive = new Map<string, () => void>();
  private arrived = new Map<string, Promise<void>>();
  private ended = false;
  private endWaiters: (() => void)[] = [];
  constructor(private ctx: RunCtx) {}

  add(n: DagNode) {
    const id = String(n.id ?? `auto${this.byId.size}`);
    n.id = id;
    if (this.byId.has(id)) return;
    // A sleep always follows everything planned before it in the turn (play at 2x, THEN sleep), never races it.
    if (n.action === 'sleep') n.depends_on = [...new Set([...(n.depends_on ?? []), ...this.byId.keys()])];
    this.byId.set(id, n);
    this.arrive.get(id)?.();
    this.start(id);
  }

  async finish(): Promise<Map<string, NodeOut>> {
    this.ended = true;
    this.endWaiters.forEach((f) => f());
    await Promise.allSettled([...this.started.values()]);
    return this.out;
  }

  private waitFor(id: string): Promise<void> {
    if (this.byId.has(id) || this.ended) return Promise.resolve();
    if (!this.arrived.has(id)) {
      this.arrived.set(id, new Promise<void>((res) => { this.arrive.set(id, res); this.endWaiters.push(res); }));
    }
    return this.arrived.get(id)!;
  }

  private start(id: string): Promise<NodeOut> {
    const existing = this.started.get(id);
    if (existing) return existing;
    const p = (async () => {
      const node = this.byId.get(id);
      if (!node) return {};
      for (const d of node.depends_on ?? []) {
        await this.waitFor(String(d));
        if (this.byId.has(String(d))) await this.start(String(d)).catch(() => {});
      }
      if (this.ctx.signal?.aborted) throw new Error('aborted');
      try {
        const r = await execNode(node, this.ctx, this.out);
        this.out.set(id, r);
        this.ctx.onNodeDone?.(id, true, r.text);
        return r;
      } catch (e) {
        this.ctx.onNodeDone?.(id, false, (e as Error).message);
        throw e;
      }
    })();
    this.started.set(id, p);
    p.catch(() => {});
    return p;
  }
}

async function execNode(n: DagNode, ctx: RunCtx, out: Map<string, NodeOut>): Promise<NodeOut> {
  const subst = (s: string) => String(s ?? '').replace(/\$([\w-]+)/g, (m, k) => out.get(k)?.text ?? out.get(k)?.answer ?? m);
  const resolveTab = async (ref: unknown, fallbackActive = true): Promise<number | undefined> => {
    if (typeof ref === 'number') return ref;
    if (ref === undefined || ref === null || ref === '' || ref === 'active') return fallbackActive ? ctx.activeTabId : undefined;
    if (typeof ref === 'string') {
      if (/^\d+$/.test(ref)) return Number(ref);
      if (ref.startsWith('$')) return out.get(ref.slice(1))?.tabId;
      if (ref.startsWith('~open:')) {
        const url = ref.slice(6); const h = hostOf(url);
        const path = new URL(url).pathname;
        return (await browser.tabs.query({})).find((t) => !(t as any).hidden && hostOf(t.url) === h && (path === '/' || !!t.url?.includes(path)))?.id;
      }
      if (ref.startsWith('~')) return (await matchTabs(ref.slice(1)))[0]?.id;
      if (ref === 'new') return undefined;
      return (await matchTabs(ref))[0]?.id;
    }
    return ctx.activeTabId;
  };

  const tabsFor = async (a: { tab?: unknown; match?: string }) =>
    a.match ? (await matchTabs(a.match)).map((t) => t.id!) : [(await resolveTab(a.tab))!].filter((x) => x !== undefined);

  const exec = async (n: DagNode): Promise<NodeOut> => {
    const a = n as Action & { tab?: unknown; match?: string };
    switch (a.action) {
      case 'navigate':
      case 'search': {
        const url = a.action === 'search' ? searchUrl(a.query, a.engine) : (toUrl(a.url) ?? a.url);
        const tabRef = a.tab ?? 'new';
        if (tabRef === 'new') {
          const t = await browser.tabs.create({ url: url === 'about:newtab' ? undefined : url, active: !a.background, windowId: ctx.windowId });
          return { tabId: t.id };
        }
        const id = await resolveTab(tabRef);
        await browser.tabs.update(id!, { url });
        return { tabId: id };
      }
      case 'activate': {
        const id = await resolveTab(a.tab, false);
        if (id === undefined) {
          const ref = String(a.tab ?? '');
          const site = ref.startsWith('~open:') ? ref.slice(6) : toUrl(ref.replace(/^~/, ''));
          if (site) return { tabId: (await browser.tabs.create({ url: site, windowId: ctx.windowId })).id };
          throw new Error(`No tab matches "${ref.replace(/^~/, '')}"`);
        }
        const t = await browser.tabs.update(id, { active: true });
        if (t?.windowId !== undefined) await browser.windows.update(t.windowId, { focused: true });
        return { tabId: id };
      }
      case 'close': {
        if (a.others) {
          const tabs = await browser.tabs.query({ windowId: ctx.windowId, pinned: false });
          await browser.tabs.remove(tabs.filter((t) => t.id !== ctx.activeTabId && !(t as any).hidden).map((t) => t.id!));
          return {};
        }
        const ids = await tabsFor(a);
        if (!ids.length) throw new Error(`No tabs match "${a.match ?? a.tab}"`);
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
        const ids = await tabsFor(a);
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
          await browser.tabs.move(tabs.map((t) => t.id!), { windowId: ctx.windowId, index: -1 });
        } else {
          const gid = await (browser.tabs as any).group({ tabIds: tabs.map((t) => t.id!), createProperties: { windowId: ctx.windowId } });
          await (browser as any).tabGroups?.update(gid, { title: a.title ?? a.match });
        }
        return { text: `grouped ${tabs.length}` };
      }
      case 'wait_load': {
        const id = await resolveTab(a.tab);
        if (id !== undefined) await waitLoad(id);
        return { tabId: id };
      }
      case 'click': {
        const tab = (await resolveTab(a.tab))!;
        const refs = (a.ids ?? (a.target !== undefined ? [a.target] : [])) as ElRef[];
        if (!refs.length) throw new Error('click without ids');
        if (refs.length === 1 && !isIdRef(refs[0])) {
          // Text target from the deterministic router ("click Send")
          await ensureContent(tab);
          await toFrame(tab, 0, { type: 'click-text', text: String(refs[0]) });
          return { tabId: tab };
        }
        // Group by tab+frame: clicks inside one frame run in order; different frames/tabs in parallel.
        const groups = new Map<string, { tabId: number; frameId: number; ids: number[] }>();
        for (const r of refs) {
          const p = parseEl(r, tab);
          const k = `${p.tabId}:${p.frameId}`;
          if (!groups.has(k)) groups.set(k, { tabId: p.tabId, frameId: p.frameId, ids: [] });
          groups.get(k)!.ids.push(p.local);
        }
        await Promise.all([...groups.values()].map(async (g) => {
          await ensureContent(g.tabId);
          await toFrame(g.tabId, g.frameId, { type: 'click', ids: g.ids });
        }));
        return { tabId: tab };
      }
      case 'type': case 'select': {
        const tab = (await resolveTab(a.tab))!;
        const p = parseEl(a.el ?? (a as any).target, tab);
        await ensureContent(p.tabId);
        if (a.action === 'type') await toFrame(p.tabId, p.frameId, { type: 'type', id: p.local, text: subst(a.text), submit: !!a.submit });
        else await toFrame(p.tabId, p.frameId, { type: 'select', id: p.local, option: a.option });
        return { tabId: p.tabId };
      }
      case 'wait': {
        // Patience: wait until text appears/disappears (or the page goes quiet), never longer than ms.
        const tab = (await resolveTab(a.tab))!;
        const ms = Math.min(Math.max(Number(a.ms) || 8000, 300), 30000);
        await waitLoad(tab, ms);
        await ensureContent(tab);
        const r = await toFrame(tab, 0, { type: 'wait', for: a.for, gone: a.gone, ms });
        return { tabId: tab, text: String(r ?? '') };
      }
      case 'media': {
        // Try every frame: the player may live in an embed. First frame that has media wins.
        const tab = (await resolveTab(a.tab))!;
        await ensureContent(tab);
        let last: unknown;
        for (const f of await frameIds(tab)) {
          try { return { tabId: tab, text: await toFrame<string>(tab, f, { type: 'media', play: a.play, rate: a.rate, seek: a.seek, mute: a.mute }) }; }
          catch (e) { last = e; }
        }
        throw last ?? new Error('no audio/video on this page');
      }
      case 'sleep': {
        // Zero-token wait. Probes the page every few seconds (no snapshot, no LLM) and wakes early when the
        // condition is met, the media stops, the page navigates, or the user halts. Long-lived timers are
        // chunked so an MV3 service worker stays alive (every extension API call resets its idle timer).
        const secs = Math.min(Math.max(Number(a.seconds) || 0, 1), 4 * 3600);
        const tab = await resolveTab(a.tab);
        const start = Date.now(), until = start + secs * 1000;
        const reason = a.reason ?? (a.until ? `until ${a.until}` : a.for ? `until "${a.for}"` : '');
        ctx.onSleep?.(until, reason);
        let why = 'time is up', startUrl: string | undefined, sawPlaying = false;
        try {
          while (Date.now() < until) {
            if (ctx.signal?.aborted) throw new Error('aborted');
            await new Promise((r) => setTimeout(r, Math.min(until - Date.now(), a.until || a.for || a.gone ? 3000 : 15000)));
            if (tab === undefined) continue;
            let p: any;
            try {
              p = await Promise.race([toFrame<any>(tab, 0, { type: 'probe', for: a.for, gone: a.gone }), new Promise((r) => setTimeout(() => r(null), 2000))]);
            } catch {
              try { await browser.tabs.get(tab); } catch { why = 'the tab was closed'; break; }
              continue; // page mid-navigation
            }
            if (!p) continue;
            startUrl ??= p.url;
            if (p.found) { why = `"${a.for}" appeared`; break; }
            if (p.gone) { why = `"${a.gone}" is gone`; break; }
            if (a.until === 'navigate' && p.url !== startUrl) { why = 'the page navigated'; break; }
            if (p.url !== startUrl && a.until !== 'navigate') { why = `the page changed to ${p.url}`; break; }
            const m = p.media;
            if (m && !m.paused) sawPlaying = true;
            if (a.until === 'media_end' || a.until === 'media_stop') {
              if (!m) { why = 'the media disappeared'; break; }
              if (m.ended || (isFinite(m.dur) && m.dur - m.t < 0.8)) { why = 'the media ended'; break; }
              if (m.paused && (sawPlaying || Date.now() - start > 6000)) { why = `the media paused at ${Math.round(m.t)}s of ${Math.round(m.dur)}s (ad, prompt or user?)`; break; }
            }
          }
        } finally { ctx.onSleep?.(undefined); }
        const slept = Date.now() - start;
        return { tabId: tab, slept, text: `slept ${Math.round(slept / 1000)}s, woke because ${why}` };
      }
      case 'drag': {
        const tab = (await resolveTab(a.tab))!;
        const p = parseEl(a.el, tab);
        await ensureContent(p.tabId);
        await toFrame(p.tabId, p.frameId, { type: 'drag', id: p.local, points: a.points });
        return { tabId: p.tabId };
      }
      case 'key': case 'scroll': case 'hints': {
        const tab = (await resolveTab(a.tab))!;
        await ensureContent(tab);
        await toFrame(tab, 0, { ...a, type: a.action });
        return { tabId: tab };
      }
      case 'extract': {
        const id = await resolveTab(a.tab);
        if (id === undefined) throw new Error('No tab to read');
        await waitLoad(id);
        await browser.scripting.executeScript({ target: { tabId: id }, files: ['/extract.js' as any] });
        const [r] = await browser.scripting.executeScript({ target: { tabId: id }, func: () => (window as any).__tenfingersExtract as string });
        return { tabId: id, text: r?.result as string };
      }
      case 'synthesize': return { text: await synthesize(subst(a.prompt), ctx.signal) };
      case 'answer': return { answer: subst(a.text) };
      case 'look': return { look: true };
      default: throw new Error(`Unknown action ${(a as Action).action}`);
    }
  };

  return exec(n);
}
