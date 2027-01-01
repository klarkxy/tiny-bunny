import type {
  CliAccountBridge,
  CliAccountStatus,
  CliAdvisorState,
  CliModelOption,
  CliModelSelection,
  CliOAuthProvider,
  CliOAuthState,
  CliProviderCandidate,
  CliProviderCandidateTarget,
  CliProviderDraft,
  CliProviderPreset,
  CliProviderProtocol,
  CliProviderTestResult,
  CliProviderView,
  MiniMaxModelSource,
} from '@tiny-bunny/shared-contract';
import {
  Check,
  KeyRound,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ConfirmAlertDialog } from './components/ConfirmAlertDialog';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from './components/ui/select';
import {
  COPY_GLOSSARY,
  formatUserFacingError,
  isOfflineRuntimeUnavailableError,
} from './lib/copy';
import { MotionSwitchPill } from './lib/motion';

const PRESET_PLACEHOLDER_SENTINEL = '__preset_placeholder__';
const EFFORT_DEFAULT_SENTINEL = '__effort_default__';
const ADVISOR_NONE_SENTINEL = '__advisor_none__';

const PROTOCOL_LABELS: Record<CliProviderProtocol, string> = {
  'openai-completions': 'OpenAI 兼容（对话）',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic 兼容',
  'google-generative-ai': 'Google Gemini',
};

const ALL_PROTOCOLS: readonly CliProviderProtocol[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
];

const MIN_CONTEXT_LIMIT = 1024;
const CONTEXT_LIMIT_STEP = 1024;

function encodeModelKey(providerId: string, modelId: string): string {
  return `${encodeURIComponent(providerId)}:${encodeURIComponent(modelId)}`;
}

function decodeModelKey(
  raw: string,
): { providerId: string; modelId: string } | undefined {
  const idx = raw.indexOf(':');
  if (idx <= 0) return undefined;
  try {
    const providerId = decodeURIComponent(raw.slice(0, idx));
    const modelId = decodeURIComponent(raw.slice(idx + 1));
    if (!providerId || !modelId) return undefined;
    return { providerId, modelId };
  } catch {
    return undefined;
  }
}

function formatContextLimit(limit?: number): string {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)
    return '';
  if (limit >= 1_000_000)
    return `${(limit / 1_000_000).toFixed(limit % 1_000_000 === 0 ? 0 : 1)}M`;
  if (limit >= 1_000) return `${Math.round(limit / 1_000)}K`;
  return String(limit);
}

function formatOAuthSummary(oauth: CliOAuthState): {
  text: string;
  tone: 'ok' | 'busy' | 'warn' | 'muted';
} {
  switch (oauth.state) {
    case 'signed-in':
      return {
        text: oauth.displayName ? `已登录（${oauth.displayName}）` : '已登录',
        tone: 'ok',
      };
    case 'authorizing':
      return {
        text:
          oauth.interaction === 'manual'
            ? '请在安全窗口完成网页授权并确认…'
            : '等待浏览器完成授权…',
        tone: 'busy',
      };
    case 'expired':
      return { text: oauth.reason || '登录已过期，请重新登录', tone: 'warn' };
    case 'cancelled':
      return { text: '已取消本次登录', tone: 'muted' };
    case 'failed':
      return { text: oauth.reason || '登录未成功，请稍后重试', tone: 'warn' };
    case 'unavailable':
      return {
        text: oauth.reason || '当前环境暂不支持此登录方式',
        tone: 'muted',
      };
    case 'signed-out':
      return { text: '未登录', tone: 'muted' };
  }
}

function formatProviderTestResult(result: CliProviderTestResult): {
  ok: boolean;
  text: string;
} {
  if (result.ok) return { ok: true, text: '连接正常，可以正常调用' };
  switch (result.code) {
    case 'unauthorized':
      return { ok: false, text: '鉴权未通过，请检查密钥是否有效' };
    case 'unreachable':
      return { ok: false, text: '无法连接到接口地址，请检查网络或地址' };
    case 'unsupported':
      return { ok: false, text: '当前接口不支持所选协议' };
    case 'model-unavailable':
      return { ok: false, text: '接口可达，但当前模型名称不可用' };
  }
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/credential|密钥录入/iu.test(msg)) return false;
  return /409|PROVIDER_REVISION_CONFLICT|expectedRevision|\brevision\b|版本冲突|版本已变化|版本已过期/iu.test(
    msg,
  );
}

function toModelScopeKey(
  scope: 'global' | 'conversation',
  conversationId?: string,
): string {
  return scope === 'conversation' && conversationId
    ? `conv:${conversationId}`
    : 'global';
}

function parseModelsText(
  raw: string,
  preservedById?: Readonly<
    Record<string, { readonly id: string; readonly displayName?: string }>
  >,
): { id: string; displayName?: string }[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，\n]/u)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ).map((id) => {
    const existing = preservedById?.[id];
    return existing?.displayName
      ? { id, displayName: existing.displayName }
      : { id };
  });
}

function providerFeedbackKey(providerId: string, revision: string): string {
  return `${providerId}@${revision}`;
}

function deriveDraftFromModelOption(model?: CliModelOption): {
  variant: 'default' | 'off' | string;
  effort: string;
  contextLimit: string;
} {
  if (!model) {
    return { variant: 'default', effort: '', contextLimit: '' };
  }
  const details = model.selectedDetails;
  let variant: 'default' | 'off' | string = 'default';
  if (details && details.variant !== undefined) {
    variant = details.variant === '' ? 'off' : details.variant;
  }
  // Only populate explicitly selected overrides; leave inherited defaults empty so re-applying doesn't pin them.
  const effort = details?.thinking?.effort ?? '';
  const limitValue = details?.contextLimit;
  const contextLimit =
    typeof limitValue === 'number' &&
    Number.isFinite(limitValue) &&
    limitValue > 0
      ? String(limitValue)
      : '';
  return { variant, effort, contextLimit };
}

interface ProviderEditorState {
  readonly mode: 'new' | 'edit';
  readonly providerId?: string;
  readonly expectedRevision?: string;
  readonly staleConflict?: boolean;
  readonly name: string;
  readonly protocol: CliProviderProtocol;
  readonly baseUrl: string;
  readonly enabled: boolean;
  readonly modelsText: string;
  readonly originalModelsById: Readonly<
    Record<string, { readonly id: string; readonly displayName?: string }>
  >;
  readonly keyConfigured: boolean;
  readonly credentialEditId?: string;
}

export interface CliAccountPanelProps {
  readonly cliAccount: CliAccountBridge;
  readonly visible: boolean;
  readonly activeConversationId?: string;
  readonly showAdvisor?: boolean;
  readonly modelsRefreshSeq?: number;
  readonly onNotify?: (message: string) => void;
  readonly onAccountUpdated?: () => void;
}

