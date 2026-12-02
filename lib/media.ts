// Media awareness + control for any <video>/<audio> on the page (YouTube, courses, podcasts, embeds...).
// Runs in the content script of every frame, so players inside iframes are covered too.

const fmt = (s: number) => {
  if (!isFinite(s)) return 'live';
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`;
};
const human = (s: number) => s >= 3600 ? `${Math.floor(s / 3600)}h${Math.round((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m${Math.round(s % 60)}s` : `${Math.round(s)}s`;

function allMedia(): HTMLMediaElement[] {
  const out: HTMLMediaElement[] = [...document.querySelectorAll<HTMLMediaElement>('video,audio')];
  // Players inside open shadow roots (custom elements)
  if (out.length === 0) {
    const walk = (root: Document | ShadowRoot) => root.querySelectorAll('*').forEach((e) => {
      const sr = (e as HTMLElement).shadowRoot;
      if (sr) { out.push(...sr.querySelectorAll<HTMLMediaElement>('video,audio')); walk(sr); }
    });
    walk(document);
  }
  return out.filter((m) => m.readyState > 0 || m.currentSrc);
}

const area = (m: HTMLMediaElement) => { const r = m.getBoundingClientRect(); return r.width * r.height; };

/** The media the user most likely means: playing > visible & largest > any. */
export function mainMedia(): HTMLMediaElement | undefined {
  const all = allMedia();
  return all.find((m) => !m.paused && !m.ended && area(m) > 0)
    ?? all.filter((m) => area(m) > 0).sort((a, b) => area(b) - area(a))[0]
    ?? all.find((m) => !m.paused) ?? all[0];
}

export interface MediaState { kind: string; t: number; dur: number; rate: number; paused: boolean; ended: boolean; muted: boolean; left: number }
export function mediaState(m: HTMLMediaElement): MediaState {
  const rate = m.playbackRate || 1;
  const left = isFinite(m.duration) ? (m.duration - m.currentTime) / rate : Infinity;
  return { kind: m.tagName.toLowerCase(), t: m.currentTime, dur: m.duration, rate, paused: m.paused, ended: m.ended, muted: m.muted, left };
}

/** One line per player for the snapshot: everything needed to compute how long to sleep. */
export function mediaLines(): string[] {
  const main = mainMedia();
  return allMedia().slice(0, 4).map((m) => {
    const s = mediaState(m);
    const st = s.ended ? 'ENDED' : s.paused ? 'paused' : 'PLAYING';
    const end = isFinite(s.left) && !s.paused && !s.ended
      ? `, ${human(s.left)} left at ${s.rate}x (ends ≈ ${new Date(Date.now() + s.left * 1000).toLocaleTimeString([], { hour12: false })})`
      : isFinite(s.left) && !s.ended ? `, ${human(s.left)} left at ${s.rate}x once playing` : '';
    return `MEDIA${m === main ? ' (main)' : ''}: ${s.kind} ${fmt(s.t)} / ${fmt(s.dur)}, speed ${s.rate}x, ${st}${s.muted ? ', muted' : ''}${end}`;
  });
}

/** media action: {play?, rate?, seek?, mute?}. seek: seconds, "+30"/"-10", "end", or "50%". */
export async function controlMedia(o: { play?: boolean; rate?: number; seek?: number | string; mute?: boolean }): Promise<string> {
  const m = mainMedia();
  if (!m) throw new Error('no audio/video on this page');
  if (o.rate !== undefined) {
    const r = Math.min(16, Math.max(0.0625, Number(o.rate)));
    m.playbackRate = r;
    // Some players (YouTube) reset the rate on their own; pin it for a moment.
    let n = 0; const pin = setInterval(() => { if (m.playbackRate !== r) m.playbackRate = r; if (++n > 10) clearInterval(pin); }, 300);
  }
  if (o.seek !== undefined) {
    const v = String(o.seek).trim();
    const d = m.duration;
    m.currentTime = v === 'end' ? Math.max(0, d - 0.5)
      : v.endsWith('%') ? d * parseFloat(v) / 100
      : /^[+-]/.test(v) ? m.currentTime + parseFloat(v)
      : parseFloat(v);
  }
  if (o.mute !== undefined) m.muted = !!o.mute;
  if (o.play === true && m.paused) {
    try { await m.play(); } catch { (m.closest('[class*=player]') as HTMLElement | null)?.click(); }
  } else if (o.play === false && !m.paused) m.pause();
  const s = mediaState(m);
  return `${fmt(s.t)}/${fmt(s.dur)} ${s.rate}x ${s.paused ? 'paused' : 'playing'}${isFinite(s.left) ? `, ${human(s.left)} left` : ''}`;
}
