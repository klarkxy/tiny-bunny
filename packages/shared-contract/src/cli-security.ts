import type { FolderRef } from './conversation.js';
import type { ConversationId } from './realtime-chat.js';
import type { FolderGrant } from './settings.js';

export type CliPermissionMode =
  'default' | 'auto' | 'bypassPermissions' | 'acceptEdits' | 'off';
export type CliPermissionDecision = 'allowOnce' | 'allowAlways' | 'deny';
export interface CliPermissionModeState {
  readonly configured: CliPermissionMode;
  readonly effective: CliPermissionMode;
}
export interface CliPermissionOptions {
  readonly requestId: string;
  readonly allowAlwaysSupported: boolean;
}
export type CliPermissionRuleEffect = 'allow' | 'ask' | 'deny';
/** A workspace rule points to an existing authorized folder, not an arbitrary path or raw config pattern. */
export type CliPermissionRuleTarget =
  | { readonly kind: 'tool'; readonly toolName: string }
  | {
      readonly kind: 'folder';
      readonly toolName: string;
      readonly folderId: string;
    };
export interface CliPermissionRuleInput {
  readonly effect: CliPermissionRuleEffect;
  readonly target: CliPermissionRuleTarget;
}
export interface CliPermissionRule extends CliPermissionRuleInput {
  readonly id: string;
  readonly source: 'user' | 'workspace' | 'managed';
  readonly editable: boolean;
}
export interface CliPermissionRules {
  readonly revision: string;
  readonly rules: readonly CliPermissionRule[];
}
export type CliPermissionRuleChange = { readonly expectedRevision: string } & (
  | { readonly kind: 'create'; readonly rule: CliPermissionRuleInput }
  | {
      readonly kind: 'update';
      readonly id: string;
      readonly rule: CliPermissionRuleInput;
    }
  | { readonly kind: 'delete'; readonly id: string }
);

export type CliSandboxFilesystemMode =
  'read_only' | 'workspace_write' | 'delete_guard' | 'full_access';
export type CliSandboxNetworkMode = 'deny' | 'allow_all';
export interface CliSandboxConfig {
  readonly enabled: boolean;
  readonly filesystem: {
    readonly mode: CliSandboxFilesystemMode;
    readonly denyReadFolderIds: readonly string[];
    readonly denyWriteFolderIds: readonly string[];
  };
  readonly network: {
    readonly mode: CliSandboxNetworkMode;
    readonly deniedDomains: readonly string[];
  };
  readonly localAccess: 'open' | 'restricted';
}
/** Configured does not imply isolated. Only the adapter may assert effective enforcement. */
export type CliSandboxStatus = {
  readonly platform: string;
  readonly configured: CliSandboxConfig;
} & (
  | {
      readonly state: 'enforced';
      readonly backend: string;
      readonly effective: CliSandboxConfig;
    }
  | { readonly state: 'disabled' }
  | {
      readonly state: 'unsupported' | 'unavailable' | 'pending';
      readonly reason: string;
    }
);

export interface CliSecurityBridge {
  getPermissionMode(
    conversationId?: ConversationId,
  ): Promise<CliPermissionModeState>;
  setPermissionMode(
    mode: CliPermissionMode,
    conversationId?: ConversationId,
  ): Promise<CliPermissionModeState>;
  getPermissionOptions(requestId: string): Promise<CliPermissionOptions>;
  /** allowAlways is accepted only for a still-pending request that supports it. */
  replyPermission(
    requestId: string,
    decision: CliPermissionDecision,
  ): Promise<void>;
  listRules(): Promise<CliPermissionRules>;
  changeRule(input: CliPermissionRuleChange): Promise<CliPermissionRules>;
  grantFolder(
    folder: FolderRef,
    access: FolderGrant['access'],
  ): Promise<readonly FolderGrant[]>;
  revokeFolder(folderId: string): Promise<readonly FolderGrant[]>;
  getSandbox(): Promise<CliSandboxStatus>;
  configureSandbox(config: CliSandboxConfig): Promise<CliSandboxStatus>;
}
