// Shared types for the Telepath engine.

/** A reference to a tab: numeric id, "active", "new", "$nodeId" (tab produced by an earlier node), or "~fuzzy". */
export type TabRef = number | string;

/** Element ref: number (focused pane) or "t<tabId>:<n>" (element in another visible pane). */
export type ElRef = number | string;

export type Action =
  | { action: 'navigate'; url: string; tab?: TabRef; background?: boolean }
  | { action: 'search'; query: string; engine?: string; tab?: TabRef; background?: boolean }
  | { action: 'close'; tab?: TabRef; match?: string; others?: boolean }
  | { action: 'activate'; tab: TabRef }
  | { action: 'reload' | 'back' | 'forward' | 'duplicate' | 'pin' | 'unpin' | 'mute' | 'unmute'; tab?: TabRef; match?: string }
  | { action: 'reopen' }
  | { action: 'group'; match: string; title?: string }
  | { action: 'scroll'; tab?: TabRef; direction: 'up' | 'down' | 'top' | 'bottom' }
  | { action: 'click'; tab?: TabRef; ids?: ElRef[]; target?: ElRef }
  | { action: 'type'; tab?: TabRef; el: ElRef; text: string; submit?: boolean }
  | { action: 'select'; tab?: TabRef; el: ElRef; option: string }
  | { action: 'key'; tab?: TabRef; key: string }
  | { action: 'extract'; tab?: TabRef }
  | { action: 'synthesize'; prompt: string }
  | { action: 'answer'; text: string }
  | { action: 'look' }
  | { action: 'hints'; tab?: TabRef }
  | { action: 'wait_load'; tab?: TabRef }
  | { action: 'wait'; tab?: TabRef; for?: string; gone?: string; ms?: number }
  | { action: 'drag'; tab?: TabRef; el: ElRef; points: [number, number][] }
  | { action: 'media'; tab?: TabRef; play?: boolean; rate?: number; seek?: number | string; mute?: boolean }
  | { action: 'sleep'; tab?: TabRef; seconds: number; until?: 'media_end' | 'media_stop' | 'navigate'; for?: string; gone?: string; reason?: string };

export type DagNode = Action & { id: string; depends_on?: string[] };
export interface Dag { nodes: DagNode[]; say?: string; done?: boolean; /** success criteria, stated on turn 1 */ goal?: string; /** what the page should show after these nodes */ expect?: string; /** router plan: on failure hand the command to the agent */ fallback?: boolean }

export type UiLevel = 'full' | 'minimal' | 'dot';

/** What the on-page indicator should show. */
export interface UiState {
  /** While sleeping: wake time (ms epoch). The orb shows a live countdown. */
  until?: number;
  level: UiLevel;
  /** off = hidden; listening = green; busy = yellow; error = red */
  phase: 'off' | 'listening' | 'busy' | 'error';
  /** Thinking-orb animation for the current stage. */
  orb?: 'working' | 'searching' | 'solving' | 'listening' | 'connecting' | 'weaving' | 'composing' | 'breathing' | 'shaping';
  text?: string;      // transcript / status (full level only)
  answer?: string;    // model answer (full level only)
}
