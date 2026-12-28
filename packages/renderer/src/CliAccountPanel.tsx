import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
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
} from 'lucide-react'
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
} from '@tiny-bunny/shared-contract'

const PROTOCOL_LABELS: Record<CliProviderProtocol, string> = {
  'openai-completions': 'OpenAI 兼容（对话）',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic 兼容',
  'google-generative-ai': 'Google Gemini',
}

const ALL_PROTOCOLS: readonly CliProviderProtocol[] = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]

const MIN_CONTEXT_LIMIT = 1024
const CONTEXT_LIMIT_STEP = 1024

function encodeModelKey(providerId: string, modelId: string): string {
  return `${encodeURIComponent(providerId)}:${encodeURIComponent(modelId)}`
}

function decodeModelKey(raw: string): { providerId: string; modelId: string } | undefined {
  const idx = raw.indexOf(':')
  if (idx <= 0) return undefined
  try {
    const providerId = decodeURIComponent(raw.slice(0, idx))
    const modelId = decodeURIComponent(raw.slice(idx + 1))
    if (!providerId || !modelId) return undefined
    return { providerId, modelId }
  } catch {
    return undefined
  }
}

function formatContextLimit(limit?: number): string {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return ''
  if (limit >= 1_000_000) return `${(limit / 1_000_000).toFixed(limit % 1_000_000 === 0 ? 0 : 1)}M`
  if (limit >= 1_000) return `${Math.round(limit / 1_000)}K`
  return String(limit)
}

function formatOAuthSummary(oauth: CliOAuthState): {
  text: string
  tone: 'ok' | 'busy' | 'warn' | 'muted'
} {
  switch (oauth.state) {
    case 'signed-in':
      return {
        text: oauth.displayName ? `已登录（${oauth.displayName}）` : '已登录',
        tone: 'ok',
      }
    case 'authorizing':
      return {
        text:
          oauth.interaction === 'manual'
            ? '请在安全窗口完成网页授权并确认…'
            : '等待浏览器完成授权…',
        tone: 'busy',
      }
    case 'expired':
      return { text: oauth.reason || '登录已过期，请重新登录', tone: 'warn' }
    case 'cancelled':
      return { text: '已取消本次登录', tone: 'muted' }
    case 'failed':
      return { text: oauth.reason || '登录未成功，请稍后重试', tone: 'warn' }
    case 'unavailable':
      return { text: oauth.reason || '当前环境暂不支持此登录方式', tone: 'muted' }
    case 'signed-out':
      return { text: '未登录', tone: 'muted' }
  }
}

function formatProviderTestResult(result: CliProviderTestResult): { ok: boolean; text: string } {
  if (result.ok) return { ok: true, text: '连接正常，可以正常调用' }
  switch (result.code) {
    case 'unauthorized':
      return { ok: false, text: '鉴权未通过，请检查密钥是否有效' }
    case 'unreachable':
      return { ok: false, text: '无法连接到接口地址，请检查网络或地址' }
    case 'unsupported':
      return { ok: false, text: '当前接口不支持所选协议' }
    case 'model-unavailable':
      return { ok: false, text: '接口可达，但当前模型名称不可用' }
  }
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  if (/credential|密钥录入/iu.test(msg)) return false
  return /409|PROVIDER_REVISION_CONFLICT|expectedRevision|\brevision\b|版本冲突|版本已变化|版本已过期/iu.test(
    msg,
  )
}

function toModelScopeKey(scope: 'global' | 'conversation', conversationId?: string): string {
  return scope === 'conversation' && conversationId ? `conv:${conversationId}` : 'global'
}

function parseModelsText(
  raw: string,
  preservedById?: Readonly<Record<string, { readonly id: string; readonly displayName?: string }>>,
): { id: string; displayName?: string }[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，\n]/u)
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ).map(id => {
    const existing = preservedById?.[id]
    return existing?.displayName ? { id, displayName: existing.displayName } : { id }
  })
}

function providerFeedbackKey(providerId: string, revision: string): string {
  return `${providerId}@${revision}`
}

function deriveDraftFromModelOption(model?: CliModelOption): {
  variant: 'default' | 'off' | string
  effort: string
  contextLimit: string
} {
  if (!model) {
    return { variant: 'default', effort: '', contextLimit: '' }
  }
  const details = model.selectedDetails
  let variant: 'default' | 'off' | string = 'default'
  if (details && details.variant !== undefined) {
    variant = details.variant === '' ? 'off' : details.variant
  }
  // Only populate explicitly selected overrides; leave inherited defaults empty so re-applying doesn't pin them.
  const effort = details?.thinking?.effort ?? ''
  const limitValue = details?.contextLimit
  const contextLimit =
    typeof limitValue === 'number' && Number.isFinite(limitValue) && limitValue > 0
      ? String(limitValue)
      : ''
  return { variant, effort, contextLimit }
}

interface ProviderEditorErrors {
  readonly name?: string
  readonly baseUrl?: string
  readonly models?: string
}

interface ProviderEditorState {
  readonly mode: 'new' | 'edit'
  readonly providerId?: string
  readonly expectedRevision?: string
  readonly staleConflict?: boolean
  readonly name: string
  readonly protocol: CliProviderProtocol
  readonly baseUrl: string
  readonly enabled: boolean
  readonly modelsText: string
  readonly originalModelsById: Readonly<
    Record<string, { readonly id: string; readonly displayName?: string }>
  >
  readonly keyConfigured: boolean
  readonly credentialEditId?: string
}

export interface CliAccountPanelProps {
  readonly cliAccount: CliAccountBridge
  readonly visible: boolean
  readonly activeConversationId?: string
  readonly onNotify?: (message: string) => void
  readonly onAccountUpdated?: () => void
}

