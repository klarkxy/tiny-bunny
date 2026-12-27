import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BookMarked,
  Clock,
  History,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
  X,
} from 'lucide-react'
import type {
  CliBridgesBridge,
  CliCronDefinition,
  CliCronInput,
  CliCronRun,
  CliHookEntry,
  CliHookList,
  CliHookScope,
  CliHookScopeRef,
  CliMemoryChange,
  CliMemoryRole,
  CliMemoryState,
  CliMemoryTopic,
  CliMemoryTopicDetail,
  ConversationId,
  FolderGrant,
  ModelRef,
  ProviderStatus,
} from '@tiny-bunny/shared-contract'

export type BridgesTab = 'cron' | 'hooks' | 'memory'

const MEMORY_ROLE_LABELS: Record<CliMemoryRole, string> = {
  bunny: 'Bunny（主对话）',
  planner: '规划角色',
  worker: '执行角色',
}

const V2_STATUS_LABELS: Record<CliMemoryState['v2']['runtimeStatus'], string> = {
  active: '已激活',
  'configurable-only': '仅已配置（待全链路启用）',
  unavailable: '暂不可用',
}

const HOOK_EVENT_LABELS: Record<string, string> = {
  SessionStart: '会话开始时',
  SessionEnd: '会话结束时',
  UserPromptSubmit: '提交消息前',
  PreToolUse: '工具执行前',
  PermissionRequest: '请求权限时',
  PostToolUse: '工具执行后',
  SubagentStart: '子任务启动',
  SubagentStop: '子任务结束',
  Stop: '回复结束时',
  PreCompact: '压缩上下文前',
  PostCompact: '压缩上下文后',
}

const CRON_RUN_STATUS_LABELS: Record<CliCronRun['status'], string> = {
  pending: '等待投递',
  delivered: '已投递',
  failed: '投递失败',
}

