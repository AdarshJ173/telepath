// Popup capsule used when the active tab is restricted (about:, chrome://, new tab, stores).
import { mountCapsule } from '../../lib/capsule';
mountCapsule({ host: document.getElementById('host')!, popup: true, onClose: () => window.close() });
addEventListener('blur', () => setTimeout(() => { if (!document.hasFocus()) window.close(); }, 4000));