export function CliAccountPanel({
  cliAccount,
  visible,
  activeConversationId,
  onNotify,
  onAccountUpdated,
}: CliAccountPanelProps) {
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<CliAccountStatus>()
  const [presets, setPresets] = useState<readonly CliProviderPreset[]>([])
  const [providers, setProviders] = useState<readonly CliProviderView[]>([])
  const [models, setModels] = useState<readonly CliModelOption[]>([])
  const [advisor, setAdvisor] = useState<CliAdvisorState>({ enabled: false })
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null)

  // MiniMax login controls
  const [mmRegion, setMmRegion] = useState<'cn' | 'global'>('cn')
  const [mmInteraction, setMmInteraction] = useState<'browser' | 'manual'>('browser')
  const [mmSaveAndUse, setMmSaveAndUse] = useState(true)
  const [accountBusy, setAccountBusy] = useState(false)

  // Provider editor + candidate discovery + delete confirmation
  const [editor, setEditor] = useState<ProviderEditorState | null>(null)
  const [editorErrors, setEditorErrors] = useState<ProviderEditorErrors>({})
  const [editorOpenSeq, setEditorOpenSeq] = useState(0)
  const [editorBusy, setEditorBusy] = useState(false)
  const [candidate, setCandidate] = useState<CliProviderCandidate | null>(null)
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<readonly string[]>([])
  const [testingProviderKey, setTestingProviderKey] = useState<string>()
  const [testFeedback, setTestFeedback] = useState<Record<string, { ok: boolean; text: string }>>(
    {},
  )
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>()

  // OAuth live-region announcements (deduplicated across 2s polling)
  const [mmOAuthAnnouncement, setMmOAuthAnnouncement] = useState('')
  const [codexOAuthAnnouncement, setCodexOAuthAnnouncement] = useState('')

  // Model detail selection (scoped to global or activeConversationId)
  const [modelScope, setModelScope] = useState<'global' | 'conversation'>('global')
  const [loadedScopeKey, setLoadedScopeKey] = useState<string | null>(null)
  const [modelsLoadError, setModelsLoadError] = useState<string | null>(null)
  const [selectedModelKey, setSelectedModelKey] = useState('')
  const [variantChoice, setVariantChoice] = useState<'default' | 'off' | string>('default')
  const [effortChoice, setEffortChoice] = useState('')
  const [contextLimitDraft, setContextLimitDraft] = useState('')
  const [contextLimitError, setContextLimitError] = useState<string | null>(null)
  const [applyingModel, setApplyingModel] = useState(false)
  const [advisorBusy, setAdvisorBusy] = useState(false)

  const idPrefix = useId()
  const editorNameErrorId = `${idPrefix}-provider-name-error`
  const editorBaseUrlHintId = `${idPrefix}-provider-url-hint`
  const editorBaseUrlErrorId = `${idPrefix}-provider-url-error`
  const editorModelsHintId = `${idPrefix}-provider-models-hint`
  const editorModelsErrorId = `${idPrefix}-provider-models-error`
  const contextLimitHintId = `${idPrefix}-context-limit-hint`
  const contextLimitErrorId = `${idPrefix}-context-limit-error`

  const panelHeadingRef = useRef<HTMLHeadingElement>(null)
  const refreshBtnRef = useRef<HTMLButtonElement>(null)
  const addProviderBtnRef = useRef<HTMLButtonElement>(null)
  const editorTriggerRef = useRef<HTMLElement | null>(null)
  const pendingEditorFocusRestoreRef = useRef(false)
  const editorNameInputRef = useRef<HTMLInputElement>(null)
  const editorBaseUrlInputRef = useRef<HTMLInputElement>(null)
  const editorModelsInputRef = useRef<HTMLInputElement>(null)
  const contextLimitInputRef = useRef<HTMLInputElement>(null)
  const providerDeleteBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const confirmDeleteBtnRef = useRef<HTMLButtonElement | null>(null)
  const pendingDeleteFocusTargetRef = useRef<
    { kind: 'cancel'; providerId: string } | { kind: 'deleted'; nextProviderId?: string } | null
  >(null)
  const mmOAuthActionRef = useRef<HTMLButtonElement | null>(null)
  const codexOAuthActionRef = useRef<HTMLButtonElement | null>(null)
  const pendingOAuthFocusRef = useRef<CliOAuthProvider | null>(null)
  const prevMmOAuthRef = useRef<{ state: CliOAuthState['state']; text: string } | null>(null)
  const prevCodexOAuthRef = useRef<{ state: CliOAuthState['state']; text: string } | null>(null)

  const currentScopeKey = toModelScopeKey(modelScope, activeConversationId)
  const refreshSeqRef = useRef(0)
  const modelsLoadSeqRef = useRef(0)
  const advisorMutationSeqRef = useRef(0)
  const modelDraftDirtyRef = useRef(false)
  const selectedModelKeyRef = useRef(selectedModelKey)
  selectedModelKeyRef.current = selectedModelKey
  const providersRef = useRef<readonly CliProviderView[]>(providers)
  providersRef.current = providers
  const modelScopeRef = useRef<'global' | 'conversation'>(modelScope)
  modelScopeRef.current = modelScope
  const activeConversationIdRef = useRef(activeConversationId)
  activeConversationIdRef.current = activeConversationId
  const activeScopeKeyRef = useRef(currentScopeKey)
  activeScopeKeyRef.current = currentScopeKey

  const resetModelSelectionDraft = useCallback(() => {
    setLoadedScopeKey(null)
    setModelsLoadError(null)
    setSelectedModelKey('')
    setVariantChoice('default')
    setEffortChoice('')
    setContextLimitDraft('')
    setContextLimitError(null)
    modelDraftDirtyRef.current = false
  }, [])

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text })
      onNotify?.(text)
    },
    [onNotify],
  )

  const applyModelsCatalog = useCallback(
    (
      nextModels: readonly CliModelOption[],
      targetScopeKey: string,
      options?: { readonly preserveDraft?: boolean },
    ) => {
      setModels(nextModels)
      setLoadedScopeKey(targetScopeKey)
      setModelsLoadError(null)
      const preserveDraft = Boolean(options?.preserveDraft) && modelDraftDirtyRef.current
      const currentKey = selectedModelKeyRef.current
      const existingMatch = currentKey
        ? nextModels.find(m => encodeModelKey(m.providerId, m.modelId) === currentKey)
        : undefined
      if (preserveDraft && existingMatch) {
        return
      }
      const effectiveSelected = nextModels.find(m => m.selected) ?? existingMatch ?? nextModels[0]
      const nextKey = effectiveSelected
        ? encodeModelKey(effectiveSelected.providerId, effectiveSelected.modelId)
        : ''
      setSelectedModelKey(nextKey)
      const nextDraft = deriveDraftFromModelOption(effectiveSelected)
      setVariantChoice(nextDraft.variant)
      setEffortChoice(nextDraft.effort)
      setContextLimitDraft(nextDraft.contextLimit)
      setContextLimitError(null)
      modelDraftDirtyRef.current = false
    },
    [],
  )

  const loadModelsForScope = useCallback(
    async (
      scope: 'global' | 'conversation',
      options?: { readonly preserveDraft?: boolean; readonly conversationIdOverride?: string },
    ) => {
      const targetConvId =
        scope === 'conversation'
          ? (options?.conversationIdOverride ?? activeConversationIdRef.current)
          : undefined
      const targetScopeKey = toModelScopeKey(scope, targetConvId)
      const seq = ++modelsLoadSeqRef.current
      if (!options?.preserveDraft) {
        resetModelSelectionDraft()
      } else {
        setModelsLoadError(null)
      }
      try {
        const nextModels = await cliAccount.listModels(targetConvId)
        if (seq !== modelsLoadSeqRef.current || activeScopeKeyRef.current !== targetScopeKey) return
        applyModelsCatalog(nextModels, targetScopeKey, options)
      } catch (err) {
        if (seq !== modelsLoadSeqRef.current || activeScopeKeyRef.current !== targetScopeKey) return
        const msg = err instanceof Error ? err.message : '读取当前范围的模型配置失败，请重试'
        setLoadedScopeKey(null)
        setModelsLoadError(msg)
        setBanner({ ok: false, text: msg })
      }
    },
    [cliAccount, applyModelsCatalog, resetModelSelectionDraft],
  )

  const refreshAll = useCallback(
    async (options?: { readonly preserveModelDraft?: boolean }) => {
      const seq = ++refreshSeqRef.current
      const modelsSeq = ++modelsLoadSeqRef.current
      const startAdvisorSeq = advisorMutationSeqRef.current
      const scope = modelScopeRef.current
      const targetConvId = scope === 'conversation' ? activeConversationIdRef.current : undefined
      const targetScopeKey = toModelScopeKey(scope, targetConvId)
      if (!options?.preserveModelDraft) {
        resetModelSelectionDraft()
      }
      setLoading(true)
      try {
        const [nextStatus, nextPresets, nextProviders, nextModels, nextAdvisor] = await Promise.all([
          cliAccount.getStatus(),
          cliAccount.listProviderPresets(),
          cliAccount.listProviders(),
          cliAccount.listModels(targetConvId),
          cliAccount.getAdvisor(),
        ])
        if (seq !== refreshSeqRef.current) return
        setStatus(nextStatus)
        setPresets(nextPresets)
        setProviders(nextProviders)
        if (modelsSeq === modelsLoadSeqRef.current && activeScopeKeyRef.current === targetScopeKey) {
          applyModelsCatalog(nextModels, targetScopeKey, {
            preserveDraft: options?.preserveModelDraft ?? false,
          })
        }
        if (advisorMutationSeqRef.current === startAdvisorSeq) {
          setAdvisor(nextAdvisor)
        }
      } catch (err) {
        if (seq !== refreshSeqRef.current) return
        const msg = err instanceof Error ? err.message : '读取账号与模型信息失败，请稍后重试'
        if (modelsSeq === modelsLoadSeqRef.current && activeScopeKeyRef.current === targetScopeKey) {
          setLoadedScopeKey(null)
          setModelsLoadError(msg)
        }
        setBanner({ ok: false, text: msg })
      } finally {
        if (seq === refreshSeqRef.current) setLoading(false)
      }
    },
    [cliAccount, applyModelsCatalog, resetModelSelectionDraft],
  )

  // Reset scope to global if no conversation is active.
  useEffect(() => {
    if (!activeConversationId && modelScope === 'conversation') {
      setModelScope('global')
      activeScopeKeyRef.current = 'global'
      resetModelSelectionDraft()
    }
  }, [activeConversationId, modelScope, resetModelSelectionDraft])

  // Load fresh state whenever settings opens (never preserve stale model draft across opens).
  useEffect(() => {
    if (!visible) return
    modelDraftDirtyRef.current = false
    void refreshAll({ preserveModelDraft: false })
  }, [visible, refreshAll])

  // When switching active conversation while in conversation scope, reload that conversation's model.
  useEffect(() => {
    if (!visible || modelScope !== 'conversation') return
    void loadModelsForScope('conversation', {
      preserveDraft: false,
      conversationIdOverride: activeConversationId,
    })
  }, [visible, modelScope, activeConversationId, loadModelsForScope])

  // Keep previous OAuth state refs synchronized with status updates.
  useEffect(() => {
    if (!status) return
    const nextMm = formatOAuthSummary(status.minimax.oauth)
    prevMmOAuthRef.current = { state: status.minimax.oauth.state, text: nextMm.text }
    const nextCodex = formatOAuthSummary(status.codex)
    prevCodexOAuthRef.current = { state: status.codex.state, text: nextCodex.text }
  }, [status])

  // Poll gently while either authorization flow is actively waiting.
  const isAuthorizing =
    status?.minimax.oauth.state === 'authorizing' || status?.codex.state === 'authorizing'

  useEffect(() => {
    if (!visible || !isAuthorizing) return
    const timer = window.setInterval(() => {
      void cliAccount
        .getStatus()
        .then(next => {
          const nextMm = formatOAuthSummary(next.minimax.oauth)
          const prevMm = prevMmOAuthRef.current
          if (
            prevMm &&
            (prevMm.state !== next.minimax.oauth.state || prevMm.text !== nextMm.text)
          ) {
            setMmOAuthAnnouncement(`MiniMax 登录状态：${nextMm.text}`)
          }
          prevMmOAuthRef.current = { state: next.minimax.oauth.state, text: nextMm.text }

          const nextCodex = formatOAuthSummary(next.codex)
          const prevCodex = prevCodexOAuthRef.current
          if (prevCodex && (prevCodex.state !== next.codex.state || prevCodex.text !== nextCodex.text)) {
            setCodexOAuthAnnouncement(`Codex 授权状态：${nextCodex.text}`)
          }
          prevCodexOAuthRef.current = { state: next.codex.state, text: nextCodex.text }

          setStatus(next)
          if (
            next.minimax.oauth.state !== 'authorizing' &&
            next.codex.state !== 'authorizing'
          ) {
            void refreshAll({ preserveModelDraft: true })
            onAccountUpdated?.()
          }
        })
        .catch(() => undefined)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [visible, isAuthorizing, cliAccount, refreshAll, onAccountUpdated])

  // Move focus into the provider editor when opened or switched to another provider.
  useEffect(() => {
    if (!editor || editorOpenSeq === 0) return
    editorNameInputRef.current?.focus()
  }, [editorOpenSeq]) // eslint-disable-line react-hooks/exhaustive-deps

  // Restore focus after closing, canceling, or saving the provider editor.
  useEffect(() => {
    if (editor !== null || editorBusy || !pendingEditorFocusRestoreRef.current) return
    pendingEditorFocusRestoreRef.current = false
    const trigger = editorTriggerRef.current
    editorTriggerRef.current = null
    if (trigger && trigger.isConnected) {
      trigger.focus()
    } else {
      addProviderBtnRef.current?.focus()
    }
  }, [editor, editorBusy])

  // Move focus into inline delete confirmation on open, or restore after cancel/delete.
  useEffect(() => {
    if (confirmDeleteId) {
      confirmDeleteBtnRef.current?.focus()
      return
    }
    if (editorBusy) return
    const target = pendingDeleteFocusTargetRef.current
    if (!target) return
    pendingDeleteFocusTargetRef.current = null
    if (target.kind === 'cancel') {
      const btn = providerDeleteBtnRefs.current[target.providerId]
      if (btn && btn.isConnected) {
        btn.focus()
      } else {
        addProviderBtnRef.current?.focus()
      }
      return
    }
    const nextBtn = target.nextProviderId
      ? providerDeleteBtnRefs.current[target.nextProviderId]
      : null
    if (nextBtn && nextBtn.isConnected) {
      nextBtn.focus()
    } else {
      addProviderBtnRef.current?.focus()
    }
  }, [confirmDeleteId, editorBusy, providers])

  // Restore focus to the replacement OAuth action button only after user-initiated actions.
  useEffect(() => {
    if (accountBusy || !pendingOAuthFocusRef.current) return
    const targetProvider = pendingOAuthFocusRef.current
    pendingOAuthFocusRef.current = null
    if (targetProvider === 'minimax') {
      mmOAuthActionRef.current?.focus()
    } else {
      codexOAuthActionRef.current?.focus()
    }
  }, [accountBusy, status?.minimax.oauth.state, status?.codex.state])

  const selectedModel = useMemo(
    () => models.find(m => encodeModelKey(m.providerId, m.modelId) === selectedModelKey),
    [models, selectedModelKey],
  )

  const groupedModels = useMemo(() => {
    const groups = new Map<string, CliModelOption[]>()
    for (const model of models) {
      const list = groups.get(model.providerId) ?? []
      list.push(model)
      groups.set(model.providerId, list)
    }
    return [...groups.entries()]
  }, [models])

  function handleSelectModelKey(nextKey: string) {
    setSelectedModelKey(nextKey)
    const nextOption = models.find(m => encodeModelKey(m.providerId, m.modelId) === nextKey)
    const nextDraft = deriveDraftFromModelOption(nextOption)
    setVariantChoice(nextDraft.variant)
    setEffortChoice(nextDraft.effort)
    setContextLimitDraft(nextDraft.contextLimit)
    setContextLimitError(null)
    modelDraftDirtyRef.current = true
  }

  function handleSwitchModelScope(nextScope: 'global' | 'conversation') {
    if (nextScope === modelScope) return
    const nextConvId = nextScope === 'conversation' ? activeConversationId : undefined
    modelScopeRef.current = nextScope
    activeScopeKeyRef.current = toModelScopeKey(nextScope, nextConvId)
    setModelScope(nextScope)
    void loadModelsForScope(nextScope, {
      preserveDraft: false,
      conversationIdOverride: nextConvId,
    })
  }

  async function handleSwitchMiniMaxSource(source: MiniMaxModelSource) {
    if (accountBusy) return
    setAccountBusy(true)
    try {
      const next = await cliAccount.setMiniMaxModelSource(source)
      setStatus(next)
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      report(true, source === 'token_plan' ? '已切换为 MiniMax 订阅来源' : '已切换为 MiniMax 自备密钥')
    } catch (err) {
      report(false, err instanceof Error ? err.message : '切换 MiniMax 模型来源失败')
    } finally {
      setAccountBusy(false)
    }
  }

  async function handleEditMiniMaxKey() {
    if (accountBusy) return
    setAccountBusy(true)
    try {
      const handle = await cliAccount.beginCredentialEdit({ kind: 'minimax' })
      if (!handle) return
      const next = await cliAccount.setMiniMaxApiKey({
        credentialEditId: handle.credentialEditId,
        saveAndUse: mmSaveAndUse,
      })
      setStatus(next)
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      report(
        true,
        mmSaveAndUse
          ? '已保存 MiniMax 自备密钥并启用'
          : '已保存 MiniMax 自备密钥（当前套餐来源保持不变）',
      )
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存 MiniMax 密钥失败')
    } finally {
      setAccountBusy(false)
    }
  }

  async function handleRemoveMiniMaxKey() {
    if (accountBusy) return
    setAccountBusy(true)
    try {
      const next = await cliAccount.removeMiniMaxApiKey()
      setStatus(next)
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      report(
        true,
        next.minimax.apiKeySource === 'environment'
          ? '已删除本地保存的密钥（当前系统环境变量密钥仍生效）'
          : '已删除本地保存的 MiniMax 密钥',
      )
    } catch (err) {
      report(false, err instanceof Error ? err.message : '删除 MiniMax 密钥失败')
    } finally {
      setAccountBusy(false)
    }
  }

  async function handleStartOAuth(provider: CliOAuthProvider) {
    if (accountBusy) return
    pendingOAuthFocusRef.current = provider
    setAccountBusy(true)
    try {
      const nextState =
        provider === 'minimax'
          ? await cliAccount.startOAuth({
              provider: 'minimax',
              region: mmRegion,
              interaction: mmInteraction,
            })
          : await cliAccount.startOAuth({ provider: 'codex' })
      setStatus(prev =>
        prev
          ? provider === 'minimax'
            ? { ...prev, minimax: { ...prev.minimax, oauth: nextState } }
            : { ...prev, codex: nextState }
          : prev,
      )
      if (nextState.state === 'signed-in') {
        await refreshAll({ preserveModelDraft: true })
        onAccountUpdated?.()
        report(true, `${provider === 'minimax' ? 'MiniMax' : 'Codex'} 登录成功`)
      } else if (nextState.state === 'authorizing') {
        report(
          true,
          nextState.interaction === 'manual'
            ? '网页授权确认已提交，正在等待账号状态同步…'
            : '已打开浏览器授权页，请在浏览器完成登录',
        )
      } else if (nextState.state === 'cancelled') {
        report(true, '已取消登录')
      } else if (nextState.state === 'failed' || nextState.state === 'unavailable') {
        report(false, nextState.reason || '登录未成功')
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '发起登录失败')
    } finally {
      setAccountBusy(false)
    }
  }

  async function handleCancelOAuth(provider: CliOAuthProvider, attemptId: string) {
    if (accountBusy) return
    pendingOAuthFocusRef.current = provider
    setAccountBusy(true)
    try {
      const nextState = await cliAccount.cancelOAuth(provider, attemptId)
      setStatus(prev =>
        prev
          ? provider === 'minimax'
            ? { ...prev, minimax: { ...prev.minimax, oauth: nextState } }
            : { ...prev, codex: nextState }
          : prev,
      )
      if (nextState.state === 'signed-in') {
        await refreshAll({ preserveModelDraft: true })
        onAccountUpdated?.()
        report(true, '网页授权刚刚已完成，当前已保持登录状态')
      } else if (nextState.state === 'cancelled' || nextState.state === 'signed-out') {
        report(true, '已取消正在进行的授权')
      } else if (nextState.state === 'authorizing') {
        report(false, '取消请求未立即生效，授权仍在进行中，请稍后重试')
      } else {
        report(false, nextState.reason || '本次授权状态已结束')
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '取消授权失败')
    } finally {
      setAccountBusy(false)
    }
  }

  async function handleLogout(provider: CliOAuthProvider) {
    if (accountBusy) return
    pendingOAuthFocusRef.current = provider
    setAccountBusy(true)
    try {
      const nextState = await cliAccount.logout(provider)
      setStatus(prev =>
        prev
          ? provider === 'minimax'
            ? { ...prev, minimax: { ...prev.minimax, oauth: nextState } }
            : { ...prev, codex: nextState }
          : prev,
      )
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      const label = provider === 'minimax' ? 'MiniMax' : 'Codex'
      if (nextState.state === 'signed-in') {
        report(false, `${label} 退出登录未生效，当前仍处于已登录状态，请稍后重试`)
      } else if (nextState.state === 'failed') {
        report(false, nextState.reason || `退出 ${label} 登录失败`)
      } else {
        report(true, `已退出 ${label} 登录`)
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '退出登录失败')
    } finally {
      setAccountBusy(false)
    }
  }

  function clearCandidateState() {
    setCandidate(null)
    setSelectedCandidateIds([])
  }

  function closeEditorAndRestoreFocus() {
    pendingEditorFocusRestoreRef.current = true
    setEditor(null)
    setEditorErrors({})
    clearCandidateState()
  }

  function handleDismissBanner() {
    setBanner(null)
    if (refreshBtnRef.current && !refreshBtnRef.current.disabled) {
      refreshBtnRef.current.focus()
    } else {
      panelHeadingRef.current?.focus()
    }
  }

  function handleEditorKeyDown(e: KeyboardEvent<HTMLFormElement>) {
    if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !editorBusy) {
      e.preventDefault()
      closeEditorAndRestoreFocus()
    }
  }

  function openNewProviderEditor(trigger?: HTMLElement | null) {
    if (trigger !== undefined) {
      editorTriggerRef.current = trigger
    }
    clearCandidateState()
    setEditorErrors({})
    setEditor({
      mode: 'new',
      name: '',
      protocol: 'openai-completions',
      baseUrl: '',
      enabled: true,
      modelsText: '',
      originalModelsById: {},
      keyConfigured: false,
    })
    setEditorOpenSeq(seq => seq + 1)
  }

  function openEditProviderEditor(provider: CliProviderView, trigger?: HTMLElement | null) {
    if (trigger !== undefined) {
      editorTriggerRef.current = trigger
    }
    clearCandidateState()
    setEditorErrors({})
    const originalModelsById: Record<string, { readonly id: string; readonly displayName?: string }> =
      {}
    for (const model of provider.models) {
      originalModelsById[model.id] = model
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
      modelsText: provider.models.map(m => m.id).join(', '),
      originalModelsById,
      keyConfigured: provider.keyConfigured,
    })
    setEditorOpenSeq(seq => seq + 1)
  }

  function applyPreset(presetId: string) {
    const preset = presets.find(p => p.id === presetId)
    if (!preset) return
    clearCandidateState()
    setEditorErrors(prev => ({
      ...prev,
      ...(preset.name ? { name: undefined } : {}),
      ...(preset.baseUrl ? { baseUrl: undefined } : {}),
    }))
    setEditor(prev =>
      prev
        ? {
            ...prev,
            name: prev.name || preset.name,
            protocol: preset.protocol,
            baseUrl: preset.baseUrl ?? prev.baseUrl,
            credentialEditId: undefined,
          }
        : prev,
    )
  }

  async function handleEditorCredential() {
    if (!editor || editorBusy || editor.staleConflict) return
    const trimmedUrl = editor.baseUrl.trim()
    if (!trimmedUrl) {
      setEditorErrors(prev => ({ ...prev, baseUrl: '请先填写接口地址，再安全录入密钥' }))
      editorBaseUrlInputRef.current?.focus()
      report(false, '请先填写接口地址，再安全录入密钥')
      return
    }
    setEditorErrors(prev => ({ ...prev, baseUrl: undefined }))
    setEditorBusy(true)
    try {
      const handle = await cliAccount.beginCredentialEdit({
        kind: 'custom',
        ...(editor.providerId ? { providerId: editor.providerId } : {}),
        protocol: editor.protocol,
        baseUrl: trimmedUrl,
      })
      if (!handle) return
      // Any new credential invalidates previously discovered candidates bound to old credentials.
      clearCandidateState()
      setEditor(prev => (prev ? { ...prev, credentialEditId: handle.credentialEditId } : prev))
      report(true, '已安全录入密钥，点击保存或拉取模型即可生效')
    } catch (err) {
      report(false, err instanceof Error ? err.message : '录入密钥失败')
    } finally {
      setEditorBusy(false)
    }
  }

  function buildEditorDraft(current: ProviderEditorState): CliProviderDraft {
    return {
      name: current.name.trim(),
      protocol: current.protocol,
      baseUrl: current.baseUrl.trim(),
      enabled: current.enabled,
      models: parseModelsText(current.modelsText, current.originalModelsById),
      ...(current.credentialEditId ? { credentialEditId: current.credentialEditId } : {}),
    }
  }

  function buildCandidateTarget(current: ProviderEditorState): CliProviderCandidateTarget {
    if (current.mode === 'edit' && current.providerId && current.expectedRevision) {
      return {
        kind: 'existing',
        providerId: current.providerId,
        expectedRevision: current.expectedRevision,
      }
    }
    return { kind: 'new' }
  }

  async function handleRevisionConflictInEditor(message: string) {
    clearCandidateState()
    setEditor(prev => {
      if (!prev) return prev
      return prev.mode === 'edit'
        ? { ...prev, staleConflict: true, credentialEditId: undefined }
        : { ...prev, credentialEditId: undefined }
    })
    await refreshAll({ preserveModelDraft: true })
    report(false, message)
  }

  async function handleDiscoverModels() {
    if (!editor || editorBusy || editor.staleConflict) return
    const draft = buildEditorDraft(editor)
    if (!draft.name || !draft.baseUrl) {
      setEditorErrors(prev => ({
        ...prev,
        name: !draft.name ? '请填写来源名称' : undefined,
        baseUrl: !draft.baseUrl ? '请填写接口地址' : undefined,
      }))
      if (!draft.name) {
        editorNameInputRef.current?.focus()
      } else {
        editorBaseUrlInputRef.current?.focus()
      }
      report(false, '请先填写来源名称和接口地址')
      return
    }
    setEditorErrors(prev => ({ ...prev, name: undefined, baseUrl: undefined }))
    const consumedCredentialId = editor.credentialEditId
    setEditorBusy(true)
    try {
      const discovered = await cliAccount.discoverProviderModels(
        buildCandidateTarget(editor),
        draft,
      )
      setCandidate(discovered)
      setSelectedCandidateIds(discovered.models.slice(0, 8).map(m => m.id))
      report(
        true,
        discovered.models.length > 0
          ? `已发现 ${discovered.models.length} 个可用模型，请勾选后保存`
          : '接口连接成功但未返回候选列表，请在下方填写模型名后点击「用已验证凭据保存」',
      )
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleRevisionConflictInEditor(
          '配置版本已过期，已刷新最新列表，请重新加载该来源后再拉取',
        )
      } else {
        report(false, err instanceof Error ? err.message : '拉取模型列表失败')
      }
    } finally {
      if (consumedCredentialId) {
        setEditor(prev =>
          prev && prev.credentialEditId === consumedCredentialId
            ? { ...prev, credentialEditId: undefined }
            : prev,
        )
      }
      setEditorBusy(false)
    }
  }

  async function handleSaveCandidate(overrideModelIds?: readonly string[]) {
    if (!editor || !candidate || editorBusy || editor.staleConflict) return
    const modelIds = overrideModelIds ?? selectedCandidateIds
    if (modelIds.length === 0) {
      setEditorErrors(prev => ({ ...prev, models: '请至少选择一个或填写一个模型名称' }))
      if (overrideModelIds !== undefined) {
        editorModelsInputRef.current?.focus()
      }
      report(false, '请至少选择一个或填写一个模型名称')
      return
    }
    setEditorErrors(prev => ({ ...prev, models: undefined }))
    setEditorBusy(true)
    try {
      const saved = await cliAccount.saveProviderCandidate(
        candidate.candidateId,
        buildCandidateTarget(editor),
        modelIds,
      )
      closeEditorAndRestoreFocus()
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      report(true, `已保存模型来源「${saved.name}」（共 ${saved.models.length} 个模型）`)
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await handleRevisionConflictInEditor(
          '配置版本已变化，原候选已失效，请重新加载最新配置后再保存',
        )
      } else {
        report(false, err instanceof Error ? err.message : '保存候选模型失败')
      }
    } finally {
      setEditorBusy(false)
    }
  }

  async function handleSaveProvider() {
    if (!editor || editorBusy || editor.staleConflict) return
    const draft = buildEditorDraft(editor)
    if (!draft.name || !draft.baseUrl) {
      setEditorErrors(prev => ({
        ...prev,
        name: !draft.name ? '请填写来源名称' : undefined,
        baseUrl: !draft.baseUrl ? '请填写接口地址' : undefined,
      }))
      if (!draft.name) {
        editorNameInputRef.current?.focus()
      } else {
        editorBaseUrlInputRef.current?.focus()
      }
      report(false, '请填写来源名称和接口地址')
      return
    }
    setEditorErrors({})
    const consumedCredentialId = editor.credentialEditId
    setEditorBusy(true)
    try {
      const saved =
        editor.mode === 'edit' && editor.providerId && editor.expectedRevision
          ? await cliAccount.updateProvider(editor.providerId, {
              expectedRevision: editor.expectedRevision,
              provider: draft,
            })
          : await cliAccount.createProvider(draft)
      closeEditorAndRestoreFocus()
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      report(true, `已保存模型来源「${saved.name}」`)
    } catch (err) {
      if (consumedCredentialId) {
        setEditor(prev =>
          prev && prev.credentialEditId === consumedCredentialId
            ? { ...prev, credentialEditId: undefined }
            : prev,
        )
      }
      if (isRevisionConflictError(err)) {
        await handleRevisionConflictInEditor(
          '该来源已在别处更新，当前表单版本已过期，请点击「加载最新配置」后重试',
        )
      } else {
        report(false, err instanceof Error ? err.message : '保存模型来源失败')
      }
    } finally {
      setEditorBusy(false)
    }
  }

  async function handleToggleProviderEnabled(provider: CliProviderView) {
    if (editorBusy) return
    setEditorBusy(true)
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
      })
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      report(true, `${provider.name} 已${provider.enabled ? '停用' : '启用'}`)
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await refreshAll({ preserveModelDraft: true })
        report(false, '来源版本已更新，已为你刷新列表')
      } else {
        report(false, err instanceof Error ? err.message : '切换启用状态失败')
      }
    } finally {
      setEditorBusy(false)
    }
  }

  async function handleTestProvider(provider: CliProviderView) {
    if (testingProviderKey) return
    const key = providerFeedbackKey(provider.id, provider.revision)
    const targetId = provider.id
    const targetRev = provider.revision
    setTestingProviderKey(key)
    try {
      const result = await cliAccount.testProvider(provider.id, provider.models[0]?.id)
      const latest = providersRef.current.find(p => p.id === targetId)
      if (!latest || latest.revision !== targetRev) {
        return
      }
      const feedback = formatProviderTestResult(result)
      setTestFeedback(prev => ({ ...prev, [key]: feedback }))
      report(feedback.ok, `${provider.name}：${feedback.text}`)
    } catch (err) {
      const latest = providersRef.current.find(p => p.id === targetId)
      if (!latest || latest.revision !== targetRev) {
        return
      }
      const text = err instanceof Error ? err.message : '连通测试失败'
      setTestFeedback(prev => ({ ...prev, [key]: { ok: false, text } }))
      report(false, `${provider.name}：${text}`)
    } finally {
      setTestingProviderKey(undefined)
    }
  }

  async function handleDeleteProvider(provider: CliProviderView) {
    if (editorBusy) return
    const currentList = providersRef.current
    const idx = currentList.findIndex(p => p.id === provider.id)
    const nextProviderId =
      idx >= 0 ? (currentList[idx + 1]?.id ?? currentList[idx - 1]?.id) : undefined
    setEditorBusy(true)
    try {
      await cliAccount.deleteProvider(provider.id, provider.revision)
      pendingDeleteFocusTargetRef.current = { kind: 'deleted', nextProviderId }
      setConfirmDeleteId(undefined)
      if (editor?.providerId === provider.id) {
        pendingEditorFocusRestoreRef.current = false
        setEditor(null)
        setEditorErrors({})
        clearCandidateState()
      }
      await refreshAll({ preserveModelDraft: true })
      onAccountUpdated?.()
      report(true, `已删除模型来源「${provider.name}」`)
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await refreshAll({ preserveModelDraft: true })
        report(false, '该来源版本已变化，已刷新列表，请再次确认删除')
      } else {
        report(false, err instanceof Error ? err.message : '删除模型来源失败')
      }
    } finally {
      setEditorBusy(false)
    }
  }

  async function handleApplyModel() {
    if (!selectedModel || applyingModel) return
    if (loadedScopeKey !== currentScopeKey || modelsLoadError) {
      report(false, '当前范围的模型配置尚未加载完成，请稍后重试')
      return
    }
    const rawLimit = contextLimitDraft.trim()
    let validatedContextLimit: number | undefined
    if (rawLimit.length > 0) {
      const parsed = Number(rawLimit)
      const maxLimit = selectedModel.contextLimit
      if (!Number.isInteger(parsed) || parsed < MIN_CONTEXT_LIMIT) {
        const msg = `上下文上限需为不小于 ${MIN_CONTEXT_LIMIT} 的整数`
        setContextLimitError(msg)
        contextLimitInputRef.current?.focus()
        report(false, msg)
        return
      }
      if (typeof maxLimit === 'number' && parsed > maxLimit) {
        const msg = `上下文上限不能超过该模型支持的最大值 ${maxLimit}`
        setContextLimitError(msg)
        contextLimitInputRef.current?.focus()
        report(false, msg)
        return
      }
      if (parsed % CONTEXT_LIMIT_STEP !== 0 && parsed !== maxLimit) {
        const msg = `上下文上限请填写 ${CONTEXT_LIMIT_STEP} 的整数倍（或模型最大值 ${maxLimit ?? ''}）`
        setContextLimitError(msg)
        contextLimitInputRef.current?.focus()
        report(false, msg)
        return
      }
      validatedContextLimit = parsed
    }
    setContextLimitError(null)

    const capturedScope = modelScope
    const capturedConvId = capturedScope === 'conversation' ? activeConversationId : undefined
    const capturedScopeKey = toModelScopeKey(capturedScope, capturedConvId)

    setApplyingModel(true)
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
        ...(validatedContextLimit !== undefined ? { contextLimit: validatedContextLimit } : {}),
      }
      const applied = await cliAccount.selectModel(selection, capturedConvId)
      if (activeScopeKeyRef.current === capturedScopeKey) {
        modelDraftDirtyRef.current = false
        await loadModelsForScope(capturedScope, {
          preserveDraft: false,
          conversationIdOverride: capturedConvId,
        })
      }
      onAccountUpdated?.()
      report(
        true,
        capturedConvId
          ? `当前对话已切换为 ${applied.modelId}`
          : `默认模型已切换为 ${applied.modelId}`,
      )
    } catch (err) {
      report(false, err instanceof Error ? err.message : '切换模型失败，请检查该来源配置')
    } finally {
      setApplyingModel(false)
    }
  }

  async function handleToggleAdvisor(enabled: boolean) {
    if (advisorBusy) return
    setAdvisorBusy(true)
    try {
      const next = await cliAccount.setAdvisorEnabled(enabled)
      advisorMutationSeqRef.current += 1
      setAdvisor(next)
      report(true, enabled ? '已开启独立顾问模型' : '已关闭独立顾问模型')
    } catch (err) {
      report(false, err instanceof Error ? err.message : '更新顾问开关失败')
    } finally {
      setAdvisorBusy(false)
    }
  }

  async function handleSelectAdvisorModel(encoded: string) {
    const decoded = decodeModelKey(encoded)
    if (!decoded || advisorBusy) return
    setAdvisorBusy(true)
    try {
      const next = await cliAccount.selectAdvisor(decoded)
      advisorMutationSeqRef.current += 1
      setAdvisor(next)
      report(true, `顾问模型已设为 ${decoded.modelId}`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '设置顾问模型失败')
    } finally {
      setAdvisorBusy(false)
    }
  }

  const mmOAuth = status ? formatOAuthSummary(status.minimax.oauth) : null
  const codexOAuth = status ? formatOAuthSummary(status.codex) : null
  const currentAdvisorKey = advisor.model
    ? encodeModelKey(advisor.model.providerId, advisor.model.modelId)
    : ''
  const manualEditorModelIds = editor
    ? parseModelsText(editor.modelsText, editor.originalModelsById).map(m => m.id)
    : []

  return (
    <div className="account-center">
      <div className="setting-action" style={{ marginTop: 0 }}>
        <h3 ref={panelHeadingRef} tabIndex={-1}>
          账号与模型来源
        </h3>
        <button
          ref={refreshBtnRef}
          type="button"
          className="mini-btn ml-auto"
          disabled={loading}
          onClick={() => void refreshAll({ preserveModelDraft: true })}
        >
          <RefreshCw size={13} aria-hidden="true" />
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      <div
        className={banner?.ok ? 'account-banner' : 'sr-only'}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-tone={banner?.ok ? 'ok' : undefined}
      >
        {banner?.ok ? (
          <>
            <span>{banner.text}</span>
            <button
              type="button"
              className="icon-xs"
              aria-label="关闭提示"
              onClick={handleDismissBanner}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </>
        ) : null}
      </div>

      <div
        className={banner && !banner.ok ? 'account-banner' : 'sr-only'}
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        data-tone={banner && !banner.ok ? 'error' : undefined}
      >
        {banner && !banner.ok ? (
          <>
            <span>{banner.text}</span>
            <button
              type="button"
              className="icon-xs"
              aria-label="关闭提示"
              onClick={handleDismissBanner}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </>
        ) : null}
      </div>

      {/* 1. MiniMax 账号与凭据卡 */}
      <div className="account-card">
        <div className="account-card-head">
          <h4>MiniMax 账号</h4>
          {status && (
            <div className="delivery-switch ml-auto" role="group" aria-label="MiniMax 模型来源">
              <button
                type="button"
                aria-pressed={status.minimax.source === 'token_plan'}
                disabled={accountBusy}
                onClick={() => void handleSwitchMiniMaxSource('token_plan')}
              >
                套餐登录
              </button>
              <button
                type="button"
                aria-pressed={status.minimax.source === 'minimax_api_key'}
                disabled={accountBusy}
                onClick={() => void handleSwitchMiniMaxSource('minimax_api_key')}
              >
                自备密钥
              </button>
            </div>
          )}
        </div>

        <div className="account-row">
          <small>
            登录状态：
            <b data-tone={mmOAuth?.tone ?? 'muted'}>{mmOAuth?.text ?? '读取中…'}</b>
          </small>
          <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {mmOAuthAnnouncement}
          </span>
        </div>

        {status?.minimax.oauth.state === 'signed-in' ? (
          <div className="account-actions">
            <button
              ref={mmOAuthActionRef}
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() => void handleLogout('minimax')}
            >
              <LogOut size={13} aria-hidden="true" /> 退出登录
            </button>
          </div>
        ) : status?.minimax.oauth.state === 'authorizing' ? (
          <div className="account-actions">
            <button
              ref={mmOAuthActionRef}
              type="button"
              className="mini-btn"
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
            </button>
          </div>
        ) : (
          <div className="account-inline-controls">
            <select
              aria-label="MiniMax 区域"
              value={mmRegion}
              disabled={accountBusy}
              onChange={e => setMmRegion(e.target.value as 'cn' | 'global')}
            >
              <option value="cn">国内版</option>
              <option value="global">国际版</option>
            </select>
            <select
              aria-label="MiniMax 登录方式"
              value={mmInteraction}
              disabled={accountBusy}
              onChange={e => setMmInteraction(e.target.value as 'browser' | 'manual')}
            >
              <option value="browser">浏览器登录</option>
              <option value="manual">手动网页授权</option>
            </select>
            <button
              ref={mmOAuthActionRef}
              type="button"
              className="mini-btn primary-soft"
              disabled={accountBusy}
              onClick={() => void handleStartOAuth('minimax')}
            >
              <LogIn size={13} aria-hidden="true" /> 登录
            </button>
          </div>
        )}

        <div className="account-divider" />

        <div className="account-row">
          <small>
            自备密钥：
            <b>
              {status?.minimax.apiKeySource === 'saved'
                ? '已保存本地密钥'
                : status?.minimax.apiKeySource === 'environment'
                  ? '环境变量生效中'
                  : '未配置'}
            </b>
          </small>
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
            onChange={e => setMmSaveAndUse(e.target.checked)}
          />
          <span>录入后同时切换为自备密钥来源</span>
        </label>
        <div className="account-actions">
          <button
            type="button"
            className="mini-btn primary-soft"
            disabled={accountBusy}
            onClick={() => void handleEditMiniMaxKey()}
          >
            <KeyRound size={13} aria-hidden="true" />
            {status?.minimax.apiKeySource === 'saved' ? '更新密钥' : '安全录入密钥'}
          </button>
          {status?.minimax.apiKeySource === 'saved' && (
            <button
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() => void handleRemoveMiniMaxKey()}
            >
              <Trash2 size={13} aria-hidden="true" /> 删除密钥
            </button>
          )}
        </div>
      </div>

      {/* 2. Codex 独立授权状态卡 */}
      <div className="account-card">
        <div className="account-card-head">
          <h4>Codex 账号授权</h4>
          <small className="ml-auto" data-tone={codexOAuth?.tone ?? 'muted'}>
            {codexOAuth?.text ?? '读取中…'}
          </small>
          <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {codexOAuthAnnouncement}
          </span>
        </div>
        <p className="account-hint">独立账号授权，与自定义 OpenAI Responses 密钥互不影响。</p>
        <div className="account-actions">
          {status?.codex.state === 'signed-in' ? (
            <button
              ref={codexOAuthActionRef}
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() => void handleLogout('codex')}
            >
              <LogOut size={13} aria-hidden="true" /> 断开连接
            </button>
          ) : status?.codex.state === 'authorizing' ? (
            <button
              ref={codexOAuthActionRef}
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() =>
                void handleCancelOAuth(
                  'codex',
                  status.codex.state === 'authorizing' ? status.codex.attemptId : '',
                )
              }
            >
              取消授权
            </button>
          ) : (
            <button
              ref={codexOAuthActionRef}
              type="button"
              className="mini-btn primary-soft"
              disabled={accountBusy}
              onClick={() => void handleStartOAuth('codex')}
            >
              <LogIn size={13} aria-hidden="true" /> 连接 Codex
            </button>
          )}
        </div>
      </div>

      {/* 3. 四协议自定义模型来源管理 */}
      <div className="account-card">
        <div className="account-card-head">
          <h4>自定义模型来源</h4>
          <button
            ref={addProviderBtnRef}
            type="button"
            className="mini-btn primary-soft ml-auto"
            disabled={editorBusy}
            onClick={e => openNewProviderEditor(e.currentTarget)}
          >
            <Plus size={13} aria-hidden="true" /> 添加来源
          </button>
        </div>
        <p className="account-hint">
          支持 OpenAI 对话、OpenAI Responses、Anthropic、Google Gemini 四种协议；无 MiniMax 密钥时也可独立使用。
        </p>

        {providers.length === 0 ? (
          <p className="account-hint">还没有自定义模型来源，点击「添加来源」即可配置。</p>
        ) : (
          <div className="provider-list">
            {providers.map(provider => {
              const fbKey = providerFeedbackKey(provider.id, provider.revision)
              const fb = testFeedback[fbKey]
              const confirmingDelete = confirmDeleteId === provider.id
              return (
                <div key={provider.id} className="provider-item">
                  <div className="provider-item-head">
                    <h5 className="truncate">{provider.name}</h5>
                    <small className="provider-badge">
                      {PROTOCOL_LABELS[provider.protocol]}
                    </small>
                    <small className="ml-auto">{provider.enabled ? '启用中' : '已停用'}</small>
                  </div>
                  <small className="truncate" title={provider.baseUrl}>
                    {provider.baseUrl} · {provider.keyConfigured ? '已配密钥' : '未配密钥'} ·{' '}
                    {provider.models.length} 个模型
                  </small>
                  <small
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                    className={fb ? undefined : 'sr-only'}
                    style={fb ? { color: fb.ok ? 'var(--green)' : 'var(--rose)' } : undefined}
                  >
                    {fb ? fb.text : ''}
                  </small>
                  <div className="account-actions">
                    <button
                      type="button"
                      className="mini-btn"
                      aria-label={`${provider.enabled ? '停用' : '启用'}模型来源 ${provider.name}`}
                      disabled={editorBusy}
                      onClick={() => void handleToggleProviderEnabled(provider)}
                    >
                      {provider.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      aria-label={`测试模型来源 ${provider.name} 连通性`}
                      disabled={Boolean(testingProviderKey)}
                      onClick={() => void handleTestProvider(provider)}
                    >
                      <ShieldCheck size={13} aria-hidden="true" />
                      {testingProviderKey === fbKey ? '测试中…' : '测通'}
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      aria-label={`编辑模型来源 ${provider.name}`}
                      disabled={editorBusy}
                      onClick={e => openEditProviderEditor(provider, e.currentTarget)}
                    >
                      编辑
                    </button>
                    {confirmingDelete ? (
                      <>
                        <button
                          ref={confirmDeleteBtnRef}
                          type="button"
                          className="mini-btn primary-soft"
                          aria-label={`确认删除模型来源 ${provider.name}`}
                          disabled={editorBusy}
                          onClick={() => void handleDeleteProvider(provider)}
                          onKeyDown={e => {
                            if (
                              e.key === 'Escape' &&
                              !e.ctrlKey &&
                              !e.metaKey &&
                              !e.altKey &&
                              !editorBusy
                            ) {
                              e.preventDefault()
                              pendingDeleteFocusTargetRef.current = {
                                kind: 'cancel',
                                providerId: provider.id,
                              }
                              setConfirmDeleteId(undefined)
                            }
                          }}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          aria-label={`取消删除模型来源 ${provider.name}`}
                          disabled={editorBusy}
                          onClick={() => {
                            pendingDeleteFocusTargetRef.current = {
                              kind: 'cancel',
                              providerId: provider.id,
                            }
                            setConfirmDeleteId(undefined)
                          }}
                          onKeyDown={e => {
                            if (
                              e.key === 'Escape' &&
                              !e.ctrlKey &&
                              !e.metaKey &&
                              !e.altKey &&
                              !editorBusy
                            ) {
                              e.preventDefault()
                              pendingDeleteFocusTargetRef.current = {
                                kind: 'cancel',
                                providerId: provider.id,
                              }
                              setConfirmDeleteId(undefined)
                            }
                          }}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        ref={el => {
                          providerDeleteBtnRefs.current[provider.id] = el
                        }}
                        type="button"
                        className="mini-btn"
                        aria-label={`删除模型来源 ${provider.name}`}
                        disabled={editorBusy}
                        onClick={() => setConfirmDeleteId(provider.id)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {editor && (
          <form
            className="provider-editor"
            noValidate
            onSubmit={e => {
              e.preventDefault()
              void handleSaveProvider()
            }}
            onKeyDown={handleEditorKeyDown}
          >
            <div className="account-card-head">
              <h5>{editor.mode === 'new' ? '新增模型来源' : `编辑「${editor.name}」`}</h5>
              <button
                type="button"
                className="icon-xs ml-auto"
                aria-label="关闭编辑表单"
                onClick={closeEditorAndRestoreFocus}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>

            <div
              className={editor.staleConflict ? 'account-banner' : 'sr-only'}
              role="alert"
              aria-live="assertive"
              aria-atomic="true"
              data-tone={editor.staleConflict ? 'error' : undefined}
            >
              {editor.staleConflict ? (
                <>
                  <span>该来源已在别处更新，当前表单版本已过期，请加载最新配置后再修改保存。</span>
                  {editor.providerId && (
                    <button
                      type="button"
                      className="mini-btn primary-soft"
                      onClick={() => {
                        const latest = providers.find(p => p.id === editor.providerId)
                        if (latest) {
                          openEditProviderEditor(latest)
                        } else {
                          closeEditorAndRestoreFocus()
                        }
                      }}
                    >
                      加载最新配置
                    </button>
                  )}
                </>
              ) : null}
            </div>

            {editor.mode === 'new' && presets.length > 0 && (
              <label>
                快速预设
                <select
                  defaultValue=""
                  disabled={editorBusy || editor.staleConflict}
                  onChange={e => {
                    if (e.target.value) applyPreset(e.target.value)
                  }}
                >
                  <option value="">选择预设模板…</option>
                  {presets.map(preset => (
                    <option key={preset.id} value={preset.id}>
                      {preset.name}（{PROTOCOL_LABELS[preset.protocol]}）
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label>
              来源名称
              <input
                ref={editorNameInputRef}
                type="text"
                className="composer-input"
                placeholder="例如 公司中转 / Claude 代理"
                required
                aria-required="true"
                aria-invalid={Boolean(editorErrors.name) || undefined}
                aria-describedby={editorErrors.name ? editorNameErrorId : undefined}
                value={editor.name}
                disabled={editorBusy || editor.staleConflict}
                onChange={e => {
                  const name = e.target.value
                  clearCandidateState()
                  setEditorErrors(prev => (prev.name ? { ...prev, name: undefined } : prev))
                  setEditor(prev => (prev ? { ...prev, name } : prev))
                }}
              />
            </label>
            {editorErrors.name && (
              <p id={editorNameErrorId} className="account-field-error">
                {editorErrors.name}
              </p>
            )}

            <label>
              接口协议
              <select
                value={editor.protocol}
                disabled={editorBusy || editor.staleConflict}
                onChange={e => {
                  const protocol = e.target.value as CliProviderProtocol
                  clearCandidateState()
                  setEditor(prev =>
                    prev ? { ...prev, protocol, credentialEditId: undefined } : prev,
                  )
                }}
              >
                {ALL_PROTOCOLS.map(p => (
                  <option key={p} value={p}>
                    {PROTOCOL_LABELS[p]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              接口地址
              <input
                ref={editorBaseUrlInputRef}
                type="text"
                className="composer-input"
                placeholder="https://api.example.com/v1"
                required
                aria-required="true"
                aria-invalid={Boolean(editorErrors.baseUrl) || undefined}
                aria-describedby={
                  editorErrors.baseUrl
                    ? `${editorBaseUrlHintId} ${editorBaseUrlErrorId}`
                    : editorBaseUrlHintId
                }
                value={editor.baseUrl}
                disabled={editorBusy || editor.staleConflict}
                onChange={e => {
                  const baseUrl = e.target.value
                  clearCandidateState()
                  setEditorErrors(prev => (prev.baseUrl ? { ...prev, baseUrl: undefined } : prev))
                  setEditor(prev =>
                    prev ? { ...prev, baseUrl, credentialEditId: undefined } : prev,
                  )
                }}
              />
            </label>
            <p id={editorBaseUrlHintId} className="account-hint">
              填写完整接口地址，例如 https://api.example.com/v1
            </p>
            {editorErrors.baseUrl && (
              <p id={editorBaseUrlErrorId} className="account-field-error">
                {editorErrors.baseUrl}
              </p>
            )}

            <div className="account-actions">
              <button
                type="button"
                className="mini-btn"
                disabled={editorBusy || editor.staleConflict}
                onClick={() => void handleEditorCredential()}
              >
                <KeyRound size={13} aria-hidden="true" />
                {editor.credentialEditId
                  ? '已录入新密钥（重新录入）'
                  : editor.keyConfigured
                    ? '安全更换密钥（留空保留原密钥）'
                    : '安全录入密钥'}
              </button>
              <button
                type="button"
                className="mini-btn"
                disabled={editorBusy || editor.staleConflict || !editor.baseUrl.trim()}
                onClick={() => void handleDiscoverModels()}
              >
                拉取可用模型
              </button>
            </div>

            {candidate && candidate.models.length > 0 && (
              <fieldset className="candidate-box">
                <legend>勾选要启用的候选模型（已选 {selectedCandidateIds.length}）</legend>
                <div className="account-card-head">
                  <button
                    type="button"
                    className="link ml-auto"
                    onClick={() =>
                      setSelectedCandidateIds(
                        selectedCandidateIds.length === candidate.models.length
                          ? []
                          : candidate.models.map(m => m.id),
                      )
                    }
                  >
                    {selectedCandidateIds.length === candidate.models.length ? '清空' : '全选'}
                  </button>
                </div>
                <div className="candidate-list">
                  {candidate.models.map(item => {
                    const checked = selectedCandidateIds.includes(item.id)
                    return (
                      <label key={item.id} className="account-check">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedCandidateIds(prev =>
                              checked ? prev.filter(x => x !== item.id) : [...prev, item.id],
                            )
                          }
                        />
                        <span className="truncate">{item.displayName || item.id}</span>
                      </label>
                    )
                  })}
                </div>
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    disabled={editorBusy || editor.staleConflict || selectedCandidateIds.length === 0}
                    onClick={() => void handleSaveCandidate()}
                  >
                    <Check size={13} aria-hidden="true" /> 保存所选模型
                  </button>
                </div>
              </fieldset>
            )}

            {candidate && candidate.models.length === 0 && (
              <div className="candidate-box">
                <p className="account-hint">
                  接口已连通，但未返回候选列表。请在下方填写模型名称后，点击「用已验证凭据保存」直接复用刚才录入的密钥。
                </p>
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    disabled={
                      editorBusy || editor.staleConflict || manualEditorModelIds.length === 0
                    }
                    onClick={() => void handleSaveCandidate(manualEditorModelIds)}
                  >
                    <Check size={13} aria-hidden="true" /> 用已验证凭据保存
                  </button>
                </div>
              </div>
            )}

            <label>
              手动模型列表
              <input
                ref={editorModelsInputRef}
                type="text"
                className="composer-input"
                placeholder="逗号分隔，例如 gpt-4.1, o4-mini"
                aria-invalid={Boolean(editorErrors.models) || undefined}
                aria-describedby={
                  editorErrors.models
                    ? `${editorModelsHintId} ${editorModelsErrorId}`
                    : editorModelsHintId
                }
                value={editor.modelsText}
                disabled={editorBusy || editor.staleConflict}
                onChange={e => {
                  setEditorErrors(prev => (prev.models ? { ...prev, models: undefined } : prev))
                  setEditor(prev => (prev ? { ...prev, modelsText: e.target.value } : prev))
                }}
              />
            </label>
            <p id={editorModelsHintId} className="account-hint">
              多个模型名称用逗号分隔，例如 gpt-4.1, o4-mini
            </p>
            {editorErrors.models && (
              <p id={editorModelsErrorId} className="account-field-error">
                {editorErrors.models}
              </p>
            )}

            <label className="account-check">
              <input
                type="checkbox"
                checked={editor.enabled}
                disabled={editorBusy || editor.staleConflict}
                onChange={e => {
                  const enabled = e.target.checked
                  clearCandidateState()
                  setEditor(prev => (prev ? { ...prev, enabled } : prev))
                }}
              />
              <span>保存后立即启用此来源</span>
            </label>

            <div className="account-actions justify-end">
              <button
                type="button"
                className="mini-btn"
                disabled={editorBusy}
                onClick={closeEditorAndRestoreFocus}
              >
                取消
              </button>
              <button
                type="submit"
                className="mini-btn primary-soft"
                disabled={editorBusy || editor.staleConflict}
              >
                {editorBusy ? '保存中…' : '保存来源'}
              </button>
            </div>
          </form>
        )}
      </div>

      {/* 4. 模型细项与独立顾问 */}
      <div className="account-card">
        <div className="account-card-head">
          <h4>当前模型与思考细项</h4>
          {activeConversationId && (
            <div className="delivery-switch ml-auto" role="group" aria-label="选模范围">
              <button
                type="button"
                aria-pressed={modelScope === 'global'}
                onClick={() => handleSwitchModelScope('global')}
              >
                全局默认
              </button>
              <button
                type="button"
                aria-pressed={modelScope === 'conversation'}
                onClick={() => handleSwitchModelScope('conversation')}
              >
                仅本页
              </button>
            </div>
          )}
        </div>

        <div
          className={modelsLoadError ? 'account-banner' : 'sr-only'}
          role="alert"
          aria-live="assertive"
          aria-atomic="true"
          data-tone={modelsLoadError ? 'error' : undefined}
        >
          {modelsLoadError ? (
            <>
              <span>{modelsLoadError}</span>
              <button
                type="button"
                className="mini-btn"
                onClick={() => void loadModelsForScope(modelScope, { preserveDraft: false })}
              >
                重试
              </button>
            </>
          ) : null}
        </div>

        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={!modelsLoadError && loadedScopeKey !== currentScopeKey ? 'account-hint' : 'sr-only'}
        >
          {!modelsLoadError && loadedScopeKey !== currentScopeKey ? '正在读取当前范围的模型设置…' : ''}
        </p>

        {!modelsLoadError && loadedScopeKey === currentScopeKey && models.length === 0 ? (
          <p className="account-hint">暂无可用模型，请先登录 MiniMax 或添加自定义模型来源。</p>
        ) : !modelsLoadError && loadedScopeKey === currentScopeKey ? (
          <>
            <label>
              选择模型
              <select
                value={selectedModelKey}
                disabled={applyingModel || loadedScopeKey !== currentScopeKey}
                onChange={e => handleSelectModelKey(e.target.value)}
              >
                {groupedModels.map(([providerId, list]) => (
                  <optgroup key={providerId} label={providerId}>
                    {list.map(m => {
                      const tags: string[] = []
                      if (m.selected) tags.push('当前')
                      if (m.favorite) tags.push('★')
                      if (m.inputKinds?.includes('image')) tags.push('图')
                      if (m.inputKinds?.includes('video')) tags.push('视')
                      const ctx = formatContextLimit(m.contextLimit)
                      if (ctx) tags.push(ctx)
                      const suffix = tags.length > 0 ? ` · ${tags.join(' ')}` : ''
                      return (
                        <option
                          key={encodeModelKey(m.providerId, m.modelId)}
                          value={encodeModelKey(m.providerId, m.modelId)}
                        >
                          {m.displayName || m.modelId}
                          {suffix}
                        </option>
                      )
                    })}
                  </optgroup>
                ))}
              </select>
            </label>

            {selectedModel && (
              <div className="account-row">
                <small>
                  {selectedModel.favorite && (
                    <>
                      <Star size={12} aria-hidden="true" />
                      <span className="sr-only">收藏模型，</span>
                    </>
                  )}
                  支持能力：
                  {selectedModel.inputKinds?.length
                    ? selectedModel.inputKinds
                        .map(k => (k === 'text' ? '文字' : k === 'image' ? '图片' : '视频'))
                        .join(' / ')
                    : '文字'}
                  {selectedModel.contextLimit
                    ? ` · 上限 ${formatContextLimit(selectedModel.contextLimit)}`
                    : ''}
                </small>
              </div>
            )}

            {selectedModel?.variants && selectedModel.variants.length > 0 && (
              <label>
                思考档位
                <select
                  value={variantChoice}
                  disabled={applyingModel}
                  onChange={e => {
                    setVariantChoice(e.target.value)
                    modelDraftDirtyRef.current = true
                  }}
                >
                  <option value="default">跟随默认</option>
                  <option value="off">显式关闭思考</option>
                  {selectedModel.variants
                    .filter(v => v.trim().length > 0)
                    .map(v => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                </select>
              </label>
            )}

            {selectedModel?.thinking && selectedModel.thinking.efforts.length > 0 && (
              <label>
                思考强度
                <select
                  value={effortChoice}
                  disabled={applyingModel}
                  onChange={e => {
                    setEffortChoice(e.target.value)
                    modelDraftDirtyRef.current = true
                  }}
                >
                  <option value="">默认</option>
                  {selectedModel.thinking.efforts.map(effort => (
                    <option key={effort} value={effort}>
                      {effort}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {typeof selectedModel?.contextLimit === 'number' && (
              <>
                <label>
                  上下文上限
                  <input
                    ref={contextLimitInputRef}
                    type="number"
                    min={MIN_CONTEXT_LIMIT}
                    max={selectedModel.contextLimit}
                    step={CONTEXT_LIMIT_STEP}
                    className="composer-input"
                    style={{ maxWidth: 132, marginLeft: 'auto' }}
                    placeholder={`留空默认（≤ ${selectedModel.contextLimit}）`}
                    aria-invalid={Boolean(contextLimitError) || undefined}
                    aria-describedby={
                      contextLimitError
                        ? `${contextLimitHintId} ${contextLimitErrorId}`
                        : contextLimitHintId
                    }
                    value={contextLimitDraft}
                    disabled={applyingModel}
                    onChange={e => {
                      setContextLimitDraft(e.target.value)
                      setContextLimitError(null)
                      modelDraftDirtyRef.current = true
                    }}
                  />
                </label>
                <p id={contextLimitHintId} className="account-hint">
                  留空使用默认；自定义需为 ≥ {MIN_CONTEXT_LIMIT} 且为 {CONTEXT_LIMIT_STEP} 整数倍的数值（或模型最大值 {selectedModel.contextLimit}）。
                </p>
                {contextLimitError && (
                  <p id={contextLimitErrorId} className="account-field-error">
                    {contextLimitError}
                  </p>
                )}
              </>
            )}

            <div className="account-actions justify-end">
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={
                  applyingModel ||
                  !selectedModel ||
                  loadedScopeKey !== currentScopeKey ||
                  Boolean(modelsLoadError)
                }
                onClick={() => void handleApplyModel()}
              >
                {applyingModel ? '应用中…' : '应用模型设置'}
              </button>
            </div>
          </>
        ) : null}

        <div className="account-divider" />

        <div className="account-card-head">
          <h4>
            <Sparkles size={14} aria-hidden="true" /> 独立顾问模型
          </h4>
          <input
            type="checkbox"
            aria-label="开启独立顾问模型"
            className="ml-auto"
            checked={advisor.enabled}
            disabled={advisorBusy}
            onChange={e => void handleToggleAdvisor(e.target.checked)}
          />
        </div>
        <p className="account-hint">独立于主对话模型，负责在复杂任务时提供辅助建议。</p>
        {models.length > 0 && (
          <label>
            顾问模型
            <select
              value={currentAdvisorKey}
              disabled={advisorBusy || !advisor.enabled}
              onChange={e => void handleSelectAdvisorModel(e.target.value)}
            >
              <option value="">选择顾问模型…</option>
              {groupedModels.map(([providerId, list]) => (
                <optgroup key={providerId} label={providerId}>
                  {list.map(m => {
                    const key = encodeModelKey(m.providerId, m.modelId)
                    return (
                      <option key={key} value={key}>
                        {m.displayName || m.modelId}
                      </option>
                    )
                  })}
                </optgroup>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  )
}
