const ids = ['apiKey', 'plannerModel', 'sttModel'] as const;
const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
const msg = $('msg');
browser.storage.local.get('settings').then(({ settings }) => {
  for (const k of ids) $(k).value = (settings as any)?.[k] ?? '';
});
$('save').onclick = async () => {
  await browser.storage.local.set({ settings: Object.fromEntries(ids.map((k) => [k, $(k).value.trim()])) });
  msg.textContent = 'Saved';
};
$('clear').onclick = async () => {
  const all = await browser.storage.local.get(null);
  await browser.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('plan:')));
  msg.textContent = 'Cache cleared';
};