function formatDateTime(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function toDateTimeLocalValue(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /409|REVISION_CONFLICT|expectedRevision|\brevision\b|版本冲突|版本已变化|版本已过期/iu.test(
    msg,
  )
}

function nextClientRequestId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function encodeModelRef(ref: ModelRef): string {
  return `${encodeURIComponent(ref.providerId)}:${encodeURIComponent(ref.modelId)}`
}

function decodeModelRef(raw: string): ModelRef | undefined {
  const sep = raw.indexOf(':')
  if (sep <= 0) return undefined
  try {
    const providerId = decodeURIComponent(raw.slice(0, sep))
    const modelId = decodeURIComponent(raw.slice(sep + 1))
    if (!providerId || !modelId) return undefined
    return { providerId, modelId }
  } catch {
    return undefined
  }
}

interface CronEditorState {
  readonly mode: 'create' | 'edit'
  readonly cronId?: string
  readonly name: string
  readonly prompt: string
  readonly scheduleKind: 'once' | 'recurring'
  readonly runAtLocal: string
  readonly expression: string
  readonly timezone: string
  readonly maxRunsText: string
  readonly sessionMode: 'new' | 'sessionId'
  readonly sessionId: string
  readonly modelValue: string
  readonly enabled: boolean
}

export interface CliBridgesPanelProps {
  readonly cliBridges: CliBridgesBridge
  readonly visible: boolean
  readonly activeConversationId?: ConversationId
  readonly authorizedFolders: readonly FolderGrant[]
  readonly providers?: readonly ProviderStatus[]
  readonly onNotify?: (message: string) => void
}

export function CliBridgesPanel({
  cliBridges,
  visible,
  activeConversationId,
  authorizedFolders,
  providers = [],
  onNotify,
}: CliBridgesPanelProps) {
  const [tab, setTab] = useState<BridgesTab>('cron')
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null)

  // --- Cron V2 state ---
  const [crons, setCrons] = useState<readonly CliCronDefinition[]>([])
  const [cronNextCursor, setCronNextCursor] = useState<string | undefined>(undefined)
  const [cronHasMore, setCronHasMore] = useState(false)
  const [cronLoading, setCronLoading] = useState(false)
  const [cronBusy, setCronBusy] = useState(false)
  const [cronEditor, setCronEditor] = useState<CronEditorState | null>(null)
  const [confirmDeleteCronId, setConfirmDeleteCronId] = useState<string | null>(null)
  const [runsCronId, setRunsCronId] = useState<string | null>(null)
  const [cronRuns, setCronRuns] = useState<readonly CliCronRun[]>([])
  const [cronRunsCursor, setCronRunsCursor] = useState<string | undefined>(undefined)
  const [cronRunsHasMore, setCronRunsHasMore] = useState(false)
  const [cronRunsLoading, setCronRunsLoading] = useState(false)
  const cronSeqRef = useRef(0)
  const cronMutationSeqRef = useRef(0)
  const cronRunsSeqRef = useRef(0)
  // Reuse the same requestId when retrying a failed manual trigger for the same cron.
  const pendingTriggerReqIdRef = useRef<Record<string, string>>({})

  // --- Hooks state ---
  const [hookScope, setHookScope] = useState<CliHookScope>('user')
  const [hookFolderId, setHookFolderId] = useState<string>(authorizedFolders[0]?.folder.id ?? '')
  const [hookList, setHookList] = useState<CliHookList | null>(null)
  const [hooksLoading, setHooksLoading] = useState(false)
  const [hooksBusy, setHooksBusy] = useState(false)
  const [confirmDeleteHookId, setConfirmDeleteHookId] = useState<string | null>(null)
  const hooksSeqRef = useRef(0)
  const hooksMutationSeqRef = useRef(0)
  const hookScopeRef = useRef(hookScope)
  hookScopeRef.current = hookScope
  const hookFolderIdRef = useRef(hookFolderId)
  hookFolderIdRef.current = hookFolderId

  // --- Memory & Profiles state ---
  const [memoryState, setMemoryState] = useState<CliMemoryState | null>(null)
  const [userProfileText, setUserProfileText] = useState('')
  const [memoryRole, setMemoryRole] = useState<CliMemoryRole>('bunny')
  const [agentProfileText, setAgentProfileText] = useState('')
  const [topics, setTopics] = useState<readonly CliMemoryTopic[]>([])
  const [selectedTopic, setSelectedTopic] = useState<CliMemoryTopicDetail | null>(null)
  const [confirmDeleteTopicId, setConfirmDeleteTopicId] = useState<string | null>(null)
  const [memoryLoading, setMemoryLoading] = useState(false)
  const [memoryBusy, setMemoryBusy] = useState(false)
  const memorySeqRef = useRef(0)
  const memoryConfigMutationSeqRef = useRef(0)
  const roleLoadSeqRef = useRef(0)
  const userProfileDirtyRef = useRef(false)
  const agentProfileDirtyRef = useRef(false)
  const memoryRoleRef = useRef(memoryRole)
  memoryRoleRef.current = memoryRole

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text })
      onNotify?.(text)
    },
    [onNotify],
  )

  // Keep selected project folder aligned with currently authorized folders.
  useEffect(() => {
    if (hookScope === 'project') {
      const stillValid = authorizedFolders.some(g => g.folder.id === hookFolderId)
      if (!stillValid) {
        setHookFolderId(authorizedFolders[0]?.folder.id ?? '')
      }
    } else if (!hookFolderId && authorizedFolders[0]) {
      setHookFolderId(authorizedFolders[0].folder.id)
    }
  }, [authorizedFolders, hookScope, hookFolderId])

  const loadCrons = useCallback(
    async (appendCursor?: string) => {
      const seq = ++cronSeqRef.current
      const startMutation = cronMutationSeqRef.current
      setCronLoading(true)
      try {
        const page = await cliBridges.listCronDefinitions({
          limit: 20,
          ...(appendCursor ? { cursor: appendCursor } : {}),
        })
        if (seq !== cronSeqRef.current || cronMutationSeqRef.current !== startMutation) return
        setCrons(prev => (appendCursor ? [...prev, ...page.items] : page.items))
        setCronHasMore(page.hasMore)
        setCronNextCursor(page.nextCursor)
      } catch (err) {
        if (seq !== cronSeqRef.current) return
        setBanner({ ok: false, text: err instanceof Error ? err.message : '读取定时任务失败' })
      } finally {
        if (seq === cronSeqRef.current) setCronLoading(false)
      }
    },
    [cliBridges],
  )

  const loadCronRuns = useCallback(
    async (cronId: string, appendCursor?: string) => {
      const seq = ++cronRunsSeqRef.current
      setRunsCronId(cronId)
      setCronRunsLoading(true)
      if (!appendCursor) {
        setCronRuns([])
        setCronRunsCursor(undefined)
        setCronRunsHasMore(false)
      }
      try {
        const page = await cliBridges.listCronRuns(cronId, {
          limit: 15,
          ...(appendCursor ? { cursor: appendCursor } : {}),
        })
        if (seq !== cronRunsSeqRef.current) return
        setCronRuns(prev => (appendCursor ? [...prev, ...page.items] : page.items))
        setCronRunsHasMore(page.hasMore)
        setCronRunsCursor(page.nextCursor)
      } catch (err) {
        if (seq !== cronRunsSeqRef.current) return
        setBanner({ ok: false, text: err instanceof Error ? err.message : '读取运行记录失败' })
      } finally {
        if (seq === cronRunsSeqRef.current) setCronRunsLoading(false)
      }
    },
    [cliBridges],
  )

  const currentHookScopeRef = (): CliHookScopeRef | null => {
    if (hookScopeRef.current === 'user') return { scope: 'user' }
    const fid = hookFolderIdRef.current
    return fid ? { scope: 'project', folderId: fid } : null
  }

  const isSameHookScope = (a: CliHookScopeRef | null, b: CliHookScopeRef): boolean => {
    if (!a || a.scope !== b.scope) return false
    if (a.scope === 'project' && b.scope === 'project') {
      return a.folderId === b.folderId
    }
    return true
  }

  const loadHooks = useCallback(
    async (overrideRef?: CliHookScopeRef) => {
      const target = overrideRef ?? currentHookScopeRef()
      if (!target) {
        setHookList(null)
        return
      }
      const seq = ++hooksSeqRef.current
      const startMutation = hooksMutationSeqRef.current
      setHooksLoading(true)
      try {
        const list = await cliBridges.listHooks(target)
        if (seq !== hooksSeqRef.current || hooksMutationSeqRef.current !== startMutation) return
        const current = currentHookScopeRef()
        if (
          !current ||
          current.scope !== target.scope ||
          (current.scope === 'project' &&
            target.scope === 'project' &&
            current.folderId !== target.folderId)
        ) {
          return
        }
        setHookList(list)
      } catch (err) {
        if (seq !== hooksSeqRef.current) return
        setHookList(null)
        setBanner({ ok: false, text: err instanceof Error ? err.message : '读取自动化钩子失败' })
      } finally {
        if (seq === hooksSeqRef.current) setHooksLoading(false)
      }
    },
    [cliBridges],
  )

  const loadRoleMemory = useCallback(
    async (role: CliMemoryRole, preserveDraft = false) => {
      const seq = ++roleLoadSeqRef.current
      setSelectedTopic(null)
      setConfirmDeleteTopicId(null)
      try {
        const [profile, topicList] = await Promise.all([
          cliBridges.getAgentMemory(role),
          cliBridges.listMemoryTopics(role),
        ])
        if (seq !== roleLoadSeqRef.current || memoryRoleRef.current !== role) return
        if (!preserveDraft || !agentProfileDirtyRef.current) {
          setAgentProfileText(profile.content)
          agentProfileDirtyRef.current = false
        }
        setTopics(topicList)
      } catch (err) {
        if (seq !== roleLoadSeqRef.current || memoryRoleRef.current !== role) return
        setBanner({ ok: false, text: err instanceof Error ? err.message : '读取角色资料与话题失败' })
      }
    },
    [cliBridges],
  )

  const loadMemoryAll = useCallback(
    async (preserveDrafts = false) => {
      const seq = ++memorySeqRef.current
      const startConfigMutation = memoryConfigMutationSeqRef.current
      const activeRole = memoryRoleRef.current
      setMemoryLoading(true)
      try {
        const [cfg, userMem] = await Promise.all([
          cliBridges.getMemoryConfig(),
          cliBridges.getUserMemory(),
        ])
        if (seq !== memorySeqRef.current) return
        if (memoryConfigMutationSeqRef.current === startConfigMutation) {
          setMemoryState(cfg)
        }
        if (!preserveDrafts || !userProfileDirtyRef.current) {
          setUserProfileText(userMem.content)
          userProfileDirtyRef.current = false
        }
        await loadRoleMemory(activeRole, preserveDrafts)
      } catch (err) {
        if (seq !== memorySeqRef.current) return
        setBanner({ ok: false, text: err instanceof Error ? err.message : '读取记忆与资料失败' })
      } finally {
        if (seq === memorySeqRef.current) setMemoryLoading(false)
      }
    },
    [cliBridges, loadRoleMemory],
  )

  useEffect(() => {
    if (!visible) return
    if (tab === 'cron') void loadCrons()
    else if (tab === 'memory') void loadMemoryAll(false)
  }, [visible, tab, loadCrons, loadMemoryAll])

  useEffect(() => {
    if (!visible || tab !== 'hooks') return
    void loadHooks()
  }, [visible, tab, hookScope, hookFolderId, loadHooks])

  // --- Cron handlers ---
  function openCreateCronEditor() {
    setCronEditor({
      mode: 'create',
      name: '',
      prompt: '',
      scheduleKind: 'recurring',
      runAtLocal: toDateTimeLocalValue(Date.now() + 30 * 60_000),
      expression: '0 9 * * *',
      timezone: defaultTimezone(),
      maxRunsText: '',
      sessionMode: 'new',
      sessionId: activeConversationId ?? 'bunny',
      modelValue: '',
      enabled: true,
    })
  }

  function openEditCronEditor(item: CliCronDefinition) {
    setCronEditor({
      mode: 'edit',
      cronId: item.cronId,
      name: item.name,
      prompt: item.prompt,
      scheduleKind: item.schedule.kind,
      runAtLocal:
        item.schedule.kind === 'once'
          ? toDateTimeLocalValue(item.schedule.runAtMs)
          : toDateTimeLocalValue(Date.now() + 30 * 60_000),
      expression: item.schedule.kind === 'recurring' ? item.schedule.expression : '0 9 * * *',
      timezone: item.schedule.kind === 'recurring' ? item.schedule.timezone : defaultTimezone(),
      maxRunsText:
        item.schedule.kind === 'recurring' && item.schedule.maxRuns !== undefined
          ? String(item.schedule.maxRuns)
          : '',
      sessionMode: item.sessionTarget.mode,
      sessionId:
        item.sessionTarget.mode === 'sessionId'
          ? item.sessionTarget.sessionId
          : (activeConversationId ?? 'bunny'),
      modelValue: item.model ? encodeModelRef(item.model) : '',
      enabled: item.enabled,
    })
  }

  async function handleSaveCron() {
    if (!cronEditor || cronBusy) return
    const name = cronEditor.name.trim()
    const prompt = cronEditor.prompt.trim()
    if (!name || !prompt) {
      report(false, '请填写任务名称与执行提示内容')
      return
    }
    let schedule: CliCronInput['schedule']
    if (cronEditor.scheduleKind === 'once') {
      const runAtMs = Date.parse(cronEditor.runAtLocal)
      if (!Number.isFinite(runAtMs)) {
        report(false, '请选择有效的执行时间')
        return
      }
      schedule = { kind: 'once', runAtMs }
    } else {
      const expression = cronEditor.expression.trim()
      const timezone = cronEditor.timezone.trim() || defaultTimezone()
      if (!expression) {
        report(false, '请填写周期计划表达式（如 0 9 * * *）')
        return
      }
      let maxRuns: number | undefined
      if (cronEditor.maxRunsText.trim() !== '') {
        const parsed = Number(cronEditor.maxRunsText.trim())
        if (!Number.isInteger(parsed) || parsed <= 0) {
          report(false, '最大执行次数请填写正整数，或留空表示不限')
          return
        }
        maxRuns = parsed
      }
      schedule = {
        kind: 'recurring',
        expression,
        timezone,
        ...(maxRuns !== undefined ? { maxRuns } : {}),
      }
    }

    const sessionTarget: CliCronInput['sessionTarget'] =
      cronEditor.sessionMode === 'sessionId'
        ? { mode: 'sessionId', sessionId: cronEditor.sessionId.trim() || 'bunny' }
        : { mode: 'new' }

    const model = cronEditor.modelValue
      ? decodeModelRef(cronEditor.modelValue)
      : cronEditor.mode === 'edit'
        ? null
        : undefined

    const payload: CliCronInput = {
      name,
      prompt,
      schedule,
      sessionTarget,
      ...(model !== undefined ? { model } : {}),
      enabled: cronEditor.enabled,
    }

    setCronBusy(true)
    cronMutationSeqRef.current += 1
    try {
      if (cronEditor.mode === 'edit' && cronEditor.cronId) {
        await cliBridges.updateCronDefinition(cronEditor.cronId, payload)
        cronMutationSeqRef.current += 1
        report(true, `已更新定时任务「${name}」`)
      } else {
        await cliBridges.createCronDefinition(payload)
        cronMutationSeqRef.current += 1
        report(true, `已创建定时任务「${name}」`)
      }
      setCronEditor(null)
      await loadCrons()
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存定时任务失败')
    } finally {
      setCronBusy(false)
    }
  }

  async function handleToggleCron(item: CliCronDefinition, enabled: boolean) {
    if (cronBusy) return
    setCronBusy(true)
    cronMutationSeqRef.current += 1
    try {
      const updated = await cliBridges.setCronEnabled(item.cronId, enabled)
      cronMutationSeqRef.current += 1
      setCrons(prev => prev.map(entry => (entry.cronId === updated.cronId ? updated : entry)))
      report(true, enabled ? `已启用定时任务「${updated.name}」` : `已暂停定时任务「${updated.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '切换定时任务状态失败')
    } finally {
      setCronBusy(false)
    }
  }

  async function handleTriggerCron(item: CliCronDefinition) {
    if (cronBusy) return
    const requestId =
      pendingTriggerReqIdRef.current[item.cronId] ?? nextClientRequestId('cron-run')
    pendingTriggerReqIdRef.current[item.cronId] = requestId
    setCronBusy(true)
    try {
      const run = await cliBridges.triggerCronRun(item.cronId, requestId)
      delete pendingTriggerReqIdRef.current[item.cronId]
      if (runsCronId === item.cronId) {
        await loadCronRuns(item.cronId)
      }
      report(
        run.status !== 'failed',
        run.status === 'delivered'
          ? `已投递「${item.name}」到后台执行（仅表示已投递，不代表已完成）`
          : run.status === 'pending'
            ? `已提交「${item.name}」，等待后台投递`
            : `手动触发「${item.name}」投递失败${run.errorCode ? `（${run.errorCode}）` : ''}`,
      )
    } catch (err) {
      // Keep requestId so clicking retry reuses the same idempotency key.
      report(false, err instanceof Error ? err.message : '触发定时任务失败，重试将沿用原请求防重')
    } finally {
      setCronBusy(false)
    }
  }

  async function handleDeleteCron(item: CliCronDefinition) {
    if (cronBusy) return
    setCronBusy(true)
    cronMutationSeqRef.current += 1
    try {
      await cliBridges.deleteCronDefinition(item.cronId)
      cronMutationSeqRef.current += 1
      setConfirmDeleteCronId(null)
      if (runsCronId === item.cronId) setRunsCronId(null)
      await loadCrons()
      report(true, `已删除定时任务「${item.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '删除定时任务失败')
    } finally {
      setCronBusy(false)
    }
  }

  // --- Hooks handlers ---
  async function handleToggleHookScope(enabled: boolean) {
    if (!hookList || hooksBusy) return
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' }
    setHooksBusy(true)
    hooksMutationSeqRef.current += 1
    try {
      const updated = await cliBridges.setHookScopeEnabled({
        ...scopeRef,
        expectedRevision: hookList.revision,
        enabled,
      })
      hooksMutationSeqRef.current += 1
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated)
      }
      report(true, enabled ? '已开启当前范围的自动化钩子' : '已关闭当前范围的自动化钩子')
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await loadHooks(scopeRef)
        report(false, '钩子配置已在别处变更，已为你刷新最新列表，请重新确认')
      } else {
        report(false, err instanceof Error ? err.message : '切换钩子总开关失败')
      }
    } finally {
      setHooksBusy(false)
    }
  }

  async function handleCreateHook() {
    if (!hookList || hooksBusy) return
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' }
    setHooksBusy(true)
    hooksMutationSeqRef.current += 1
    try {
      const edit = await cliBridges.beginHookEdit(
        scopeRef.scope,
        undefined,
        scopeRef.scope === 'project' ? scopeRef.folderId : undefined,
      )
      if (!edit) return
      const updated = await cliBridges.createHook({
        ...scopeRef,
        expectedRevision: hookList.revision,
        edit,
      })
      hooksMutationSeqRef.current += 1
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated)
      }
      report(true, '已添加自动化钩子')
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await loadHooks(scopeRef)
        report(false, '钩子配置版本已变化，已为你刷新最新列表，请重新编辑保存')
      } else {
        report(false, err instanceof Error ? err.message : '创建自动化钩子失败')
      }
    } finally {
      setHooksBusy(false)
    }
  }

  async function handleEditHook(entry: CliHookEntry) {
    if (!hookList || hooksBusy) return
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' }
    setHooksBusy(true)
    hooksMutationSeqRef.current += 1
    try {
      const edit = await cliBridges.beginHookEdit(
        scopeRef.scope,
        entry.hookId,
        scopeRef.scope === 'project' ? scopeRef.folderId : undefined,
      )
      if (!edit) return
      const updated = await cliBridges.updateHook({
        ...scopeRef,
        expectedRevision: hookList.revision,
        hookId: entry.hookId,
        edit,
      })
      hooksMutationSeqRef.current += 1
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated)
      }
      report(true, '自动化钩子已更新')
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await loadHooks(scopeRef)
        report(false, '钩子配置版本已变化，已为你刷新最新列表，请重新编辑保存')
      } else {
        report(false, err instanceof Error ? err.message : '更新自动化钩子失败')
      }
    } finally {
      setHooksBusy(false)
    }
  }

  async function handleToggleHook(entry: CliHookEntry, enabled: boolean) {
    if (!hookList || hooksBusy) return
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' }
    setHooksBusy(true)
    hooksMutationSeqRef.current += 1
    try {
      const updated = await cliBridges.setHookEnabled({
        ...scopeRef,
        expectedRevision: hookList.revision,
        hookId: entry.hookId,
        enabled,
      })
      hooksMutationSeqRef.current += 1
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated)
      }
      report(true, enabled ? '已启用该钩子' : '已停用该钩子')
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await loadHooks(scopeRef)
        report(false, '钩子配置版本已变化，已刷新最新列表，请重试')
      } else {
        report(false, err instanceof Error ? err.message : '切换钩子状态失败')
      }
    } finally {
      setHooksBusy(false)
    }
  }

  async function handleDeleteHook(entry: CliHookEntry) {
    if (!hookList || hooksBusy) return
    const scopeRef: CliHookScopeRef =
      hookList.scope === 'project'
        ? { scope: 'project', folderId: hookList.folderId }
        : { scope: 'user' }
    setHooksBusy(true)
    hooksMutationSeqRef.current += 1
    try {
      const updated = await cliBridges.deleteHook({
        ...scopeRef,
        expectedRevision: hookList.revision,
        hookId: entry.hookId,
      })
      hooksMutationSeqRef.current += 1
      setConfirmDeleteHookId(null)
      if (isSameHookScope(currentHookScopeRef(), scopeRef)) {
        setHookList(updated)
      }
      report(true, '已删除该自动化钩子')
    } catch (err) {
      if (isRevisionConflictError(err)) {
        await loadHooks(scopeRef)
        report(false, '钩子配置版本已变化，已刷新最新列表，请再次确认删除')
      } else {
        report(false, err instanceof Error ? err.message : '删除钩子失败')
      }
    } finally {
      setHooksBusy(false)
    }
  }

  // --- Memory handlers ---
  async function handlePatchMemoryConfig(change: CliMemoryChange) {
    if (memoryBusy) return
    const mutationSeq = ++memoryConfigMutationSeqRef.current
    setMemoryBusy(true)
    try {
      const updated = await cliBridges.updateMemoryConfig(change)
      if (memoryConfigMutationSeqRef.current === mutationSeq) {
        setMemoryState(updated)
      }
      report(true, '记忆开关配置已保存')
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存记忆开关失败')
    } finally {
      setMemoryBusy(false)
    }
  }

  async function handleSaveUserProfile() {
    if (memoryBusy) return
    setMemoryBusy(true)
    try {
      const saved = await cliBridges.writeUserMemory(userProfileText)
      setUserProfileText(saved.content)
      userProfileDirtyRef.current = false
      report(true, '个人资料已保存')
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存个人资料失败')
    } finally {
      setMemoryBusy(false)
    }
  }

  async function handleSaveAgentProfile() {
    if (memoryBusy) return
    const targetRole = memoryRoleRef.current
    setMemoryBusy(true)
    try {
      const saved = await cliBridges.writeAgentMemory(targetRole, agentProfileText)
      if (memoryRoleRef.current === targetRole) {
        setAgentProfileText(saved.content)
        agentProfileDirtyRef.current = false
      }
      report(true, `已保存「${MEMORY_ROLE_LABELS[targetRole]}」资料`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存角色资料失败')
    } finally {
      setMemoryBusy(false)
    }
  }

  async function handleSwitchMemoryRole(nextRole: CliMemoryRole) {
    if (nextRole === memoryRole) return
    memoryRoleRef.current = nextRole
    agentProfileDirtyRef.current = false
    setMemoryRole(nextRole)
    await loadRoleMemory(nextRole, false)
  }

  async function handleInspectTopic(topic: CliMemoryTopic) {
    if (memoryBusy) return
    const targetRole = memoryRoleRef.current
    setMemoryBusy(true)
    try {
      const detail = await cliBridges.getMemoryTopic(targetRole, topic.topicId)
      if (memoryRoleRef.current === targetRole) {
        setSelectedTopic(detail)
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '读取记忆话题失败')
    } finally {
      setMemoryBusy(false)
    }
  }

  async function handleDeleteTopic(topic: CliMemoryTopic) {
    if (memoryBusy) return
    const targetRole = memoryRoleRef.current
    setMemoryBusy(true)
    try {
      await cliBridges.deleteMemoryTopic(targetRole, topic.topicId)
      setConfirmDeleteTopicId(null)
      if (selectedTopic?.topicId === topic.topicId) setSelectedTopic(null)
      await loadRoleMemory(targetRole, true)
      report(true, `已删除话题「${topic.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '删除记忆话题失败')
    } finally {
      setMemoryBusy(false)
    }
  }

  return (
    <div className="account-center">
      <div className="setting-action" style={{ marginTop: 0 }}>
        <h3>定时、钩子与记忆</h3>
      </div>
      <div className="account-actions">
        <div className="delivery-switch" role="tablist" aria-label="高级能力分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'cron'}
            aria-pressed={tab === 'cron'}
            onClick={() => setTab('cron')}
          >
            定时任务
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'hooks'}
            aria-pressed={tab === 'hooks'}
            onClick={() => setTab('hooks')}
          >
            自动化钩子
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'memory'}
            aria-pressed={tab === 'memory'}
            onClick={() => setTab('memory')}
          >
            资料与记忆
          </button>
        </div>
      </div>

      {banner && (
        <div className="account-banner" role="status" data-tone={banner.ok ? 'ok' : 'error'}>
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

      {/* ---------------- TAB 1: CRON V2 ---------------- */}
      {tab === 'cron' && (
        <div className="account-card">
          <div className="account-card-head">
            <strong>
              <Clock size={14} /> 定时任务
            </strong>
            <button
              type="button"
              className="mini-btn ml-auto"
              disabled={cronLoading}
              onClick={() => void loadCrons()}
            >
              <RefreshCw size={12} /> {cronLoading ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="mini-btn primary-soft"
              disabled={cronBusy}
              onClick={openCreateCronEditor}
            >
              <Plus size={12} /> 新建任务
            </button>
          </div>
          <p className="account-hint">
            按设定时间自动向指定对话或新会话发起任务；状态「已投递」仅表示已交后台调度，不代表任务已完成。
          </p>

          {crons.length === 0 ? (
            <p className="account-hint">尚未创建定时任务。</p>
          ) : (
            <div className="provider-list">
              {crons.map(item => {
                const confirming = confirmDeleteCronId === item.cronId
                const scheduleText =
                  item.schedule.kind === 'once'
                    ? `一次性 · ${formatDateTime(item.schedule.runAtMs)}`
                    : `周期 · ${item.schedule.expression}（${item.schedule.timezone}${item.schedule.maxRuns ? `，最多 ${item.schedule.maxRuns} 次` : ''}）`
                return (
                  <div key={item.cronId} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate">{item.name}</strong>
                      <label className="account-check ml-auto">
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          disabled={cronBusy}
                          onChange={e => void handleToggleCron(item, e.target.checked)}
                        />
                        <span>{item.enabled ? '已启用' : '已暂停'}</span>
                      </label>
                    </div>
                    <small>{scheduleText}</small>
                    <small>
                      目标：{item.sessionTarget.mode === 'new' ? '每次新开会话' : `指定会话`}
                      {item.model ? ` · 模型：${item.model.modelId}` : ''}
                      {item.nextRunAtMs ? ` · 下次：${formatDateTime(item.nextRunAtMs)}` : ''}
                    </small>
                    <div className="account-actions">
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={cronBusy}
                        onClick={() => void handleTriggerCron(item)}
                      >
                        <Play size={12} /> 立即运行
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={cronRunsLoading && runsCronId === item.cronId}
                        onClick={() =>
                          runsCronId === item.cronId
                            ? setRunsCronId(null)
                            : void loadCronRuns(item.cronId)
                        }
                      >
                        <History size={12} /> 运行记录
                      </button>
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={cronBusy}
                        onClick={() => openEditCronEditor(item)}
                      >
                        <Pencil size={12} /> 编辑
                      </button>
                      {confirming ? (
                        <>
                          <button
                            type="button"
                            className="mini-btn primary-soft"
                            disabled={cronBusy}
                            onClick={() => void handleDeleteCron(item)}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={cronBusy}
                            onClick={() => setConfirmDeleteCronId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="mini-btn"
                          disabled={cronBusy}
                          onClick={() => setConfirmDeleteCronId(item.cronId)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      )}
                    </div>

                    {runsCronId === item.cronId && (
                      <div className="candidate-box">
                        <small>最近投递记录（已投递不等于业务已完成）</small>
                        {cronRunsLoading && cronRuns.length === 0 ? (
                          <small>正在读取记录…</small>
                        ) : cronRuns.length === 0 ? (
                          <small>暂无运行记录。</small>
                        ) : (
                          <div className="provider-list">
                            {cronRuns.map(run => (
                              <div key={run.runId} className="account-row">
                                <span className="provider-badge">
                                  {CRON_RUN_STATUS_LABELS[run.status]}
                                </span>
                                <small>
                                  {run.triggerSource === 'manual' ? '手动' : '定时'} ·{' '}
                                  {formatDateTime(run.createdAtMs)}
                                  {run.status === 'failed' && run.errorCode
                                    ? ` · ${run.errorCode}`
                                    : ''}
                                </small>
                              </div>
                            ))}
                          </div>
                        )}
                        {cronRunsHasMore && cronRunsCursor && (
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={cronRunsLoading}
                            onClick={() => void loadCronRuns(item.cronId, cronRunsCursor)}
                          >
                            加载更多记录
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {cronHasMore && cronNextCursor && (
            <button
              type="button"
              className="mini-btn"
              disabled={cronLoading}
              onClick={() => void loadCrons(cronNextCursor)}
            >
              加载更多任务
            </button>
          )}

          {cronEditor && (
            <div className="provider-editor">
              <div className="account-card-head">
                <strong>{cronEditor.mode === 'edit' ? '编辑定时任务' : '新建定时任务'}</strong>
                <button
                  type="button"
                  className="icon-xs ml-auto"
                  aria-label="关闭定时任务表单"
                  onClick={() => setCronEditor(null)}
                >
                  <X size={13} />
                </button>
              </div>
              <label>
                任务名称
                <input
                  type="text"
                  className="composer-input"
                  placeholder="例如 每日早报整理"
                  value={cronEditor.name}
                  disabled={cronBusy}
                  onChange={e =>
                    setCronEditor(prev => (prev ? { ...prev, name: e.target.value } : prev))
                  }
                />
              </label>
              <label>
                执行指令
                <textarea
                  rows={2}
                  className="composer-input"
                  placeholder="写下到点时让 Bunny 执行的内容…"
                  value={cronEditor.prompt}
                  disabled={cronBusy}
                  onChange={e =>
                    setCronEditor(prev => (prev ? { ...prev, prompt: e.target.value } : prev))
                  }
                />
              </label>
              <label>
                计划方式
                <select
                  value={cronEditor.scheduleKind}
                  disabled={cronBusy}
                  onChange={e =>
                    setCronEditor(prev =>
                      prev
                        ? { ...prev, scheduleKind: e.target.value as 'once' | 'recurring' }
                        : prev,
                    )
                  }
                >
                  <option value="recurring">周期重复</option>
                  <option value="once">一次性</option>
                </select>
              </label>
              {cronEditor.scheduleKind === 'once' ? (
                <label>
                  执行时间
                  <input
                    type="datetime-local"
                    className="composer-input"
                    value={cronEditor.runAtLocal}
                    disabled={cronBusy}
                    onChange={e =>
                      setCronEditor(prev =>
                        prev ? { ...prev, runAtLocal: e.target.value } : prev,
                      )
                    }
                  />
                </label>
              ) : (
                <>
                  <label>
                    周期表达式
                    <input
                      type="text"
                      className="composer-input"
                      placeholder="例如 0 9 * * *"
                      value={cronEditor.expression}
                      disabled={cronBusy}
                      onChange={e =>
                        setCronEditor(prev =>
                          prev ? { ...prev, expression: e.target.value } : prev,
                        )
                      }
                    />
                  </label>
                  <label>
                    时区
                    <input
                      type="text"
                      className="composer-input"
                      placeholder="例如 Asia/Shanghai"
                      value={cronEditor.timezone}
                      disabled={cronBusy}
                      onChange={e =>
                        setCronEditor(prev =>
                          prev ? { ...prev, timezone: e.target.value } : prev,
                        )
                      }
                    />
                  </label>
                  <label>
                    次数上限（可选）
                    <input
                      type="text"
                      className="composer-input"
                      placeholder="留空表示不限次数"
                      value={cronEditor.maxRunsText}
                      disabled={cronBusy}
                      onChange={e =>
                        setCronEditor(prev =>
                          prev ? { ...prev, maxRunsText: e.target.value } : prev,
                        )
                      }
                    />
                  </label>
                </>
              )}
              <label>
                执行会话
                <select
                  value={cronEditor.sessionMode}
                  disabled={cronBusy}
                  onChange={e =>
                    setCronEditor(prev =>
                      prev
                        ? { ...prev, sessionMode: e.target.value as 'new' | 'sessionId' }
                        : prev,
                    )
                  }
                >
                  <option value="new">每次新开会话</option>
                  <option value="sessionId">复用当前对话</option>
                </select>
              </label>
              {(providers.length > 0 || cronEditor.modelValue !== '') && (
                <label>
                  指定模型（可选）
                  <select
                    value={cronEditor.modelValue}
                    disabled={cronBusy}
                    onChange={e =>
                      setCronEditor(prev =>
                        prev ? { ...prev, modelValue: e.target.value } : prev,
                      )
                    }
                  >
                    <option value="">跟随默认模型</option>
                    {cronEditor.modelValue !== '' &&
                      !providers.some(p =>
                        p.models.some(
                          m => encodeModelRef({ providerId: p.id, modelId: m }) === cronEditor.modelValue,
                        ),
                      ) && (
                        <option value={cronEditor.modelValue}>
                          {decodeModelRef(cronEditor.modelValue)?.modelId ?? '已选模型'}（当前配置）
                        </option>
                      )}
                    {providers
                      .filter(p => p.models.length > 0)
                      .map(p => (
                        <optgroup key={p.id} label={p.name}>
                          {p.models.map(modelId => (
                            <option
                              key={encodeModelRef({ providerId: p.id, modelId })}
                              value={encodeModelRef({ providerId: p.id, modelId })}
                            >
                              {modelId}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                  </select>
                </label>
              )}
              <label className="account-check">
                <input
                  type="checkbox"
                  checked={cronEditor.enabled}
                  disabled={cronBusy}
                  onChange={e =>
                    setCronEditor(prev => (prev ? { ...prev, enabled: e.target.checked } : prev))
                  }
                />
                <span>保存后立即启用</span>
              </label>
              <div className="account-actions justify-end">
                <button
                  type="button"
                  className="mini-btn"
                  disabled={cronBusy}
                  onClick={() => setCronEditor(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="mini-btn primary-soft"
                  disabled={cronBusy || !cronEditor.name.trim() || !cronEditor.prompt.trim()}
                  onClick={() => void handleSaveCron()}
                >
                  {cronBusy ? '保存中…' : '保存任务'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ---------------- TAB 2: HOOKS ---------------- */}
      {tab === 'hooks' && (
        <div className="account-card">
          <div className="account-card-head">
            <strong>
              <Webhook size={14} /> 自动化钩子
            </strong>
            <button
              type="button"
              className="mini-btn ml-auto"
              disabled={hooksLoading}
              onClick={() => void loadHooks()}
            >
              <RefreshCw size={12} /> {hooksLoading ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="mini-btn primary-soft"
              disabled={hooksBusy || !hookList}
              onClick={() => void handleCreateHook()}
            >
              <Plus size={12} /> 新建钩子
            </button>
          </div>
          <p className="account-hint">
            在对话或操作节点自动执行本机脚本；命令内容仅在独立安全窗口编辑，不会暴露给主界面。
          </p>

          <div className="account-actions">
            <div className="delivery-switch" role="group" aria-label="钩子作用域">
              <button
                type="button"
                aria-pressed={hookScope === 'user'}
                disabled={hooksBusy}
                onClick={() => setHookScope('user')}
              >
                个人配置
              </button>
              <button
                type="button"
                aria-pressed={hookScope === 'project'}
                disabled={hooksBusy}
                onClick={() => setHookScope('project')}
              >
                已授权项目
              </button>
            </div>
            {hookScope === 'project' && authorizedFolders.length > 0 && (
              <select
                aria-label="选择已授权项目文件夹"
                value={hookFolderId}
                disabled={hooksBusy}
                onChange={e => setHookFolderId(e.target.value)}
              >
                {authorizedFolders.map(grant => (
                  <option key={grant.folder.id} value={grant.folder.id}>
                    @{grant.folder.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          {hookScope === 'project' && authorizedFolders.length === 0 ? (
            <p className="account-hint">
              尚未授权项目文件夹，请先在「权限、规则与沙箱」中授权文件夹后再管理项目钩子。
            </p>
          ) : hookList ? (
            <>
              {hookList.errorCode === 'LOCAL_HOOK_CONFIG_INVALID' && (
                <div className="account-banner" role="alert" data-tone="error">
                  <span>当前范围的本地钩子配置文件格式无效，请检查修复后刷新。</span>
                </div>
              )}

              <label className="setting-action" style={{ marginTop: 0 }}>
                <span>启用当前范围自动化钩子</span>
                <input
                  type="checkbox"
                  className="ml-auto"
                  checked={hookList.enabled}
                  disabled={hooksBusy}
                  onChange={e => void handleToggleHookScope(e.target.checked)}
                />
              </label>

              {hookList.hooks.length === 0 ? (
                <p className="account-hint">当前范围还没有配置自动化钩子。</p>
              ) : (
                <div className="provider-list">
                  {hookList.hooks.map(entry => {
                    const confirming = confirmDeleteHookId === entry.hookId
                    return (
                      <div key={entry.hookId} className="provider-item">
                        <div className="provider-item-head">
                          <strong className="truncate">{entry.name || '未命名钩子'}</strong>
                          <span className="provider-badge">
                            {HOOK_EVENT_LABELS[entry.event] ?? entry.event}
                          </span>
                          <label className="account-check ml-auto">
                            <input
                              type="checkbox"
                              checked={entry.enabled}
                              disabled={hooksBusy}
                              onChange={e => void handleToggleHook(entry, e.target.checked)}
                            />
                            <span>{entry.enabled ? '已启用' : '已停用'}</span>
                          </label>
                        </div>
                        {(entry.timeoutSeconds || entry.errorCode) && (
                          <small>
                            {entry.timeoutSeconds ? `超时 ${entry.timeoutSeconds} 秒` : ''}
                            {entry.timeoutSeconds && entry.errorCode ? ' · ' : ''}
                            {entry.errorCode ? `异常：${entry.errorCode}` : ''}
                          </small>
                        )}
                        <div className="account-actions">
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={hooksBusy}
                            onClick={() => void handleEditHook(entry)}
                          >
                            <Pencil size={12} /> 编辑
                          </button>
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="mini-btn primary-soft"
                                disabled={hooksBusy}
                                onClick={() => void handleDeleteHook(entry)}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={hooksBusy}
                                onClick={() => setConfirmDeleteHookId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={hooksBusy}
                              onClick={() => setConfirmDeleteHookId(entry.hookId)}
                            >
                              <Trash2 size={12} /> 删除
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          ) : (
            <p className="account-hint">正在读取自动化钩子…</p>
          )}
        </div>
      )}

      {/* ---------------- TAB 3: MEMORY & PROFILES ---------------- */}
      {tab === 'memory' && (
        <>
          <div className="account-card">
            <div className="account-card-head">
              <strong>
                <BookMarked size={14} /> 分层记忆开关
              </strong>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={memoryLoading}
                onClick={() => void loadMemoryAll(true)}
              >
                <RefreshCw size={12} /> {memoryLoading ? '刷新中…' : '刷新'}
              </button>
            </div>

            {memoryState ? (
              <>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>基础记忆</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.legacy.enabled}
                    disabled={memoryBusy}
                    onChange={e =>
                      void handlePatchMemoryConfig({ legacy: { enabled: e.target.checked } })
                    }
                  />
                </label>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>主动提炼记忆</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.legacy.proactive}
                    disabled={memoryBusy}
                    onChange={e =>
                      void handlePatchMemoryConfig({ legacy: { proactive: e.target.checked } })
                    }
                  />
                </label>

                <div className="account-divider" />

                <div className="account-card-head">
                  <strong>分层记忆（V2）</strong>
                  <small
                    className="sandbox-pill ml-auto"
                    data-state={
                      memoryState.v2.runtimeStatus === 'active'
                        ? 'enforced'
                        : memoryState.v2.runtimeStatus === 'configurable-only'
                          ? 'unsupported'
                          : 'disabled'
                    }
                  >
                    {V2_STATUS_LABELS[memoryState.v2.runtimeStatus]}
                  </small>
                </div>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>启用分层记忆（V2）</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.v2.enabled}
                    disabled={memoryBusy}
                    onChange={e =>
                      void handlePatchMemoryConfig({ v2: { enabled: e.target.checked } })
                    }
                  />
                </label>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>允许自动写入</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.v2.writeEnabled}
                    disabled={memoryBusy}
                    onChange={e =>
                      void handlePatchMemoryConfig({ v2: { writeEnabled: e.target.checked } })
                    }
                  />
                </label>
                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>允许自动召回</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.v2.recallEnabled}
                    disabled={memoryBusy}
                    onChange={e =>
                      void handlePatchMemoryConfig({ v2: { recallEnabled: e.target.checked } })
                    }
                  />
                </label>

                <div className="account-divider" />

                <label className="setting-action" style={{ marginTop: 0 }}>
                  <span>Bunny 专属记忆</span>
                  <input
                    type="checkbox"
                    className="ml-auto"
                    checked={memoryState.bunny.enabled}
                    disabled={memoryBusy}
                    onChange={e =>
                      void handlePatchMemoryConfig({ bunny: { enabled: e.target.checked } })
                    }
                  />
                </label>
              </>
            ) : (
              <p className="account-hint">正在读取记忆配置…</p>
            )}
          </div>

          <div className="account-card">
            <div className="account-card-head">
              <strong>个人资料</strong>
            </div>
            <textarea
              rows={3}
              className="composer-input"
              aria-label="个人资料内容"
              placeholder="记录你的常用偏好、习惯或工作背景…"
              value={userProfileText}
              disabled={memoryBusy}
              onChange={e => {
                userProfileDirtyRef.current = true
                setUserProfileText(e.target.value)
              }}
            />
            <div className="account-actions justify-end">
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={memoryBusy}
                onClick={() => void handleSaveUserProfile()}
              >
                保存个人资料
              </button>
            </div>
          </div>

          <div className="account-card">
            <div className="account-card-head">
              <strong>角色资料与记忆话题</strong>
              <select
                aria-label="选择角色"
                value={memoryRole}
                disabled={memoryBusy}
                onChange={e => void handleSwitchMemoryRole(e.target.value as CliMemoryRole)}
              >
                <option value="bunny">Bunny（主对话）</option>
                <option value="planner">规划角色</option>
                <option value="worker">执行角色</option>
              </select>
            </div>
            <textarea
              rows={3}
              className="composer-input"
              aria-label="角色资料内容"
              placeholder="为当前角色记录长期协作约定…"
              value={agentProfileText}
              disabled={memoryBusy}
              onChange={e => {
                agentProfileDirtyRef.current = true
                setAgentProfileText(e.target.value)
              }}
            />
            <div className="account-actions justify-end">
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={memoryBusy}
                onClick={() => void handleSaveAgentProfile()}
              >
                保存角色资料
              </button>
            </div>

            <div className="account-divider" />

            <small>已沉淀话题（{topics.length}）</small>
            {topics.length === 0 ? (
              <p className="account-hint">该角色暂无独立记忆话题。</p>
            ) : (
              <div className="provider-list">
                {topics.map(topic => {
                  const confirming = confirmDeleteTopicId === topic.topicId
                  return (
                    <div key={topic.topicId} className="provider-item">
                      <div className="provider-item-head">
                        <strong className="truncate">{topic.name}</strong>
                        <div className="account-actions ml-auto">
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={memoryBusy}
                            onClick={() => void handleInspectTopic(topic)}
                          >
                            查看
                          </button>
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="mini-btn primary-soft"
                                disabled={memoryBusy}
                                onClick={() => void handleDeleteTopic(topic)}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={memoryBusy}
                                onClick={() => setConfirmDeleteTopicId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={memoryBusy}
                              onClick={() => setConfirmDeleteTopicId(topic.topicId)}
                            >
                              <Trash2 size={12} /> 删除
                            </button>
                          )}
                        </div>
                      </div>
                      {topic.description && <small>{topic.description}</small>}
                    </div>
                  )
                })}
              </div>
            )}

            {selectedTopic && (
              <div className="candidate-box">
                <div className="account-card-head">
                  <strong className="truncate">{selectedTopic.name}</strong>
                  <button
                    type="button"
                    className="icon-xs ml-auto"
                    aria-label="关闭话题详情"
                    onClick={() => setSelectedTopic(null)}
                  >
                    <X size={12} />
                  </button>
                </div>
                <p className="session-msg-body">{selectedTopic.content || '（暂无内容）'}</p>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
