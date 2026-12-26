import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Blocks,
  CheckCircle2,
  Download,
  FolderInput,
  KeyRound,
  Link2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import type {
  CliExtensionsBridge,
  CliInstalledPlugin,
  CliMcpAuthAttempt,
  CliMcpAuthState,
  CliMcpOrigin,
  CliMcpProbeResult,
  CliMcpServer,
  CliMcpSessionOverride,
  CliMcpTransport,
  CliPluginListing,
  CliSkill,
  CliSkillHubCatalog,
  CliSkillOrigin,
  CliSkillPreview,
  ConversationId,
} from '@tiny-bunny/shared-contract'

export type ExtensionsTab = 'mcp' | 'plugins' | 'skills'
type PluginSubTab = 'installed' | 'marketplace' | 'local'

const MCP_ORIGIN_LABELS: Record<CliMcpOrigin, string> = {
  user: '个人配置',
  project: '项目配置',
  plugin: '插件自带',
  builtin: '系统内置',
}

const MCP_TRANSPORT_LABELS: Record<CliMcpTransport, string> = {
  stdio: '本机程序',
  'streamable-http': '远程流式服务',
  http: '远程接口',
  sse: '实时事件流',
}

const MCP_AUTH_LABELS: Record<CliMcpAuthState, string> = {
  'not-required': '无需授权',
  'not-connected': '未连接授权',
  authorizing: '授权中…',
  connected: '已授权',
  expired: '授权已过期',
  failed: '授权未通过',
  unavailable: '暂不可用',
}

const SKILL_ORIGIN_LABELS: Record<CliSkillOrigin, string> = {
  builtin: '系统内置',
  user: '个人技能',
  workspace: '工作区技能',
  plugin: '插件技能',
}

function isValidHttpsSkillUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export interface CliExtensionsPanelProps {
  readonly cliExtensions: CliExtensionsBridge
  readonly visible: boolean
  readonly initialTab?: ExtensionsTab
  readonly activeConversationId?: ConversationId
  readonly connectionsFingerprint?: string
  readonly onNotify?: (message: string) => void
  readonly onExtensionsUpdated?: () => void
  readonly onSkillsChanged?: () => void
  readonly onOpenMiniApp?: (pluginId: string) => void
}

