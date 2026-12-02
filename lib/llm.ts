// OpenRouter client: planner step, synthesizer, transcription. Reasoning is always disabled for latency.
import type { Dag } from './types';
import { getSettings } from './settings';
import { PLANNER_SYSTEM, plannerUser } from './prompt';

const CHAT = 'https://openrouter.ai/api/v1/chat/completions';
const headers = (key: string) => ({ Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Telepath' });

async function chat(model: string, messages: unknown[], json: boolean, signal?: AbortSignal): Promise<string> {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('No OpenRouter key: set it in the Telepath popup');
  const body: Record<string, unknown> = {
    model, messages, temperature: 0, max_tokens: 2000,
    provider: { sort: 'latency' },
    reasoning: { enabled: false },
  };
  if (json) body.response_format = { type: 'json_object' };
  let r = await fetch(CHAT, { method: 'POST', signal, headers: headers(s.apiKey), body: JSON.stringify(body) });
  if (r.status === 400) {
    // Some models refuse reasoning:false; retry once with minimal effort instead of failing.
    const t = await r.text();
    if (!/reasoning/i.test(t)) throw new Error(`OpenRouter 400: ${t.slice(0, 200)}`);
    body.reasoning = { effort: 'minimal' };
    r = await fetch(CHAT, { method: 'POST', signal, headers: headers(s.apiKey), body: JSON.stringify(body) });
  }
  if (!r.ok) throw new Error(`OpenRouter ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return j.choices?.[0]?.message?.content ?? '';
}

export function parseJson(out: string): any {
  const a = out.indexOf('{'), b = out.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('Planner returned no JSON');
  return JSON.parse(out.slice(a, b + 1));
}

const ACTIONS = new Set(['navigate', 'search', 'close', 'activate', 'reload', 'back', 'forward', 'duplicate', 'pin', 'unpin',
  'mute', 'unmute', 'reopen', 'group', 'scroll', 'click', 'type', 'select', 'key', 'extract', 'synthesize', 'answer', 'look', 'hints', 'wait_load', 'wait', 'drag', 'media', 'sleep']);
/** "[42]" / " 42 " → "42"; "t19:45" kept. With `loose`, a letter prefix is also dropped ("n150" → "150"). */
const cleanRef = (v: unknown, loose = false) => {
  const str = String(v ?? '').trim().replace(/^\[|\]$/g, '');
  if (/^t\d+:\d+$/.test(str)) return str;
  // Element ids are numbers; models sometimes write "n14" / "#14" / "id14". Node names never belong in ids.
  const m = str.match(loose ? /^[a-z#]{0,2}(\d+)$/i : /^(?:n|#|id)?(\d+)$/i);
  return m ? m[1] : str;
};

/**
 * Repairs the shapes small models produce and gives every node a DETERMINISTIC id (its index), so a node
 * seen while streaming and the same node in the final JSON are recognised as one and never run twice.
 *   {"navigate":{"url":..}}            → {"action":"navigate","url":..}
 *   {"answer":{"text":..}}             → {"action":"answer","text":..}
 *   {"click":{"ids":[..]}}             → {"action":"click","ids":[..]}
 *   {"type":"el","text":..}            → {"action":"type",...}
 *   ids ["[42]","n7"], el "n150"       → "42", "7", "150"
 */
export function normalizeNode(raw: any, index: number): any {
  let n: any = { ...raw };
  if (!n.action) {
    // An action name used as a key. Skip 'key'/'type' (also field names) unless their value is an object.
    const key = Object.keys(n).find((k) => ACTIONS.has(k) && n[k] !== undefined && n[k] !== null && (typeof n[k] === 'object' || !['key', 'type', 'tab', 'text'].includes(k)));
    if (key) {
      const v = n[key]; delete n[key];
      // {"navigate":"https://.."} / {"answer":"hi"} / {"search":"cats"}: the value is the main argument.
      if (v && typeof v === 'object' && !Array.isArray(v)) n = { ...n, ...v, action: key };
      else {
        const main: Record<string, string> = { navigate: 'url', search: 'query', answer: 'text', synthesize: 'prompt', key: 'key', activate: 'tab', wait: 'for', extract: 'tab', scroll: 'direction', sleep: 'seconds' };
        n.action = key;
        if (Array.isArray(v) && key === 'click') n.ids = v;
        else if (v !== true && main[key]) n[main[key]] ??= v;
      }
    }
    else if (typeof n.type === 'string' && (ACTIONS.has(n.type) || n.type === 'el')) { n.action = n.type === 'el' ? 'type' : n.type; delete n.type; }
    else if (typeof n.answer === 'string') { n.action = 'answer'; n.text = n.answer; }
    else if (n.el !== undefined && n.text !== undefined) n.action = 'type';
    else if (n.ids || n.target) n.action = 'click';
    else if (n.url) n.action = 'navigate';
  }
  // ids: never strip letters ("n1" is the model naming a node, not element 1, so let it fail visibly)
  if (Array.isArray(n.ids)) n.ids = n.ids.map((x: unknown) => cleanRef(x)).filter((x: string) => x !== '');
  if (n.el !== undefined) n.el = cleanRef(n.el, true);
  if (n.action === 'type' && n.el === undefined && n.ids?.length) n.el = n.ids[0];
  n.id = String(n.id ?? `s${index}`);
  if (n.depends_on && !Array.isArray(n.depends_on)) n.depends_on = [n.depends_on];
  if (n.depends_on === null) delete n.depends_on;
  return n;
}

/**
 * Incrementally pulls complete objects out of the "nodes":[ ... ] array of a JSON document that is
 * still being streamed, so each action can start before the model finishes writing the rest.
 */
export class NodeStreamParser {
  private buf = '';
  private pos = -1;      // index just inside the nodes array, -1 = not found yet
  private depth = 0;
  private inStr = false;
  private esc = false;
  private objStart = -1;
  private scan = 0;
  private count = 0;
  constructor(private onNode: (n: any, index: number) => void) {}
  push(chunk: string) {
    this.buf += chunk;
    if (this.pos < 0) {
      const m = /"nodes"\s*:\s*\[/.exec(this.buf);
      if (!m) return;
      this.pos = this.scan = m.index + m[0].length;
    }
    for (let i = this.scan; i < this.buf.length; i++) {
      const c = this.buf[i];
      if (this.inStr) { if (this.esc) this.esc = false; else if (c === '\\') this.esc = true; else if (c === '"') this.inStr = false; continue; }
      if (c === '"') { this.inStr = true; continue; }
      if (c === '{') { if (this.depth === 0) this.objStart = i; this.depth++; }
      else if (c === '}') {
        this.depth--;
        if (this.depth === 0 && this.objStart >= 0) {
          try { this.onNode(JSON.parse(this.buf.slice(this.objStart, i + 1)), this.count); } catch { /* malformed: final parse handles it */ }
          this.count++;
          this.objStart = -1;
        }
      } else if (c === ']' && this.depth === 0) { this.pos = Number.MAX_SAFE_INTEGER; this.scan = this.buf.length; return; }
    }
    this.scan = this.buf.length;
  }
}

/** One planner turn, streamed and hedged.
 * `onNode` fires for each action as soon as it is fully generated.
 * If the primary model hasn't produced a token within HEDGE_MS, the same request is sent to a backup
 * model; whichever starts streaming first wins and the other is aborted (tail-latency insurance). */
const HEDGE_MS = 900;
export async function planStep(command: string, context: string, history: string, screenshot: string | undefined,
  signal: AbortSignal | undefined, onNode: (n: any) => void): Promise<Dag> {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('No OpenRouter key: set it in the Telepath popup');
  const text = plannerUser(command, context, history);
  const user = screenshot ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: screenshot } }] : text;
  const messages = [{ role: 'system', content: PLANNER_SYSTEM }, { role: 'user', content: user }];
  const models = [s.plannerModel, ...(s.hedgeModel && s.hedgeModel !== s.plannerModel ? [s.hedgeModel] : [])];

  return new Promise<Dag>((resolve, reject) => {
    let winner = -1, failures = 0;
    let hedge: ReturnType<typeof setTimeout> | undefined;
    const ctrls: AbortController[] = [];
    const errors: string[] = [];
    signal?.addEventListener('abort', () => { ctrls.forEach((c) => c.abort()); reject(new Error('aborted')); });
    const launch = (i: number) => {
      if (winner >= 0 || i >= models.length || ctrls[i]) return;
      const c = new AbortController(); ctrls[i] = c;
      streamOnce(s.apiKey, models[i], messages, c.signal,
        () => { // first token
          if (winner >= 0) return false;
          winner = i; clearTimeout(hedge);
          ctrls.forEach((o, j) => { if (j !== i) o?.abort(); });
          return true;
        },
        (n, idx) => { if (winner === i) onNode(normalizeNode(n, idx)); },
      ).then((dag) => { if (winner === i) resolve(dag); }, (e) => {
        if (winner === i) return reject(e);          // winner broke mid-stream
        if (winner >= 0) return;                     // loser aborted: expected
        errors.push(`${models[i]}: ${(e as Error).message}`);
        failures++;
        if (i + 1 < models.length && !ctrls[i + 1]) launch(i + 1); // failed fast: hedge immediately
        else if (failures >= ctrls.filter(Boolean).length) reject(new Error(errors.join(' | ')));
      });
    };
    hedge = setTimeout(() => launch(1), HEDGE_MS);
    launch(0);
  });
}

async function streamOnce(apiKey: string, model: string, messages: unknown[], signal: AbortSignal,
  onFirst: () => boolean, onNode: (n: any, index: number) => void): Promise<Dag> {
  const body: Record<string, unknown> = {
    model, messages, temperature: 0, max_tokens: 2000, stream: true,
    provider: { sort: 'latency' }, reasoning: { enabled: false }, response_format: { type: 'json_object' },
  };
  let r = await fetch(CHAT, { method: 'POST', signal, headers: headers(apiKey), body: JSON.stringify(body) });
  if (r.status === 400) {
    const t = await r.text();
    if (!/reasoning/i.test(t)) throw new Error(`OpenRouter 400: ${t.slice(0, 200)}`);
    body.reasoning = { effort: 'minimal' };
    r = await fetch(CHAT, { method: 'POST', signal, headers: headers(apiKey), body: JSON.stringify(body) });
  }
  if (!r.ok || !r.body) throw new Error(`OpenRouter ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const parser = new NodeStreamParser(onNode);
  let full = '', sse = '', first = true;
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sse += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = sse.indexOf('\n')) >= 0) {
      const line = sse.slice(0, nl).trim(); sse = sse.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let j: any;
      try { j = JSON.parse(data); } catch { continue; }
      if (j.error) throw new Error(j.error.message ?? 'stream error');
      const delta = j.choices?.[0]?.delta?.content;
      if (!delta) continue;
      if (first) { first = false; if (!onFirst()) { reader.cancel().catch(() => {}); throw new Error('lost hedge race'); } }
      full += delta; parser.push(delta);
    }
  }
  const dag = parseJson(full);
  dag.nodes = (Array.isArray(dag.nodes) ? dag.nodes : []).map((n: any, i: number) => normalizeNode(n, i));
  // {"answer":"..."} at the top level instead of an answer node: keep the reply instead of dropping it.
  const top = dag.answer ?? dag.say ?? dag.text;
  if (!dag.nodes.length && typeof top === 'string' && top.trim()) { dag.nodes = [{ id: 's0', action: 'answer', text: top }]; dag.done = true; }
  return dag as Dag;
}

/** Open the TLS connection to OpenRouter ahead of time (saves a handshake on the first real call). */
let lastWarm = 0;
export function prewarm() {
  if (Date.now() - lastWarm < 20000) return;
  lastWarm = Date.now();
  fetch('https://openrouter.ai/api/v1/models?warm=1', { method: 'HEAD', cache: 'no-store' }).catch(() => {});
}

export async function synthesize(prompt: string, signal?: AbortSignal): Promise<string> {
  const s = await getSettings();
  return chat(s.plannerModel, [
    { role: 'system', content: 'You help a user inside their browser. Be concise and direct. Output only the requested text, no preamble.' },
    { role: 'user', content: prompt },
  ], false, signal);
}

export async function transcribe(wavBase64: string): Promise<string> {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('No OpenRouter key');
  const r = await fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
    method: 'POST', headers: headers(s.apiKey),
    body: JSON.stringify({ model: s.sttModel, input_audio: { data: wavBase64, format: 'wav' } }),
  });
  if (!r.ok) throw new Error(`STT ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return String((await r.json()).text ?? '').trim();
}
