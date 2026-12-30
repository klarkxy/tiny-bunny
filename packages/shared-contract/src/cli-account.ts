import type { Timestamp } from './conversation.js';
import type { ModelRef } from './settings.js';

export type MiniMaxModelSource = 'token_plan' | 'minimax_api_key';
export type CliOAuthProvider = 'minimax' | 'codex';
export type CliOAuthState =
  | { readonly state: 'signed-out' }
  | {
      readonly state: 'authorizing';
      readonly attemptId: string;
      readonly interaction: 'browser' | 'manual';
      readonly expiresAt?: Timestamp;
    }
  | {
      readonly state: 'signed-in';
      readonly displayName?: string;
      readonly expiresAt?: Timestamp;
    }
  | {
      readonly state: 'expired' | 'cancelled' | 'failed' | 'unavailable';
      readonly reason?: string;
    };
export type CliOAuthStartInput =
  | {
      readonly provider: 'minimax';
      readonly region: 'cn' | 'global';
      readonly interaction: 'browser' | 'manual';
    }
  | { readonly provider: 'codex' };
export interface CliAccountStatus {
  readonly minimax: {
    readonly source: MiniMaxModelSource;
    readonly oauth: CliOAuthState;
    readonly apiKeySource: 'none' | 'saved' | 'environment';
  };
  readonly codex: CliOAuthState;
}

export type CliProviderProtocol =
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';
export interface CliModelOption extends ModelRef {
  readonly displayName: string;
  readonly variants?: readonly string[];
  readonly thinking?: {
    readonly efforts: readonly string[];
    readonly default?: string;
  };
  readonly contextLimit?: number;
  readonly inputKinds?: readonly ('text' | 'image' | 'video')[];
  readonly favorite?: boolean;
  readonly selected?: boolean;
  readonly selectedDetails?: {
    /** Empty string is an explicit variant off, distinct from omission. */
    readonly variant?: string;
    readonly thinking?: { readonly effort: string };
    readonly contextLimit?: number;
  };
}
export interface CliModelSelection extends ModelRef {
  /** Empty string is an explicit variant off, distinct from omission. */
  readonly variant?: string;
  readonly thinking?: { readonly effort: string };
  readonly contextLimit?: number;
}
export interface CliProviderPreset {
  readonly id: string;
  readonly name: string;
  readonly protocol: CliProviderProtocol;
  readonly baseUrl?: string;
}
/** Endpoint fields are credential-free; credentials and header values never appear in reads. */
export interface CliProviderSpec {
  readonly name: string;
  readonly protocol: CliProviderProtocol;
  readonly baseUrl: string;
  readonly enabled: boolean;
  readonly models: readonly {
    readonly id: string;
    readonly displayName?: string;
  }[];
}
export interface CliProviderView extends CliProviderSpec {
  readonly id: string;
  readonly revision: string;
  readonly keyConfigured: boolean;
}
export interface CliProviderDraft extends CliProviderSpec {
  /** Opaque, short-lived trusted credential edit; omission retains existing credentials. */
  readonly credentialEditId?: string;
}
export interface CliProviderUpdate {
  readonly expectedRevision: string;
  readonly provider: CliProviderDraft;
}
export interface CliProviderCandidate {
  readonly candidateId: string;
  readonly models: readonly {
    readonly id: string;
    readonly displayName?: string;
  }[];
}
export type CliProviderCandidateTarget =
  | { readonly kind: 'new' }
  | {
      readonly kind: 'existing';
      readonly providerId: string;
      readonly expectedRevision: string;
    };
export type CliProviderTestResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | 'unauthorized'
        | 'unreachable'
        | 'unsupported'
        | 'model-unavailable';
    };
export interface CliAdvisorState {
  readonly enabled: boolean;
  readonly model?: CliModelSelection;
}

export interface CliAccountBridge {
  getStatus(): Promise<CliAccountStatus>;
  setMiniMaxModelSource(source: MiniMaxModelSource): Promise<CliAccountStatus>;
  /** Open a trusted credential entry UI; it returns only a handle bound to this target. */
  beginCredentialEdit(
    target:
      | { readonly kind: 'minimax' }
      | {
          readonly kind: 'custom';
          readonly providerId?: string;
          readonly protocol: CliProviderProtocol;
          readonly baseUrl: string;
        },
  ): Promise<{ readonly credentialEditId: string } | undefined>;
  /** Main owns credential entry and never returns the key. */
  setMiniMaxApiKey(input: {
    readonly credentialEditId: string;
    readonly saveAndUse: boolean;
  }): Promise<CliAccountStatus>;
  removeMiniMaxApiKey(): Promise<CliAccountStatus>;
  /** Main owns the browser/manual flow (including URLs, authorization codes and tokens). */
  startOAuth(input: CliOAuthStartInput): Promise<CliOAuthState>;
  cancelOAuth(
    provider: CliOAuthProvider,
    attemptId: string,
  ): Promise<CliOAuthState>;
  logout(provider: CliOAuthProvider): Promise<CliOAuthState>;
  listProviderPresets(): Promise<readonly CliProviderPreset[]>;
  listProviders(): Promise<readonly CliProviderView[]>;
  createProvider(input: CliProviderDraft): Promise<CliProviderView>;
  updateProvider(
    id: string,
    input: CliProviderUpdate,
  ): Promise<CliProviderView>;
  deleteProvider(id: string, expectedRevision: string): Promise<void>;
  discoverProviderModels(
    target: CliProviderCandidateTarget,
    input: CliProviderDraft,
  ): Promise<CliProviderCandidate>;
  saveProviderCandidate(
    candidateId: string,
    target: CliProviderCandidateTarget,
    modelIds: readonly string[],
  ): Promise<CliProviderView>;
  testProvider(id: string, modelId?: string): Promise<CliProviderTestResult>;
  listModels(conversationId?: string): Promise<readonly CliModelOption[]>;
  selectModel(
    selection: CliModelSelection,
    conversationId?: string,
  ): Promise<CliModelSelection>;
  getAdvisor(): Promise<CliAdvisorState>;
  setAdvisorEnabled(enabled: boolean): Promise<CliAdvisorState>;
  selectAdvisor(model: CliModelSelection): Promise<CliAdvisorState>;
}
