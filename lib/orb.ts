// Libraries.dev Thinking Orb, drawn with its framework-free engine straight onto a transparent canvas.
// No React, no iframe, no background: just the orb.
import { MODE_FRAMES, resolvePreset, paintFrame, type OrbState } from 'thinking-orbs/engine';

export type { OrbState };

export class Orb {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private state: OrbState = 'breathing';
  private dark = true;
  private tint?: { r: number; g: number; b: number };
  private raf = 0;
  private frameFn?: (size: number, t: number, opts: any) => any;
  private opts: any;
  private speed = 1;
  private readonly preset: 20 | 64;

  /** `px` is the on-screen size. The engine is tuned for 20 and 64; we draw the nearest tuning, scaled. */
  constructor(private px: number) {
    this.preset = px >= 40 ? 64 : 20;
    this.canvas = document.createElement('canvas');
    const dpr = Math.min(2, devicePixelRatio || 1);
    this.canvas.width = Math.round(px * dpr);
    this.canvas.height = Math.round(px * dpr);
    Object.assign(this.canvas.style, { width: `${px}px`, height: `${px}px`, display: 'block', background: 'transparent' });
    this.ctx = this.canvas.getContext('2d')!;
    this.set('breathing');
  }

  set(state: OrbState, opts: { dark?: boolean; tint?: string } = {}) {
    if (opts.dark !== undefined) this.dark = opts.dark;
    this.tint = opts.tint ? hex(opts.tint) : undefined;
    if (state === this.state && this.frameFn) return;
    this.state = state;
    const r = resolvePreset(state, this.preset);
    this.frameFn = MODE_FRAMES[r.mode] as any;
    this.opts = r.opts;
    this.speed = r.speed;
  }

  start() {
    if (this.raf) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const loop = () => {
      this.draw(reduce ? 0.6 : (performance.now() / 1000) * this.speed);
      this.raf = reduce ? 0 : requestAnimationFrame(loop);
    };
    loop();
  }

  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }

  private draw(t: number) {
    const dpr = this.canvas.width / this.px;
    const s = this.px / this.preset;
    this.ctx.setTransform(dpr * s, 0, 0, dpr * s, 0, 0);
    this.ctx.clearRect(0, 0, this.preset, this.preset);
    paintFrame(this.ctx, this.frameFn!(this.preset, t, this.opts), this.dark, this.tint as any);
  }
}

function hex(c: string) {
  const n = parseInt(c.replace('#', ''), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/** Is the page behind (x, y) dark? Picks the orb's light/dark tuning so it reads on any site. */
export function isDarkAt(x: number, y: number): boolean {
  let el: Element | null = document.elementFromPoint(x, y);
  while (el) {
    const bg = getComputedStyle(el).backgroundColor;
    const m = bg.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
    if (m && (m[4] === undefined || Number(m[4]) > 0.5)) {
      const l = 0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3];
      return l < 128;
    }
    el = el.parentElement;
  }
  return matchMedia('(prefers-color-scheme: dark)').matches;
}
