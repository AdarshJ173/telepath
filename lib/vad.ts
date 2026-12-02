// Adaptive voice-activity detection + clean 16 kHz WAV encoding.
// - Tracks the room's noise floor continuously; speech must rise well above it to count, so steady
//   background noise (fans, traffic, music bed) never triggers a command.
// - Requires sustained voiced energy (not clicks/taps), keeps a pre-roll so first syllables aren't cut,
//   and ends the utterance after a short silence.
// - Resamples with a proper anti-aliasing average (naive decimation folds noise into the speech band
//   and is a big source of garbage transcripts).

export interface VadOpts { onUtterance: (wavBase64: string) => void; onSpeech?: (speaking: boolean) => void; onLevel?: (level: number) => void; onTrace?: (msg: string) => void }

const FRAME = 2048;
const PREROLL_MS = 350, HANGOVER_MS = 750, MIN_SPEECH_MS = 300, MAX_MS = 20000, START_MS = 120;

export class Vad {
  private ac!: AudioContext;
  private stream!: MediaStream;
  private proc!: ScriptProcessorNode;
  private src!: MediaStreamAudioSourceNode;
  private hp!: BiquadFilterNode;

  static async start(o: VadOpts): Promise<Vad> {
    const v = new Vad();
    v.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    v.ac = new AudioContext();
    await v.ac.resume().catch(() => {});
    v.src = v.ac.createMediaStreamSource(v.stream);
    // Cut rumble/handling noise below the voice band before analysis.
    v.hp = v.ac.createBiquadFilter(); v.hp.type = 'highpass'; v.hp.frequency.value = 90;
    v.proc = v.ac.createScriptProcessor(FRAME, 1, 1);
    v.src.connect(v.hp); v.hp.connect(v.proc);
    const sink = v.ac.createGain(); sink.gain.value = 0; v.proc.connect(sink); sink.connect(v.ac.destination);
    // Autoplay policies can start/leave the context suspended in a background page; keep it running.
    v.ac.onstatechange = () => { o.onTrace?.(`audio context ${v.ac.state}`); if (v.ac.state === 'suspended' && !v.paused) v.ac.resume().catch(() => {}); };
    const keepAlive = setInterval(() => { if (v.ac.state === 'closed') clearInterval(keepAlive); else if (v.ac.state === 'suspended' && !v.paused) v.ac.resume().catch(() => {}); }, 1000);
    const track = v.stream.getAudioTracks()[0];
    o.onTrace?.(`opened "${track?.label}" @ ${v.ac.sampleRate} Hz, ctx ${v.ac.state}`);
    v.run(o);
    return v;
  }

  private run(o: VadOpts) {
    const rate = this.ac.sampleRate;
    const frameMs = (FRAME / rate) * 1000;
    const pre: Float32Array[] = [];
    const preMax = Math.ceil(PREROLL_MS / frameMs);
    let floor = 0.004;          // running noise floor (RMS)
    let above = 0;              // consecutive loud frames
    let speaking = false, rec: Float32Array[] = [], voicedMs = 0, silentMs = 0, totalMs = 0;

    this.proc.onaudioprocess = (e) => {
      if (this.paused) { speaking = false; above = 0; rec = []; return; }
      const d = new Float32Array(e.inputBuffer.getChannelData(0));
      let sum = 0, zc = 0;
      for (let i = 0; i < d.length; i++) { sum += d[i] * d[i]; if (i && (d[i] >= 0) !== (d[i - 1] >= 0)) zc++; }
      const rms = Math.sqrt(sum / d.length);
      const zcr = zc / d.length;
      o.onLevel?.(Math.min(1, Math.max(0, (rms - floor) / 0.08)));
      // Voiced speech: energy well above the floor, and not pure hiss (very high zero-crossing rate).
      const startT = Math.max(0.012, floor * 3.2);
      const stopT = Math.max(0.008, floor * 2.0);
      const voiced = rms > startT && zcr < 0.35;

      if (!speaking) {
        floor = Math.min(0.08, Math.max(0.0015, floor * 0.97 + rms * 0.03)); // adapt only while not speaking
        pre.push(d); if (pre.length > preMax) pre.shift();
        above = voiced ? above + 1 : 0;
        if (above * frameMs >= START_MS) {
          speaking = true; rec = [...pre]; voicedMs = above * frameMs; silentMs = 0; totalMs = rec.length * frameMs;
          o.onTrace?.(`speech start (rms ${rms.toFixed(3)}, floor ${floor.toFixed(4)})`);
          o.onSpeech?.(true);
        }
        return;
      }
      rec.push(d); totalMs += frameMs;
      if (rms > stopT) { silentMs = 0; if (voiced) voicedMs += frameMs; } else silentMs += frameMs;
      if (silentMs >= HANGOVER_MS || totalMs >= MAX_MS) {
        speaking = false; above = 0; pre.length = 0;
        o.onSpeech?.(false);
        o.onTrace?.(`speech end: ${Math.round(totalMs)}ms total, ${Math.round(voicedMs)}ms voiced${voicedMs >= MIN_SPEECH_MS ? '' : ' (too short, dropped)'}`);
        if (voicedMs >= MIN_SPEECH_MS) o.onUtterance(toWav16k(rec, rate));
        rec = [];
      }
    };
  }

  paused = false;
  /** Keep the device open but stop listening (no re-prompt needed to resume). */
  pause() { this.paused = true; this.stream?.getAudioTracks().forEach((t) => (t.enabled = false)); }
  resume() { this.paused = false; this.stream?.getAudioTracks().forEach((t) => (t.enabled = true)); }

  stop() {
    try { this.proc.disconnect(); this.hp.disconnect(); this.src.disconnect(); } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ac?.close().catch(() => {});
  }
}

export function toWav16k(chunks: Float32Array[], rate: number): string {
  const target = 16000;
  const len = chunks.reduce((a, c) => a + c.length, 0);
  const all = new Float32Array(len); let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  const ratio = rate / target;
  const outLen = Math.floor(len / ratio);
  const pcm = new Float32Array(outLen);
  let peak = 0;
  for (let i = 0; i < outLen; i++) {
    // box-filter average over the source window = cheap anti-aliasing low-pass
    const a = Math.floor(i * ratio), b = Math.min(len, Math.floor((i + 1) * ratio));
    let s = 0; for (let j = a; j < b; j++) s += all[j];
    pcm[i] = s / Math.max(1, b - a);
    peak = Math.max(peak, Math.abs(pcm[i]));
  }
  const gain = peak > 0 && peak < 0.5 ? 0.9 / peak : 1; // normalise quiet speakers
  const buf = new ArrayBuffer(44 + outLen * 2); const v = new DataView(buf);
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + outLen * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, target, true);
  v.setUint32(28, target * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i] * gain));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf); let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
