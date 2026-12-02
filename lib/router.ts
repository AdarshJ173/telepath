// Layer 0: deterministic router. Pure function, no I/O, sub-millisecond.
// Returns a DAG for commands it understands, or null to escalate to the LLM.
import type { Action, Dag, DagNode } from './types';

const SITES: Record<string, string> = {
  youtube: 'youtube.com', gmail: 'mail.google.com', mail: 'mail.google.com', github: 'github.com',
  google: 'google.com', twitter: 'x.com', x: 'x.com', reddit: 'reddit.com', slack: 'app.slack.com',
  linear: 'linear.app', notion: 'notion.so', calendar: 'calendar.google.com', drive: 'drive.google.com',
  docs: 'docs.google.com', maps: 'maps.google.com', amazon: 'amazon.com', netflix: 'netflix.com',
  chatgpt: 'chatgpt.com', claude: 'claude.ai', perplexity: 'perplexity.ai', wikipedia: 'wikipedia.org',
  hackernews: 'news.ycombinator.com', 'hacker news': 'news.ycombinator.com', hn: 'news.ycombinator.com',
  linkedin: 'linkedin.com', facebook: 'facebook.com', instagram: 'instagram.com', figma: 'figma.com',
  spotify: 'open.spotify.com', discord: 'discord.com/app', whatsapp: 'web.whatsapp.com', vercel: 'vercel.com',
  openrouter: 'openrouter.ai', stackoverflow: 'stackoverflow.com', 'stack overflow': 'stackoverflow.com',
};

const ENGINES: Record<string, string> = {
  google: 'https://www.google.com/search?q=%s', youtube: 'https://www.youtube.com/results?search_query=%s',
  github: 'https://github.com/search?q=%s', amazon: 'https://www.amazon.com/s?k=%s',
  wikipedia: 'https://en.wikipedia.org/w/index.php?search=%s', reddit: 'https://www.reddit.com/search/?q=%s',
  duckduckgo: 'https://duckduckgo.com/?q=%s', ddg: 'https://duckduckgo.com/?q=%s',
  perplexity: 'https://www.perplexity.ai/search?q=%s', maps: 'https://www.google.com/maps/search/%s',
  'hacker news': 'https://hn.algolia.com/?q=%s', hn: 'https://hn.algolia.com/?q=%s',
};

export function searchUrl(query: string, engine = 'google'): string {
  const tpl = ENGINES[engine.toLowerCase()] ?? ENGINES.google!;
  return tpl.replace('%s', encodeURIComponent(query));
}

/** Turn "youtube", "github.com/trending", "https://x" into a URL; null if it doesn't look like a site. */
export function toUrl(s: string): string | null {
  const t = s.trim().replace(/^(the|my)\s+/i, '').replace(/[.!?]+$/, '');
  if (/^https?:\/\//i.test(t)) return t;
  const known = SITES[t.toLowerCase()];
  if (known) return 'https://' + known;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(t)) return 'https://' + t;
  if (/^localhost(:\d+)?(\/\S*)?$/.test(t)) return 'http://' + t;
  return null;
}

/** Split "a, b and c" into ["a","b","c"]. */
function list(s: string): string[] {
  return s.split(/\s*(?:,|\band\b|\&|\+)\s*/i).map((x) => x.trim()).filter(Boolean);
}

let n = 0;
const id = () => 'r' + n++;
const one = (a: Action): Dag => ({ nodes: [{ id: id(), ...a } as DagNode] });

const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

