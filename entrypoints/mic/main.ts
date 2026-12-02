// Microphone host. Runs as a Chrome offscreen document or a hidden Firefox/Zen tab, so the mic
// keeps working across every tab, navigation and restricted page with a single permission grant.
import { Vad } from '../../lib/vad';

const grantMode = new URLSearchParams(location.search).has('grant');
let vad: Vad | undefined;

async function start() {
  if (vad) return;
  try {
    vad = await Vad.start({
      onUtterance: (audio) => browser.runtime.sendMessage({ type: 'utterance', audio }),
      onLevel: (() => {
        let last = 0;
        return (level: number) => {
          const now = performance.now();
          if (now - last < 50) return; // ~20 Hz is plenty for the ring
          last = now;
          browser.runtime.sendMessage({ type: 'mic-level', level }).catch(() => {});
        };
      })(),
      onSpeech: (speaking) => browser.runtime.sendMessage({ type: 'mic-speech', speaking }).catch(() => {}),
    });
    browser.runtime.sendMessage({ type: 'mic-state', state: 'on' });
  } catch (e) {
    vad = undefined;
    browser.runtime.sendMessage({ type: 'mic-state', state: (e as Error).name === 'NotAllowedError' ? 'denied' : 'error', error: (e as Error).message });
  }
}
function stop() { vad?.stop(); vad = undefined; browser.runtime.sendMessage({ type: 'mic-state', state: 'off' }).catch(() => {}); }

if (grantMode) {
  navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => {
    s.getTracks().forEach((t) => t.stop());
    document.getElementById('h')!.textContent = 'Microphone enabled';
    document.getElementById('p')!.textContent = 'You can close this tab. Press Ctrl+Shift+Space to start listening.';
    browser.runtime.sendMessage({ type: 'mic-granted' });
    setTimeout(() => window.close(), 900);
  }, (e) => {
    document.getElementById('h')!.textContent = 'Microphone blocked';
    document.getElementById('p')!.textContent = `${e.message}. Allow it in the address bar's permissions, then reload this tab.`;
  });
} else {
  browser.runtime.onMessage.addListener((msg: any) => {
    if (msg?.target !== 'mic') return;
    if (msg.type === 'mic-start') start();
    if (msg.type === 'mic-stop') stop();
  });
  browser.runtime.sendMessage({ type: 'mic-ready' });
}
