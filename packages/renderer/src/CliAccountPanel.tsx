import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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

function formatOAuthSummary(oauth: CliOAuthState): { text: string; tone: 'ok' | 'busy' | 'warn' | 'muted' } {
  switch (oauth.state) {
    case 'signed-in':
      return {
        text: oauth.displayName ? `已登录（${oauth.displayName}）` : '已登录',
        tone: 'ok',
      }
    case 'authorizing':
      return {
        text: oauth.interaction === 'manual' ? '等待手动粘贴授权码…' : '等待浏览器完成授权…',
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
  return /409|conflict|revision|过期|冲突/iu.test(msg)
}

function parseModelsText(raw: string): { id: string }[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，\n]/u)
        .map(s => s.trim())
        .filter(Boolean),
    ),
  ).map(id => ({ id }))
}

interface ProviderEditorState {
  readonly mode: 'new' | 'edit'
  readonly providerId?: string
  readonly expectedRevision?: string
  readonly name: string
  readonly protocol: CliProviderProtocol
  readonly baseUrl: string
  readonly enabled: boolean
  readonly modelsText: string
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
  const [editorBusy, setEditorBusy] = useState(false)
  const [candidate, setCandidate] = useState<CliProviderCandidate | null>(null)
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<readonly string[]>([])
  const [testingProviderId, setTestingProviderId] = useState<string>()
  const [testFeedback, setTestFeedback] = useState<Record<string, { ok: boolean; text: string }>>(
    {},
  )
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>()

  // Model detail selection
  const [modelScope, setModelScope] = useState<'global' | 'conversation'>('global')
  const [selectedModelKey, setSelectedModelKey] = useState('')
  const [variantChoice, setVariantChoice] = useState<'default' | 'off' | string>('default')
  const [effortChoice, setEffortChoice] = useState('')
  const [contextLimitDraft, setContextLimitDraft] = useState('')
  const [applyingModel, setApplyingModel] = useState(false)
  const [advisorBusy, setAdvisorBusy] = useState(false)

