// OpenRouter client: DAG planner, synthesizer, and audio transcription.
import type { Dag } from './types';

const URL = 'https://openrouter.ai/api/v1/chat/completions';

export interface LlmSettings {
  apiKey: string;
  plannerModel: string;
  sttModel: string;
}

export const DEFAULTS: LlmSettings = {
  apiKey: typeof __OPENROUTER_KEY__ === 'string' ? __OPENROUTER_KEY__ : '',
  plannerModel: 'deepseek/deepseek-v4.1-flash-1017',
  sttModel: 'assemblyai/universal-3-6-pro',
};

export async function getSettings(): Promise<LlmSettings> {
  const s = (await browser.storage.local.get('settings')).settings as Partial<LlmSettings> | undefined;
  return { ...DEFAULTS, ...Object.fromEntries(Object.entries(s ?? {}).filter(([, v]) => v)) };
}

async function chat(model: string, messages: unknown[], json: boolean, signal?: AbortSignal): Promise<string> {
  const s = await getSettings();
  if (!s.apiKey) throw new Error('No OpenRouter key: set it in the extension options or .env');
  const body: Record<string, unknown> = {
    model, messages, temperature: 0,
    provider: { sort: 'latency' },
    reasoning: { effort: 'low' },
  };
  if (json) body.response_format = { type: 'json_object' };
  const r = await fetch(URL, {
    method: 'POST', signal,
    headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'TenFingers' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`OpenRouter ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return j.choices?.[0]?.message?.content ?? '';
}

const PLANNER_SYSTEM = `You are the planner of a browser controller. Convert the user's command into a PARALLEL action graph (JSON DAG).
Output ONLY JSON: {"nodes":[...], "say": "<optional very short reply to show the user>"}.
Each node: {"id":"n1", "depends_on":["..."]?, "action": ..., ...params}. Nodes without dependencies run concurrently, so only add depends_on when a node truly needs another's result.

Actions:
- navigate {url, tab?, background?}       tab: "new" (default) | "active" | <tabId>
- search {query, engine?, tab?}            engine: google|youtube|github|amazon|wikipedia|reddit|perplexity|maps
- activate {tab}                           tab: <tabId>
- close {tab? | match?}                    match: fuzzy text over title/url, closes ALL matches
- reload|back|forward|duplicate|pin|unpin|mute|unmute {tab?|match?}
- group {match, title?}
- scroll {tab?, direction: up|down|top|bottom}
- click {tab?, target}                     target: {"index": N, "text": "visible label"} (always give both when known)
- type {tab?, target, text, submit?}       text may reference node outputs as $n2
- extract {tab?}                           returns the page as clean markdown (output usable by later nodes)
- synthesize {prompt}                      LLM writes text from depends_on outputs (reference them as $nX in prompt); output usable as $id
- wait_load {tab}                          wait until the tab finished loading
Tab references: numeric tabId from the tab list, "active", or "$nX" meaning the tab opened by node nX.
To act on a page you just opened: navigate (n1) -> wait_load {tab:"$n1"} -> extract/click {tab:"$n1"}.
Use element indexes from ACTIVE TAB ELEMENTS only for the active tab. For other tabs use target {"text": ...}.
If the command is a question answerable from the visible page, use extract then synthesize; put the answer in synthesize.
Prefer the fewest nodes. Never invent tab ids.`;

export async function plan(command: string, context: string, signal?: AbortSignal): Promise<Dag> {
  const s = await getSettings();
  const out = await chat(s.plannerModel, [
    { role: 'system', content: PLANNER_SYSTEM },
    { role: 'user', content: `${context}\n\nCOMMAND: ${command}` },
  ], true, signal);
  const j = JSON.parse(out.replace(/^```(?:json)?|```$/g, '').trim());
  if (!Array.isArray(j.nodes)) throw new Error('Planner returned no nodes');
  return j as Dag;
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
    method: 'POST',
    headers: { Authorization: `Bearer ${s.apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'TenFingers' },
    body: JSON.stringify({ model: s.sttModel, input_audio: { data: wavBase64, format: 'wav' } }),
  });
  if (!r.ok) throw new Error(`STT ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return String(j.text ?? '').trim().replace(/[.!?]+$/, '');
}
