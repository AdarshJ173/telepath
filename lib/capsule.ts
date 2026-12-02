// The invisible bottom capsule. Voice-first; any keypress switches to typing.
import type { Progress } from './types';

const CSS = `
:host { all: initial; }
.wrap { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); z-index: 2147483647;
  font: 14px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif; color: #f4f4f5; }
.wrap.popup { position: static; transform: none; padding: 10px; }
.pill { display: flex; align-items: center; gap: 10px; min-width: 520px; max-width: 720px; height: 44px; padding: 0 14px;
  background: rgba(18,18,22,.92); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.12);
  border-radius: 22px; box-shadow: 0 8px 32px rgba(0,0,0,.35); box-sizing: border-box; }
.popup .pill { min-width: 0; width: 100%; }
.dot { width: 10px; height: 10px; border-radius: 50%; background: #52525b; flex: none; transition: background .15s; }
.dot.live { background: #ef4444; animation: pulse 1.1s infinite; }
.dot.busy { background: #f59e0b; animation: pulse .6s infinite; }
.dot.ok { background: #22c55e; }
.dot.err { background: #ef4444; }
@keyframes pulse { 50% { opacity: .35; } }
input { flex: 1; min-width: 0; background: transparent; border: 0; outline: 0; color: inherit; font: inherit; }
input::placeholder { color: #a1a1aa; }
.status { flex: none; font-size: 12px; color: #a1a1aa; white-space: nowrap; font-variant-numeric: tabular-nums; }
.answer { margin-top: 8px; max-width: 720px; max-height: 40vh; overflow: auto; padding: 12px 14px; white-space: pre-wrap;
  background: rgba(18,18,22,.94); border: 1px solid rgba(255,255,255,.12); border-radius: 14px; display: none; }
.answer.show { display: block; }
`;

export interface CapsuleOpts {
  host: HTMLElement;
  popup?: boolean;
  t0?: number;
  onClose: () => void;
}

export interface Capsule { close: () => void; focus: () => void }

