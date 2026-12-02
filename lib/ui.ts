// On-page UI: status indicator (full / minimal / dot) and the one-shot text capsule.
// Everything lives in one closed shadow root so page CSS can't touch it.
import type { UiState } from './types';

const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483647;
  font: 14px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: #f4f4f5; }
.c-listening { --c: #22c55e; } .c-busy { --c: #facc15; } .c-error { --c: #ef4444; }
@keyframes pulse { 50% { opacity: .45; transform: scale(.85); } }
@keyframes spin { to { transform: rotate(360deg); } }

.dot { position: fixed; top: 0; left: 0; width: 10px; height: 10px; border-radius: 0 0 10px 0; background: var(--c);
  box-shadow: 0 0 8px var(--c); }
.busy-anim { animation: pulse .7s ease-in-out infinite; }

iframe.ring { position: fixed; left: 50%; bottom: 10px; transform: translateX(-50%); width: 76px; height: 76px;
  border: 0; background: transparent; color-scheme: normal; pointer-events: none; }
.mini { position: fixed; left: 50%; bottom: 14px; transform: translateX(-50%); height: 22px; padding: 0 10px;
  display: flex; align-items: center; gap: 6px; border-radius: 11px; background: rgba(14,14,18,.88);
  border: 1px solid rgba(255,255,255,.12); box-shadow: 0 4px 18px rgba(0,0,0,.35); }
.mini i { width: 8px; height: 8px; border-radius: 50%; background: var(--c); box-shadow: 0 0 6px var(--c); display: block; }
.mini i:nth-child(2) { animation-delay: .15s; } .mini i:nth-child(3) { animation-delay: .3s; }

.full { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); width: min(640px, calc(100vw - 32px)); }
.pill { display: flex; align-items: center; gap: 10px; height: 40px; padding: 0 14px; border-radius: 20px;
  background: rgba(14,14,18,.92); border: 1px solid rgba(255,255,255,.12); box-shadow: 0 8px 28px rgba(0,0,0,.4); backdrop-filter: blur(12px); }
.pill b { width: 10px; height: 10px; border-radius: 50%; background: var(--c); box-shadow: 0 0 8px var(--c); flex: none; }
.pill span { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #d4d4d8; }
.answer { margin-top: 8px; max-height: 40vh; overflow: auto; padding: 12px 14px; border-radius: 14px; white-space: pre-wrap;
  background: rgba(14,14,18,.95); border: 1px solid rgba(255,255,255,.12); pointer-events: auto; }

.text { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); width: min(640px, calc(100vw - 32px));
  pointer-events: auto; padding: 10px 14px; border-radius: 18px; background: rgba(14,14,18,.95);
  border: 1px solid rgba(255,255,255,.16); box-shadow: 0 10px 34px rgba(0,0,0,.45); }
.text textarea { width: 100%; resize: none; border: 0; outline: 0; background: transparent; color: #fafafa;
  font: inherit; line-height: 1.45; max-height: 40vh; overflow-y: auto; display: block; }
.text textarea::placeholder { color: #71717a; }

.flash { position: fixed; border: 2px solid #facc15; border-radius: 6px; background: rgba(250,204,21,.12);
  box-shadow: 0 0 0 4px rgba(250,204,21,.18); transition: opacity .35s; }
`;

export class Ui {
  private host: HTMLElement;
  private root: ShadowRoot;
  private layer: HTMLElement;
  private status: HTMLElement;
  private textBox?: HTMLElement;
  private answerTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    this.host = document.createElement('tenfingers-ui');
    this.root = this.host.attachShadow({ mode: 'closed' });
    this.root.innerHTML = `<style>${CSS}</style><div class="layer"><div class="status"></div></div>`;
    this.layer = this.root.querySelector('.layer')!;
    this.status = this.root.querySelector('.status')!;
    for (const ev of ['keydown', 'keyup', 'keypress']) this.host.addEventListener(ev, (e) => e.stopPropagation());
  }

  private mount() { if (!this.host.isConnected) document.documentElement.appendChild(this.host); }

  render(s: UiState) {
    if (s.phase === 'off') { this.status.innerHTML = ''; this.cleanup(); return; }
    this.mount();
    const cls = `c-${s.phase}`;
    const anim = s.phase === 'busy' ? 'busy-anim' : '';
    if (s.level === 'dot') {
      this.status.innerHTML = `<div class="dot ${cls} ${anim}"></div>`;
    } else if (s.level === 'minimal') {
      // Voice ring (React/canvas) lives in an extension iframe so React never loads into the page itself.
      let f = this.status.querySelector('iframe') as HTMLIFrameElement | null;
      if (!f) {
        this.status.innerHTML = '';
        f = document.createElement('iframe');
        f.className = 'ring';
        f.src = browser.runtime.getURL(`/ring.html?size=64&phase=${s.phase}` as any);
        f.setAttribute('allowtransparency', 'true');
        this.status.appendChild(f);
      }
      f.contentWindow?.postMessage({ tenfingers: 'phase', phase: s.phase }, '*');
      f.onload = () => f!.contentWindow?.postMessage({ tenfingers: 'phase', phase: s.phase }, '*');
    } else {
      const label = s.text ?? (s.phase === 'listening' ? 'Listening…' : s.phase === 'busy' ? 'Working…' : 'Error');
      this.status.innerHTML = `<div class="full ${cls}"><div class="pill"><b class="${anim}"></b><span></span></div>${s.answer ? '<div class="answer"></div>' : ''}</div>`;
      this.status.querySelector('span')!.textContent = label;
      if (s.answer) {
        this.status.querySelector('.answer')!.textContent = s.answer;
        clearTimeout(this.answerTimer);
        this.answerTimer = setTimeout(() => this.status.querySelector('.answer')?.remove(), 15000);
      }
    }
  }

  private cleanup() { if (!this.textBox && !this.status.innerHTML) this.host.remove(); }

  /** One-shot text capsule: Enter sends, Shift+Enter newline, Esc cancels. */
  openText(onSend: (text: string) => void) {
    this.mount();
    this.textBox?.remove();
    const box = document.createElement('div');
    box.className = 'text';
    box.innerHTML = '<textarea rows="1" placeholder="Tell the browser what to do…" spellcheck="false"></textarea>';
    const ta = box.querySelector('textarea')!;
    const grow = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
    ta.addEventListener('input', grow);
    const close = () => { box.remove(); this.textBox = undefined; this.cleanup(); };
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        const t = ta.value.trim();
        close();
        if (t) onSend(t);
      }
    });
    ta.addEventListener('blur', () => setTimeout(() => { if (this.textBox === box && !ta.value.trim()) close(); }, 200));
    this.layer.appendChild(box);
    this.textBox = box;
    requestAnimationFrame(() => ta.focus());
  }

  /** Briefly outline the element the agent is acting on, so the user can follow along. */
  flash(el: Element) {
    this.mount();
    const r = el.getBoundingClientRect();
    const f = document.createElement('div');
    f.className = 'flash';
    Object.assign(f.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
    this.layer.appendChild(f);
    setTimeout(() => { f.style.opacity = '0'; }, 450);
    setTimeout(() => { f.remove(); this.cleanup(); }, 850);
  }
}
