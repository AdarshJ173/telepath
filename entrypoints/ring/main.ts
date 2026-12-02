// Level-2 indicator: Libraries.dev Voice ring, driven by the live mic level from the mic host page.
import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { VoiceRing } from 'voice-ring';

type Phase = 'listening' | 'busy' | 'error' | 'off';
const size = Number(new URLSearchParams(location.search).get('size')) || 64;
let phase: Phase = (new URLSearchParams(location.search).get('phase') as Phase) || 'listening';
let level = 0;

browser.runtime.onMessage.addListener((m: any) => { if (m?.type === 'mic-level') level = m.level; });
addEventListener('message', (e) => { if (e.data?.tenfingers === 'phase') { phase = e.data.phase; render(); } });

const root = createRoot(document.getElementById('r')!);
function render() {
  root.render(h(VoiceRing, {
    size,
    theme: 'dark',
    state: phase === 'busy' ? 'processing' : phase === 'off' ? 'idle' : 'listening',
    level: () => (phase === 'listening' ? level : 0),
    emotion: phase === 'error' ? 'negative' : phase === 'busy' ? 'calm' : null,
    hoverBend: false,
    sensitivity: 0.9,
  }));
}
render();
