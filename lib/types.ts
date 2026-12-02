// Shared types for the TenFingers engine.

/** A reference to a tab: numeric id, "active", "new", "$nodeId" (tab produced by an earlier node), or a fuzzy match string "~gmail". */
export type TabRef = number | string;

/** An element target: index from the live DOM map, or visible text to fuzzy-match. */
export type Target = number | string | { index?: number; text?: string; frame?: number };

export type Action =
  | { action: 'navigate'; url: string; tab?: TabRef; background?: boolean }
  | { action: 'search'; query: string; engine?: string; tab?: TabRef; background?: boolean }
  | { action: 'close'; tab?: TabRef; match?: string; others?: boolean }
  | { action: 'activate'; tab: TabRef }
  | { action: 'reload' | 'back' | 'forward' | 'duplicate' | 'pin' | 'unpin' | 'mute' | 'unmute'; tab?: TabRef; match?: string }
  | { action: 'reopen' }
  | { action: 'group'; match: string; title?: string }
  | { action: 'scroll'; tab?: TabRef; direction: 'up' | 'down' | 'top' | 'bottom' }
  | { action: 'click'; tab?: TabRef; target: Target }
  | { action: 'type'; tab?: TabRef; target: Target; text: string; submit?: boolean }
  | { action: 'extract'; tab?: TabRef }
  | { action: 'synthesize'; prompt: string }
  | { action: 'hints'; tab?: TabRef }
  | { action: 'wait_load'; tab?: TabRef };

export type DagNode = Action & { id: string; depends_on?: string[] };
export interface Dag { nodes: DagNode[]; say?: string }

/** Compact element in the per-tab live DOM map. */
export interface IndexedEl {
  i: number;
  tag: string;
  role?: string;
  text: string;
  type?: string;
  href?: string;
  frame?: number;
}

export interface Progress {
  phase: 'routing' | 'planning' | 'running' | 'done' | 'error' | 'transcribing' | 'transcript';
  text?: string;
  done?: number;
  total?: number;
  ms?: number;
  source?: 'router' | 'cache' | 'llm';
}
