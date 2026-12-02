// Microphone host. Chrome: offscreen document. Firefox/Zen: one extension tab that is hidden from the tab strip.
// The stream is opened ONCE (the only moment a permission prompt can appear) and then kept open;
// "stop listening" mutes the track instead of closing it, so the mic never has to be re-granted
// from a background context (which Gecko refuses).
import { Vad } from '../../lib/vad';
import { log } from '../../lib/log';

const grantOnly = new URLSearchParams(location.search).has('grant'); // Chrome: visible one-time grant page
let vad: Vad | undefined;
let starting: Promise<void> | undefined;
let wanted = false;
const send = (m: Record<string, unknown>) => browser.runtime.sendMessage(m).catch(() => {});
const say = (h: string, p: string) => { document.getElementById('h')!.textContent = h; document.getElementById('p')!.textContent = p; };

let lastLevel = 0;
async function open() {
  if (vad) return;
  vad = await Vad.start({
    onUtterance: (audio) => { if (wanted) send({ type: 'utterance', audio }); },
    onTrace: (m) => log('vad', m),
    onSpeech: (speaking) => { if (wanted) send({ type: 'mic-speech', speaking }); },
    onLevel: (level) => {
      const now = performance.now();
      if (!wanted || now - lastLevel < 50) return; // ~20 Hz is plenty for the ring
      lastLevel = now;
      send({ type: 'mic-level', level });
    },
  });
}

async function start() {
  wanted = true;
  send({ type: 'mic-state', state: 'pending' });
  log('micpage', 'start; visible =', document.visibilityState);
  try {
    starting ??= open().finally(() => { starting = undefined; });
    await starting;
    vad!.resume();
    say('Telepath microphone', 'This window keeps the mic running and minimizes itself. Tip: run npm run native:install for a fully invisible mic.');
    send({ type: 'mic-state', state: 'on' });
  } catch (e) {
    const name = (e as Error).name;
    log('micpage', 'getUserMedia failed', name, (e as Error).message);
    say('Allow the microphone', 'Click Allow in the prompt (tick “Remember this decision”). This is needed only once.');
    send({ type: 'mic-state', state: name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'error', error: (e as Error).message });
  }
}
function stop() { wanted = false; vad?.pause(); send({ type: 'mic-state', state: 'off' }); }

if (grantOnly) {
  navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => {
    s.getTracks().forEach((t) => t.stop());
    say('Microphone enabled', 'Telepath is starting…');
    send({ type: 'mic-granted' });
    setTimeout(() => window.close(), 600);
  }, (e) => say('Microphone blocked', `${e.message}. Allow it from the address bar, then reload.`));
} else {
  browser.runtime.onMessage.addListener((msg: any) => {
    if (msg?.target !== 'mic') return;
    if (msg.type === 'mic-start') start();
    if (msg.type === 'mic-stop') stop();
  });
  // When the background shows this tab so the user can answer the prompt, retry right away.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wanted && !vad) start(); });
  send({ type: 'mic-ready' });
}
