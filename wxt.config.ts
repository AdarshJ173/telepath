import { defineConfig } from 'wxt';
import { readFileSync, existsSync } from 'node:fs';

// .env holds either a bare OpenRouter key or OPENROUTER_API_KEY=...
function readKey(): string {
  if (!existsSync('.env')) return '';
  const raw = readFileSync('.env', 'utf8').trim();
  const m = raw.match(/OPENROUTER_API_KEY\s*=\s*(\S+)/);
  return (m ? m[1] : raw.split(/\s+/)[0]).replace(/^["']|["']$/g, '');
}

const ICONS = { 16: 'icon/16.png', 32: 'icon/32.png', 48: 'icon/48.png', 128: 'icon/128.png' };

export default defineConfig({
  manifest: ({ browser, manifestVersion }) => ({
    name: 'Telepath',
    description: 'Your browser, at the speed of speech. Voice-first, parallel, millisecond browser control.',
    permissions: [
      'tabs', 'scripting', 'storage', 'sessions', 'activeTab', 'webNavigation',
      ...(browser === 'firefox' ? ['tabHide'] : ['tabGroups', 'offscreen']),
    ],
    host_permissions: ['<all_urls>'],
    commands: {
      'toggle-listening': { suggested_key: { default: 'Ctrl+Shift+Space' }, description: 'Start / stop continuous listening (then T to type)' },
      'text-input': { suggested_key: { default: 'Alt+Shift+T' }, description: 'Type a one-shot command' },
    },
    web_accessible_resources: manifestVersion === 3
      ? [{ resources: ['ring.html', 'chunks/*', 'assets/*'], matches: ['<all_urls>'] }]
      : ['ring.html', 'chunks/*', 'assets/*'] as any,
    ...(manifestVersion === 3
      ? { action: { default_icon: ICONS, default_title: 'Telepath' } }
      : { browser_action: { default_icon: ICONS, default_title: 'Telepath' } }),
    browser_specific_settings: browser === 'firefox'
      ? { gecko: { id: 'telepath@local', strict_min_version: '128.0' } }
      : undefined,
  }),
  vite: () => ({
    define: { __OPENROUTER_KEY__: JSON.stringify(readKey()) },
  }),
});
