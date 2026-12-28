import type { ConversationId } from './realtime-chat.js';

export type CliMcpTransport = 'stdio' | 'http' | 'streamable-http' | 'sse';
export type CliMcpOrigin = 'user' | 'project' | 'plugin' | 'builtin';
export type CliMcpAuthState =
  | 'not-required'
  | 'not-connected'
  | 'authorizing'
  | 'connected'
  | 'expired'
  | 'failed'
  | 'unavailable';
export interface CliMcpServer {
  readonly id: string;
  readonly name: string;
  readonly transport: CliMcpTransport;
  readonly origin: CliMcpOrigin;
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly auth: CliMcpAuthState;
  readonly timeoutMs?: number;
}
/** Main-reviewed MCP config handle: no executable path, stdio env, or raw headers cross Shell IPC. */
export interface CliMcpServerEdit {
  readonly configEditId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly timeoutMs?: number;
}
export type CliMcpSessionOverride =
  | { readonly kind: 'inherit' }
  | { readonly kind: 'replace'; readonly serverIds: readonly string[] };
export interface CliMcpAuthAttempt {
  readonly state: CliMcpAuthState;
  readonly attemptId?: string;
}
export type CliMcpProbeResult =
  | { readonly state: 'connected'; readonly toolNames: readonly string[] }
  | { readonly state: 'failed' | 'unavailable'; readonly reason: string };

export type CliPluginSource = 'marketplace' | 'local';
export interface CliPluginListing {
  readonly id: string;
  readonly name: string;
  readonly source: CliPluginSource;
  readonly description?: string;
  readonly version?: string;
}
export interface CliInstalledPlugin extends CliPluginListing {
  readonly state: 'enabled' | 'disabled' | 'needs-attention';
  readonly hasMiniApp: boolean;
}
export type CliPluginInstallInput =
  | { readonly source: 'marketplace'; readonly listingId: string }
  | { readonly source: 'local'; readonly listingId: string }
  | { readonly source: 'local'; readonly packageSelectionId: string };
export type CliSkillOrigin = 'builtin' | 'user' | 'workspace' | 'plugin';
export interface CliSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly origin: CliSkillOrigin;
  readonly enabled: boolean;
  readonly editable: boolean;
}
export interface CliSkillHubItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}
export type CliSkillHubCatalog =
  | { readonly state: 'available'; readonly items: readonly CliSkillHubItem[] }
  | { readonly state: 'disabled' | 'unavailable'; readonly reason: string };
export interface CliSkillPreview {
  readonly previewId: string;
  readonly name: string;
  readonly description: string;
  readonly sourceLabel: string;
}

export interface CliExtensionsBridge {
  listMcpServers(): Promise<readonly CliMcpServer[]>;
  getMcpServer(id: string): Promise<CliMcpServer>;
  /** Open a trusted editor. Main validates the source and returns an expiring edit handle. */
  beginMcpServerEdit(id?: string): Promise<CliMcpServerEdit | undefined>;
  createMcpServer(input: CliMcpServerEdit): Promise<CliMcpServer>;
  updateMcpServer(id: string, input: CliMcpServerEdit): Promise<CliMcpServer>;
  setMcpServerEnabled(id: string, enabled: boolean): Promise<CliMcpServer>;
  deleteMcpServer(id: string): Promise<void>;
  probeMcpServer(id: string): Promise<CliMcpProbeResult>;
  getSessionMcp(conversationId: ConversationId): Promise<CliMcpSessionOverride>;
  setSessionMcp(
    conversationId: ConversationId,
    input: CliMcpSessionOverride,
  ): Promise<CliMcpSessionOverride>;
  getMcpAuth(id: string): Promise<CliMcpAuthAttempt>;
  /** Main owns the OAuth URL/callback and optional manual authorization code. */
  startMcpAuth(id: string): Promise<CliMcpAuthAttempt>;
  cancelMcpAuth(id: string, attemptId: string): Promise<CliMcpAuthAttempt>;
  clearMcpAuth(id: string): Promise<CliMcpAuthAttempt>;
  listMarketplacePlugins(): Promise<readonly CliPluginListing[]>;
  listLocalPlugins(): Promise<readonly CliPluginListing[]>;
  listInstalledPlugins(): Promise<readonly CliInstalledPlugin[]>;
  pickLocalPlugin(): Promise<
    { readonly packageSelectionId: string; readonly name: string } | undefined
  >;
  installPlugin(input: CliPluginInstallInput): Promise<CliInstalledPlugin>;
  setPluginEnabled(id: string, enabled: boolean): Promise<CliInstalledPlugin>;
  uninstallPlugin(id: string): Promise<void>;
  refreshPlugins(): Promise<readonly CliInstalledPlugin[]>;
  listSkills(conversationId?: ConversationId): Promise<readonly CliSkill[]>;
  setSkillEnabled(id: string, enabled: boolean): Promise<CliSkill>;
  listSkillHub(query?: string): Promise<CliSkillHubCatalog>;
  /** A remote URL is supplemental to catalog item IDs; local path input is not supported. */
  previewSkill(
    source: { readonly catalogId: string } | { readonly url: string },
  ): Promise<CliSkillPreview>;
  installSkill(previewId: string): Promise<CliSkill>;
}
