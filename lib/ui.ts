// On-page UI: status indicator (full / minimal / dot) and the one-shot text capsule.
// Everything lives in one closed shadow root so page CSS can't touch it.
import type { UiState } from './types';
import { Orb, isDarkAt } from './orb';

const ORB_MINIMAL = 28;   // 30% smaller than the previous 40px ring
const ORB_INLINE = 20;

const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;
  font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #f4f4f5; }
.c-listening { --c: #22c55e; } .c-busy { --c: #facc15; } .c-error { --c: #ef4444; }
@keyframes pulse { 50% { opacity: .45; transform: scale(.85); } }
@keyframes rise { from { opacity: 0; transform: translate(-50%, 8px) scale(.98); } to { opacity: 1; transform: translate(-50%, 0) scale(1); } }

.dot { position: fixed; top: 0; left: 0; width: 10px; height: 10px; border-radius: 0 0 10px 0; background: var(--c);
  box-shadow: 0 0 8px var(--c); }
.busy-anim { animation: pulse .7s ease-in-out infinite; }

/* Minimal: just the orb. No background, no border, nothing else. */
.orb { position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%); }
/* Countdown laid OVER the orb (separate layer, the orb's drawing is untouched). Sized to stay inside it. */
.orb .timer { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: none;
  font: 600 7.5px/1 ui-rounded, system-ui, sans-serif; font-variant-numeric: tabular-nums; letter-spacing: -.2px;
  color: #18181b; text-shadow: 0 0 2px rgba(255,255,255,.95), 0 0 1px rgba(255,255,255,.95); }
.orb .timer.dark { color: #fafafa; text-shadow: 0 0 2px rgba(0,0,0,.9), 0 0 1px rgba(0,0,0,.9); }
.orb .timer.long { font-size: 6.5px; letter-spacing: -.3px; }

.full { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); width: min(620px, calc(100vw - 32px)); }
.pill { display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 14px 0 10px; border-radius: 20px;
  background: rgba(14,14,18,.9); border: 1px solid rgba(255,255,255,.1); box-shadow: 0 8px 28px rgba(0,0,0,.35); backdrop-filter: blur(14px); }
.pill span { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #d4d4d8; }
.answer { margin-top: 8px; max-height: 40vh; overflow: auto; padding: 12px 14px; border-radius: 14px; white-space: pre-wrap;
  background: rgba(14,14,18,.94); border: 1px solid rgba(255,255,255,.1); pointer-events: auto; }

/* Text capsule */
.text { position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%); width: min(560px, calc(100vw - 32px));
  pointer-events: auto; display: flex; align-items: flex-end; gap: 10px; padding: 9px 14px 9px 11px; border-radius: 22px;
  background: rgba(16,16,20,.82); backdrop-filter: blur(18px) saturate(1.4); -webkit-backdrop-filter: blur(18px) saturate(1.4);
  border: 1px solid rgba(255,255,255,.12); box-shadow: 0 12px 40px rgba(0,0,0,.35), inset 0 1px 0 rgba(255,255,255,.06);
  animation: rise .16s cubic-bezier(.2,.8,.2,1); color: #f4f4f5; }
.text.light { background: rgba(255,255,255,.88); border-color: rgba(0,0,0,.08); color: #18181b; box-shadow: 0 12px 40px rgba(0,0,0,.14); }
.text .o { flex: none; padding-bottom: 1px; }
.text textarea { flex: 1; min-width: 0; resize: none; border: 0; outline: 0; background: transparent; color: inherit;
  font: inherit; font-size: 15px; line-height: 1.45; max-height: 36vh; overflow-y: auto; padding: 0; margin: 0; display: block; caret-color: #ff2d78; }
.text textarea::placeholder { color: #8a8a96; }
.text kbd { flex: none; align-self: center; font: 11px ui-monospace, monospace; color: #8a8a96; border: 1px solid rgba(128,128,128,.35); border-radius: 5px; padding: 1px 5px; }

/* While typing, the capsule replaces the minimal orb. */
.layer.typing .orb { display: none; }

`;

export class Ui {
  private host: HTMLElement;
  private root: ShadowRoot;
  private layer: HTMLElement;
  private status: HTMLElement;
  private textBox?: HTMLElement;
  private orb?: Orb;
  private answerTimer?: ReturnType<typeof setTimeout>;
  private countdown?: ReturnType<typeof setInterval>;
  private until?: number;
  private mode = '';

  constructor() {
    this.host = document.createElement('tenfingers-ui');
    this.root = this.host.attachShadow({ mode: 'closed' });
    this.root.innerHTML = `<style>${CSS}</style><div class="layer"><div class="status"></div></div>`;
    this.layer = this.root.querySelector('.layer')!;
    this.status = this.root.querySelector('.status')!;
    for (const ev of ['keydown', 'keyup', 'keypress']) this.host.addEventListener(ev, (e) => e.stopPropagation());
  }

  private mount() { if (!this.host.isConnected) document.documentElement.appendChild(this.host); }
  private dark() { return isDarkAt(innerWidth / 2, innerHeight - 30); }

  render(s: UiState) {
    if (s.phase === 'off') { this.clearStatus(); this.cleanup(); return; }
    this.mount();
    const tint = s.phase === 'error' ? '#ef4444' : undefined;
    if (s.level === 'dot') {
      this.useMode('dot');
      this.status.innerHTML = `<div class="dot c-${s.phase} ${s.phase === 'busy' ? 'busy-anim' : ''}"></div>`;
    } else if (s.level === 'minimal') {
      if (this.useMode('minimal')) {
        this.orb = new Orb(ORB_MINIMAL);
        const wrap = document.createElement('div');
        wrap.className = 'orb';
        wrap.appendChild(this.orb.canvas);
        this.status.appendChild(wrap);
        this.orb.start();
      }
      const dark = this.dark();
      this.orb!.set(s.orb ?? 'breathing', { dark, tint });
      this.setCountdown(s.until, dark);
    } else {
      if (this.useMode('full')) {
        this.orb = new Orb(ORB_INLINE);
        this.status.innerHTML = `<div class="full"><div class="pill"><i></i><span></span></div><div class="answer" hidden></div></div>`;
        this.status.querySelector('i')!.replaceWith(this.orb.canvas);
        this.orb.start();
      }
      this.orb!.set(s.orb ?? 'breathing', { dark: true, tint });
      this.status.querySelector('span')!.textContent =
        s.text ?? (s.phase === 'listening' ? 'Listening…' : s.phase === 'busy' ? 'Working…' : 'Error');
      const ans = this.status.querySelector('.answer') as HTMLElement;
      if (s.answer) {
        ans.textContent = s.answer; ans.hidden = false;
        clearTimeout(this.answerTimer);
        this.answerTimer = setTimeout(() => { ans.hidden = true; }, 15000);
      } else ans.hidden = true;
    }
  }

  /** Switch indicator mode; returns true if it changed and must be rebuilt. */
  private useMode(m: string) {
    if (this.mode === m) return false;
    this.clearStatus();
    this.mode = m;
    return true;
  }
  /** Live sleep countdown inside the minimal orb; ticks locally once a second. */
  private setCountdown(until: number | undefined, dark: boolean) {
    const wrap = this.status.querySelector('.orb');
    let el = wrap?.querySelector('.timer') as HTMLElement | null;
    if (!until || !wrap || until <= Date.now()) { clearInterval(this.countdown); this.countdown = undefined; this.until = undefined; el?.remove(); return; }
    if (!el) { el = document.createElement('div'); el.className = 'timer'; wrap.appendChild(el); }
    el.classList.toggle('dark', dark);
    if (this.until === until && this.countdown) return;
    this.until = until;
    clearInterval(this.countdown);
    const tick = () => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), x = left % 60;
      // Fits a 28px orb: "42", "3:07", "12:45", "1h05"
      const txt = h ? `${h}h${String(m).padStart(2, '0')}` : m ? `${m}:${String(x).padStart(2, '0')}` : `${x}`;
      if (el!.textContent !== txt) { el!.textContent = txt; el!.classList.toggle('long', txt.length > 4); }
      if (!left) { clearInterval(this.countdown); this.countdown = undefined; }
    };
    tick();
    this.countdown = setInterval(tick, 1000);
  }
  private clearStatus() { clearInterval(this.countdown); this.countdown = undefined; this.until = undefined; this.orb?.stop(); this.orb = undefined; this.status.innerHTML = ''; this.mode = ''; }
  private cleanup() { if (!this.textBox && !this.status.innerHTML) this.host.remove(); }

  /** One-shot text capsule, focused immediately. Enter sends, Shift+Enter newline, Esc cancels. */
  openText(onSend: (text: string) => void) {
    this.mount();
    if (this.textBox) { (this.textBox.querySelector('textarea') as HTMLTextAreaElement).focus(); return; }
    const dark = this.dark();
    const box = document.createElement('div');
    box.className = 'text' + (dark ? '' : ' light');
    box.innerHTML = '<div class="o"></div><textarea rows="1" placeholder="Tell your browser what to do…" spellcheck="false" autocomplete="off"></textarea><kbd>↵</kbd>';
    const orb = new Orb(ORB_INLINE);
    orb.set('composing', { dark });
    box.querySelector('.o')!.appendChild(orb.canvas);
    orb.start();
    const ta = box.querySelector('textarea')!;
    const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.36) + 'px'; };
    ta.addEventListener('input', grow);
    const close = () => { orb.stop(); box.remove(); this.textBox = undefined; this.layer.classList.remove('typing'); this.cleanup(); };
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const t = ta.value.trim();
        close();
        if (t) onSend(t);
      }
    }, true);
    // Clicking away from an empty capsule dismisses it; a draft stays until Esc.
    ta.addEventListener('blur', () => setTimeout(() => { if (this.textBox === box && !ta.value.trim() && !box.matches(':focus-within')) close(); }, 1200));
    this.layer.appendChild(box);
    this.layer.classList.add('typing');
    this.textBox = box;
    // Grab focus now and again after the browser finishes handling the shortcut (it can steal focus back).
    const focus = () => { if (this.textBox === box && this.root.activeElement !== ta) ta.focus({ preventScroll: true }); };
    focus(); requestAnimationFrame(focus); setTimeout(focus, 60); setTimeout(focus, 250);
  }
}
