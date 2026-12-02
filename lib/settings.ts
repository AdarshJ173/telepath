import type { UiLevel } from './types';

export interface Settings {
  apiKey: string;
  plannerModel: string;
  sttModel: string;
  /** Backup model raced in if the planner is slow to start (tail-latency hedge). */
  hedgeModel: string;
  uiLevel: UiLevel;
}

export const PLANNER_PRESETS = [
  { id: 'xiaomi/mimo-v2.6-flash', label: 'MiMo v2.6 Flash: fastest (~0.8s), vision' },
  { id: 'deepseek/deepseek-v4.1-flash-1017', label: 'DeepSeek v4.1 Flash (~1.05s), vision' },
  { id: 'google/gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite (~1.1s), vision' },
  { id: 'openai/gpt-5.6-luna', label: 'GPT-5.6 Luna (~1.5s), vision' },
];

export const DEFAULTS: Settings = {
  apiKey: typeof __OPENROUTER_KEY__ === 'string' ? __OPENROUTER_KEY__ : '',
  plannerModel: PLANNER_PRESETS[0].id,
  sttModel: 'assemblyai/universal-3-6-pro',
  hedgeModel: 'google/gemini-3.1-flash-lite',
  uiLevel: 'minimal',
};

export async function getSettings(): Promise<Settings> {
  const s = (await browser.storage.local.get('settings')).settings as Partial<Settings> | undefined;
  return { ...DEFAULTS, ...Object.fromEntries(Object.entries(s ?? {}).filter(([, v]) => v)) } as Settings;
}

export async function saveSettings(patch: Partial<Settings>) {
  const cur = ((await browser.storage.local.get('settings')).settings ?? {}) as Partial<Settings>;
  await browser.storage.local.set({ settings: { ...cur, ...patch } });
}
