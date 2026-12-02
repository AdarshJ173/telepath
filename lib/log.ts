// Tiny cross-context debug log. Every context forwards to the background, which keeps the last
// 600 lines (also persisted) so the popup can copy them. Also mirrors to the console.
const MAX = 600;
let lines: string[] = [];
let isBg = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function fmt(scope: string, args: unknown[]) {
  const t = new Date().toISOString().slice(11, 23);
  const body = args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  return `${t} [${scope}] ${body}`.slice(0, 1000);
}

export function initBgLog() {
  isBg = true;
  browser.storage.local.get('debugLog').then((r) => { lines = [...((r.debugLog as string[]) ?? []), ...lines].slice(-MAX); });
}

export function pushLine(line: string) {
  lines.push(line);
  if (lines.length > MAX) lines = lines.slice(-MAX);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => browser.storage.local.set({ debugLog: lines }), 400);
}

export function getLog() { return lines.join('\n'); }
export function clearLog() { lines = []; browser.storage.local.remove('debugLog'); }

export function log(scope: string, ...args: unknown[]) {
  const line = fmt(scope, args);
  console.log('[Telepath]', line);
  if (isBg) pushLine(line);
  else browser.runtime.sendMessage({ type: 'log', line }).catch(() => {});
}