export function route(raw: string): Dag | null {
  const c = raw.trim().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  const l = c.toLowerCase();
  if (!l) return null;
  let m: RegExpMatchArray | null;

  // Multi-command: "open youtube then close slack" -> run deterministic parts in parallel only if all parse.
  const parts = c.split(/\s*(?:;|\bthen\b|\band then\b|\balso\b)\s*/i).filter(Boolean);
  if (parts.length > 1) {
    const dags = parts.map(route);
    if (dags.every(Boolean)) return { nodes: dags.flatMap((d) => d!.nodes) };
    return null;
  }

  if ((m = l.match(/^(?:new tab|open (?:a )?new tab)$/))) return one({ action: 'navigate', url: 'about:newtab', tab: 'new' });
  if (/^(?:reopen|restore|undo close)(?: (?:the )?(?:last )?(?:closed )?tab)?$/.test(l)) return one({ action: 'reopen' });
  if (/^close (?:all )?other tabs$/.test(l)) return one({ action: 'close', others: true });
  if (/^close(?: this| the| current| it| that)?(?: tab)?$/.test(l)) return one({ action: 'close', tab: 'active' });

  // "close all youtube tabs", "close youtube and reddit"
  if ((m = c.match(/^(?:close|kill) (?:all |every )?(?:the )?(.+?) tabs?$/i)) || (m = c.match(/^(?:close|kill) (?:all |every )?(?:the )?([\w.\- ]+?)$/i))) {
    return { nodes: list(m[1]).map((x) => ({ id: id(), action: 'close', match: x }) as DagNode) };
  }

  // "search X on Y" / "google X" / "youtube X"
  if ((m = c.match(/^(?:search|look up|find)(?: for)? (.+?) on (google|youtube|github|amazon|wikipedia|reddit|duckduckgo|ddg|perplexity|maps|hacker news|hn)(?: in (?:a )?new tab)?$/i)))
    return one({ action: 'search', query: m[1], engine: m[2], tab: 'new' });
  if ((m = c.match(/^(google|youtube|github|amazon|wikipedia|reddit|perplexity|ddg) (?:search )?(?:for )?(.+)$/i)) && !/^(tab|tabs)$/i.test(m[2]))
    return one({ action: 'search', query: m[2], engine: m[1], tab: 'new' });
  if ((m = c.match(/^(?:search|look up)(?: for)? (.+?)(?: in (?:a )?new tab)?$/i)))
    return one({ action: 'search', query: m[1], tab: 'new' });

  // "open youtube, github and hn" (all must resolve to URLs; else LLM)
  if ((m = c.match(/^(?:open|launch|go to|goto|visit|navigate to)\s+(.+?)(?: in (?:a )?new tabs?| in (?:the )?background)?$/i))) {
    const bg = /in (?:the )?background$/i.test(c);
    const items = list(m[1]);
    const urls = items.map(toUrl);
    if (urls.every(Boolean)) {
      // "go to X": prefer switching to an existing tab (resolved at execution time)
      if (/^(go to|goto|switch)/i.test(c) && items.length === 1)
        return one({ action: 'activate', tab: '~open:' + urls[0] });
      return { nodes: urls.map((u) => ({ id: id(), action: 'navigate', url: u!, tab: 'new', background: bg || urls.length > 1 }) as DagNode) };
    }
  }

  if ((m = c.match(/^(?:switch|go|jump|flip) (?:back )?to (?:the |my )?(.+?)(?: tab)?$/i)))
    return one({ action: 'activate', tab: '~' + m[1] });

  if (/^(?:scroll )?(?:down|page down)$/.test(l)) return one({ action: 'scroll', direction: 'down' });
  if (/^(?:scroll )?(?:up|page up)$/.test(l)) return one({ action: 'scroll', direction: 'up' });
  if (/^(?:scroll to (?:the )?)?(?:top|go to top)$/.test(l)) return one({ action: 'scroll', direction: 'top' });
  if (/^(?:scroll to (?:the )?)?(?:bottom|go to bottom|end)$/.test(l)) return one({ action: 'scroll', direction: 'bottom' });

  if (/^(?:go )?back$/.test(l)) return one({ action: 'back' });
  if (/^(?:go )?forward$/.test(l)) return one({ action: 'forward' });
  if (/^(?:reload|refresh)(?: (?:this|the) (?:tab|page))?$/.test(l)) return one({ action: 'reload' });
  if ((m = l.match(/^(?:reload|refresh) (?:all )?(.+?) tabs?$/))) return one({ action: 'reload', match: m[1] });
  if (/^duplicate(?: (?:this )?tab)?$/.test(l)) return one({ action: 'duplicate' });

  // Tab-level only when the user says "tab": "unmute it" means the video's button, not the tab.
  if ((m = l.match(/^(pin|unpin|mute|unmute) (?:this |the )?tab$/))) return one({ action: m[1] as 'pin' });
  if ((m = l.match(/^(pin|unpin|mute|unmute) (?:all )?(?:the )?(.+?) tabs?$/))) return one({ action: m[1] as 'pin', match: m[2] });
  if ((m = l.match(/^group (?:all )?(?:the )?(.+?)(?: tabs?)?(?: as (.+))?$/))) return one({ action: 'group', match: m[1], title: m[2] });

  if (/^(?:hints?|show hints|f|links)$/.test(l)) return one({ action: 'hints' });
  if ((m = l.match(/^(?:click|press|tap) (?:on )?(?:#|number )?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)$/)))
    return one({ action: 'click', target: Number(m[1]) || NUM[m[1]] });
  // "click X" by visible text is tried instantly; if nothing matches, the agent takes over (see background).
  if ((m = c.match(/^(?:click|press|tap) (?:on )?(?:the )?["']?(.+?)["']?(?: button| link)?$/i)))
    return { nodes: [{ id: id(), action: 'click', target: m[1] } as DagNode], fallback: true } as Dag;

  // Bare site name / url: "youtube" -> switch-or-open
  const u = toUrl(c);
  if (u) return one({ action: 'activate', tab: '~open:' + u });
  return null;
}