export function CliAccountPanel({
  cliAccount,
  visible,
  activeConversationId,
  showAdvisor = false,
  modelsRefreshSeq = 0,
  onNotify,
  onAccountUpdated,
}: CliAccountPanelProps) {
  const minimaxSourcePillId = useId();
  const modelScopePillId = useId();
  const [loading, setLoading] = useState(false);
  const [offlineRuntime, setOfflineRuntime] = useState(false);
  const [status, setStatus] = useState<CliAccountStatus>();
  const [presets, setPresets] = useState<readonly CliProviderPreset[]>([]);
  const [providers, setProviders] = useState<readonly CliProviderView[]>([]);
  const [models, setModels] = useState<readonly CliModelOption[]>([]);
  const [advisor, setAdvisor] = useState<CliAdvisorState>({ enabled: false });
  const [banner, setBanner] = useState<{
    readonly ok: boolean;
    readonly text: string;
    readonly tone?: 'ok' | 'error' | 'info';
  } | null>(null);

  // MiniMax login controls
  const [mmRegion, setMmRegion] = useState<'cn' | 'global'>('cn');
  const [mmInteraction, setMmInteraction] = useState<'browser' | 'manual'>(
    'browser',
  );
  const [mmSaveAndUse, setMmSaveAndUse] = useState(true);
  const [accountBusy, setAccountBusy] = useState(false);

  // Provider editor + candidate discovery + delete confirmation
  const [editor, setEditor] = useState<ProviderEditorState | null>(null);
  const [editorBusy, setEditorBusy] = useState(false);
  const [candidate, setCandidate] = useState<CliProviderCandidate | null>(null);
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<
    readonly string[]
  >([]);
  const [testingProviderKey, setTestingProviderKey] = useState<string>();
  const [testFeedback, setTestFeedback] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<{
    readonly id: string;
    readonly revision: string;
    readonly name: string;
  }>();

  // Model detail selection (scoped to global or activeConversationId)
  const [modelScope, setModelScope] = useState<'global' | 'conversation'>(
    'global',
  );
  const [loadedScopeKey, setLoadedScopeKey] = useState<string | null>(null);
  const loadedScopeKeyRef = useRef<string | null>(loadedScopeKey);
  loadedScopeKeyRef.current = loadedScopeKey;
  const [modelsLoadError, setModelsLoadError] = useState<string | null>(null);
  const [selectedModelKey, setSelectedModelKey] = useState('');
  const [variantChoice, setVariantChoice] = useState<
    'default' | 'off' | string
  >('default');
  const [effortChoice, setEffortChoice] = useState('');
  const [contextLimitDraft, setContextLimitDraft] = useState('');
  const [applyingModel, setApplyingModel] = useState(false);
  const [advisorBusy, setAdvisorBusy] = useState(false);

  const currentScopeKey = toModelScopeKey(modelScope, activeConversationId);
  const refreshSeqRef = useRef(0);
  const modelsLoadSeqRef = useRef(0);
  const advisorMutationSeqRef = useRef(0);
  const modelDraftDirtyRef = useRef(false);
  const selectedModelKeyRef = useRef(selectedModelKey);
  selectedModelKeyRef.current = selectedModelKey;
  const providersRef = useRef<readonly CliProviderView[]>(providers);
  providersRef.current = providers;
  const modelScopeRef = useRef<'global' | 'conversation'>(modelScope);
  modelScopeRef.current = modelScope;
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;
  const activeScopeKeyRef = useRef(currentScopeKey);
  activeScopeKeyRef.current = currentScopeKey;

  const resetModelSelectionDraft = useCallback(() => {
    setLoadedScopeKey(null);
    setModelsLoadError(null);
    setSelectedModelKey('');
    setVariantChoice('default');
    setEffortChoice('');
    setContextLimitDraft('');
    modelDraftDirtyRef.current = false;
  }, []);

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text });
      onNotify?.(text);
    },
    [onNotify],
  );

  const applyModelsCatalog = useCallback(
    (
      nextModels: readonly CliModelOption[],
      targetScopeKey: string,
      options?: { readonly preserveDraft?: boolean },
    ) => {
      setModels(nextModels);
      setLoadedScopeKey(targetScopeKey);
      setModelsLoadError(null);
      const preserveDraft =
        Boolean(options?.preserveDraft) && modelDraftDirtyRef.current;
      const currentKey = selectedModelKeyRef.current;
      const existingMatch = currentKey
        ? nextModels.find(
            (m) => encodeModelKey(m.providerId, m.modelId) === currentKey,
          )
        : undefined;
      if (preserveDraft && existingMatch) {
        return;
      }
      const effectiveSelected =
        nextModels.find((m) => m.selected) ?? existingMatch ?? nextModels[0];
      const nextKey = effectiveSelected
        ? encodeModelKey(
            effectiveSelected.providerId,
            effectiveSelected.modelId,
          )
        : '';
      setSelectedModelKey(nextKey);
      const nextDraft = deriveDraftFromModelOption(effectiveSelected);
      setVariantChoice(nextDraft.variant);
      setEffortChoice(nextDraft.effort);
      setContextLimitDraft(nextDraft.contextLimit);
      modelDraftDirtyRef.current = false;
    },
    [],
  );

  const loadModelsForScope = useCallback(
    async (
      scope: 'global' | 'conversation',
      options?: {
        readonly preserveDraft?: boolean;
        readonly conversationIdOverride?: string;
      },
    ) => {
      const targetConvId =
        scope === 'conversation'
          ? (options?.conversationIdOverride ?? activeConversationIdRef.current)
          : undefined;
      const targetScopeKey = toModelScopeKey(scope, targetConvId);
      const seq = ++modelsLoadSeqRef.current;
      if (!options?.preserveDraft) {
        resetModelSelectionDraft();
      } else {
        setModelsLoadError(null);
      }
      try {
        const nextModels = await cliAccount.listModels(targetConvId);
        if (
          seq !== modelsLoadSeqRef.current ||
          activeScopeKeyRef.current !== targetScopeKey
        )
          return;
        applyModelsCatalog(nextModels, targetScopeKey, options);
        setOfflineRuntime(false);
        setBanner((prev) => (prev?.tone === 'info' ? null : prev));
      } catch (err) {
        if (
          seq !== modelsLoadSeqRef.current ||
          activeScopeKeyRef.current !== targetScopeKey
        )
          return;
        if (isOfflineRuntimeUnavailableError(err)) {
          setOfflineRuntime(true);
          if (
            options?.preserveDraft &&
            modelDraftDirtyRef.current &&
            loadedScopeKeyRef.current === targetScopeKey
          ) {
            setBanner({
              ok: true,
              tone: 'info',
              text: COPY_GLOSSARY.offlineRuntimeCalmHint,
            });
            return;
          }
          applyModelsCatalog([], targetScopeKey, { preserveDraft: false });
          return;
        }
        const msg = formatUserFacingError(
          err,
          '读取当前范围的模型配置失败，请重试',
        );
        setLoadedScopeKey(null);
        setModelsLoadError(msg);
        setBanner({ ok: false, text: msg });
      }
    },
    [cliAccount, applyModelsCatalog, resetModelSelectionDraft],
  );

  const refreshAll = useCallback(
    async (options?: { readonly preserveModelDraft?: boolean }) => {
      const seq = ++refreshSeqRef.current;
      const modelsSeq = ++modelsLoadSeqRef.current;
      const startAdvisorSeq = advisorMutationSeqRef.current;
      const scope = modelScopeRef.current;
      const targetConvId =
        scope === 'conversation' ? activeConversationIdRef.current : undefined;
      const targetScopeKey = toModelScopeKey(scope, targetConvId);
      if (!options?.preserveModelDraft) {
        resetModelSelectionDraft();
      }
      setLoading(true);
      try {
        const [
          nextStatus,
          nextPresets,
          nextProviders,
          nextModels,
          nextAdvisor,
        ] = await Promise.all([
          cliAccount.getStatus(),
          cliAccount.listProviderPresets(),
          cliAccount.listProviders(),
          cliAccount.listModels(targetConvId),
          showAdvisor ? cliAccount.getAdvisor() : Promise.resolve(null),
        ]);
        if (seq !== refreshSeqRef.current) return;
        setOfflineRuntime(false);
        setBanner((prev) => (prev?.tone === 'info' ? null : prev));
        setStatus(nextStatus);
        setPresets(nextPresets);
        setProviders(nextProviders);
        if (
          modelsSeq === modelsLoadSeqRef.current &&
          activeScopeKeyRef.current === targetScopeKey
        ) {
          applyModelsCatalog(nextModels, targetScopeKey, {
            preserveDraft: options?.preserveModelDraft ?? false,
          });
        }
        if (nextAdvisor && advisorMutationSeqRef.current === startAdvisorSeq) {
          setAdvisor(nextAdvisor);
        }
      } catch (err) {
        if (seq !== refreshSeqRef.current) return;
        if (isOfflineRuntimeUnavailableError(err)) {
          setOfflineRuntime(true);
          if (
            options?.preserveModelDraft &&
            modelDraftDirtyRef.current &&
            loadedScopeKeyRef.current === targetScopeKey
          ) {
            setBanner({
              ok: true,
              tone: 'info',
              text: COPY_GLOSSARY.offlineRuntimeCalmHint,
            });
            return;
          }
          setBanner(null);
          if (
            modelsSeq === modelsLoadSeqRef.current &&
            activeScopeKeyRef.current === targetScopeKey
          ) {
            applyModelsCatalog([], targetScopeKey, { preserveDraft: false });
          }
          return;
        }
        const msg = formatUserFacingError(
          err,
          '读取账号与模型信息失败，请稍后重试',
        );
        if (
          modelsSeq === modelsLoadSeqRef.current &&
          activeScopeKeyRef.current === targetScopeKey
        ) {
          setLoadedScopeKey(null);
          setModelsLoadError(msg);
        }
        setBanner({ ok: false, text: msg });
      } finally {
        if (seq === refreshSeqRef.current) setLoading(false);
      }
    },
    [cliAccount, showAdvisor, applyModelsCatalog, resetModelSelectionDraft],
  );

  // Reset scope to global if no conversation is active.
  useEffect(() => {
    if (!activeConversationId && modelScope === 'conversation') {
      setModelScope('global');
      activeScopeKeyRef.current = 'global';
      resetModelSelectionDraft();
    }
  }, [activeConversationId, modelScope, resetModelSelectionDraft]);

  // Load fresh state whenever settings opens (never preserve stale model draft across opens).
  useEffect(() => {
    if (!visible) return;
    modelDraftDirtyRef.current = false;
    void refreshAll({ preserveModelDraft: false });
  }, [visible, refreshAll]);

  // When switching active conversation while in conversation scope, reload that conversation's model.
  useEffect(() => {
    if (!visible || modelScope !== 'conversation') return;
    void loadModelsForScope('conversation', {
      preserveDraft: false,
      conversationIdOverride: activeConversationId,
    });
  }, [visible, modelScope, activeConversationId, loadModelsForScope]);

  const lastModelsRefreshSeqRef = useRef(modelsRefreshSeq);

  // Refresh the visible model catalog when Bunny's role model changes in Settings below.
  // Clear dirty draft flag only when the user has not edited away from the currently active model
  // (or when Bunny's global default was intentionally switched right below on the same page).
  useEffect(() => {
    if (!visible) return;
    if (modelsRefreshSeq === lastModelsRefreshSeqRef.current) return;
    lastModelsRefreshSeqRef.current = modelsRefreshSeq;
    const currentActive = models.find((m) => m.selected);
    const activeKey = currentActive
      ? encodeModelKey(currentActive.providerId, currentActive.modelId)
      : '';
    const activeDerived = deriveDraftFromModelOption(currentActive);
    const matchesActiveModel =
      selectedModelKeyRef.current === activeKey &&
      variantChoice === activeDerived.variant &&
      effortChoice === activeDerived.effort &&
      contextLimitDraft === activeDerived.contextLimit;
    if (matchesActiveModel) {
      modelDraftDirtyRef.current = false;
    }
    void loadModelsForScope(modelScope, {
      preserveDraft: true,
      conversationIdOverride: activeConversationId,
    });
  }, [
    visible,
    modelsRefreshSeq,
    modelScope,
    activeConversationId,
    loadModelsForScope,
    models,
    variantChoice,
    effortChoice,
    contextLimitDraft,
  ]);

  // Poll gently while either authorization flow is actively waiting.
  const isAuthorizing =
    status?.minimax.oauth.state === 'authorizing' ||
    status?.codex.state === 'authorizing';

  useEffect(() => {
    if (!visible || !isAuthorizing) return;
    const timer = window.setInterval(() => {
      void cliAccount
        .getStatus()
        .then((next) => {
          setStatus(next);
          if (
            next.minimax.oauth.state !== 'authorizing' &&
            next.codex.state !== 'authorizing'
          ) {
            void refreshAll({ preserveModelDraft: true });
            onAccountUpdated?.();
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [visible, isAuthorizing, cliAccount, refreshAll, onAccountUpdated]);

  const selectedModel = useMemo(
    () =>
      models.find(
        (m) => encodeModelKey(m.providerId, m.modelId) === selectedModelKey,
      ),
    [models, selectedModelKey],
  );

  const groupedModels = useMemo(() => {
    const groups = new Map<string, CliModelOption[]>();
    for (const model of models) {
      const list = groups.get(model.providerId) ?? [];
      list.push(model);
      groups.set(model.providerId, list);
    }
    return [...groups.entries()];
  }, [models]);

  function handleSelectModelKey(nextKey: string) {
    setSelectedModelKey(nextKey);
    const nextOption = models.find(
      (m) => encodeModelKey(m.providerId, m.modelId) === nextKey,
    );
    const nextDraft = deriveDraftFromModelOption(nextOption);
    setVariantChoice(nextDraft.variant);
    setEffortChoice(nextDraft.effort);
    setContextLimitDraft(nextDraft.contextLimit);
    modelDraftDirtyRef.current = true;
  }

  function handleSwitchModelScope(nextScope: 'global' | 'conversation') {
    if (nextScope === modelScope) return;
    const nextConvId =
      nextScope === 'conversation' ? activeConversationId : undefined;
    modelScopeRef.current = nextScope;
    activeScopeKeyRef.current = toModelScopeKey(nextScope, nextConvId);
    setModelScope(nextScope);
    void loadModelsForScope(nextScope, {
      preserveDraft: false,
      conversationIdOverride: nextConvId,
    });
  }

  async function handleSwitchMiniMaxSource(source: MiniMaxModelSource) {
    if (accountBusy) return;
    setAccountBusy(true);
    try {
      const next = await cliAccount.setMiniMaxModelSource(source);
      setStatus(next);
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      report(
        true,
        source === 'token_plan'
          ? '已切换为 MiniMax 订阅来源'
          : '已切换为 MiniMax 自备密钥',
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '切换 MiniMax 模型来源失败'));
    } finally {
      setAccountBusy(false);
    }
  }

  async function handleEditMiniMaxKey() {
    if (accountBusy) return;
    setAccountBusy(true);
    try {
      const handle = await cliAccount.beginCredentialEdit({ kind: 'minimax' });
      if (!handle) return;
      const next = await cliAccount.setMiniMaxApiKey({
        credentialEditId: handle.credentialEditId,
        saveAndUse: mmSaveAndUse,
      });
      setStatus(next);
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      report(
        true,
        mmSaveAndUse
          ? '已保存 MiniMax 自备密钥并启用'
          : '已保存 MiniMax 自备密钥（当前套餐来源保持不变）',
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '保存 MiniMax 密钥失败'));
    } finally {
      setAccountBusy(false);
    }
  }

  async function handleRemoveMiniMaxKey() {
    if (accountBusy) return;
    setAccountBusy(true);
    try {
      const next = await cliAccount.removeMiniMaxApiKey();
      setStatus(next);
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      report(
        true,
        next.minimax.apiKeySource === 'environment'
          ? '已删除本地保存的密钥（当前系统环境变量密钥仍生效）'
          : '已删除本地保存的 MiniMax 密钥',
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '删除 MiniMax 密钥失败'));
    } finally {
      setAccountBusy(false);
    }
  }

  async function handleStartOAuth(provider: CliOAuthProvider) {
    if (accountBusy) return;
    setAccountBusy(true);
    try {
      const nextState =
        provider === 'minimax'
          ? await cliAccount.startOAuth({
              provider: 'minimax',
              region: mmRegion,
              interaction: mmInteraction,
            })
          : await cliAccount.startOAuth({ provider: 'codex' });
      setStatus((prev) =>
        prev
          ? provider === 'minimax'
            ? { ...prev, minimax: { ...prev.minimax, oauth: nextState } }
            : { ...prev, codex: nextState }
          : prev,
      );
      if (nextState.state === 'signed-in') {
        await refreshAll({ preserveModelDraft: true });
        onAccountUpdated?.();
        report(
          true,
          `${provider === 'minimax' ? 'MiniMax' : 'Codex'} 登录成功`,
        );
      } else if (nextState.state === 'authorizing') {
        report(
          true,
          nextState.interaction === 'manual'
            ? '网页授权确认已提交，正在等待账号状态同步…'
            : '已打开浏览器授权页，请在浏览器完成登录',
        );
      } else if (nextState.state === 'cancelled') {
        report(true, '已取消登录');
      } else if (
        nextState.state === 'failed' ||
        nextState.state === 'unavailable'
      ) {
        report(false, nextState.reason || '登录未成功');
      }
    } catch (err) {
      report(false, formatUserFacingError(err, '发起登录失败'));
    } finally {
      setAccountBusy(false);
    }
  }

  async function handleCancelOAuth(
    provider: CliOAuthProvider,
    attemptId: string,
  ) {
    if (accountBusy) return;
    setAccountBusy(true);
    try {
      const nextState = await cliAccount.cancelOAuth(provider, attemptId);
      setStatus((prev) =>
        prev
          ? provider === 'minimax'
            ? { ...prev, minimax: { ...prev.minimax, oauth: nextState } }
            : { ...prev, codex: nextState }
          : prev,
      );
      if (nextState.state === 'signed-in') {
        await refreshAll({ preserveModelDraft: true });
        onAccountUpdated?.();
        report(true, '网页授权刚刚已完成，当前已保持登录状态');
      } else if (
        nextState.state === 'cancelled' ||
        nextState.state === 'signed-out'
      ) {
        report(true, '已取消正在进行的授权');
      } else if (nextState.state === 'authorizing') {
        report(false, '取消请求未立即生效，授权仍在进行中，请稍后重试');
      } else {
        report(false, nextState.reason || '本次授权状态已结束');
      }
    } catch (err) {
      report(false, formatUserFacingError(err, '取消授权失败'));
    } finally {
      setAccountBusy(false);
    }
  }

  async function handleLogout(provider: CliOAuthProvider) {
    if (accountBusy) return;
    setAccountBusy(true);
    try {
      const nextState = await cliAccount.logout(provider);
      setStatus((prev) =>
        prev
          ? provider === 'minimax'
            ? { ...prev, minimax: { ...prev.minimax, oauth: nextState } }
            : { ...prev, codex: nextState }
          : prev,
      );
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      const label = provider === 'minimax' ? 'MiniMax' : 'Codex';
      if (nextState.state === 'signed-in') {
        report(
          false,
          `${label} 退出登录未生效，当前仍处于已登录状态，请稍后重试`,
        );
      } else if (nextState.state === 'failed') {
        report(false, nextState.reason || `退出 ${label} 登录失败`);
      } else {
        report(true, `已退出 ${label} 登录`);
      }
    } catch (err) {
      report(false, formatUserFacingError(err, '退出登录失败'));
    } finally {
      setAccountBusy(false);
    }
  }

  function clearCandidateState() {
    setCandidate(null);
    setSelectedCandidateIds([]);
  }

  function openNewProviderEditor() {
    clearCandidateState();
    setEditor({
      mode: 'new',
      name: '',
      protocol: 'openai-completions',
      baseUrl: '',
      enabled: true,
      modelsText: '',
      originalModelsById: {},
      keyConfigured: false,
    });
  }

  function openEditProviderEditor(provider: CliProviderView) {
    clearCandidateState();
    const originalModelsById: Record<
      string,
      { readonly id: string; readonly displayName?: string }
    > = {};
    for (const model of provider.models) {
      originalModelsById[model.id] = model;
    }
    setEditor({
      mode: 'edit',
      providerId: provider.id,
      expectedRevision: provider.revision,
      staleConflict: false,
      name: provider.name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled,
      modelsText: provider.models.map((m) => m.id).join(', '),
      originalModelsById,
      keyConfigured: provider.keyConfigured,
    });
  }

  function applyPreset(presetId: string) {
    const preset = presets.find((p) => p.id === presetId);
    if (!preset) return;
    clearCandidateState();
    setEditor((prev) =>
      prev
        ? {
            ...prev,
            name: prev.name || preset.name,
            protocol: preset.protocol,
            baseUrl: preset.baseUrl ?? prev.baseUrl,
            credentialEditId: undefined,
          }
        : prev,
    );
  }

  async function handleEditorCredential() {
    if (!editor || editorBusy || editor.staleConflict) return;
    const trimmedUrl = editor.baseUrl.trim();
    if (!trimmedUrl) {
      report(false, '请先填写接口地址，再安全录入密钥');
      return;
    }
    setEditorBusy(true);
    try {
      const handle = await cliAccount.beginCredentialEdit({
        kind: 'custom',
        ...(editor.providerId ? { providerId: editor.providerId } : {}),
        protocol: editor.protocol,
        baseUrl: trimmedUrl,
      });
      if (!handle) return;
      // Any new credential invalidates previously discovered candidates bound to old credentials.
      clearCandidateState();
      setEditor((prev) =>
        prev ? { ...prev, credentialEditId: handle.credentialEditId } : prev,
      );
      report(true, '已安全录入密钥，点击保存或拉取模型即可生效');
    } catch (err) {
      report(false, formatUserFacingError(err, '录入密钥失败'));
    } finally {
      setEditorBusy(false);
    }
  }

  function buildEditorDraft(current: ProviderEditorState): CliProviderDraft {
    return {
      name: current.name.trim(),
      protocol: current.protocol,
      baseUrl: current.baseUrl.trim(),
      enabled: current.enabled,
      models: parseModelsText(current.modelsText, current.originalModelsById),
      ...(current.credentialEditId
        ? { credentialEditId: current.credentialEditId }
        : {}),
    };
  }

  function buildCandidateTarget(
    current: ProviderEditorState,
  ): CliProviderCandidateTarget {
    if (
      current.mode === 'edit' &&
      current.providerId &&
      current.expectedRevision
    ) {
      return {
        kind: 'existing',
        providerId: current.providerId,
        expectedRevision: current.expectedRevision,
      };
    }
    return { kind: 'new' };
  }

  async function handleRevisionConflictInEditor(message: string) {
    clearCandidateState();
    setEditor((prev) => {
      if (!prev) return prev;
      return prev.mode === 'edit'
        ? { ...prev, staleConflict: true, credentialEditId: undefined }
        : { ...prev, credentialEditId: undefined };
    });
    await refreshAll({ preserveModelDraft: true });
    report(false, message);
  }

  async function handleDiscoverModels() {
    if (!editor || editorBusy || editor.staleConflict) return;
    const draft = buildEditorDraft(editor);
    if (!draft.name || !draft.baseUrl) {
      report(false, '请先填写来源名称和接口地址');
      return;
    }
    const consumedCredentialId = editor.credentialEditId;
    setEditorBusy(true);
    try {
      const discovered = await cliAccount.discoverProviderModels(
        buildCandidateTarget(editor),
        draft,
      );
      setCandidate(discovered);
      setSelectedCandidateIds(discovered.models.slice(0, 8).map((m) => m.id));
      report(
        true,
        discovered.models.length > 0
          ? `已发现 ${discovered.models.length} 个可用模型，请勾选后保存`
          : '接口连接成功但未返回候选列表，请在下方填写模型名后点击「用已验证凭据保存」',
      );
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleRevisionConflictInEditor(
          '配置版本已过期，已刷新最新列表，请重新加载该来源后再拉取',
        );
      } else {
        report(false, formatUserFacingError(err, '拉取模型列表失败'));
      }
    } finally {
      if (consumedCredentialId) {
        setEditor((prev) =>
          prev && prev.credentialEditId === consumedCredentialId
            ? { ...prev, credentialEditId: undefined }
            : prev,
        );
      }
      setEditorBusy(false);
    }
  }

  async function handleSaveCandidate(overrideModelIds?: readonly string[]) {
    if (!editor || !candidate || editorBusy || editor.staleConflict) return;
    const modelIds = overrideModelIds ?? selectedCandidateIds;
    if (modelIds.length === 0) {
      report(false, '请至少选择一个或填写一个模型名称');
      return;
    }
    setEditorBusy(true);
    try {
      const saved = await cliAccount.saveProviderCandidate(
        candidate.candidateId,
        buildCandidateTarget(editor),
        modelIds,
      );
      clearCandidateState();
      setEditor(null);
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      report(
        true,
        `已保存模型来源「${saved.name}」（共 ${saved.models.length} 个模型）`,
      );
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleRevisionConflictInEditor(
          '配置版本已变化，原候选已失效，请重新加载最新配置后再保存',
        );
      } else {
        report(false, formatUserFacingError(err, '保存候选模型失败'));
      }
    } finally {
      setEditorBusy(false);
    }
  }

  async function handleSaveProvider() {
    if (!editor || editorBusy || editor.staleConflict) return;
    const draft = buildEditorDraft(editor);
    if (!draft.name || !draft.baseUrl) {
      report(false, '请填写来源名称和接口地址');
      return;
    }
    const consumedCredentialId = editor.credentialEditId;
    setEditorBusy(true);
    try {
      const saved =
        editor.mode === 'edit' && editor.providerId && editor.expectedRevision
          ? await cliAccount.updateProvider(editor.providerId, {
              expectedRevision: editor.expectedRevision,
              provider: draft,
            })
          : await cliAccount.createProvider(draft);
      clearCandidateState();
      setEditor(null);
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      report(true, `已保存模型来源「${saved.name}」`);
    } catch (err) {
      if (consumedCredentialId) {
        setEditor((prev) =>
          prev && prev.credentialEditId === consumedCredentialId
            ? { ...prev, credentialEditId: undefined }
            : prev,
        );
      }
      if (isRevisionConflictError(err)) {
        await handleRevisionConflictInEditor(
          '该来源已在别处更新，当前表单版本已过期，请点击「加载最新配置」后重试',
        );
      } else {
        report(false, formatUserFacingError(err, '保存模型来源失败'));
      }
    } finally {
      setEditorBusy(false);
    }
  }

  async function handleToggleProviderEnabled(provider: CliProviderView) {
    if (editorBusy) return;
    setEditorBusy(true);
    try {
      await cliAccount.updateProvider(provider.id, {
        expectedRevision: provider.revision,
        provider: {
          name: provider.name,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          enabled: !provider.enabled,
          models: provider.models,
        },
      });
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      report(true, `${provider.name} 已${provider.enabled ? '停用' : '启用'}`);
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await refreshAll({ preserveModelDraft: true });
        report(false, '来源版本已更新，已为你刷新列表');
      } else {
        report(false, formatUserFacingError(err, '切换启用状态失败'));
      }
    } finally {
      setEditorBusy(false);
    }
  }

  async function handleTestProvider(provider: CliProviderView) {
    if (testingProviderKey) return;
    const key = providerFeedbackKey(provider.id, provider.revision);
    const targetId = provider.id;
    const targetRev = provider.revision;
    setTestingProviderKey(key);
    try {
      const result = await cliAccount.testProvider(
        provider.id,
        provider.models[0]?.id,
      );
      const latest = providersRef.current.find((p) => p.id === targetId);
      if (!latest || latest.revision !== targetRev) {
        return;
      }
      const feedback = formatProviderTestResult(result);
      setTestFeedback((prev) => ({ ...prev, [key]: feedback }));
      report(feedback.ok, `${provider.name}：${feedback.text}`);
    } catch (err) {
      const latest = providersRef.current.find((p) => p.id === targetId);
      if (!latest || latest.revision !== targetRev) {
        return;
      }
      const text = formatUserFacingError(err, '连通测试失败');
      setTestFeedback((prev) => ({ ...prev, [key]: { ok: false, text } }));
      report(false, `${provider.name}：${text}`);
    } finally {
      setTestingProviderKey(undefined);
    }
  }

  const [deletingProviderId, setDeletingProviderId] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (!confirmDeleteTarget || deletingProviderId === confirmDeleteTarget.id) {
      return;
    }
    const matched = providers.find((p) => p.id === confirmDeleteTarget.id);
    if (!matched) {
      setConfirmDeleteTarget(undefined);
      report(false, `模型来源「${confirmDeleteTarget.name}」已被移除`);
      return;
    }
    if (matched.revision !== confirmDeleteTarget.revision) {
      setConfirmDeleteTarget(undefined);
      report(
        false,
        `模型来源「${matched.name}」版本已更新，请核对最新配置后再确认删除`,
      );
    }
  }, [providers, confirmDeleteTarget, deletingProviderId, report]);

  async function handleDeleteProvider(provider: CliProviderView) {
    if (editorBusy) return;
    setEditorBusy(true);
    setDeletingProviderId(provider.id);
    try {
      await cliAccount.deleteProvider(provider.id, provider.revision);
      setConfirmDeleteTarget(undefined);
      if (editor?.providerId === provider.id) {
        setEditor(null);
        clearCandidateState();
      }
      await refreshAll({ preserveModelDraft: true });
      onAccountUpdated?.();
      report(true, `已删除模型来源「${provider.name}」`);
    } catch (err) {
      if (isRevisionConflictError(err)) {
        setConfirmDeleteTarget(undefined);
        await refreshAll({ preserveModelDraft: true });
        report(false, '该来源版本已变化，已刷新列表，请再次确认删除');
      } else {
        report(false, formatUserFacingError(err, '删除模型来源失败'));
      }
    } finally {
      setDeletingProviderId(null);
      setEditorBusy(false);
    }
  }

  async function handleApplyModel() {
    if (!selectedModel || applyingModel) return;
    if (loadedScopeKey !== currentScopeKey || modelsLoadError) {
      report(false, '当前范围的模型配置尚未加载完成，请稍后重试');
      return;
    }
    const rawLimit = contextLimitDraft.trim();
    let validatedContextLimit: number | undefined;
    if (rawLimit.length > 0) {
      const parsed = Number(rawLimit);
      const maxLimit = selectedModel.contextLimit;
      if (!Number.isInteger(parsed) || parsed < MIN_CONTEXT_LIMIT) {
        report(false, `上下文上限需为不小于 ${MIN_CONTEXT_LIMIT} 的整数`);
        return;
      }
      if (typeof maxLimit === 'number' && parsed > maxLimit) {
        report(false, `上下文上限不能超过该模型支持的最大值 ${maxLimit}`);
        return;
      }
      if (parsed % CONTEXT_LIMIT_STEP !== 0 && parsed !== maxLimit) {
        report(
          false,
          `上下文上限请填写 ${CONTEXT_LIMIT_STEP} 的整数倍（或模型最大值 ${maxLimit ?? ''}）`,
        );
        return;
      }
      validatedContextLimit = parsed;
    }

    const capturedScope = modelScope;
    const capturedConvId =
      capturedScope === 'conversation' ? activeConversationId : undefined;
    const capturedScopeKey = toModelScopeKey(capturedScope, capturedConvId);

    setApplyingModel(true);
    try {
      const selection: CliModelSelection = {
        providerId: selectedModel.providerId,
        modelId: selectedModel.modelId,
        // Preserve explicit '' (thinking/variant off) distinct from omitted variant.
        ...(variantChoice === 'off'
          ? { variant: '' }
          : variantChoice !== 'default'
            ? { variant: variantChoice }
            : {}),
        ...(effortChoice ? { thinking: { effort: effortChoice } } : {}),
        ...(validatedContextLimit !== undefined
          ? { contextLimit: validatedContextLimit }
          : {}),
      };
      const applied = await cliAccount.selectModel(selection, capturedConvId);
      // Notify parent immediately after selectModel commits so Settings queues the refresh
      // barrier BEFORE any sibling role dropdown edit can submit stale Bunny roles.
      onAccountUpdated?.();
      if (activeScopeKeyRef.current === capturedScopeKey) {
        modelDraftDirtyRef.current = false;
        await loadModelsForScope(capturedScope, {
          preserveDraft: false,
          conversationIdOverride: capturedConvId,
        });
      }
      report(
        true,
        capturedConvId
          ? `当前对话已切换为 ${applied.modelId}`
          : `默认模型已切换为 ${applied.modelId}`,
      );
    } catch (err) {
      report(
        false,
        formatUserFacingError(err, '切换模型失败，请检查该来源配置'),
      );
    } finally {
      setApplyingModel(false);
    }
  }

  async function handleToggleAdvisor(enabled: boolean) {
    if (advisorBusy) return;
    setAdvisorBusy(true);
    try {
      const next = await cliAccount.setAdvisorEnabled(enabled);
      advisorMutationSeqRef.current += 1;
      setAdvisor(next);
      report(true, enabled ? '已开启独立顾问模型' : '已关闭独立顾问模型');
    } catch (err) {
      report(false, formatUserFacingError(err, '更新顾问开关失败'));
    } finally {
      setAdvisorBusy(false);
    }
  }

  async function handleSelectAdvisorModel(encoded: string) {
    const decoded = decodeModelKey(encoded);
    if (!decoded || advisorBusy) return;
    setAdvisorBusy(true);
    try {
      const next = await cliAccount.selectAdvisor(decoded);
      advisorMutationSeqRef.current += 1;
      setAdvisor(next);
      report(true, `顾问模型已设为 ${decoded.modelId}`);
    } catch (err) {
      report(false, formatUserFacingError(err, '设置顾问模型失败'));
    } finally {
      setAdvisorBusy(false);
    }
  }

  const mmOAuth = status ? formatOAuthSummary(status.minimax.oauth) : null;
  const codexOAuth = status ? formatOAuthSummary(status.codex) : null;
  const currentAdvisorKey = advisor.model
    ? encodeModelKey(advisor.model.providerId, advisor.model.modelId)
    : '';
  const manualEditorModelIds = editor
    ? parseModelsText(editor.modelsText, editor.originalModelsById).map(
        (m) => m.id,
      )
    : [];

  return (
    <div className="account-center">
      <div className="tb-section-label">
        <span>账号与模型来源</span>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={loading}
          onClick={() => void refreshAll({ preserveModelDraft: true })}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>{loading ? '刷新中…' : '刷新'}</span>
        </Button>
      </div>

      {banner && (
        <div
          className="account-banner"
          role="status"
          data-tone={banner.tone ?? (banner.ok ? 'ok' : 'error')}
        >
          <span>{banner.text}</span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="关闭提示"
            onClick={() => setBanner(null)}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      )}

      {/* 1 & 2. 模型来源分组（MiniMax 账号 + 自备密钥 + Codex 账号） */}
      <div className="tb-rows">
        <div className="tb-setting flex-col items-stretch gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-foreground">
                MiniMax 账号
              </div>
              <div className="text-xs text-muted-foreground">
                登录状态：
                <b className="font-medium" data-tone={mmOAuth?.tone ?? 'muted'}>
                  {mmOAuth?.text ?? (offlineRuntime ? '未登录' : '读取中…')}
                </b>
              </div>
            </div>
            {status && (
              <fieldset className="tb-seg" aria-label="MiniMax 模型来源">
                <Button
                  variant="ghost"
                  size="sm"
                  className="tb-seg-btn"
                  aria-pressed={status.minimax.source === 'token_plan'}
                  disabled={accountBusy}
                  onClick={() => void handleSwitchMiniMaxSource('token_plan')}
                >
                  {status.minimax.source === 'token_plan' && (
                    <MotionSwitchPill
                      layoutId={`${minimaxSourcePillId}-pill`}
                    />
                  )}
                  <span className="motion-switch-label">套餐登录</span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="tb-seg-btn"
                  aria-pressed={status.minimax.source === 'minimax_api_key'}
                  disabled={accountBusy}
                  onClick={() =>
                    void handleSwitchMiniMaxSource('minimax_api_key')
                  }
                >
                  {status.minimax.source === 'minimax_api_key' && (
                    <MotionSwitchPill
                      layoutId={`${minimaxSourcePillId}-pill`}
                    />
                  )}
                  <span className="motion-switch-label">自备密钥</span>
                </Button>
              </fieldset>
            )}
          </div>

          {status?.minimax.oauth.state === 'signed-in' ? (
            <div className="account-actions">
              <Button
                variant="ghost"
                size="sm"
                disabled={accountBusy}
                onClick={() => void handleLogout('minimax')}
              >
                <LogOut className="size-3.5" aria-hidden="true" />
                <span>退出登录</span>
              </Button>
            </div>
          ) : status?.minimax.oauth.state === 'authorizing' ? (
            <div className="account-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={accountBusy}
                onClick={() =>
                  void handleCancelOAuth(
                    'minimax',
                    status.minimax.oauth.state === 'authorizing'
                      ? status.minimax.oauth.attemptId
                      : '',
                  )
                }
              >
                取消本次授权
              </Button>
            </div>
          ) : (
            <div className="account-inline-controls">
              <Select
                value={mmRegion}
                disabled={accountBusy}
                onValueChange={(v) => setMmRegion(v as 'cn' | 'global')}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="MiniMax 区域"
                  className="w-28"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cn">国内版</SelectItem>
                  <SelectItem value="global">国际版</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={mmInteraction}
                disabled={accountBusy}
                onValueChange={(v) =>
                  setMmInteraction(v as 'browser' | 'manual')
                }
              >
                <SelectTrigger
                  size="sm"
                  aria-label="MiniMax 登录方式"
                  className="w-36"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="browser">浏览器登录</SelectItem>
                  <SelectItem value="manual">手动网页授权</SelectItem>
                </SelectContent>
              </Select>
              <Button
                variant="primary"
                size="sm"
                disabled={accountBusy}
                onClick={() => void handleStartOAuth('minimax')}
              >
                <LogIn className="size-3.5" aria-hidden="true" />
                <span>登录</span>
              </Button>
            </div>
          )}
        </div>

        <div className="tb-setting flex-col items-stretch gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium text-foreground">
                MiniMax 自备密钥
              </div>
              <div className="text-xs text-muted-foreground">
                {status?.minimax.apiKeySource === 'saved'
                  ? '已保存本地密钥'
                  : status?.minimax.apiKeySource === 'environment'
                    ? '环境变量生效中'
                    : '未配置'}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                variant="secondary"
                size="sm"
                disabled={accountBusy}
                onClick={() => void handleEditMiniMaxKey()}
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                <span>
                  {status?.minimax.apiKeySource === 'saved'
                    ? '更新密钥'
                    : '安全录入密钥'}
                </span>
              </Button>
              {status?.minimax.apiKeySource === 'saved' && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={accountBusy}
                  onClick={() => void handleRemoveMiniMaxKey()}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  <span>删除密钥</span>
                </Button>
              )}
            </div>
          </div>
          {status?.minimax.apiKeySource === 'environment' && (
            <p className="account-hint">
              当前检测到系统环境变量密钥生效，删除本地密钥不会清除环境变量。
            </p>
          )}
          <label className="account-check">
            <input
              type="checkbox"
              checked={mmSaveAndUse}
              disabled={accountBusy}
              onChange={(e) => setMmSaveAndUse(e.target.checked)}
            />
            <span>录入后同时切换为自备密钥来源</span>
          </label>
        </div>

        <div className="tb-setting">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-foreground">
                Codex 账号授权
              </span>
              <span
                className="text-xs text-muted-foreground"
                data-tone={codexOAuth?.tone ?? 'muted'}
              >
                {codexOAuth?.text ?? (offlineRuntime ? '未连接' : '读取中…')}
              </span>
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              独立账号授权，与自定义 OpenAI Responses 密钥互不影响。
            </div>
          </div>
          <div className="shrink-0">
            {status?.codex.state === 'signed-in' ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={accountBusy}
                onClick={() => void handleLogout('codex')}
              >
                <LogOut className="size-3.5" aria-hidden="true" />
                <span>断开连接</span>
              </Button>
            ) : status?.codex.state === 'authorizing' ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={accountBusy}
                onClick={() =>
                  void handleCancelOAuth(
                    'codex',
                    status.codex.state === 'authorizing'
                      ? status.codex.attemptId
                      : '',
                  )
                }
              >
                取消授权
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                disabled={accountBusy}
                onClick={() => void handleStartOAuth('codex')}
              >
                <LogIn className="size-3.5" aria-hidden="true" />
                <span>连接 Codex</span>
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* 3. 四协议自定义模型来源管理 */}
      <div className="tb-section-label">
        <span>自定义模型来源</span>
        <Button
          variant="secondary"
          size="sm"
          className="ml-auto"
          disabled={editorBusy}
          onClick={openNewProviderEditor}
        >
          <Plus className="size-3.5" aria-hidden="true" />
          <span>添加来源</span>
        </Button>
      </div>

      <div className="tb-card">
        <p className="account-hint">
          支持 OpenAI 对话、OpenAI Responses、Anthropic、Google Gemini
          四种协议；无 MiniMax 密钥时也可独立使用。
        </p>

        {providers.length === 0 ? (
          <p className="account-hint text-faint">
            还没有自定义模型来源，点击「添加来源」即可配置。
          </p>
        ) : (
          <div className="provider-list">
            {providers.map((provider) => {
              const fbKey = providerFeedbackKey(provider.id, provider.revision);
              const fb = testFeedback[fbKey];
              return (
                <div key={provider.id} className="provider-item">
                  <div className="provider-item-head">
                    <strong className="truncate text-sm text-foreground">
                      {provider.name}
                    </strong>
                    <Badge variant="secondary">
                      {PROTOCOL_LABELS[provider.protocol]}
                    </Badge>
                    <span className="ml-auto text-xs text-faint">
                      {provider.enabled ? '启用中' : '已停用'}
                    </span>
                  </div>
                  <span
                    className="truncate text-xs text-muted-foreground"
                    title={provider.baseUrl}
                  >
                    {provider.baseUrl} ·{' '}
                    {provider.keyConfigured ? '已配密钥' : '未配密钥'} ·{' '}
                    {provider.models.length} 个模型
                  </span>
                  {fb && (
                    <span
                      className={
                        fb.ok
                          ? 'text-xs text-success'
                          : 'text-xs text-destructive'
                      }
                    >
                      {fb.text}
                    </span>
                  )}
                  <div className="account-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={editorBusy}
                      onClick={() => void handleToggleProviderEnabled(provider)}
                    >
                      {provider.enabled ? '停用' : '启用'}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={Boolean(testingProviderKey)}
                      onClick={() => void handleTestProvider(provider)}
                    >
                      <ShieldCheck className="size-3.5" aria-hidden="true" />
                      <span>
                        {testingProviderKey === fbKey ? '测试中…' : '测通'}
                      </span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={editorBusy}
                      onClick={() => openEditProviderEditor(provider)}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={editorBusy}
                      onClick={() =>
                        setConfirmDeleteTarget({
                          id: provider.id,
                          revision: provider.revision,
                          name: provider.name,
                        })
                      }
                    >
                      删除
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {editor && (
          <div className="provider-editor">
            <div className="account-card-head">
              <strong>
                {editor.mode === 'new'
                  ? '新增模型来源'
                  : `编辑「${editor.name}」`}
              </strong>
              <Button
                variant="ghost"
                size="icon-xs"
                className="ml-auto"
                aria-label="关闭编辑表单"
                onClick={() => {
                  setEditor(null);
                  clearCandidateState();
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>

            {editor.staleConflict && (
              <div className="account-banner" role="alert" data-tone="error">
                <span>
                  该来源已在别处更新，当前表单版本已过期，请加载最新配置后再修改保存。
                </span>
                {editor.providerId && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const latest = providers.find(
                        (p) => p.id === editor.providerId,
                      );
                      if (latest) {
                        openEditProviderEditor(latest);
                      } else {
                        setEditor(null);
                        clearCandidateState();
                      }
                    }}
                  >
                    加载最新配置
                  </Button>
                )}
              </div>
            )}

            {editor.mode === 'new' && presets.length > 0 && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-muted-foreground">
                  快速预设
                </span>
                <Select
                  value={PRESET_PLACEHOLDER_SENTINEL}
                  disabled={editorBusy || editor.staleConflict}
                  onValueChange={(next) => {
                    if (next !== PRESET_PLACEHOLDER_SENTINEL) {
                      applyPreset(next);
                    }
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="快速预设"
                    className="w-56"
                  >
                    <SelectValue placeholder="选择预设模板…" />
                  </SelectTrigger>
                  <SelectContent align="end">
                    <SelectItem value={PRESET_PLACEHOLDER_SENTINEL} disabled>
                      选择预设模板…
                    </SelectItem>
                    {presets.map((preset) => (
                      <SelectItem key={preset.id} value={preset.id}>
                        {preset.name}（{PROTOCOL_LABELS[preset.protocol]}）
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>来源名称</span>
              <input
                type="text"
                className="tb-input h-8 text-xs"
                placeholder="例如 公司中转 / Claude 代理"
                value={editor.name}
                disabled={editorBusy || editor.staleConflict}
                onChange={(e) => {
                  const name = e.target.value;
                  clearCandidateState();
                  setEditor((prev) => (prev ? { ...prev, name } : prev));
                }}
              />
            </label>

            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-muted-foreground">
                接口协议
              </span>
              <Select
                value={editor.protocol}
                disabled={editorBusy || editor.staleConflict}
                onValueChange={(next) => {
                  const protocol = next as CliProviderProtocol;
                  clearCandidateState();
                  setEditor((prev) =>
                    prev
                      ? { ...prev, protocol, credentialEditId: undefined }
                      : prev,
                  );
                }}
              >
                <SelectTrigger size="sm" aria-label="接口协议" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {ALL_PROTOCOLS.map((p) => (
                    <SelectItem key={p} value={p}>
                      {PROTOCOL_LABELS[p]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>接口地址</span>
              <input
                type="text"
                className="tb-input h-8 text-xs"
                placeholder="https://api.example.com/v1"
                value={editor.baseUrl}
                disabled={editorBusy || editor.staleConflict}
                onChange={(e) => {
                  const baseUrl = e.target.value;
                  clearCandidateState();
                  setEditor((prev) =>
                    prev
                      ? { ...prev, baseUrl, credentialEditId: undefined }
                      : prev,
                  );
                }}
              />
            </label>

            <div className="account-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={editorBusy || editor.staleConflict}
                onClick={() => void handleEditorCredential()}
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                <span>
                  {editor.credentialEditId
                    ? '已录入新密钥（重新录入）'
                    : editor.keyConfigured
                      ? '安全更换密钥（留空保留原密钥）'
                      : '安全录入密钥'}
                </span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={
                  editorBusy || editor.staleConflict || !editor.baseUrl.trim()
                }
                onClick={() => void handleDiscoverModels()}
              >
                拉取可用模型
              </Button>
            </div>

            {candidate && candidate.models.length > 0 && (
              <div className="candidate-box">
                <div className="account-card-head">
                  <span className="text-xs text-muted-foreground">
                    勾选要启用的候选模型（已选 {selectedCandidateIds.length}）
                  </span>
                  <Button
                    variant="link"
                    size="sm"
                    className="ml-auto h-auto min-h-6"
                    onClick={() =>
                      setSelectedCandidateIds(
                        selectedCandidateIds.length === candidate.models.length
                          ? []
                          : candidate.models.map((m) => m.id),
                      )
                    }
                  >
                    {selectedCandidateIds.length === candidate.models.length
                      ? '清空'
                      : '全选'}
                  </Button>
                </div>
                <div className="candidate-list">
                  {candidate.models.map((item) => {
                    const checked = selectedCandidateIds.includes(item.id);
                    return (
                      <label key={item.id} className="account-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedCandidateIds((prev) =>
                              checked
                                ? prev.filter((x) => x !== item.id)
                                : [...prev, item.id],
                            )
                          }
                        />
                        <span className="truncate">
                          {item.displayName || item.id}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <div className="account-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={
                      editorBusy ||
                      editor.staleConflict ||
                      selectedCandidateIds.length === 0
                    }
                    onClick={() => void handleSaveCandidate()}
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    <span>保存所选模型</span>
                  </Button>
                </div>
              </div>
            )}

            {candidate && candidate.models.length === 0 && (
              <div className="candidate-box">
                <p className="account-hint">
                  接口已连通，但未返回候选列表。请在下方填写模型名称后，点击「用已验证凭据保存」直接复用刚才录入的密钥。
                </p>
                <div className="account-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={
                      editorBusy ||
                      editor.staleConflict ||
                      manualEditorModelIds.length === 0
                    }
                    onClick={() =>
                      void handleSaveCandidate(manualEditorModelIds)
                    }
                  >
                    <Check className="size-3.5" aria-hidden="true" />
                    <span>用已验证凭据保存</span>
                  </Button>
                </div>
              </div>
            )}

            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>手动模型列表</span>
              <input
                type="text"
                className="tb-input h-8 text-xs"
                placeholder="逗号分隔，例如 gpt-4.1, o4-mini"
                value={editor.modelsText}
                disabled={editorBusy || editor.staleConflict}
                onChange={(e) =>
                  setEditor((prev) =>
                    prev ? { ...prev, modelsText: e.target.value } : prev,
                  )
                }
              />
            </label>

            <label className="account-check">
              <input
                type="checkbox"
                checked={editor.enabled}
                disabled={editorBusy || editor.staleConflict}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  clearCandidateState();
                  setEditor((prev) => (prev ? { ...prev, enabled } : prev));
                }}
              />
              <span>保存后立即启用此来源</span>
            </label>

            <div className="account-actions justify-end">
              <Button
                variant="ghost"
                size="sm"
                disabled={editorBusy}
                onClick={() => {
                  setEditor(null);
                  clearCandidateState();
                }}
              >
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={editorBusy || editor.staleConflict}
                onClick={() => void handleSaveProvider()}
              >
                {editorBusy ? '保存中…' : '保存来源'}
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* 4. 模型细项与独立顾问 */}
      <div className="tb-section-label">
        <span>当前模型与思考细项</span>
        {activeConversationId && (
          <fieldset className="tb-seg ml-auto" aria-label="选模范围">
            <Button
              variant="ghost"
              size="sm"
              className="tb-seg-btn"
              aria-pressed={modelScope === 'global'}
              onClick={() => handleSwitchModelScope('global')}
            >
              {modelScope === 'global' && (
                <MotionSwitchPill layoutId={`${modelScopePillId}-pill`} />
              )}
              <span className="motion-switch-label">全局默认</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="tb-seg-btn"
              aria-pressed={modelScope === 'conversation'}
              onClick={() => handleSwitchModelScope('conversation')}
            >
              {modelScope === 'conversation' && (
                <MotionSwitchPill layoutId={`${modelScopePillId}-pill`} />
              )}
              <span className="motion-switch-label">仅本页</span>
            </Button>
          </fieldset>
        )}
      </div>

      <div className="tb-card">
        {modelsLoadError ? (
          <div className="account-banner" role="alert" data-tone="error">
            <span>{modelsLoadError}</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                void loadModelsForScope(modelScope, { preserveDraft: false })
              }
            >
              重试
            </Button>
          </div>
        ) : loadedScopeKey !== currentScopeKey ? (
          <p className="account-hint">正在读取当前范围的模型设置…</p>
        ) : models.length === 0 ? (
          <p className="account-hint">
            暂无可用模型，请先登录 MiniMax 或添加自定义模型来源。
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium text-foreground">
                选择模型
              </span>
              <Select
                value={selectedModelKey}
                disabled={applyingModel || loadedScopeKey !== currentScopeKey}
                onValueChange={handleSelectModelKey}
              >
                <SelectTrigger aria-label="选择模型" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {groupedModels.map(([providerId, list]) => (
                    <SelectGroup key={providerId}>
                      <SelectLabel>{providerId}</SelectLabel>
                      {list.map((m) => {
                        const tags: string[] = [];
                        if (m.selected) tags.push('当前');
                        if (m.favorite) tags.push('★');
                        if (m.inputKinds?.includes('image')) tags.push('图');
                        if (m.inputKinds?.includes('video')) tags.push('视');
                        const ctx = formatContextLimit(m.contextLimit);
                        if (ctx) tags.push(ctx);
                        const suffix =
                          tags.length > 0 ? ` · ${tags.join(' ')}` : '';
                        const encoded = encodeModelKey(m.providerId, m.modelId);
                        return (
                          <SelectItem key={encoded} value={encoded}>
                            {m.displayName || m.modelId}
                            {suffix}
                          </SelectItem>
                        );
                      })}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {selectedModel && (
              <div className="account-row text-xs text-muted-foreground">
                {selectedModel.favorite && (
                  <Star className="size-3.5 text-warning" aria-hidden="true" />
                )}
                <span>
                  支持能力：
                  {selectedModel.inputKinds?.length
                    ? selectedModel.inputKinds
                        .map((k) =>
                          k === 'text'
                            ? '文字'
                            : k === 'image'
                              ? '图片'
                              : '视频',
                        )
                        .join(' / ')
                    : '文字'}
                  {selectedModel.contextLimit
                    ? ` · 上限 ${formatContextLimit(selectedModel.contextLimit)}`
                    : ''}
                </span>
              </div>
            )}

            {selectedModel?.variants && selectedModel.variants.length > 0 && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm text-foreground">思考档位</span>
                <Select
                  value={variantChoice}
                  disabled={applyingModel}
                  onValueChange={(next) => {
                    setVariantChoice(next);
                    modelDraftDirtyRef.current = true;
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="思考档位"
                    className="w-48"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end">
                    <SelectItem value="default">跟随默认</SelectItem>
                    <SelectItem value="off">显式关闭思考</SelectItem>
                    {selectedModel.variants
                      .filter((v) => v.trim().length > 0)
                      .map((v) => (
                        <SelectItem key={v} value={v}>
                          {v}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            {selectedModel?.thinking &&
              selectedModel.thinking.efforts.length > 0 && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm text-foreground">思考强度</span>
                  <Select
                    value={effortChoice || EFFORT_DEFAULT_SENTINEL}
                    disabled={applyingModel}
                    onValueChange={(next) => {
                      setEffortChoice(
                        next === EFFORT_DEFAULT_SENTINEL ? '' : next,
                      );
                      modelDraftDirtyRef.current = true;
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="思考强度"
                      className="w-48"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      <SelectItem value={EFFORT_DEFAULT_SENTINEL}>
                        默认
                      </SelectItem>
                      {selectedModel.thinking.efforts.map((effort) => (
                        <SelectItem key={effort} value={effort}>
                          {effort}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

            {typeof selectedModel?.contextLimit === 'number' && (
              <div className="flex items-center justify-between gap-3">
                <label
                  htmlFor="cli-account-context-limit"
                  className="text-sm text-foreground"
                >
                  上下文上限
                </label>
                <input
                  id="cli-account-context-limit"
                  type="number"
                  min={MIN_CONTEXT_LIMIT}
                  max={selectedModel.contextLimit}
                  step={CONTEXT_LIMIT_STEP}
                  className="tb-input h-8 w-36 text-xs"
                  placeholder={`留空默认（≤ ${selectedModel.contextLimit}）`}
                  value={contextLimitDraft}
                  disabled={applyingModel}
                  onChange={(e) => {
                    setContextLimitDraft(e.target.value);
                    modelDraftDirtyRef.current = true;
                  }}
                />
              </div>
            )}

            <div className="account-actions justify-end">
              <Button
                variant="secondary"
                size="sm"
                disabled={
                  applyingModel ||
                  !selectedModel ||
                  loadedScopeKey !== currentScopeKey ||
                  Boolean(modelsLoadError)
                }
                onClick={() => void handleApplyModel()}
              >
                {applyingModel ? '应用中…' : '应用模型设置'}
              </Button>
            </div>
          </>
        )}

        {showAdvisor && (
          <>
            <div className="account-divider" />

            <div className="account-card-head">
              <strong>
                <Sparkles className="size-3.5" aria-hidden="true" />{' '}
                独立顾问模型
              </strong>
              <input
                type="checkbox"
                aria-label="开启独立顾问模型"
                className="ml-auto"
                checked={advisor.enabled}
                disabled={advisorBusy}
                onChange={(e) => void handleToggleAdvisor(e.target.checked)}
              />
            </div>
            <p className="account-hint">
              独立于主对话模型，负责在复杂任务时提供辅助建议。
            </p>
            {models.length > 0 && (
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm text-foreground">顾问模型</span>
                <Select
                  value={currentAdvisorKey || ADVISOR_NONE_SENTINEL}
                  disabled={advisorBusy || !advisor.enabled}
                  onValueChange={(next) =>
                    void handleSelectAdvisorModel(
                      next === ADVISOR_NONE_SENTINEL ? '' : next,
                    )
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="顾问模型"
                    className="w-56"
                  >
                    <SelectValue placeholder="选择顾问模型…" />
                  </SelectTrigger>
                  <SelectContent align="end">
                    <SelectItem value={ADVISOR_NONE_SENTINEL}>
                      选择顾问模型…
                    </SelectItem>
                    {groupedModels.map(([providerId, list]) => (
                      <SelectGroup key={providerId}>
                        <SelectLabel>{providerId}</SelectLabel>
                        {list.map((m) => {
                          const key = encodeModelKey(m.providerId, m.modelId);
                          return (
                            <SelectItem key={key} value={key}>
                              {m.displayName || m.modelId}
                            </SelectItem>
                          );
                        })}
                      </SelectGroup>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </>
        )}
      </div>

      {(() => {
        const deleteTarget = confirmDeleteTarget
          ? providers.find(
              (p) =>
                p.id === confirmDeleteTarget.id &&
                p.revision === confirmDeleteTarget.revision,
            )
          : undefined;
        return (
          <ConfirmAlertDialog
            open={Boolean(deleteTarget)}
            onOpenChange={(open) => {
              if (!open) setConfirmDeleteTarget(undefined);
            }}
            title="确认删除模型来源？"
            description={
              deleteTarget
                ? `将移除自定义模型来源「${deleteTarget.name}」（${deleteTarget.baseUrl}）及其本地密钥配置，此操作不可撤销。`
                : ''
            }
            confirmLabel="确认删除"
            destructive
            busy={editorBusy}
            onConfirm={() => {
              if (deleteTarget) {
                return handleDeleteProvider(deleteTarget);
              }
              return undefined;
            }}
          />
        );
      })()}
    </div>
  );
}
