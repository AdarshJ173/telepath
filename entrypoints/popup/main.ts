import { getSettings, saveSettings, PLANNER_PRESETS, DEFAULTS } from '../../lib/settings';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const msg = $('msg');
const say = (t: string) => { msg.textContent = t; setTimeout(() => { if (msg.textContent === t) msg.textContent = ''; }, 1500); };

(async () => {
  const s = await getSettings();
  const stored = ((await browser.storage.local.get('settings')).settings ?? {}) as Record<string, string>;

  // indicator level
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=uiLevel]')) {
    r.checked = r.value === s.uiLevel;
    r.onchange = () => { saveSettings({ uiLevel: r.value as any }); say('Saved'); };
  }

  // planner model
  const sel = $<HTMLSelectElement>('plannerModel');
  for (const p of PLANNER_PRESETS) sel.add(new Option(p.label, p.id));
  sel.add(new Option('Custom…', '__custom'));
  const isPreset = PLANNER_PRESETS.some((p) => p.id === s.plannerModel);
  sel.value = isPreset ? s.plannerModel : '__custom';
  $('customWrap').hidden = isPreset;
  $<HTMLInputElement>('customModel').value = isPreset ? '' : s.plannerModel;
  sel.onchange = () => {
    $('customWrap').hidden = sel.value !== '__custom';
    if (sel.value !== '__custom') { saveSettings({ plannerModel: sel.value }); say('Saved'); }
  };
  $<HTMLInputElement>('customModel').onchange = (e) => { saveSettings({ plannerModel: (e.target as HTMLInputElement).value.trim() }); say('Saved'); };

  const stt = $<HTMLInputElement>('sttModel');
  stt.value = s.sttModel; stt.placeholder = DEFAULTS.sttModel;
  stt.onchange = () => { saveSettings({ sttModel: stt.value.trim() }); say('Saved'); };
  const key = $<HTMLInputElement>('apiKey');
  key.value = stored.apiKey ?? '';
  key.placeholder = DEFAULTS.apiKey ? 'using built-in key' : 'sk-or-…';
  key.onchange = () => { saveSettings({ apiKey: key.value.trim() }); say('Saved'); };

  // listening toggle
  const btn = $('listen'), lbl = $('listenLbl');
  const paint = (on: boolean) => { btn.setAttribute('aria-pressed', String(on)); lbl.textContent = on ? 'Listening' : 'Start listening'; };
  const st = await browser.runtime.sendMessage({ type: 'get-status' }).catch(() => ({ listening: false }));
  paint(!!st?.listening);
  btn.onclick = async () => {
    const on = btn.getAttribute('aria-pressed') !== 'true';
    await browser.runtime.sendMessage({ type: 'set-listening', on });
    paint(on);
  };

  // ---- one button: shortcuts + mic ----
  $('fixAll').onclick = async () => {
    const out = $('fixOut'); const lines: string[] = [];
    const cmds: any = (browser as any).commands;
    const want: Record<string, string> = { 'toggle-listening': 'Ctrl+Shift+Space', 'text-input': 'Alt+Shift+T' };
    if (cmds?.update) {
      for (const [name, shortcut] of Object.entries(want)) {
        try { await cmds.update({ name, shortcut }); lines.push(`✓ ${shortcut} → Telepath`); }
        catch (e) { lines.push(`✗ ${shortcut}: ${(e as Error).message}`); }
      }
    } else {
      // Chromium doesn't allow extensions to set their own shortcuts; open the page where it takes one click.
      browser.tabs.create({ url: 'chrome://extensions/shortcuts' });
      lines.push('Opened the shortcuts page: set Ctrl+Shift+Space and Alt+Shift+T for Telepath (scope: Global or Chrome).');
    }
    lines.push('✓ Websites can no longer intercept these keys (Telepath registers first on every page).');
    out.textContent = lines.join('\n') + '\nSetting up the microphone…';
    const r = await browser.runtime.sendMessage({ type: 'set-listening', on: true });
    paint(true);
    out.textContent = lines.join('\n') + (r?.ok ? '\n✓ Microphone on: Telepath is listening.' : '\nMicrophone: see the debug log below.');
    refreshLog();
  };

  // ---- debug log ----
  const refreshLog = async () => {
    const r = await browser.runtime.sendMessage({ type: 'get-log' }).catch(() => ({ log: '' }));
    $('logTail').textContent = (r?.log ?? '').split('\n').slice(-12).join('\n');
    return r?.log ?? '';
  };
  refreshLog(); setInterval(refreshLog, 1500);
  $('copyLog').onclick = async () => {
    const text = await refreshLog();
    await navigator.clipboard.writeText(text);
    $('logMsg').textContent = `Copied ${text.split('\n').length} lines`;
  };
  $('clearLog').onclick = async () => { await browser.runtime.sendMessage({ type: 'clear-log' }); refreshLog(); };

  $('mic').onclick = async () => { await browser.runtime.sendMessage({ type: 'set-listening', on: true }); paint(true); };
})();