export function mountCapsule(o: CapsuleOpts): Capsule {
  const root = o.host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>${CSS}</style>
    <div class="wrap ${o.popup ? 'popup' : ''}">
      <div class="pill"><span class="dot"></span><input placeholder="Listening… or just type" spellcheck="false" autocomplete="off"><span class="status"></span></div>
      <div class="answer"></div>
    </div>`;
  const dot = root.querySelector('.dot') as HTMLElement;
  const input = root.querySelector('input') as HTMLInputElement;
  const status = root.querySelector('.status') as HTMLElement;
  const answer = root.querySelector('.answer') as HTMLElement;
  // Stop page key handlers (e.g. YouTube shortcuts) from seeing our keystrokes.
  for (const ev of ['keydown', 'keyup', 'keypress']) o.host.addEventListener(ev, (e) => e.stopPropagation());

  let port: Browser.runtime.Port | undefined;
  let closed = false;
  let busy = false;
  let dismissTimer: ReturnType<typeof setTimeout> | undefined;
  const setDot = (c: string) => { dot.className = 'dot ' + c; };

  const getPort = () => {
    if (port) return port;
    port = browser.runtime.connect({ name: 'capsule' });
    port.onMessage.addListener((p: Progress) => onProgress(p));
    port.onDisconnect.addListener(() => { port = undefined; });
    return port;
  };

  const tag = (p: Progress) => `${p.ms ?? ''}${p.ms !== undefined ? 'ms' : ''}${p.source ? ' · ' + p.source : ''}`;
  function onProgress(p: Progress) {
    switch (p.phase) {
      case 'transcribing': setDot('busy'); status.textContent = 'transcribing…'; break;
      case 'transcript': input.value = p.text ?? ''; break;
      case 'planning': setDot('busy'); status.textContent = 'planning…'; break;
      case 'running': setDot('busy'); status.textContent = `${p.total! > 1 ? p.total + ' fingers • ' : ''}${p.done}/${p.total} · ${tag(p)}`; break;
      case 'done': {
        busy = false; setDot('ok');
        status.textContent = `done · ${tag(p)}`;
        if (p.text && p.text.length > 0 && !/^closed \d+$/.test(p.text)) {
          answer.textContent = p.text; answer.classList.add('show');
          if (o.popup) window.resizeTo(window.outerWidth, Math.min(520, 140 + Math.ceil(p.text.length / 70) * 20));
        } else dismissTimer = setTimeout(close, 1000);
        break;
      }
      case 'error': busy = false; setDot('err'); status.textContent = 'error'; answer.textContent = p.text ?? 'failed'; answer.classList.add('show'); break;
    }
  }

  function submit(text: string) {
    text = text.trim(); if (!text || busy) return;
    stopVoice(); busy = true; clearTimeout(dismissTimer);
    answer.classList.remove('show');
    getPort().postMessage({ type: 'text', text });
  }

  // ---------- voice ----------
  let stopVoice: () => void = () => {};
  // All browsers use the recorder + AssemblyAI path so behaviour is identical on Zen and Chromium.
  const SR: any = null;

  function startVoice() {
    if (SR) {
      // Chromium: streaming partials straight into the input.
      const rec = new SR();
      rec.interimResults = true; rec.continuous = false; rec.lang = navigator.language || 'en-US';
      let final = '', alive = true;
      rec.onresult = (e: any) => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i]; if (r.isFinal) final += r[0].transcript; else interim += r[0].transcript;
        }
        input.value = final + interim;
      };
      rec.onend = () => { if (alive) { alive = false; setDot(''); if (final.trim()) submit(final); else fallbackRecorder(); } };
      rec.onerror = (e: any) => { if (e.error !== 'no-speech' && e.error !== 'aborted') { alive = false; setDot(''); fallbackRecorder(); } };
      stopVoice = () => { if (alive) { alive = false; try { rec.abort(); } catch {} setDot(''); } };
      try { rec.start(); setDot('live'); } catch { alive = false; fallbackRecorder(); }
      return;
    }
    fallbackRecorder();
  }

  // Gecko/Zen (and Chromium fallback): capture PCM, simple VAD, ship WAV to the background for transcription.
  async function fallbackRecorder() {
    if (closed || busy) return;
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { setDot(''); input.placeholder = 'Mic unavailable here, type a command'; return; }
    if (closed) { stream.getTracks().forEach((t) => t.stop()); return; }
    const ac = new AudioContext();
    const src = ac.createMediaStreamSource(stream);
    const proc = ac.createScriptProcessor(4096, 1, 1);
    const chunks: Float32Array[] = [];
    let spoke = false, silentSince = 0, alive = true;
    const startedAt = performance.now();
    setDot('live');
    const finish = (send: boolean) => {
      if (!alive) return; alive = false;
      proc.disconnect(); src.disconnect(); stream.getTracks().forEach((t) => t.stop());
      const rate = ac.sampleRate; ac.close();
      setDot('');
      if (send && spoke) {
        busy = true;
        getPort().postMessage({ type: 'audio', audio: toWavBase64(chunks, rate) });
      }
    };
    stopVoice = () => finish(false);
    proc.onaudioprocess = (e) => {
      const d = e.inputBuffer.getChannelData(0);
      chunks.push(new Float32Array(d));
      let sum = 0; for (let i = 0; i < d.length; i++) sum += d[i] * d[i];
      const rms = Math.sqrt(sum / d.length);
      const now = performance.now();
      if (rms > 0.02) { spoke = true; silentSince = 0; }
      else if (spoke) { silentSince ||= now; if (now - silentSince > 800) finish(true); }
      if (!spoke && now - startedAt > 6000) finish(false);
      if (now - startedAt > 15000) finish(true);
    };
    src.connect(proc); proc.connect(ac.destination);
  }

  // ---------- keys ----------
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key === 'Enter') { e.preventDefault(); submit(input.value); return; }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      // First real keystroke: kill the mic, switch to text mode.
      stopVoice(); stopVoice = () => {};
    }
  });

  function close() {
    if (closed) return; closed = true;
    stopVoice(); clearTimeout(dismissTimer);
    try { port?.disconnect(); } catch {}
    o.onClose();
  }

  input.focus();
  if (o.t0) status.textContent = `${Date.now() - o.t0}ms`;
  startVoice();
  return { close, focus: () => input.focus() };
}

function toWavBase64(chunks: Float32Array[], rate: number): string {
  const target = 16000;
  const len = chunks.reduce((a, c) => a + c.length, 0);
  const all = new Float32Array(len); let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  const ratio = rate / target, outLen = Math.floor(len / ratio);
  const buf = new ArrayBuffer(44 + outLen * 2); const v = new DataView(buf);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + outLen * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, target, true);
  v.setUint32(28, target * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i++) {
    const s = Math.max(-1, Math.min(1, all[Math.floor(i * ratio)]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let bin = ''; const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
