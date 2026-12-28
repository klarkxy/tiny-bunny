import type { InlineCard } from './cards.js';
import type {
  ArtifactRef,
  BunnyState,
  ChatState,
  Source,
  Timestamp,
} from './conversation.js';
import type { Settings } from './settings.js';

export interface Task {
  id: string;
  title: string;
  label: string;
  state: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped';
  /** Omit for indeterminate work. Never synthesize a percentage. */
  progress?: { done: number; total: number; unit: string };
  updatedAt: Timestamp;
  sessionId?: string;
  artifacts: readonly ArtifactRef[];
}
export interface LibraryItem extends ArtifactRef {
  kind: 'document' | 'table' | 'image' | 'file' | 'link';
  source: Source;
  summary: string;
  createdAt: Timestamp;
  appId?: string;
}
export interface MiniApp {
  id: string;
  name: string;
  purpose: string;
  category: string;
  state: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';
  lastUsedAt?: Timestamp;
  errorMessage?: string;
}
export type BoardTab = 'tasks' | 'library' | 'miniapps';
export interface Board {
  tasks: readonly Task[];
  library: readonly LibraryItem[];
  miniapps: readonly MiniApp[];
}

export interface PluginSelection {
  id: string;
  name: string;
  /** Active now versus staged for this app's next segment only. */
  active: boolean;
  selected: boolean;
  own: boolean;
}
export interface DetailState extends ChatState {
  source: { kind: 'miniapp'; appId: string };
  sessionId: string;
  plugins: readonly PluginSelection[];
  /** Unsent composer draft persisted in Core so closing/reopening the Shell preserves it (H5). */
  draft?: string;
}
export interface BackgroundNotice {
  id: string;
  at: Timestamp;
  text: string;
  target:
    | { kind: 'completed' | 'failed'; taskId: string }
    | { kind: 'request'; requestId: string };
}
export type ShellMode =
  { kind: 'bunny'; boardTab?: BoardTab } | { kind: 'miniapp'; appId: string };

/** Each app has at most one current detail context, independent of its open document. */
export interface ShellState {
  mode: ShellMode;
  bunny: BunnyState;
  board: Board;
  details: Readonly<Partial<Record<string, DetailState>>>;
  cards: readonly InlineCard[];
  notices: readonly BackgroundNotice[];
  settings: Settings;
}
