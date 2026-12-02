import { defineConfig } from 'wxt';
import { readFileSync, existsSync } from 'node:fs';

// .env holds either a bare OpenRouter key or OPENROUTER_API_KEY=...
function readKey(): string {
  if (!existsSync('.env')) return '';
  const raw = readFileSync('.env', 'utf8').trim();
  const m = raw.match(/OPENROUTER_API_KEY\s*=\s*(\S+)/);
  return (m ? m[1] : raw.split(/\s+/)[0]).replace(/^["']|["']$/g, '');
}

export default defineConfig({
  manifest: ({ browser }) => ({
    name: 'TenFingers',
    description: 'Millisecond, parallel, voice-first browser controller',
    permissions: ['tabs', 'scripting', 'storage', 'bookmarks', 'history', 'sessions', 'activeTab', 'webNavigation',
      ...(browser === 'firefox' ? [] : ['tabGroups'])],
    host_permissions: ['<all_urls>'],
    commands: {
      'toggle-capsule': {
        suggested_key: { default: 'Ctrl+Shift+Space' },
        description: 'Open the TenFingers capsule',
      },
    },
    browser_specific_settings: browser === 'firefox'
      ? { gecko: { id: 'tenfingers@local', strict_min_version: '128.0' } }
      : undefined,
  }),
  vite: () => ({
    define: { __OPENROUTER_KEY__: JSON.stringify(readKey()) },
  }),
});