  const refreshSeqRef = useRef(0)

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text })
      onNotify?.(text)
    },
    [onNotify],
  )

  const refreshAll = useCallback(async () => {
    const seq = ++refreshSeqRef.current
    setLoading(true)
    try {
      const [nextStatus, nextPresets, nextProviders, nextModels, nextAdvisor] = await Promise.all([
        cliAccount.getStatus(),
        cliAccount.listProviderPresets(),
        cliAccount.listProviders(),
        cliAccount.listModels(),
        cliAccount.getAdvisor(),
      ])
      if (seq !== refreshSeqRef.current) return
      setStatus(nextStatus)
      setPresets(nextPresets)
      setProviders(nextProviders)
      setModels(nextModels)
      setAdvisor(nextAdvisor)
      setSelectedModelKey(prev => {
        if (prev && nextModels.some(m => encodeModelKey(m.providerId, m.modelId) === prev)) {
          return prev
        }
        const first = nextModels[0]
        return first ? encodeModelKey(first.providerId, first.modelId) : ''
      })
    } catch (err) {
      if (seq !== refreshSeqRef.current) return
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : '读取账号与模型信息失败，请稍后重试',
      })
    } finally {
      if (seq === refreshSeqRef.current) setLoading(false)
    }
  }, [cliAccount])

  useEffect(() => {
    if (!visible) return
    void refreshAll()
  }, [visible, refreshAll])

  // Poll gently while either OAuth flow is actively authorizing.
  const isAuthorizing =
    status?.minimax.oauth.state === 'authorizing' || status?.codex.state === 'authorizing'

  useEffect(() => {
    if (!visible || !isAuthorizing) return
    const timer = window.setInterval(() => {
      void cliAccount
        .getStatus()
        .then(next => {
          setStatus(next)
          if (
            next.minimax.oauth.state !== 'authorizing' &&
            next.codex.state !== 'authorizing'
          ) {
            void refreshAll()
            onAccountUpdated?.()
          }
        })
        .catch(() => undefined)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [visible, isAuthorizing, cliAccount, refreshAll, onAccountUpdated])

  const selectedModel = useMemo(
    () => models.find(m => encodeModelKey(m.providerId, m.modelId) === selectedModelKey),
    [models, selectedModelKey],
  )

  useEffect(() => {
    if (!selectedModel) return
    setVariantChoice('default')
    setEffortChoice(selectedModel.thinking?.default ?? '')
    setContextLimitDraft(
      typeof selectedModel.contextLimit === 'number' ? String(selectedModel.contextLimit) : '',
    )
  }, [selectedModelKey, selectedModel])

  const groupedModels = useMemo(() => {
    const groups = new Map<string, CliModelOption[]>()
    for (const model of models) {
      const list = groups.get(model.providerId) ?? []
      list.push(model)
      groups.set(model.providerId, list)
    }
    return [...groups.entries()]
  }, [models])

  async function handleSwitchMiniMaxSource(source: MiniMaxModelSource) {
    if (accountBusy) return
    setAccountBusy(true)
    try {
      const next = await cliAccount.setMiniMaxModelSource(source)
      setStatus(next)
      await refreshAll()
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
      await refreshAll()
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
      await refreshAll()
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
        await refreshAll()
        onAccountUpdated?.()
        report(true, `${provider === 'minimax' ? 'MiniMax' : 'Codex'} 登录成功`)
      } else if (nextState.state === 'authorizing') {
        report(
          true,
          nextState.interaction === 'manual'
            ? '请在弹出的安全窗口粘贴授权码'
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
      report(true, '已取消正在进行的授权')
    } catch (err) {
      report(false, err instanceof Error ? err.message : '取消授权失败')
    } finally {
      setAccountBusy(false)
    }
  }

  async function handleLogout(provider: CliOAuthProvider) {
    if (accountBusy) return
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
      await refreshAll()
      onAccountUpdated?.()
      report(true, `已退出 ${provider === 'minimax' ? 'MiniMax' : 'Codex'} 登录`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '退出登录失败')
    } finally {
      setAccountBusy(false)
    }
  }

  function openNewProviderEditor() {
    setCandidate(null)
    setSelectedCandidateIds([])
    setEditor({
      mode: 'new',
      name: '',
      protocol: 'openai-completions',
      baseUrl: '',
      enabled: true,
      modelsText: '',
      keyConfigured: false,
    })
  }

  function openEditProviderEditor(provider: CliProviderView) {
    setCandidate(null)
    setSelectedCandidateIds([])
    setEditor({
      mode: 'edit',
      providerId: provider.id,
      expectedRevision: provider.revision,
      name: provider.name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled,
      modelsText: provider.models.map(m => m.id).join(', '),
      keyConfigured: provider.keyConfigured,
    })
  }

  function applyPreset(presetId: string) {
    const preset = presets.find(p => p.id === presetId)
    if (!preset) return
    setCandidate(null)
    setSelectedCandidateIds([])
    setEditor(prev =>
      prev
        ? {
            ...prev,
            name: prev.name || preset.name,
            protocol: preset.protocol,
            baseUrl: preset.baseUrl ?? prev.baseUrl,
            // Changing protocol or endpoint invalidates any prior credential edit handle.
            credentialEditId: undefined,
          }
        : prev,
    )
  }

  async function handleEditorCredential() {
    if (!editor || editorBusy) return
    const trimmedUrl = editor.baseUrl.trim()
    if (!trimmedUrl) {
      report(false, '请先填写接口地址，再安全录入密钥')
      return
    }
    setEditorBusy(true)
    try {
      const handle = await cliAccount.beginCredentialEdit({
        kind: 'custom',
        ...(editor.providerId ? { providerId: editor.providerId } : {}),
        protocol: editor.protocol,
        baseUrl: trimmedUrl,
      })
      if (!handle) return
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
      models: parseModelsText(current.modelsText),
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

  async function handleDiscoverModels() {
    if (!editor || editorBusy) return
    const draft = buildEditorDraft(editor)
    if (!draft.name || !draft.baseUrl) {
      report(false, '请先填写来源名称和接口地址')
      return
    }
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
          : '接口连接成功，但未返回候选模型，可手动填写模型名后保存',
      )
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await refreshAll()
        report(false, '配置已被更新，已刷新最新列表，请重新打开编辑后再拉取')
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

  async function handleSaveCandidate() {
    if (!editor || !candidate || editorBusy) return
    if (selectedCandidateIds.length === 0) {
      report(false, '请至少勾选一个模型')
      return
    }
    setEditorBusy(true)
    try {
      const saved = await cliAccount.saveProviderCandidate(
        candidate.candidateId,
        buildCandidateTarget(editor),
        selectedCandidateIds,
      )
      setCandidate(null)
      setSelectedCandidateIds([])
      setEditor(null)
      await refreshAll()
      onAccountUpdated?.()
      report(true, `已保存模型来源「${saved.name}」（共 ${saved.models.length} 个模型）`)
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await refreshAll()
        report(false, '配置版本已变化，已刷新最新列表，请重新核对后再保存')
      } else {
        report(false, err instanceof Error ? err.message : '保存候选模型失败')
      }
    } finally {
      setEditorBusy(false)
    }
  }

  async function handleSaveProvider() {
    if (!editor || editorBusy) return
    const draft = buildEditorDraft(editor)
    if (!draft.name || !draft.baseUrl) {
      report(false, '请填写来源名称和接口地址')
      return
    }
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
      setCandidate(null)
      setSelectedCandidateIds([])
      setEditor(null)
      await refreshAll()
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
        await refreshAll()
        report(false, '该来源刚刚在其他地方更新过，已刷新最新列表，请核对后再保存')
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
      await refreshAll()
      onAccountUpdated?.()
      report(true, `${provider.name} 已${provider.enabled ? '停用' : '启用'}`)
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await refreshAll()
        report(false, '来源版本已更新，已为你刷新列表')
      } else {
        report(false, err instanceof Error ? err.message : '切换启用状态失败')
      }
    } finally {
      setEditorBusy(false)
    }
  }

  async function handleTestProvider(provider: CliProviderView) {
    if (testingProviderId) return
    setTestingProviderId(provider.id)
    try {
      const result = await cliAccount.testProvider(provider.id, provider.models[0]?.id)
      const feedback = formatProviderTestResult(result)
      setTestFeedback(prev => ({ ...prev, [provider.id]: feedback }))
      report(feedback.ok, `${provider.name}：${feedback.text}`)
    } catch (err) {
      const text = err instanceof Error ? err.message : '连通测试失败'
      setTestFeedback(prev => ({ ...prev, [provider.id]: { ok: false, text } }))
      report(false, `${provider.name}：${text}`)
    } finally {
      setTestingProviderId(undefined)
    }
  }

  async function handleDeleteProvider(provider: CliProviderView) {
    if (editorBusy) return
    setEditorBusy(true)
    try {
      await cliAccount.deleteProvider(provider.id, provider.revision)
      setConfirmDeleteId(undefined)
      if (editor?.providerId === provider.id) {
        setEditor(null)
        setCandidate(null)
      }
      await refreshAll()
      onAccountUpdated?.()
      report(true, `已删除模型来源「${provider.name}」`)
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await refreshAll()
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
    setApplyingModel(true)
    try {
      const parsedContext = Number(contextLimitDraft.trim())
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
        ...(Number.isFinite(parsedContext) && parsedContext > 0
          ? { contextLimit: Math.round(parsedContext) }
          : {}),
      }
      const targetConv = modelScope === 'conversation' ? activeConversationId : undefined
      const applied = await cliAccount.selectModel(selection, targetConv)
      onAccountUpdated?.()
      report(
        true,
        targetConv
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

  return (
    <div className="account-center">
      <div className="setting-action" style={{ marginTop: 0 }}>
        <h3>账号与模型来源</h3>
        <button
          type="button"
          className="mini-btn ml-auto"
          disabled={loading}
          onClick={() => void refreshAll()}
        >
          <RefreshCw size={13} />
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {banner && (
        <div
          className="account-banner"
          role="status"
          data-tone={banner.ok ? 'ok' : 'error'}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            className="icon-xs"
            aria-label="关闭提示"
            onClick={() => setBanner(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* 1. MiniMax 账号与凭据卡 */}
      <div className="account-card">
        <div className="account-card-head">
          <strong>MiniMax 账号</strong>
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
        </div>

        {status?.minimax.oauth.state === 'signed-in' ? (
          <div className="account-actions">
            <button
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() => void handleLogout('minimax')}
            >
              <LogOut size={13} /> 退出登录
            </button>
          </div>
        ) : status?.minimax.oauth.state === 'authorizing' ? (
          <div className="account-actions">
            <button
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() =>
                void handleCancelOAuth('minimax', status.minimax.oauth.state === 'authorizing' ? status.minimax.oauth.attemptId : '')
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
              <option value="manual">手动授权码</option>
            </select>
            <button
              type="button"
              className="mini-btn primary-soft"
              disabled={accountBusy}
              onClick={() => void handleStartOAuth('minimax')}
            >
              <LogIn size={13} /> 登录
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
            <KeyRound size={13} />
            {status?.minimax.apiKeySource === 'saved' ? '更新密钥' : '安全录入密钥'}
          </button>
          {status?.minimax.apiKeySource === 'saved' && (
            <button
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() => void handleRemoveMiniMaxKey()}
            >
              <Trash2 size={13} /> 删除密钥
            </button>
          )}
        </div>
      </div>

      {/* 2. Codex 独立授权状态卡 */}
      <div className="account-card">
        <div className="account-card-head">
          <strong>Codex 账号授权</strong>
          <small className="ml-auto" data-tone={codexOAuth?.tone ?? 'muted'}>
            {codexOAuth?.text ?? '读取中…'}
          </small>
        </div>
        <p className="account-hint">独立 OAuth 授权，与自定义 OpenAI Responses 密钥互不影响。</p>
        <div className="account-actions">
          {status?.codex.state === 'signed-in' ? (
            <button
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() => void handleLogout('codex')}
            >
              <LogOut size={13} /> 断开连接
            </button>
          ) : status?.codex.state === 'authorizing' ? (
            <button
              type="button"
              className="mini-btn"
              disabled={accountBusy}
              onClick={() =>
                void handleCancelOAuth('codex', status.codex.state === 'authorizing' ? status.codex.attemptId : '')
              }
            >
              取消授权
            </button>
          ) : (
            <button
              type="button"
              className="mini-btn primary-soft"
              disabled={accountBusy}
              onClick={() => void handleStartOAuth('codex')}
            >
              <LogIn size={13} /> 连接 Codex
            </button>
          )}
        </div>
      </div>

      {/* 3. 四协议自定义模型来源管理 */}
      <div className="account-card">
        <div className="account-card-head">
          <strong>自定义模型来源</strong>
          <button
            type="button"
            className="mini-btn primary-soft ml-auto"
            disabled={editorBusy}
            onClick={openNewProviderEditor}
          >
            <Plus size={13} /> 添加来源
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
              const fb = testFeedback[provider.id]
              const confirmingDelete = confirmDeleteId === provider.id
              return (
                <div key={provider.id} className="provider-item">
                  <div className="provider-item-head">
                    <strong className="truncate">{provider.name}</strong>
                    <small className="provider-badge">
                      {PROTOCOL_LABELS[provider.protocol]}
                    </small>
                    <small className="ml-auto">
                      {provider.enabled ? '启用中' : '已停用'}
                    </small>
                  </div>
                  <small className="truncate" title={provider.baseUrl}>
                    {provider.baseUrl} · {provider.keyConfigured ? '已配密钥' : '未配密钥'} ·{' '}
                    {provider.models.length} 个模型
                  </small>
                  {fb && (
                    <small style={{ color: fb.ok ? 'var(--green)' : 'var(--rose)' }}>
                      {fb.text}
                    </small>
                  )}
                  <div className="account-actions">
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={editorBusy}
                      onClick={() => void handleToggleProviderEnabled(provider)}
                    >
                      {provider.enabled ? '停用' : '启用'}
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={Boolean(testingProviderId)}
                      onClick={() => void handleTestProvider(provider)}
                    >
                      <ShieldCheck size={13} />
                      {testingProviderId === provider.id ? '测试中…' : '测通'}
                    </button>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={editorBusy}
                      onClick={() => openEditProviderEditor(provider)}
                    >
                      编辑
                    </button>
                    {confirmingDelete ? (
                      <>
                        <button
                          type="button"
                          className="mini-btn primary-soft"
                          disabled={editorBusy}
                          onClick={() => void handleDeleteProvider(provider)}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          disabled={editorBusy}
                          onClick={() => setConfirmDeleteId(undefined)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="mini-btn"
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
          <div className="provider-editor">
            <div className="account-card-head">
              <strong>{editor.mode === 'new' ? '新增模型来源' : `编辑「${editor.name}」`}</strong>
              <button
                type="button"
                className="icon-xs ml-auto"
                aria-label="关闭编辑表单"
                onClick={() => {
                  setEditor(null)
                  setCandidate(null)
                }}
              >
                <X size={13} />
              </button>
            </div>

            {editor.mode === 'new' && presets.length > 0 && (
              <label>
                快速预设
                <select
                  defaultValue=""
                  disabled={editorBusy}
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
                type="text"
                className="composer-input"
                placeholder="例如 公司中转 / Claude 代理"
                value={editor.name}
                disabled={editorBusy}
                onChange={e => setEditor(prev => (prev ? { ...prev, name: e.target.value } : prev))}
              />
            </label>

            <label>
              接口协议
              <select
                value={editor.protocol}
                disabled={editorBusy}
                onChange={e => {
                  const protocol = e.target.value as CliProviderProtocol
                  setCandidate(null)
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
                type="text"
                className="composer-input"
                placeholder="https://api.example.com/v1"
                value={editor.baseUrl}
                disabled={editorBusy}
                onChange={e => {
                  const baseUrl = e.target.value
                  setCandidate(null)
                  setEditor(prev =>
                    prev ? { ...prev, baseUrl, credentialEditId: undefined } : prev,
                  )
                }}
              />
            </label>

            <div className="account-actions">
              <button
                type="button"
                className="mini-btn"
                disabled={editorBusy}
                onClick={() => void handleEditorCredential()}
              >
                <KeyRound size={13} />
                {editor.credentialEditId
                  ? '已录入新密钥（重新录入）'
                  : editor.keyConfigured
                    ? '安全更换密钥（留空保留原密钥）'
                    : '安全录入密钥'}
              </button>
              <button
                type="button"
                className="mini-btn"
                disabled={editorBusy || !editor.baseUrl.trim()}
                onClick={() => void handleDiscoverModels()}
              >
                拉取可用模型
              </button>
            </div>

            {candidate && candidate.models.length > 0 && (
              <div className="candidate-box">
                <div className="account-card-head">
                  <small>勾选要启用的候选模型（已选 {selectedCandidateIds.length}）</small>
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
                    disabled={editorBusy || selectedCandidateIds.length === 0}
                    onClick={() => void handleSaveCandidate()}
                  >
                    <Check size={13} /> 保存所选模型
                  </button>
                </div>
              </div>
            )}

            <label>
              手动模型列表
              <input
                type="text"
                className="composer-input"
                placeholder="逗号分隔，例如 gpt-4.1, o4-mini"
                value={editor.modelsText}
                disabled={editorBusy}
                onChange={e =>
                  setEditor(prev => (prev ? { ...prev, modelsText: e.target.value } : prev))
                }
              />
            </label>

            <label className="account-check">
              <input
                type="checkbox"
                checked={editor.enabled}
                disabled={editorBusy}
                onChange={e =>
                  setEditor(prev => (prev ? { ...prev, enabled: e.target.checked } : prev))
                }
              />
              <span>保存后立即启用此来源</span>
            </label>

            <div className="account-actions justify-end">
              <button
                type="button"
                className="mini-btn"
                disabled={editorBusy}
                onClick={() => {
                  setEditor(null)
                  setCandidate(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={editorBusy}
                onClick={() => void handleSaveProvider()}
              >
                {editorBusy ? '保存中…' : '保存来源'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 4. 模型细项与独立顾问 */}
      <div className="account-card">
        <div className="account-card-head">
          <strong>当前模型与思考细项</strong>
          {activeConversationId && (
            <div className="delivery-switch ml-auto" role="group" aria-label="选模范围">
              <button
                type="button"
                aria-pressed={modelScope === 'global'}
                onClick={() => setModelScope('global')}
              >
                全局默认
              </button>
              <button
                type="button"
                aria-pressed={modelScope === 'conversation'}
                onClick={() => setModelScope('conversation')}
              >
                仅本页
              </button>
            </div>
          )}
        </div>

        {models.length === 0 ? (
          <p className="account-hint">暂无可用模型，请先登录 MiniMax 或添加自定义模型来源。</p>
        ) : (
          <>
            <label>
              选择模型
              <select
                value={selectedModelKey}
                disabled={applyingModel}
                onChange={e => setSelectedModelKey(e.target.value)}
              >
                {groupedModels.map(([providerId, list]) => (
                  <optgroup key={providerId} label={providerId}>
                    {list.map(m => {
                      const tags: string[] = []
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
                  {selectedModel.favorite && <Star size={12} />}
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
                  onChange={e => setVariantChoice(e.target.value)}
                >
                  <option value="default">跟随默认</option>
                  <option value="off">显式关闭思考</option>
                  {selectedModel.variants.map(v => (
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
                  onChange={e => setEffortChoice(e.target.value)}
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
              <label>
                上下文上限
                <input
                  type="number"
                  min={1024}
                  max={selectedModel.contextLimit}
                  step={1024}
                  className="composer-input"
                  style={{ maxWidth: 132, marginLeft: 'auto' }}
                  value={contextLimitDraft}
                  disabled={applyingModel}
                  onChange={e => setContextLimitDraft(e.target.value)}
                />
              </label>
            )}

            <div className="account-actions justify-end">
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={applyingModel || !selectedModel}
                onClick={() => void handleApplyModel()}
              >
                {applyingModel ? '应用中…' : '应用模型设置'}
              </button>
            </div>
          </>
        )}

        <div className="account-divider" />

        <div className="account-card-head">
          <strong>
            <Sparkles size={14} /> 独立顾问模型
          </strong>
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