export function CliExtensionsPanel({
  cliExtensions,
  visible,
  initialTab = 'mcp',
  activeConversationId,
  connectionsFingerprint,
  onNotify,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
}: CliExtensionsPanelProps) {
  const [tab, setTab] = useState<ExtensionsTab>(initialTab)
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null)

  // --- MCP state ---
  const [mcpServers, setMcpServers] = useState<readonly CliMcpServer[]>([])
  const [mcpLoading, setMcpLoading] = useState(false)
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null)
  const [confirmDeleteMcpId, setConfirmDeleteMcpId] = useState<string | null>(null)
  const [probeById, setProbeById] = useState<Record<string, CliMcpProbeResult>>({})
  const [authAttemptById, setAuthAttemptById] = useState<Record<string, CliMcpAuthAttempt>>({})
  const [sessionOverride, setSessionOverride] = useState<CliMcpSessionOverride>({ kind: 'inherit' })
  const [sessionDraftMode, setSessionDraftMode] = useState<'inherit' | 'replace'>('inherit')
  const [sessionDraftIds, setSessionDraftIds] = useState<readonly string[]>([])
  const [sessionSaving, setSessionSaving] = useState(false)
  const mcpSeqRef = useRef(0)
  const sessionMcpSeqRef = useRef(0)
  const activeConversationIdRef = useRef(activeConversationId)
  activeConversationIdRef.current = activeConversationId

  // --- Plugins state ---
  const [pluginSubTab, setPluginSubTab] = useState<PluginSubTab>('installed')
  const [installedPlugins, setInstalledPlugins] = useState<readonly CliInstalledPlugin[]>([])
  const [marketplacePlugins, setMarketplacePlugins] = useState<readonly CliPluginListing[]>([])
  const [localPlugins, setLocalPlugins] = useState<readonly CliPluginListing[]>([])
  const [pluginsLoading, setPluginsLoading] = useState(false)
  const [pluginBusyId, setPluginBusyId] = useState<string | null>(null)
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(null)
  const pluginsSeqRef = useRef(0)

  // --- Skills & SkillHub state ---
  const [skills, setSkills] = useState<readonly CliSkill[]>([])
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [skillBusyId, setSkillBusyId] = useState<string | null>(null)
  const [hubQuery, setHubQuery] = useState('')
  const [hubCatalog, setHubCatalog] = useState<CliSkillHubCatalog | null>(null)
  const [hubLoading, setHubLoading] = useState(false)
  const [remoteSkillUrl, setRemoteSkillUrl] = useState('')
  const [skillPreview, setSkillPreview] = useState<CliSkillPreview | null>(null)
  const [skillInstalling, setSkillInstalling] = useState(false)
  const skillsSeqRef = useRef(0)
  const hubSeqRef = useRef(0)
  const hubQueryRef = useRef(hubQuery)
  hubQueryRef.current = hubQuery

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text })
      onNotify?.(text)
    },
    [onNotify],
  )

  const loadMcp = useCallback(async () => {
    const seq = ++mcpSeqRef.current
    const convId = activeConversationIdRef.current
    const sessionSeq = ++sessionMcpSeqRef.current
    setMcpLoading(true)
    try {
      const [servers, override] = await Promise.all([
        cliExtensions.listMcpServers(),
        convId ? cliExtensions.getSessionMcp(convId).catch(() => null) : Promise.resolve(null),
      ])
      if (seq !== mcpSeqRef.current) return
      setMcpServers(servers)
      if (override && sessionSeq === sessionMcpSeqRef.current && activeConversationIdRef.current === convId) {
        setSessionOverride(override)
        setSessionDraftMode(override.kind)
        setSessionDraftIds(override.kind === 'replace' ? [...override.serverIds] : [])
      }
    } catch (err) {
      if (seq !== mcpSeqRef.current) return
      setBanner({ ok: false, text: err instanceof Error ? err.message : '读取外部工具列表失败' })
    } finally {
      if (seq === mcpSeqRef.current) setMcpLoading(false)
    }
  }, [cliExtensions])

  const loadPlugins = useCallback(
    async (forceRefresh = false) => {
      const seq = ++pluginsSeqRef.current
      setPluginsLoading(true)
      try {
        const installedPromise = forceRefresh
          ? cliExtensions.refreshPlugins()
          : cliExtensions.listInstalledPlugins()
        const [installed, market, local] = await Promise.all([
          installedPromise,
          cliExtensions.listMarketplacePlugins().catch(() => [] as readonly CliPluginListing[]),
          cliExtensions.listLocalPlugins().catch(() => [] as readonly CliPluginListing[]),
        ])
        if (seq !== pluginsSeqRef.current) return
        setInstalledPlugins(installed)
        setMarketplacePlugins(market)
        setLocalPlugins(local)
      } catch (err) {
        if (seq !== pluginsSeqRef.current) return
        setBanner({ ok: false, text: err instanceof Error ? err.message : '读取插件列表失败' })
      } finally {
        if (seq === pluginsSeqRef.current) setPluginsLoading(false)
      }
    },
    [cliExtensions],
  )

  const loadSkills = useCallback(async () => {
    const seq = ++skillsSeqRef.current
    setSkillsLoading(true)
    try {
      const list = await cliExtensions.listSkills(activeConversationIdRef.current)
      if (seq !== skillsSeqRef.current) return
      setSkills(list)
    } catch (err) {
      if (seq !== skillsSeqRef.current) return
      setBanner({ ok: false, text: err instanceof Error ? err.message : '读取技能列表失败' })
    } finally {
      if (seq === skillsSeqRef.current) setSkillsLoading(false)
    }
  }, [cliExtensions])

  const loadSkillHub = useCallback(
    async (queryOverride?: string) => {
      const seq = ++hubSeqRef.current
      const q = (queryOverride ?? hubQueryRef.current).trim()
      setHubLoading(true)
      try {
        const catalog = await cliExtensions.listSkillHub(q || undefined)
        if (seq !== hubSeqRef.current) return
        setHubCatalog(catalog)
      } catch (err) {
        if (seq !== hubSeqRef.current) return
        setHubCatalog({
          state: 'unavailable',
          reason: err instanceof Error ? err.message : '技能库暂不可达，请稍后重试',
        })
      } finally {
        if (seq === hubSeqRef.current) setHubLoading(false)
      }
    },
    [cliExtensions],
  )

  const prevConnectionsRef = useRef<string | undefined>(connectionsFingerprint)

  useEffect(() => {
    if (!visible) return
    if (tab === 'mcp') void loadMcp()
    else if (tab === 'plugins') void loadPlugins(false)
    else if (tab === 'skills') {
      void loadSkills()
      void loadSkillHub()
    }
  }, [visible, tab, activeConversationId, loadMcp, loadPlugins, loadSkills, loadSkillHub])

  useEffect(() => {
    if (prevConnectionsRef.current === connectionsFingerprint) return
    prevConnectionsRef.current = connectionsFingerprint
    if (visible && tab === 'plugins') {
      void loadPlugins(false)
    }
  }, [visible, tab, connectionsFingerprint, loadPlugins])

  // --- MCP handlers ---
  async function handleCreateMcp() {
    if (mcpBusyId) return
    setMcpBusyId('__create__')
    try {
      const edit = await cliExtensions.beginMcpServerEdit()
      if (!edit) return
      const created = await cliExtensions.createMcpServer(edit)
      await loadMcp()
      onExtensionsUpdated?.()
      report(true, `已添加外部工具「${created.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '添加外部工具失败')
    } finally {
      setMcpBusyId(null)
    }
  }

  async function handleEditMcp(server: CliMcpServer) {
    if (!server.editable || mcpBusyId) return
    setMcpBusyId(server.id)
    try {
      const edit = await cliExtensions.beginMcpServerEdit(server.id)
      if (!edit) return
      const updated = await cliExtensions.updateMcpServer(server.id, edit)
      setProbeById(prev => {
        if (!prev[server.id]) return prev
        const next = { ...prev }
        delete next[server.id]
        return next
      })
      await loadMcp()
      onExtensionsUpdated?.()
      report(true, `已更新外部工具「${updated.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '更新外部工具失败')
    } finally {
      setMcpBusyId(null)
    }
  }

  async function handleToggleMcp(server: CliMcpServer, enabled: boolean) {
    if (!server.editable || mcpBusyId) return
    setMcpBusyId(server.id)
    try {
      const updated = await cliExtensions.setMcpServerEnabled(server.id, enabled)
      setMcpServers(prev => prev.map(item => (item.id === updated.id ? updated : item)))
      setProbeById(prev => {
        if (!prev[server.id]) return prev
        const next = { ...prev }
        delete next[server.id]
        return next
      })
      onExtensionsUpdated?.()
      report(true, enabled ? `已启用「${updated.name}」` : `已停用「${updated.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '切换外部工具状态失败')
    } finally {
      setMcpBusyId(null)
    }
  }

  async function handleDeleteMcp(server: CliMcpServer) {
    if (!server.editable || mcpBusyId) return
    setMcpBusyId(server.id)
    try {
      await cliExtensions.deleteMcpServer(server.id)
      setConfirmDeleteMcpId(null)
      setProbeById(prev => {
        const next = { ...prev }
        delete next[server.id]
        return next
      })
      await loadMcp()
      onExtensionsUpdated?.()
      report(true, `已删除外部工具「${server.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '删除外部工具失败')
    } finally {
      setMcpBusyId(null)
    }
  }

  async function handleProbeMcp(server: CliMcpServer) {
    if (mcpBusyId) return
    setMcpBusyId(server.id)
    try {
      const result = await cliExtensions.probeMcpServer(server.id)
      setProbeById(prev => ({ ...prev, [server.id]: result }))
      if (result.state === 'connected') {
        report(true, `「${server.name}」连接正常，发现 ${result.toolNames.length} 个可用工具`)
      } else {
        report(false, `「${server.name}」${result.reason}`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '检查连接失败'
      setProbeById(prev => ({ ...prev, [server.id]: { state: 'failed', reason: msg } }))
      report(false, msg)
    } finally {
      setMcpBusyId(null)
    }
  }

  async function handleStartMcpAuth(server: CliMcpServer) {
    if (mcpBusyId) return
    setMcpBusyId(server.id)
    try {
      const attempt = await cliExtensions.startMcpAuth(server.id)
      setAuthAttemptById(prev => ({ ...prev, [server.id]: attempt }))
      await loadMcp()
      if (attempt.state === 'connected') {
        report(true, `「${server.name}」授权已完成`)
      } else if (attempt.state === 'authorizing') {
        report(true, `已发起「${server.name}」网页授权，请在浏览器完成后刷新状态`)
      } else {
        report(false, `「${server.name}」授权状态：${MCP_AUTH_LABELS[attempt.state]}`)
      }
    } catch (err) {
      report(false, err instanceof Error ? err.message : '发起授权失败')
    } finally {
      setMcpBusyId(null)
    }
  }

  async function handleCancelMcpAuth(server: CliMcpServer) {
    const attemptId = authAttemptById[server.id]?.attemptId
    if (!attemptId || mcpBusyId) return
    setMcpBusyId(server.id)
    try {
      const next = await cliExtensions.cancelMcpAuth(server.id, attemptId)
      setAuthAttemptById(prev => ({ ...prev, [server.id]: next }))
      await loadMcp()
      report(true, `已取消「${server.name}」授权`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '取消授权失败')
    } finally {
      setMcpBusyId(null)
    }
  }

  async function handleClearMcpAuth(server: CliMcpServer) {
    if (mcpBusyId) return
    setMcpBusyId(server.id)
    try {
      const next = await cliExtensions.clearMcpAuth(server.id)
      setAuthAttemptById(prev => ({ ...prev, [server.id]: next }))
      await loadMcp()
      report(true, `已清除「${server.name}」授权凭据`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '清除授权失败')
    } finally {
      setMcpBusyId(null)
    }
  }

  function toggleSessionServerId(serverId: string) {
    setSessionDraftIds(prev =>
      prev.includes(serverId) ? prev.filter(id => id !== serverId) : [...prev, serverId],
    )
  }

  async function handleSaveSessionMcp() {
    const convId = activeConversationIdRef.current
    if (!convId || sessionSaving) return
    const payload: CliMcpSessionOverride =
      sessionDraftMode === 'inherit'
        ? { kind: 'inherit' }
        : { kind: 'replace', serverIds: sessionDraftIds }
    const seq = ++sessionMcpSeqRef.current
    setSessionSaving(true)
    try {
      const updated = await cliExtensions.setSessionMcp(convId, payload)
      if (seq === sessionMcpSeqRef.current && activeConversationIdRef.current === convId) {
        setSessionOverride(updated)
        setSessionDraftMode(updated.kind)
        setSessionDraftIds(updated.kind === 'replace' ? [...updated.serverIds] : [])
      }
      report(
        true,
        updated.kind === 'inherit'
          ? '当前对话已恢复跟随默认外部工具范围'
          : `当前对话已限定使用 ${updated.serverIds.length} 个所选外部工具`,
      )
    } catch (err) {
      report(false, err instanceof Error ? err.message : '保存当前对话外部工具范围失败')
    } finally {
      setSessionSaving(false)
    }
  }

  // --- Plugins handlers ---
  const installedPluginIds = useMemo(
    () => new Set(installedPlugins.map(p => p.id)),
    [installedPlugins],
  )

  async function handleInstallListing(listing: CliPluginListing) {
    if (pluginBusyId) return
    setPluginBusyId(listing.id)
    try {
      const installed = await cliExtensions.installPlugin(
        listing.source === 'marketplace'
          ? { source: 'marketplace', listingId: listing.id }
          : { source: 'local', listingId: listing.id },
      )
      await loadPlugins(false)
      onExtensionsUpdated?.()
      onSkillsChanged?.()
      report(true, `已安装插件「${installed.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '安装插件失败')
    } finally {
      setPluginBusyId(null)
    }
  }

  async function handleImportLocalPlugin() {
    if (pluginBusyId) return
    setPluginBusyId('__pick_local__')
    try {
      const picked = await cliExtensions.pickLocalPlugin()
      if (!picked) return
      const installed = await cliExtensions.installPlugin({
        source: 'local',
        packageSelectionId: picked.packageSelectionId,
      })
      await loadPlugins(false)
      onExtensionsUpdated?.()
      onSkillsChanged?.()
      setPluginSubTab('installed')
      report(true, `已导入并安装本地插件「${installed.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '导入本地插件失败')
    } finally {
      setPluginBusyId(null)
    }
  }

  async function handleTogglePlugin(plugin: CliInstalledPlugin, enabled: boolean) {
    if (pluginBusyId) return
    setPluginBusyId(plugin.id)
    try {
      const updated = await cliExtensions.setPluginEnabled(plugin.id, enabled)
      setInstalledPlugins(prev => prev.map(item => (item.id === updated.id ? updated : item)))
      onExtensionsUpdated?.()
      onSkillsChanged?.()
      report(true, enabled ? `已启用插件「${updated.name}」` : `已停用插件「${updated.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '切换插件状态失败')
    } finally {
      setPluginBusyId(null)
    }
  }

  async function handleUninstallPlugin(plugin: CliInstalledPlugin) {
    if (pluginBusyId) return
    setPluginBusyId(plugin.id)
    try {
      await cliExtensions.uninstallPlugin(plugin.id)
      setConfirmUninstallId(null)
      await loadPlugins(false)
      onExtensionsUpdated?.()
      onSkillsChanged?.()
      report(true, `已卸载插件「${plugin.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '卸载插件失败')
    } finally {
      setPluginBusyId(null)
    }
  }

  // --- Skills & SkillHub handlers ---
  async function handleToggleSkill(skill: CliSkill, enabled: boolean) {
    if (!skill.editable || skillBusyId) return
    setSkillBusyId(skill.id)
    try {
      const updated = await cliExtensions.setSkillEnabled(skill.id, enabled)
      setSkills(prev => prev.map(item => (item.id === updated.id ? updated : item)))
      onSkillsChanged?.()
      report(true, enabled ? `已启用技能「${updated.name}」` : `已停用技能「${updated.name}」`)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '切换技能状态失败')
    } finally {
      setSkillBusyId(null)
    }
  }

  async function handlePreviewCatalogSkill(catalogId: string) {
    if (skillInstalling) return
    setSkillInstalling(true)
    setSkillPreview(null)
    try {
      const preview = await cliExtensions.previewSkill({ catalogId })
      setSkillPreview(preview)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '获取技能预览失败')
    } finally {
      setSkillInstalling(false)
    }
  }

  async function handlePreviewRemoteUrl() {
    if (skillInstalling) return
    const trimmed = remoteSkillUrl.trim()
    if (!isValidHttpsSkillUrl(trimmed)) {
      report(false, '请填写有效的 https:// 远端技能链接（不支持本机文件路径）')
      return
    }
    setSkillInstalling(true)
    setSkillPreview(null)
    try {
      const preview = await cliExtensions.previewSkill({ url: trimmed })
      setSkillPreview(preview)
    } catch (err) {
      report(false, err instanceof Error ? err.message : '预览远端技能失败')
    } finally {
      setSkillInstalling(false)
    }
  }

  async function handleConfirmInstallSkill() {
    if (!skillPreview || skillInstalling) return
    setSkillInstalling(true)
    try {
      const installed = await cliExtensions.installSkill(skillPreview.previewId)
      setSkillPreview(null)
      setRemoteSkillUrl('')
      await loadSkills()
      onSkillsChanged?.()
      report(true, `已安装技能「${installed.name}」，可直接在输入栏用 / 调用`)
    } catch (err) {
      setSkillPreview(null)
      report(false, err instanceof Error ? err.message : '安装技能失败，请重新预览确认')
    } finally {
      setSkillInstalling(false)
    }
  }

  return (
    <div className="account-center">
      <div className="setting-action" style={{ marginTop: 0 }}>
        <h3>扩展中心</h3>
      </div>
      <div className="account-actions">
        <div className="delivery-switch" role="tablist" aria-label="扩展分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'mcp'}
            aria-pressed={tab === 'mcp'}
            onClick={() => setTab('mcp')}
          >
            外部工具
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'plugins'}
            aria-pressed={tab === 'plugins'}
            onClick={() => setTab('plugins')}
          >
            插件与小程序
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'skills'}
            aria-pressed={tab === 'skills'}
            onClick={() => setTab('skills')}
          >
            技能与技能库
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

      {/* ---------------- TAB 1: EXTERNAL TOOLS (MCP) ---------------- */}
      {tab === 'mcp' && (
        <>
          <div className="account-card">
            <div className="account-card-head">
              <strong>
                <Wrench size={14} /> 外部工具服务
              </strong>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={mcpLoading}
                onClick={() => void loadMcp()}
              >
                <RefreshCw size={12} /> {mcpLoading ? '刷新中…' : '刷新'}
              </button>
              <button
                type="button"
                className="mini-btn primary-soft"
                disabled={Boolean(mcpBusyId)}
                onClick={() => void handleCreateMcp()}
              >
                <Plus size={12} /> 新增工具
              </button>
            </div>
            <p className="account-hint">
              支持连接本机工具程序与远程工具服务；仅个人配置支持编辑或删除，敏感参数在独立安全窗口中录入。
            </p>

            {mcpServers.length === 0 ? (
              <p className="account-hint">尚未接入任何外部工具服务。</p>
            ) : (
              <div className="provider-list">
                {mcpServers.map(server => {
                  const busy = mcpBusyId === server.id
                  const probe = probeById[server.id]
                  const attempt = authAttemptById[server.id]
                  const effectiveAuth = attempt?.state ?? server.auth
                  const confirmingDelete = confirmDeleteMcpId === server.id
                  return (
                    <div key={server.id} className="provider-item">
                      <div className="provider-item-head">
                        <strong className="truncate">{server.name}</strong>
                        <span className="provider-badge">{MCP_ORIGIN_LABELS[server.origin]}</span>
                        <small className="ml-auto">{MCP_TRANSPORT_LABELS[server.transport]}</small>
                      </div>
                      <div className="account-row">
                        <small>授权状态：{MCP_AUTH_LABELS[effectiveAuth]}</small>
                        <label className="account-check ml-auto">
                          <input
                            type="checkbox"
                            checked={server.enabled}
                            disabled={!server.editable || busy}
                            onChange={e => void handleToggleMcp(server, e.target.checked)}
                          />
                          <span>{server.enabled ? '已启用' : '已停用'}</span>
                        </label>
                      </div>

                      {probe && (
                        <div
                          className="account-banner"
                          data-tone={probe.state === 'connected' ? 'ok' : 'error'}
                        >
                          <span>
                            {probe.state === 'connected'
                              ? probe.toolNames.length > 0
                                ? `已连接，可用工具（${probe.toolNames.length}）：${probe.toolNames.join('、')}`
                                : '已连接，当前未返回工具列表。'
                              : probe.reason}
                          </span>
                        </div>
                      )}

                      <div className="account-actions">
                        <button
                          type="button"
                          className="mini-btn"
                          disabled={Boolean(mcpBusyId)}
                          onClick={() => void handleProbeMcp(server)}
                        >
                          <Plug size={12} /> 检查连接
                        </button>

                        {effectiveAuth !== 'not-required' && server.origin !== 'plugin' && (
                          effectiveAuth === 'authorizing' && attempt?.attemptId ? (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={Boolean(mcpBusyId)}
                              onClick={() => void handleCancelMcpAuth(server)}
                            >
                              取消授权
                            </button>
                          ) : effectiveAuth === 'connected' ? (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={Boolean(mcpBusyId)}
                              onClick={() => void handleClearMcpAuth(server)}
                            >
                              清除授权
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="mini-btn primary-soft"
                              disabled={Boolean(mcpBusyId)}
                              onClick={() => void handleStartMcpAuth(server)}
                            >
                              <KeyRound size={12} /> 前往授权
                            </button>
                          )
                        )}

                        {server.editable && (
                          <>
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={Boolean(mcpBusyId)}
                              onClick={() => void handleEditMcp(server)}
                            >
                              <Pencil size={12} /> 编辑
                            </button>
                            {confirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  className="mini-btn primary-soft"
                                  disabled={Boolean(mcpBusyId)}
                                  onClick={() => void handleDeleteMcp(server)}
                                >
                                  确认删除
                                </button>
                                <button
                                  type="button"
                                  className="mini-btn"
                                  disabled={Boolean(mcpBusyId)}
                                  onClick={() => setConfirmDeleteMcpId(null)}
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={Boolean(mcpBusyId)}
                                onClick={() => setConfirmDeleteMcpId(server.id)}
                              >
                                <Trash2 size={12} /> 删除
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {activeConversationId && (
            <div className="account-card">
              <div className="account-card-head">
                <strong>当前对话外部工具范围</strong>
                <small className="ml-auto">
                  {sessionOverride.kind === 'inherit'
                    ? '跟随默认'
                    : `仅用所选（${sessionOverride.serverIds.length}）`}
                </small>
              </div>
              <div className="account-actions">
                <div className="delivery-switch" role="group" aria-label="对话外部工具范围">
                  <button
                    type="button"
                    aria-pressed={sessionDraftMode === 'inherit'}
                    disabled={sessionSaving}
                    onClick={() => setSessionDraftMode('inherit')}
                  >
                    跟随默认
                  </button>
                  <button
                    type="button"
                    aria-pressed={sessionDraftMode === 'replace'}
                    disabled={sessionSaving}
                    onClick={() => setSessionDraftMode('replace')}
                  >
                    仅用所选
                  </button>
                </div>
                <button
                  type="button"
                  className="mini-btn primary-soft ml-auto"
                  disabled={sessionSaving}
                  onClick={() => void handleSaveSessionMcp()}
                >
                  {sessionSaving ? '保存中…' : '保存范围'}
                </button>
              </div>
              {sessionDraftMode === 'replace' && (
                mcpServers.length === 0 ? (
                  <p className="account-hint">暂无可选的外部工具服务。</p>
                ) : (
                  <div className="sandbox-folder-checks">
                    {mcpServers.map(server => (
                      <label key={`sess-mcp-${server.id}`} className="account-check">
                        <input
                          type="checkbox"
                          checked={sessionDraftIds.includes(server.id)}
                          disabled={sessionSaving}
                          onChange={() => toggleSessionServerId(server.id)}
                        />
                        <span>{server.name}</span>
                      </label>
                    ))}
                  </div>
                )
              )}
            </div>
          )}
        </>
      )}

      {/* ---------------- TAB 2: PLUGINS & MINIAPPS ---------------- */}
      {tab === 'plugins' && (
        <div className="account-card">
          <div className="account-card-head">
            <strong>
              <Blocks size={14} /> 插件与小程序
            </strong>
            <button
              type="button"
              className="mini-btn ml-auto"
              disabled={pluginsLoading || Boolean(pluginBusyId)}
              onClick={() => void loadPlugins(true)}
            >
              <RefreshCw size={12} /> {pluginsLoading ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              className="mini-btn primary-soft"
              disabled={Boolean(pluginBusyId)}
              onClick={() => void handleImportLocalPlugin()}
            >
              <FolderInput size={12} /> 导入本地插件
            </button>
          </div>

          <div className="account-actions">
            <div className="delivery-switch" role="group" aria-label="插件分类">
              <button
                type="button"
                aria-pressed={pluginSubTab === 'installed'}
                onClick={() => setPluginSubTab('installed')}
              >
                已安装（{installedPlugins.length}）
              </button>
              <button
                type="button"
                aria-pressed={pluginSubTab === 'marketplace'}
                onClick={() => setPluginSubTab('marketplace')}
              >
                插件市场（{marketplacePlugins.length}）
              </button>
              <button
                type="button"
                aria-pressed={pluginSubTab === 'local'}
                onClick={() => setPluginSubTab('local')}
              >
                本地发现（{localPlugins.length}）
              </button>
            </div>
          </div>

          {pluginSubTab === 'installed' && (
            installedPlugins.length === 0 ? (
              <p className="account-hint">尚未安装任何插件，可从插件市场安装或导入本地插件目录。</p>
            ) : (
              <div className="provider-list">
                {installedPlugins.map(plugin => {
                  const busy = pluginBusyId === plugin.id
                  const enabled = plugin.state === 'enabled'
                  const confirming = confirmUninstallId === plugin.id
                  return (
                    <div key={plugin.id} className="provider-item">
                      <div className="provider-item-head">
                        <strong className="truncate">{plugin.name}</strong>
                        {plugin.version && <small>v{plugin.version}</small>}
                        <span className="provider-badge">
                          {plugin.source === 'marketplace' ? '市场' : '本地'}
                        </span>
                        {plugin.hasMiniApp && <span className="provider-badge">含小程序</span>}
                      </div>
                      {plugin.description && <small>{plugin.description}</small>}
                      <div className="account-actions">
                        <label className="account-check">
                          <input
                            type="checkbox"
                            checked={enabled}
                            disabled={busy}
                            onChange={e => void handleTogglePlugin(plugin, e.target.checked)}
                          />
                          <span>
                            {plugin.state === 'enabled'
                              ? '已启用'
                              : plugin.state === 'disabled'
                                ? '已停用'
                                : '需留意'}
                          </span>
                        </label>
                        {plugin.hasMiniApp && enabled && onOpenMiniApp && (
                          <button
                            type="button"
                            className="mini-btn"
                            disabled={busy}
                            onClick={() => onOpenMiniApp(plugin.id)}
                          >
                            打开小程序
                          </button>
                        )}
                        <div className="account-actions ml-auto">
                          {confirming ? (
                            <>
                              <button
                                type="button"
                                className="mini-btn primary-soft"
                                disabled={busy}
                                onClick={() => void handleUninstallPlugin(plugin)}
                              >
                                确认卸载
                              </button>
                              <button
                                type="button"
                                className="mini-btn"
                                disabled={busy}
                                onClick={() => setConfirmUninstallId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="mini-btn"
                              disabled={busy}
                              onClick={() => setConfirmUninstallId(plugin.id)}
                            >
                              <Trash2 size={12} /> 卸载
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          )}

          {pluginSubTab === 'marketplace' && (
            marketplacePlugins.length === 0 ? (
              <p className="account-hint">插件市场暂无可用条目，可点击右上角刷新重试。</p>
            ) : (
              <div className="provider-list">
                {marketplacePlugins.map(item => {
                  const alreadyInstalled = installedPluginIds.has(item.id)
                  return (
                    <div key={item.id} className="provider-item">
                      <div className="provider-item-head">
                        <strong className="truncate">{item.name}</strong>
                        {item.version && <small>v{item.version}</small>}
                        <button
                          type="button"
                          className="mini-btn primary-soft ml-auto"
                          disabled={alreadyInstalled || Boolean(pluginBusyId)}
                          onClick={() => void handleInstallListing(item)}
                        >
                          {alreadyInstalled ? (
                            <>
                              <CheckCircle2 size={12} /> 已安装
                            </>
                          ) : (
                            <>
                              <Download size={12} /> 安装
                            </>
                          )}
                        </button>
                      </div>
                      {item.description && <small>{item.description}</small>}
                    </div>
                  )
                })}
              </div>
            )
          )}

          {pluginSubTab === 'local' && (
            localPlugins.length === 0 ? (
              <p className="account-hint">暂未发现可安装的本地插件包，可点击「导入本地插件」手动选择目录。</p>
            ) : (
              <div className="provider-list">
                {localPlugins.map(item => {
                  const alreadyInstalled = installedPluginIds.has(item.id)
                  return (
                    <div key={item.id} className="provider-item">
                      <div className="provider-item-head">
                        <strong className="truncate">{item.name}</strong>
                        {item.version && <small>v{item.version}</small>}
                        <button
                          type="button"
                          className="mini-btn primary-soft ml-auto"
                          disabled={alreadyInstalled || Boolean(pluginBusyId)}
                          onClick={() => void handleInstallListing(item)}
                        >
                          {alreadyInstalled ? '已安装' : '安装'}
                        </button>
                      </div>
                      {item.description && <small>{item.description}</small>}
                    </div>
                  )
                })}
              </div>
            )
          )}
        </div>
      )}

      {/* ---------------- TAB 3: SKILLS & SKILLHUB ---------------- */}
      {tab === 'skills' && (
        <>
          <div className="account-card">
            <div className="account-card-head">
              <strong>
                <Sparkles size={14} /> 已加载技能
              </strong>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={skillsLoading}
                onClick={() => void loadSkills()}
              >
                <RefreshCw size={12} /> {skillsLoading ? '刷新中…' : '刷新'}
              </button>
            </div>
            <p className="account-hint">
              启用的技能会自动加入输入框的 / 快捷命令；系统内置与插件技能为只读。
            </p>
            {skills.length === 0 ? (
              <p className="account-hint">当前没有已加载的技能。</p>
            ) : (
              <div className="provider-list">
                {skills.map(skill => (
                  <div key={skill.id} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate">{skill.name}</strong>
                      <span className="provider-badge">{SKILL_ORIGIN_LABELS[skill.origin]}</span>
                      <label className="account-check ml-auto">
                        <input
                          type="checkbox"
                          checked={skill.enabled}
                          disabled={!skill.editable || skillBusyId === skill.id}
                          onChange={e => void handleToggleSkill(skill, e.target.checked)}
                        />
                        <span>
                          {!skill.editable ? '只读' : skill.enabled ? '已启用' : '已停用'}
                        </span>
                      </label>
                    </div>
                    <small>{skill.description}</small>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="account-card">
            <div className="account-card-head">
              <strong>技能库</strong>
              <button
                type="button"
                className="mini-btn ml-auto"
                disabled={hubLoading}
                onClick={() => void loadSkillHub()}
              >
                <RefreshCw size={12} /> {hubLoading ? '刷新中…' : '刷新'}
              </button>
            </div>

            <div className="inline-panel-row">
              <Search size={14} />
              <input
                type="search"
                className="composer-input"
                placeholder="搜索技能库名称或用途…"
                value={hubQuery}
                onChange={e => setHubQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') void loadSkillHub(hubQuery)
                }}
              />
              <button
                type="button"
                className="mini-btn"
                disabled={hubLoading}
                onClick={() => void loadSkillHub(hubQuery)}
              >
                搜索
              </button>
            </div>

            {hubCatalog && hubCatalog.state !== 'available' ? (
              <div className="account-banner" data-tone="error">
                <span>
                  {hubCatalog.state === 'disabled' ? '技能库未开启：' : '技能库暂不可用：'}
                  {hubCatalog.reason}
                </span>
              </div>
            ) : hubCatalog && hubCatalog.items.length === 0 ? (
              <p className="account-hint">没有找到匹配的技能库条目。</p>
            ) : hubCatalog ? (
              <div className="provider-list">
                {hubCatalog.items.map(item => (
                  <div key={item.id} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate">{item.name}</strong>
                      <button
                        type="button"
                        className="mini-btn primary-soft ml-auto"
                        disabled={skillInstalling}
                        onClick={() => void handlePreviewCatalogSkill(item.id)}
                      >
                        预览安装
                      </button>
                    </div>
                    <small>{item.description}</small>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="account-divider" />

            <p className="account-hint">也可通过远端安全链接预览并安装技能（仅支持 https:// 链接）：</p>
            <div className="inline-panel-row">
              <Link2 size={14} />
              <input
                type="text"
                className="composer-input"
                aria-label="远端技能链接"
                placeholder="https://example.com/skills/demo"
                value={remoteSkillUrl}
                disabled={skillInstalling}
                onChange={e => setRemoteSkillUrl(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') void handlePreviewRemoteUrl()
                }}
              />
              <button
                type="button"
                className="mini-btn"
                disabled={skillInstalling || !remoteSkillUrl.trim()}
                onClick={() => void handlePreviewRemoteUrl()}
              >
                预览
              </button>
            </div>

            {skillPreview && (
              <div className="provider-editor">
                <div className="account-card-head">
                  <strong>安装前预览确认</strong>
                  <button
                    type="button"
                    className="icon-xs ml-auto"
                    aria-label="取消安装预览"
                    onClick={() => setSkillPreview(null)}
                  >
                    <X size={13} />
                  </button>
                </div>
                <strong>{skillPreview.name}</strong>
                <small>{skillPreview.description}</small>
                <small>来源：{skillPreview.sourceLabel}</small>
                <div className="account-actions justify-end">
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={skillInstalling}
                    onClick={() => setSkillPreview(null)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="mini-btn primary-soft"
                    disabled={skillInstalling}
                    onClick={() => void handleConfirmInstallSkill()}
                  >
                    {skillInstalling ? '安装中…' : '确认安装'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
