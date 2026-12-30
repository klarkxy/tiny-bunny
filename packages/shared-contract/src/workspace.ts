import type { InlineCard } from './cards.js';
import type {
  ArtifactFileStatus,
  ArtifactKind,
  ArtifactRef,
  ArtifactRole,
  BunnyState,
  ChatState,
  Source,
  Timestamp,
} from './conversation.js';
import type { AttachmentRef } from './realtime-chat.js';
import type { Settings } from './settings.js';

export interface TaskChildSession {
  readonly sessionId: string;
  readonly title: string;
  readonly agentName?: string;
  readonly state: Task['state'] | 'unknown';
  readonly updatedAt: Timestamp;
  readonly archived?: boolean;
  readonly readOnly: true;
}

export type TaskState =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface Task {
  id: string;
  title: string;
  label: string;
  state: TaskState;
  /** Omit for indeterminate work. Never synthesize a percentage. */
  progress?: { done: number; total: number; unit: string };
  updatedAt: Timestamp;
  sessionId?: string;
  artifacts: readonly ArtifactRef[];
  /** Space (Project) identifier for disambiguating same-name projects and filtering (#29). */
  spaceId?: string;
  /** Display name of the Space (Project), kept separate from spaceId. */
  spaceName?: string;
  /** Originating Bunny root session ID (survives segment turn-over). */
  assignerSessionId?: string;
  /** Native child sessions under a Supervisor assignment (shown inside Task Detail). */
  childSessions?: readonly TaskChildSession[];
  /** Whether native stop/cancel is currently allowed for this task (#29/#33). */
  canStop?: boolean;
  /** Background task sessions are strictly read-only for direct user input (#33). */
  readOnly?: true;
  /** Whether the underlying task session has been archived. */
  archived?: boolean;
  /** Explicitly true when native assignment state is unavailable (never fabricated). */
  stateUnknown?: boolean;
  /** Effective Worker profile ID resolved at dispatch time, when dispatched via Unified Worker routing. */
  resolvedProfileId?: string;
  /** Original requested Worker profile ID when controlled auto-fallback occurred. */
  fallbackFrom?: string;
}
export interface ActiveMiniAppArtifact {
  readonly artifactId: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly spaceId?: string;
  readonly spaceName?: string;
  /** Opaque Core-registered attachment handle for the exact verified deliverable (never a raw path). */
  readonly attachment?: AttachmentRef;
}
export type ArtifactOpenMode = 'miniapp' | 'system' | 'link' | 'unavailable';
export type ArtifactOpenResult =
  | {
      readonly mode: 'miniapp';
      readonly artifactId: string;
      readonly appId: string;
      readonly title: string;
      readonly kind?: ArtifactKind;
      readonly spaceId?: string;
      readonly spaceName?: string;
      /** Opaque Core-registered attachment handle bound to the exact verified deliverable file. */
      readonly attachment?: AttachmentRef;
    }
  | {
      readonly mode: 'link';
      readonly artifactId: string;
      readonly url: string;
      readonly title: string;
    }
  | {
      readonly mode: 'system';
      readonly artifactId: string;
      readonly title: string;
      readonly authorized: true;
    };
export interface LibraryItem extends ArtifactRef {
  kind: ArtifactKind;
  source: Source;
  summary: string;
  createdAt: Timestamp;
  appId?: string;
  role?: ArtifactRole;
  fileStatus?: ArtifactFileStatus;
  spaceId?: string;
  spaceName?: string;
  sessionId?: string;
  taskId?: string;
  /** Populated ONLY for `kind === 'link'` (http/https URLs). Never exposes raw local paths. */
  url?: string;
  extension?: string;
  openable?: ArtifactOpenMode;
  unavailableReason?: string;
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
  /** Specific verified deliverable handed off into this MiniApp session by stable artifactId (#50). */
  activeArtifact?: ActiveMiniAppArtifact;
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
