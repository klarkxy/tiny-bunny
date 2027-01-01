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
} from '@tiny-bunny/shared-contract';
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
  COPY_GLOSSARY,
  formatUserFacingError,
  isOfflineRuntimeUnavailableError,
} from './lib/copy';
import { MotionSwitchPill } from './lib/motion';

export type ExtensionsTab = 'mcp' | 'plugins' | 'skills';
export type ExtensionsPanelMode =
  'all' | 'apps' | 'skills' | 'installed' | 'discover' | 'advanced';
type PluginSubTab = 'installed' | 'marketplace' | 'local';

const MCP_ORIGIN_LABELS: Record<CliMcpOrigin, string> = {
  user: '个人配置',
  project: '项目配置',
  plugin: '插件自带',
  builtin: '系统内置',
};

const MCP_TRANSPORT_LABELS: Record<CliMcpTransport, string> = {
  stdio: '本机程序',
  'streamable-http': '远程流式服务',
  http: '远程接口',
  sse: '实时事件流',
};

const MCP_AUTH_LABELS: Record<CliMcpAuthState, string> = {
  'not-required': '无需授权',
  'not-connected': '未连接授权',
  authorizing: '授权中…',
  connected: '已授权',
  expired: '授权已过期',
  failed: '授权未通过',
  unavailable: '暂不可用',
};

const SKILL_ORIGIN_LABELS: Record<CliSkillOrigin, string> = {
  builtin: '系统内置',
  user: '个人技能',
  workspace: '工作区技能',
  plugin: '插件技能',
};

function isValidHttpsSkillUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export interface CliExtensionsPanelProps {
  readonly cliExtensions: CliExtensionsBridge;
  readonly visible: boolean;
  readonly mode?: ExtensionsPanelMode;
  readonly initialTab?: ExtensionsTab;
  readonly focusSeq?: number;
  readonly refreshSeq?: number;
  readonly activeConversationId?: ConversationId;
  readonly sharedInstalledPlugins?: readonly CliInstalledPlugin[];
  readonly sharedInstalledPluginsReady?: boolean;
  readonly onNotify?: (message: string) => void;
  readonly onExtensionsUpdated?: () => void;
  readonly onSkillsChanged?: () => void;
  readonly onOpenMiniApp?: (pluginId: string) => void;
  readonly onOpenPluginDiscover?: () => void;
  readonly onInstalledPluginIdsChange?: (
    ids: readonly string[],
    loaded: boolean,
    plugins?: readonly CliInstalledPlugin[],
  ) => void;
}

export function CliExtensionsPanel({
  cliExtensions,
  visible,
  mode = 'all',
  initialTab,
  focusSeq = 0,
  refreshSeq = 0,
  activeConversationId,
  sharedInstalledPlugins,
  sharedInstalledPluginsReady = false,
  onNotify,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
  onOpenPluginDiscover,
  onInstalledPluginIdsChange,
}: CliExtensionsPanelProps) {
  const defaultTab: ExtensionsTab =
    mode === 'installed' || mode === 'discover' || mode === 'apps'
      ? 'plugins'
      : mode === 'skills'
        ? 'skills'
        : mode === 'advanced'
          ? initialTab === 'skills'
            ? 'skills'
            : 'mcp'
          : (initialTab ?? 'mcp');
  const [tab, setTab] = useState<ExtensionsTab>(defaultTab);
  const extTabsPillId = useId();
  const mcpScopePillId = useId();
  const pluginSubTabPillId = useId();
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [marketplaceLoaded, setMarketplaceLoaded] = useState(false);
  const [localPluginsLoaded, setLocalPluginsLoaded] = useState(false);

  // --- MCP state ---
  const [mcpServers, setMcpServers] = useState<readonly CliMcpServer[]>([]);
  const [offlineRuntime, setOfflineRuntime] = useState(false);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null);
  const [confirmDeleteMcpId, setConfirmDeleteMcpId] = useState<string | null>(
    null,
  );
  const [probeById, setProbeById] = useState<Record<string, CliMcpProbeResult>>(
    {},
  );
  const [authAttemptById, setAuthAttemptById] = useState<
    Record<string, CliMcpAuthAttempt>
  >({});
  const [sessionOverride, setSessionOverride] = useState<CliMcpSessionOverride>(
    { kind: 'inherit' },
  );
  const [sessionDraftMode, setSessionDraftMode] = useState<
    'inherit' | 'replace'
  >('inherit');
  const [sessionDraftIds, setSessionDraftIds] = useState<readonly string[]>([]);
  const [sessionDraftReady, setSessionDraftReady] = useState(false);
  const [sessionDraftLoadFailed, setSessionDraftLoadFailed] = useState(false);
  const [sessionSaving, setSessionSaving] = useState(false);
  const mcpSeqRef = useRef(0);
  const sessionMcpReadSeqRef = useRef(0);
  const sessionMcpSaveSeqRef = useRef(0);
  const sessionMcpSavingRef = useRef(false);
  const sessionDraftConvRef = useRef<ConversationId | undefined>(
    activeConversationId,
  );
  const sessionDraftInitializedRef = useRef(false);
  const sessionDraftDirtyRef = useRef(false);
  const activeConversationIdRef = useRef(activeConversationId);
  activeConversationIdRef.current = activeConversationId;

  // --- Plugins state ---
  const [pluginSubTab, setPluginSubTab] = useState<PluginSubTab>(
    mode === 'discover' ? 'marketplace' : 'installed',
  );
  const [installedPlugins, setInstalledPlugins] = useState<
    readonly CliInstalledPlugin[]
  >([]);
  const [installedStatusReady, setInstalledStatusReady] = useState(false);
  const [marketplacePlugins, setMarketplacePlugins] = useState<
    readonly CliPluginListing[]
  >([]);
  const [localPlugins, setLocalPlugins] = useState<readonly CliPluginListing[]>(
    [],
  );
  const [pluginsLoading, setPluginsLoading] = useState(false);
  const [discoveryLoading, setDiscoveryLoading] = useState(false);
  const [pluginBusyId, setPluginBusyId] = useState<string | null>(null);
  const [confirmUninstallId, setConfirmUninstallId] = useState<string | null>(
    null,
  );
  const pluginsSeqRef = useRef(0);
  const pluginsDiscoverySeqRef = useRef(0);
  const pluginMutationInFlightRef = useRef(0);
  const pendingPluginsReloadRef = useRef(false);
  const installedStatusReadyRef = useRef(installedStatusReady);
  installedStatusReadyRef.current = installedStatusReady;
  const installedPluginsRef = useRef(installedPlugins);
  installedPluginsRef.current = installedPlugins;
  const lastRefreshSeqRef = useRef(refreshSeq);

  // --- Skills & SkillHub state ---
  const [skills, setSkills] = useState<readonly CliSkill[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillBusyId, setSkillBusyId] = useState<string | null>(null);
  const [hubQuery, setHubQuery] = useState('');
  const [hubCatalog, setHubCatalog] = useState<CliSkillHubCatalog | null>(null);
  const [hubLoading, setHubLoading] = useState(false);
  const [remoteSkillUrl, setRemoteSkillUrl] = useState('');
  const [skillPreview, setSkillPreview] = useState<CliSkillPreview | null>(
    null,
  );
  const [skillInstalling, setSkillInstalling] = useState(false);
  const skillsSeqRef = useRef(0);
  const hubSeqRef = useRef(0);
  const mcpMutationSeqRef = useRef(0);
  const pluginsMutationSeqRef = useRef(0);
  const skillsMutationSeqRef = useRef(0);
  const lastFocusSeqRef = useRef(focusSeq);
  const mcpServersRef = useRef<readonly CliMcpServer[]>(mcpServers);
  mcpServersRef.current = mcpServers;
  const hubQueryRef = useRef(hubQuery);
  hubQueryRef.current = hubQuery;
  const onExtensionsUpdatedRef = useRef(onExtensionsUpdated);
  onExtensionsUpdatedRef.current = onExtensionsUpdated;
  const onSkillsChangedRef = useRef(onSkillsChanged);
  onSkillsChangedRef.current = onSkillsChanged;
  const onInstalledPluginIdsChangeRef = useRef(onInstalledPluginIdsChange);
  onInstalledPluginIdsChangeRef.current = onInstalledPluginIdsChange;

  useEffect(() => {
    if (focusSeq > lastFocusSeqRef.current) {
      lastFocusSeqRef.current = focusSeq;
      if (mode === 'installed' || mode === 'discover' || mode === 'apps') {
        setTab('plugins');
      } else if (mode === 'skills') {
        setTab('skills');
      } else if (mode === 'advanced') {
        setTab(initialTab === 'skills' ? 'skills' : 'mcp');
      } else if (initialTab) {
        setTab(initialTab);
      }
    }
  }, [focusSeq, initialTab, mode]);

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text });
      onNotify?.(text);
    },
    [onNotify],
  );

  const clearProbeForServer = useCallback((serverId: string) => {
    setProbeById((prev) => {
      if (!prev[serverId]) return prev;
      const next = { ...prev };
      delete next[serverId];
      return next;
    });
  }, []);

  const loadMcp = useCallback(
    async (options?: { readonly preserveSessionDraft?: boolean }) => {
      const seq = ++mcpSeqRef.current;
      const startMutationSeq = mcpMutationSeqRef.current;
      const convId = activeConversationIdRef.current;
      const readSeq = ++sessionMcpReadSeqRef.current;
      const startSaveSeq = sessionMcpSaveSeqRef.current;
      setMcpLoading(true);
      try {
        const [servers, overrideResult] = await Promise.all([
          cliExtensions.listMcpServers(),
          convId
            ? cliExtensions.getSessionMcp(convId).then(
                (value) => ({ ok: true as const, value }),
                (err) => ({ ok: false as const, error: err }),
              )
            : Promise.resolve({ ok: true as const, value: null }),
        ]);
        const override = overrideResult.ok ? overrideResult.value : null;
        if (
          seq !== mcpSeqRef.current ||
          mcpMutationSeqRef.current !== startMutationSeq
        )
          return;

        const authorizingServers = servers.filter(
          (s) => s.auth === 'authorizing',
        );
        const recoveredAttempts =
          authorizingServers.length > 0
            ? await Promise.all(
                authorizingServers.map(async (s) => {
                  const attempt = await cliExtensions
                    .getMcpAuth(s.id)
                    .catch(() => null);
                  return [s.id, attempt] as const;
                }),
              )
            : [];
        if (
          seq !== mcpSeqRef.current ||
          mcpMutationSeqRef.current !== startMutationSeq
        )
          return;

        const recoveredMap = new Map<string, CliMcpAuthAttempt>();
        for (const [id, attempt] of recoveredAttempts) {
          if (attempt) recoveredMap.set(id, attempt);
        }

        const reconciledServers = servers.map((server) => {
          const recovered = recoveredMap.get(server.id);
          if (recovered && recovered.state !== server.auth) {
            return { ...server, auth: recovered.state };
          }
          return server;
        });

        const prevById = new Map(mcpServersRef.current.map((s) => [s.id, s]));
        const reconciledById = new Map(reconciledServers.map((s) => [s.id, s]));
        setProbeById((prev) => {
          let changed = false;
          const next: Record<string, CliMcpProbeResult> = {};
          for (const [id, result] of Object.entries(prev)) {
            const newSrv = reconciledById.get(id);
            if (!newSrv) {
              changed = true;
              continue;
            }
            const recovered = recoveredMap.get(id);
            const oldSrv = prevById.get(id);
            if (
              (recovered && recovered.state !== 'authorizing') ||
              (oldSrv &&
                (oldSrv.auth !== newSrv.auth ||
                  oldSrv.enabled !== newSrv.enabled ||
                  oldSrv.transport !== newSrv.transport))
            ) {
              changed = true;
              continue;
            }
            next[id] = result;
          }
          return changed ? next : prev;
        });

        setMcpServers(reconciledServers);
        setAuthAttemptById((prev) => {
          const next: Record<string, CliMcpAuthAttempt> = {};
          for (const srv of reconciledServers) {
            if (srv.auth !== 'authorizing') continue;
            const recovered = recoveredMap.get(srv.id);
            if (recovered && recovered.state === 'authorizing') {
              const preservedAttemptId =
                recovered.attemptId ?? prev[srv.id]?.attemptId;
              next[srv.id] = {
                state: 'authorizing',
                ...(preservedAttemptId
                  ? { attemptId: preservedAttemptId }
                  : {}),
              };
            } else {
              const prevStatus = prev[srv.id];
              if (prevStatus?.state === 'authorizing') {
                next[srv.id] = prevStatus;
              }
            }
          }
          return next;
        });

        // Always prune deleted server IDs from an initialized draft on the active conversation
        // (even if `getSessionMcp()` failed), while keeping existing disabled servers intact.
        if (
          convId &&
          activeConversationIdRef.current === convId &&
          sessionDraftInitializedRef.current &&
          sessionDraftConvRef.current === convId &&
          !sessionMcpSavingRef.current
        ) {
          setSessionDraftIds((prev) =>
            prev.filter((id) => reconciledById.has(id)),
          );
        }

        if (
          override &&
          readSeq === sessionMcpReadSeqRef.current &&
          sessionMcpSaveSeqRef.current === startSaveSeq &&
          !sessionMcpSavingRef.current &&
          activeConversationIdRef.current === convId
        ) {
          setSessionOverride(override);
          const shouldPreserveDirtyDraft = Boolean(
            options?.preserveSessionDraft &&
              sessionDraftInitializedRef.current &&
              sessionDraftDirtyRef.current &&
              sessionDraftConvRef.current === convId,
          );
          if (shouldPreserveDirtyDraft) {
            setSessionDraftIds((prev) =>
              prev.filter((id) => reconciledById.has(id)),
            );
          } else {
            setSessionDraftMode(override.kind);
            setSessionDraftIds(
              override.kind === 'replace' ? [...override.serverIds] : [],
            );
            sessionDraftInitializedRef.current = true;
            sessionDraftDirtyRef.current = false;
            sessionDraftConvRef.current = convId;
          }
          setSessionDraftReady(true);
          setSessionDraftLoadFailed(false);
          setOfflineRuntime(false);
        } else if (
          convId &&
          !overrideResult.ok &&
          readSeq === sessionMcpReadSeqRef.current &&
          !sessionDraftInitializedRef.current &&
          activeConversationIdRef.current === convId
        ) {
          setSessionDraftLoadFailed(true);
          if (isOfflineRuntimeUnavailableError(overrideResult.error)) {
            setOfflineRuntime(true);
          } else {
            setBanner({
              ok: false,
              text: formatUserFacingError(
                overrideResult.error,
                '读取当前对话外部工具范围失败，请点击刷新重试',
              ),
            });
          }
        }
      } catch (err) {
        if (seq !== mcpSeqRef.current) return;
        if (isOfflineRuntimeUnavailableError(err)) {
          setOfflineRuntime(true);
        } else {
          setBanner({
            ok: false,
            text: formatUserFacingError(err, '读取外部工具列表失败'),
          });
        }
      } finally {
        if (seq === mcpSeqRef.current) setMcpLoading(false);
      }
    },
    [cliExtensions],
  );

  const loadPluginDiscovery = useCallback(
    async (options: {
      readonly includeMarketplace?: boolean;
      readonly includeLocal?: boolean;
    }) => {
      const wantMarketplace = options.includeMarketplace === true;
      const wantLocal = options.includeLocal === true;
      if (!wantMarketplace && !wantLocal) return;
      const seq = ++pluginsDiscoverySeqRef.current;
      setDiscoveryLoading(true);
      try {
        const [market, local] = await Promise.all([
          wantMarketplace
            ? cliExtensions
                .listMarketplacePlugins()
                .catch(() => [] as readonly CliPluginListing[])
            : Promise.resolve(null),
          wantLocal
            ? cliExtensions
                .listLocalPlugins()
                .catch(() => [] as readonly CliPluginListing[])
            : Promise.resolve(null),
        ]);
        if (seq !== pluginsDiscoverySeqRef.current) return;
        if (market !== null) {
          setMarketplacePlugins(market);
          setMarketplaceLoaded(true);
        }
        if (local !== null) {
          setLocalPlugins(local);
          setLocalPluginsLoaded(true);
        }
      } catch (err) {
        if (seq !== pluginsDiscoverySeqRef.current) return;
        if (!isOfflineRuntimeUnavailableError(err)) {
          setBanner({
            ok: false,
            text: formatUserFacingError(err, '读取插件来源失败'),
          });
        }
      } finally {
        if (seq === pluginsDiscoverySeqRef.current) setDiscoveryLoading(false);
      }
    },
    [cliExtensions],
  );

  const loadPlugins = useCallback(
    async (
      forceRefresh = false,
      options?: {
        readonly includeMarketplace?: boolean;
        readonly includeLocal?: boolean;
      },
    ) => {
      const seq = ++pluginsSeqRef.current;
      const startMutationSeq = pluginsMutationSeqRef.current;
      const wantMarketplace =
        forceRefresh || options?.includeMarketplace === true;
      const wantLocal = forceRefresh || options?.includeLocal === true;
      setPluginsLoading(true);
      const discoveryPromise =
        wantMarketplace || wantLocal
          ? loadPluginDiscovery({
              includeMarketplace: wantMarketplace,
              includeLocal: wantLocal,
            })
          : Promise.resolve();
      try {
        const installed = forceRefresh
          ? await cliExtensions.refreshPlugins()
          : await cliExtensions.listInstalledPlugins();
        if (forceRefresh) {
          onExtensionsUpdatedRef.current?.();
          onSkillsChangedRef.current?.();
        }
        if (seq !== pluginsSeqRef.current) {
          return;
        }
        if (pluginsMutationSeqRef.current !== startMutationSeq) {
          // If a plugin mutation is still in flight, defer reload until it finishes;
          // if it already settled before this stale snapshot arrived, trigger a fresh read now.
          if (pluginMutationInFlightRef.current > 0) {
            pendingPluginsReloadRef.current = true;
          } else {
            void loadPlugins(false);
          }
          return;
        }
        setInstalledPlugins(installed);
        setInstalledStatusReady(true);
        setOfflineRuntime(false);
        onInstalledPluginIdsChangeRef.current?.(
          installed.map((p) => p.id),
          true,
          installed,
        );
      } catch (err) {
        if (seq !== pluginsSeqRef.current) return;
        setInstalledStatusReady(false);
        if (isOfflineRuntimeUnavailableError(err)) {
          setOfflineRuntime(true);
        } else {
          setBanner({
            ok: false,
            text: formatUserFacingError(err, '读取插件列表失败'),
          });
        }
      } finally {
        if (seq === pluginsSeqRef.current) setPluginsLoading(false);
        await discoveryPromise;
      }
    },
    [cliExtensions, loadPluginDiscovery],
  );

  const loadSkills = useCallback(async () => {
    const seq = ++skillsSeqRef.current;
    const startMutationSeq = skillsMutationSeqRef.current;
    setSkillsLoading(true);
    try {
      const list = await cliExtensions.listSkills(
        activeConversationIdRef.current,
      );
      if (
        seq !== skillsSeqRef.current ||
        skillsMutationSeqRef.current !== startMutationSeq
      )
        return;
      setSkills(list);
      setOfflineRuntime(false);
    } catch (err) {
      if (seq !== skillsSeqRef.current) return;
      if (isOfflineRuntimeUnavailableError(err)) {
        setOfflineRuntime(true);
      } else {
        setBanner({
          ok: false,
          text: formatUserFacingError(err, '读取技能列表失败'),
        });
      }
    } finally {
      if (seq === skillsSeqRef.current) setSkillsLoading(false);
    }
  }, [cliExtensions]);

  const loadSkillHub = useCallback(
    async (queryOverride?: string) => {
      const seq = ++hubSeqRef.current;
      const q = (queryOverride ?? hubQueryRef.current).trim();
      setHubLoading(true);
      try {
        const catalog = await cliExtensions.listSkillHub(q || undefined);
        if (seq !== hubSeqRef.current) return;
        setHubCatalog(catalog);
      } catch (err) {
        if (seq !== hubSeqRef.current) return;
        setHubCatalog({
          state: 'unavailable',
          reason: formatUserFacingError(err, '技能库暂不可达，请稍后重试'),
        });
      } finally {
        if (seq === hubSeqRef.current) setHubLoading(false);
      }
    },
    [cliExtensions],
  );

  useEffect(() => {
    if (sessionDraftConvRef.current !== activeConversationId) {
      sessionDraftConvRef.current = activeConversationId;
      sessionDraftInitializedRef.current = false;
      sessionDraftDirtyRef.current = false;
      setSessionDraftReady(false);
      setSessionDraftLoadFailed(false);
    }
  }, [activeConversationId]);

  useEffect(() => {
    void activeConversationId;
    if (!visible) return;
    if (tab === 'mcp') void loadMcp({ preserveSessionDraft: true });
    else if (tab === 'plugins') {
      void loadPlugins(false, {
        includeMarketplace:
          mode !== 'installed' && pluginSubTab === 'marketplace',
        includeLocal: mode !== 'installed' && pluginSubTab === 'local',
      });
    } else if (tab === 'skills') {
      void loadSkills();
    }
  }, [
    visible,
    tab,
    mode,
    pluginSubTab,
    activeConversationId,
    loadMcp,
    loadPlugins,
    loadSkills,
  ]);

  // Unidirectional cross-panel sync (replaces circular connectionsFingerprint loop):
  // wait until visible before consuming `refreshSeq` so hidden tabs never swallow updates,
  // and preserve initialized dirty MCP drafts across cross-panel refreshes.
  useEffect(() => {
    if (!visible) return;
    if (refreshSeq === lastRefreshSeqRef.current) return;
    lastRefreshSeqRef.current = refreshSeq;
    if (tab === 'mcp') {
      void loadMcp({ preserveSessionDraft: true });
    } else if (tab === 'skills') {
      void loadSkills();
    } else if (tab === 'plugins') {
      // Yield to fresh `sharedInstalledPlugins` immediately while re-reading authoritative list.
      if (mode === 'discover') {
        setInstalledStatusReady(false);
      }
      void loadPlugins(false, {
        includeMarketplace:
          mode !== 'installed' && pluginSubTab === 'marketplace',
        includeLocal: mode !== 'installed' && pluginSubTab === 'local',
      });
    }
  }, [
    refreshSeq,
    visible,
    tab,
    mode,
    pluginSubTab,
    loadMcp,
    loadPlugins,
    loadSkills,
  ]);

  // Poll in-flight MCP OAuth attempts while MCP tab is visible so completion/expiry reflects live.
  const authorizingMcpIdsKey = useMemo(() => {
    const ids = new Set<string>();
    for (const s of mcpServers) {
      if (s.auth === 'authorizing') ids.add(s.id);
    }
    for (const [id, attempt] of Object.entries(authAttemptById)) {
      if (attempt.state === 'authorizing') ids.add(id);
    }
    return [...ids].sort().join(',');
  }, [mcpServers, authAttemptById]);

  useEffect(() => {
    if (!visible || tab !== 'mcp' || !authorizingMcpIdsKey) return;
    const targetIds = authorizingMcpIdsKey.split(',').filter(Boolean);
    let cancelled = false;
    let polls = 0;

    const pollOnce = () => {
      if (cancelled || polls >= 40) return;
      polls += 1;
      const startMutationSeq = mcpMutationSeqRef.current;
      void Promise.all(
        targetIds.map(async (id) => {
          const next = await cliExtensions.getMcpAuth(id).catch(() => null);
          return [id, next] as const;
        }),
      ).then((results) => {
        if (cancelled || mcpMutationSeqRef.current !== startMutationSeq) return;
        let anyTerminal = false;
        for (const [id, attempt] of results) {
          if (!attempt) continue;
          if (attempt.state !== 'authorizing') {
            anyTerminal = true;
            clearProbeForServer(id);
          }
        }
        setAuthAttemptById((prev) => {
          const next = { ...prev };
          for (const [id, attempt] of results) {
            if (!attempt) continue;
            if (attempt.state === 'authorizing') {
              const preservedAttemptId =
                attempt.attemptId ?? prev[id]?.attemptId;
              next[id] = {
                state: 'authorizing',
                ...(preservedAttemptId
                  ? { attemptId: preservedAttemptId }
                  : {}),
              };
            } else {
              delete next[id];
            }
          }
          return next;
        });
        if (anyTerminal) {
          void loadMcp();
        } else if (!cancelled && polls < 40) {
          timer = window.setTimeout(pollOnce, 1500);
        }
      });
    };

    let timer = window.setTimeout(pollOnce, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    visible,
    tab,
    authorizingMcpIdsKey,
    cliExtensions,
    clearProbeForServer,
    loadMcp,
  ]);

  // --- MCP handlers ---
  async function handleCreateMcp() {
    if (mcpBusyId) return;
    setMcpBusyId('__create__');
    mcpMutationSeqRef.current += 1;
    try {
      const edit = await cliExtensions.beginMcpServerEdit();
      if (!edit) return;
      const created = await cliExtensions.createMcpServer(edit);
      mcpMutationSeqRef.current += 1;
      await loadMcp();
      onExtensionsUpdated?.();
      report(true, `已添加外部工具「${created.name}」`);
    } catch (err) {
      report(false, formatUserFacingError(err, '添加外部工具失败'));
    } finally {
      setMcpBusyId(null);
    }
  }

  async function handleEditMcp(server: CliMcpServer) {
    if (!server.editable || mcpBusyId) return;
    setMcpBusyId(server.id);
    mcpMutationSeqRef.current += 1;
    try {
      const edit = await cliExtensions.beginMcpServerEdit(server.id);
      if (!edit) return;
      const updated = await cliExtensions.updateMcpServer(server.id, edit);
      mcpMutationSeqRef.current += 1;
      clearProbeForServer(server.id);
      await loadMcp();
      onExtensionsUpdated?.();
      report(true, `已更新外部工具「${updated.name}」`);
    } catch (err) {
      report(false, formatUserFacingError(err, '更新外部工具失败'));
    } finally {
      setMcpBusyId(null);
    }
  }

  async function handleToggleMcp(server: CliMcpServer, enabled: boolean) {
    if (!server.editable || mcpBusyId) return;
    setMcpBusyId(server.id);
    mcpMutationSeqRef.current += 1;
    try {
      const updated = await cliExtensions.setMcpServerEnabled(
        server.id,
        enabled,
      );
      mcpMutationSeqRef.current += 1;
      setMcpServers((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      clearProbeForServer(server.id);
      onExtensionsUpdated?.();
      report(
        true,
        enabled ? `已启用「${updated.name}」` : `已停用「${updated.name}」`,
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '切换外部工具状态失败'));
    } finally {
      setMcpBusyId(null);
    }
  }

  async function handleDeleteMcp(server: CliMcpServer) {
    if (!server.editable || mcpBusyId) return;
    setMcpBusyId(server.id);
    mcpMutationSeqRef.current += 1;
    try {
      await cliExtensions.deleteMcpServer(server.id);
      mcpMutationSeqRef.current += 1;
      setConfirmDeleteMcpId(null);
      clearProbeForServer(server.id);
      setAuthAttemptById((prev) => {
        if (!prev[server.id]) return prev;
        const next = { ...prev };
        delete next[server.id];
        return next;
      });
      await loadMcp();
      onExtensionsUpdated?.();
      report(true, `已删除外部工具「${server.name}」`);
    } catch (err) {
      report(false, formatUserFacingError(err, '删除外部工具失败'));
    } finally {
      setMcpBusyId(null);
    }
  }

  async function handleProbeMcp(server: CliMcpServer) {
    if (mcpBusyId) return;
    setMcpBusyId(server.id);
    try {
      const result = await cliExtensions.probeMcpServer(server.id);
      setProbeById((prev) => ({ ...prev, [server.id]: result }));
      if (result.state === 'connected') {
        report(
          true,
          `「${server.name}」连接正常，发现 ${result.toolNames.length} 个可用工具`,
        );
      } else {
        report(false, `「${server.name}」${result.reason}`);
      }
    } catch (err) {
      const msg = formatUserFacingError(err, '检查连接失败');
      setProbeById((prev) => ({
        ...prev,
        [server.id]: { state: 'failed', reason: msg },
      }));
      report(false, msg);
    } finally {
      setMcpBusyId(null);
    }
  }

  async function handleStartMcpAuth(server: CliMcpServer) {
    if (mcpBusyId) return;
    setMcpBusyId(server.id);
    mcpMutationSeqRef.current += 1;
    try {
      const attempt = await cliExtensions.startMcpAuth(server.id);
      mcpMutationSeqRef.current += 1;
      clearProbeForServer(server.id);
      setAuthAttemptById((prev) => {
        const next = { ...prev };
        if (attempt.state === 'authorizing') next[server.id] = attempt;
        else delete next[server.id];
        return next;
      });
      await loadMcp();
      if (attempt.state === 'connected') {
        report(true, `「${server.name}」授权已完成`);
      } else if (attempt.state === 'authorizing') {
        report(
          true,
          `已发起「${server.name}」网页授权，请在浏览器完成后等待状态自动刷新`,
        );
      } else {
        report(
          false,
          `「${server.name}」授权状态：${MCP_AUTH_LABELS[attempt.state]}`,
        );
      }
    } catch (err) {
      report(false, formatUserFacingError(err, '发起授权失败'));
    } finally {
      setMcpBusyId(null);
    }
  }

  async function handleCancelMcpAuth(server: CliMcpServer) {
    const attemptId = authAttemptById[server.id]?.attemptId;
    if (!attemptId || mcpBusyId) return;
    setMcpBusyId(server.id);
    mcpMutationSeqRef.current += 1;
    try {
      const next = await cliExtensions.cancelMcpAuth(server.id, attemptId);
      mcpMutationSeqRef.current += 1;
      clearProbeForServer(server.id);
      setAuthAttemptById((prev) => {
        const copy = { ...prev };
        if (next.state === 'authorizing') copy[server.id] = next;
        else delete copy[server.id];
        return copy;
      });
      await loadMcp();
      report(true, `已取消「${server.name}」授权`);
    } catch (err) {
      report(false, formatUserFacingError(err, '取消授权失败'));
    } finally {
      setMcpBusyId(null);
    }
  }

  async function handleClearMcpAuth(server: CliMcpServer) {
    if (mcpBusyId) return;
    setMcpBusyId(server.id);
    mcpMutationSeqRef.current += 1;
    try {
      const next = await cliExtensions.clearMcpAuth(server.id);
      mcpMutationSeqRef.current += 1;
      clearProbeForServer(server.id);
      setAuthAttemptById((prev) => {
        const copy = { ...prev };
        if (next.state === 'authorizing') copy[server.id] = next;
        else delete copy[server.id];
        return copy;
      });
      await loadMcp();
      report(true, `已清除「${server.name}」授权凭据`);
    } catch (err) {
      report(false, formatUserFacingError(err, '清除授权失败'));
    } finally {
      setMcpBusyId(null);
    }
  }

  function selectSessionDraftMode(nextMode: 'inherit' | 'replace') {
    sessionDraftConvRef.current = activeConversationIdRef.current;
    sessionDraftInitializedRef.current = true;
    sessionDraftDirtyRef.current = true;
    setSessionDraftMode(nextMode);
  }

  function toggleSessionServerId(serverId: string) {
    sessionDraftConvRef.current = activeConversationIdRef.current;
    sessionDraftInitializedRef.current = true;
    sessionDraftDirtyRef.current = true;
    setSessionDraftIds((prev) =>
      prev.includes(serverId)
        ? prev.filter((id) => id !== serverId)
        : [...prev, serverId],
    );
  }

  async function handleSaveSessionMcp() {
    const convId = activeConversationIdRef.current;
    if (!convId || sessionSaving || !sessionDraftReady) return;
    const currentServerIds = new Set(mcpServersRef.current.map((s) => s.id));
    const sanitizedDraftIds = sessionDraftIds.filter((id) =>
      currentServerIds.has(id),
    );
    const payload: CliMcpSessionOverride =
      sessionDraftMode === 'inherit'
        ? { kind: 'inherit' }
        : { kind: 'replace', serverIds: sanitizedDraftIds };
    const saveSeq = ++sessionMcpSaveSeqRef.current;
    sessionMcpSavingRef.current = true;
    setSessionSaving(true);
    try {
      const updated = await cliExtensions.setSessionMcp(convId, payload);
      // Invalidate any older in-flight `loadMcp` read so it cannot overwrite the saved summary.
      sessionMcpReadSeqRef.current += 1;
      if (
        saveSeq === sessionMcpSaveSeqRef.current &&
        activeConversationIdRef.current === convId
      ) {
        const latestIds = new Set(mcpServersRef.current.map((s) => s.id));
        setSessionOverride(updated);
        setSessionDraftMode(updated.kind);
        setSessionDraftIds(
          updated.kind === 'replace'
            ? updated.serverIds.filter((id) => latestIds.has(id))
            : [],
        );
        sessionDraftConvRef.current = convId;
        sessionDraftInitializedRef.current = true;
        sessionDraftDirtyRef.current = false;
        setSessionDraftReady(true);
      }
      report(
        true,
        updated.kind === 'inherit'
          ? '当前对话已恢复跟随默认外部工具范围'
          : `当前对话已限定使用 ${updated.serverIds.length} 个所选外部工具`,
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '保存当前对话外部工具范围失败'));
    } finally {
      if (saveSeq === sessionMcpSaveSeqRef.current) {
        sessionMcpSavingRef.current = false;
        // Prune any server IDs deleted concurrently while the save was in flight.
        const latestIds = new Set(mcpServersRef.current.map((s) => s.id));
        setSessionDraftIds((prev) => prev.filter((id) => latestIds.has(id)));
      }
      setSessionSaving(false);
    }
  }

  // --- Plugins handlers ---
  const effectiveInstalledPlugins = useMemo(
    () =>
      installedStatusReady
        ? installedPlugins
        : (sharedInstalledPlugins ?? installedPlugins),
    [installedStatusReady, installedPlugins, sharedInstalledPlugins],
  );
  const effectiveInstalledReady =
    installedStatusReady || sharedInstalledPluginsReady;

  const installedPluginKeySet = useMemo(
    () => new Set(effectiveInstalledPlugins.map((p) => `${p.source}:${p.id}`)),
    [effectiveInstalledPlugins],
  );
  const installedPluginSourceById = useMemo(() => {
    const map = new Map<string, CliInstalledPlugin['source']>();
    for (const p of effectiveInstalledPlugins) {
      map.set(p.id, p.source);
    }
    return map;
  }, [effectiveInstalledPlugins]);

  async function handleInstallListing(listing: CliPluginListing) {
    if (pluginBusyId || !effectiveInstalledReady) return;
    setPluginBusyId(listing.id);
    pluginMutationInFlightRef.current += 1;
    pluginsMutationSeqRef.current += 1;
    let succeeded = false;
    try {
      const installed = await cliExtensions.installPlugin(
        listing.source === 'marketplace'
          ? { source: 'marketplace', listingId: listing.id }
          : { source: 'local', listingId: listing.id },
      );
      succeeded = true;
      pluginsMutationSeqRef.current += 1;
      pendingPluginsReloadRef.current = false;
      const merged = [
        ...installedPluginsRef.current.filter((p) => p.id !== installed.id),
        installed,
      ];
      setInstalledPlugins(merged);
      onInstalledPluginIdsChangeRef.current?.(
        merged.map((p) => p.id),
        true,
        merged,
      );
      await loadPlugins(false);
      onExtensionsUpdated?.();
      onSkillsChanged?.();
      report(true, `已安装插件「${installed.name}」`);
    } catch (err) {
      report(false, formatUserFacingError(err, '安装插件失败'));
    } finally {
      pluginMutationInFlightRef.current = Math.max(
        0,
        pluginMutationInFlightRef.current - 1,
      );
      setPluginBusyId(null);
      if (
        !succeeded &&
        (pendingPluginsReloadRef.current || !installedStatusReadyRef.current)
      ) {
        pendingPluginsReloadRef.current = false;
        void loadPlugins(false);
      }
    }
  }

  async function handleImportLocalPlugin() {
    if (pluginBusyId) return;
    setPluginBusyId('__pick_local__');
    let mutated = false;
    let reloaded = false;
    try {
      const picked = await cliExtensions.pickLocalPlugin();
      if (!picked) return;
      mutated = true;
      pluginMutationInFlightRef.current += 1;
      pluginsMutationSeqRef.current += 1;
      const installed = await cliExtensions.installPlugin({
        source: 'local',
        packageSelectionId: picked.packageSelectionId,
      });
      pluginsMutationSeqRef.current += 1;
      pendingPluginsReloadRef.current = false;
      const merged = [
        ...installedPluginsRef.current.filter((p) => p.id !== installed.id),
        installed,
      ];
      setInstalledPlugins(merged);
      onInstalledPluginIdsChangeRef.current?.(
        merged.map((p) => p.id),
        true,
        merged,
      );
      await loadPlugins(false);
      reloaded = true;
      onExtensionsUpdated?.();
      onSkillsChanged?.();
      if (mode !== 'discover') {
        setPluginSubTab('installed');
      }
      report(true, `已导入并安装本地插件「${installed.name}」`);
    } catch (err) {
      report(false, formatUserFacingError(err, '导入本地插件失败'));
    } finally {
      if (mutated) {
        pluginMutationInFlightRef.current = Math.max(
          0,
          pluginMutationInFlightRef.current - 1,
        );
      }
      setPluginBusyId(null);
      if (
        mutated &&
        !reloaded &&
        (pendingPluginsReloadRef.current || !installedStatusReadyRef.current)
      ) {
        pendingPluginsReloadRef.current = false;
        void loadPlugins(false);
      }
    }
  }

  async function handleTogglePlugin(
    plugin: CliInstalledPlugin,
    enabled: boolean,
  ) {
    if (pluginBusyId) return;
    setPluginBusyId(plugin.id);
    pluginMutationInFlightRef.current += 1;
    pluginsMutationSeqRef.current += 1;
    try {
      const updated = await cliExtensions.setPluginEnabled(plugin.id, enabled);
      pluginsMutationSeqRef.current += 1;
      setInstalledPlugins((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      onExtensionsUpdated?.();
      onSkillsChanged?.();
      report(
        true,
        enabled
          ? `已启用插件「${updated.name}」`
          : `已停用插件「${updated.name}」`,
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '切换插件状态失败'));
    } finally {
      pluginMutationInFlightRef.current = Math.max(
        0,
        pluginMutationInFlightRef.current - 1,
      );
      setPluginBusyId(null);
      if (pendingPluginsReloadRef.current) {
        pendingPluginsReloadRef.current = false;
        void loadPlugins(false);
      }
    }
  }

  async function handleUninstallPlugin(plugin: CliInstalledPlugin) {
    if (pluginBusyId) return;
    setPluginBusyId(plugin.id);
    pluginMutationInFlightRef.current += 1;
    pluginsMutationSeqRef.current += 1;
    let reloaded = false;
    try {
      await cliExtensions.uninstallPlugin(plugin.id);
      pluginsMutationSeqRef.current += 1;
      setConfirmUninstallId(null);
      pendingPluginsReloadRef.current = false;
      const remaining = installedPluginsRef.current.filter(
        (item) => item.id !== plugin.id,
      );
      setInstalledPlugins(remaining);
      onInstalledPluginIdsChangeRef.current?.(
        remaining.map((p) => p.id),
        true,
        remaining,
      );
      await loadPlugins(false);
      reloaded = true;
      onExtensionsUpdated?.();
      onSkillsChanged?.();
      report(true, `已卸载插件「${plugin.name}」`);
    } catch (err) {
      report(false, formatUserFacingError(err, '卸载插件失败'));
    } finally {
      pluginMutationInFlightRef.current = Math.max(
        0,
        pluginMutationInFlightRef.current - 1,
      );
      setPluginBusyId(null);
      if (
        !reloaded &&
        (pendingPluginsReloadRef.current || !installedStatusReadyRef.current)
      ) {
        pendingPluginsReloadRef.current = false;
        void loadPlugins(false);
      }
    }
  }

  // --- Skills & SkillHub handlers ---
  async function handleToggleSkill(skill: CliSkill, enabled: boolean) {
    if (!skill.editable || skillBusyId) return;
    setSkillBusyId(skill.id);
    skillsMutationSeqRef.current += 1;
    try {
      const updated = await cliExtensions.setSkillEnabled(skill.id, enabled);
      skillsMutationSeqRef.current += 1;
      setSkills((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      onSkillsChanged?.();
      report(
        true,
        enabled
          ? `已启用技能「${updated.name}」`
          : `已停用技能「${updated.name}」`,
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '切换技能状态失败'));
    } finally {
      setSkillBusyId(null);
    }
  }

  async function handlePreviewCatalogSkill(catalogId: string) {
    if (skillInstalling) return;
    setSkillInstalling(true);
    setSkillPreview(null);
    try {
      const preview = await cliExtensions.previewSkill({ catalogId });
      setSkillPreview(preview);
    } catch (err) {
      report(false, formatUserFacingError(err, '获取技能预览失败'));
    } finally {
      setSkillInstalling(false);
    }
  }

  async function handlePreviewRemoteUrl() {
    if (skillInstalling) return;
    const trimmed = remoteSkillUrl.trim();
    if (!isValidHttpsSkillUrl(trimmed)) {
      report(false, '请填写有效的 https:// 远端技能链接（不支持本机文件路径）');
      return;
    }
    setSkillInstalling(true);
    setSkillPreview(null);
    try {
      const preview = await cliExtensions.previewSkill({ url: trimmed });
      setSkillPreview(preview);
    } catch (err) {
      report(false, formatUserFacingError(err, '预览远端技能失败'));
    } finally {
      setSkillInstalling(false);
    }
  }

  async function handleConfirmInstallSkill() {
    if (!skillPreview || skillInstalling) return;
    setSkillInstalling(true);
    skillsMutationSeqRef.current += 1;
    try {
      const installed = await cliExtensions.installSkill(
        skillPreview.previewId,
      );
      skillsMutationSeqRef.current += 1;
      setSkillPreview(null);
      setRemoteSkillUrl('');
      await loadSkills();
      onSkillsChanged?.();
      report(true, `已安装技能「${installed.name}」，可直接在输入栏用 / 调用`);
    } catch (err) {
      setSkillPreview(null);
      report(false, formatUserFacingError(err, '安装技能失败，请重新预览确认'));
    } finally {
      setSkillInstalling(false);
    }
  }

  return (
    <div className="account-center">
      {mode === 'all' && <div className="tb-section-label">扩展中心</div>}
      {mode === 'apps' && (
        <div className="account-actions">
          <div
            className="tb-seg"
            role="tablist"
            aria-label="小程序与插件分类"
            data-testid="extensions-apps-tabs"
          >
            <Button
              variant="ghost"
              size="sm"
              role="tab"
              className="tb-seg-btn"
              aria-selected={tab === 'plugins' && pluginSubTab === 'installed'}
              data-testid="extensions-tab-installed"
              onClick={() => {
                setTab('plugins');
                setPluginSubTab('installed');
              }}
            >
              {tab === 'plugins' && pluginSubTab === 'installed' && (
                <MotionSwitchPill layoutId={`${extTabsPillId}-pill`} />
              )}
              <span className="motion-switch-label">
                已安装（{installedPlugins.length}）
              </span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              role="tab"
              className="tb-seg-btn"
              aria-selected={tab === 'plugins' && pluginSubTab !== 'installed'}
              data-testid="extensions-tab-discover"
              onClick={() => {
                setTab('plugins');
                if (pluginSubTab === 'installed') {
                  setPluginSubTab('marketplace');
                }
              }}
            >
              {tab === 'plugins' && pluginSubTab !== 'installed' && (
                <MotionSwitchPill layoutId={`${extTabsPillId}-pill`} />
              )}
              <span className="motion-switch-label">发现</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              role="tab"
              className="tb-seg-btn"
              aria-selected={tab === 'mcp'}
              data-testid="extensions-tab-mcp"
              onClick={() => setTab('mcp')}
            >
              {tab === 'mcp' && (
                <MotionSwitchPill layoutId={`${extTabsPillId}-pill`} />
              )}
              <span className="motion-switch-label">
                {COPY_GLOSSARY.externalToolsTabLabel}
              </span>
            </Button>
          </div>
        </div>
      )}
      {mode !== 'installed' &&
        mode !== 'discover' &&
        mode !== 'apps' &&
        mode !== 'skills' && (
          <div className="account-actions">
            <div className="tb-seg" role="tablist" aria-label="扩展分类">
              <Button
                variant="ghost"
                size="sm"
                role="tab"
                className="tb-seg-btn"
                aria-selected={tab === 'mcp'}
                onClick={() => setTab('mcp')}
              >
                {tab === 'mcp' && (
                  <MotionSwitchPill layoutId={`${extTabsPillId}-pill`} />
                )}
                <span className="motion-switch-label">
                  {COPY_GLOSSARY.externalToolsTabLabel}
                </span>
              </Button>
              {mode === 'all' && (
                <Button
                  variant="ghost"
                  size="sm"
                  role="tab"
                  className="tb-seg-btn"
                  aria-selected={tab === 'plugins'}
                  onClick={() => setTab('plugins')}
                >
                  {tab === 'plugins' && (
                    <MotionSwitchPill layoutId={`${extTabsPillId}-pill`} />
                  )}
                  <span className="motion-switch-label">插件与小程序</span>
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                role="tab"
                className="tb-seg-btn"
                aria-selected={tab === 'skills'}
                onClick={() => setTab('skills')}
              >
                {tab === 'skills' && (
                  <MotionSwitchPill layoutId={`${extTabsPillId}-pill`} />
                )}
                <span className="motion-switch-label">技能与技能库</span>
              </Button>
            </div>
          </div>
        )}

      {offlineRuntime && !banner && (
        <div
          className="account-banner"
          role="status"
          data-tone="info"
          data-testid="extensions-offline-hint"
        >
          <span>{COPY_GLOSSARY.offlineRuntimeCalmHint}</span>
        </div>
      )}

      {banner && (
        <div
          className="account-banner"
          role="status"
          data-tone={banner.ok ? 'ok' : 'error'}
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

      {/* ---------------- TAB 1: EXTERNAL TOOLS (MCP) ---------------- */}
      {tab === 'mcp' && (
        <>
          <div className="tb-card">
            <div className="account-card-head">
              <strong>
                <Wrench className="size-3.5" aria-hidden="true" /> 外部工具服务
              </strong>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                disabled={mcpLoading}
                onClick={() => void loadMcp()}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>{mcpLoading ? '刷新中…' : '刷新'}</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={Boolean(mcpBusyId)}
                onClick={() => void handleCreateMcp()}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>新增工具</span>
              </Button>
            </div>
            <p className="account-hint">
              {COPY_GLOSSARY.externalToolsHelperText}
            </p>

            {mcpServers.length === 0 ? (
              <p className="account-hint text-faint">
                尚未接入任何外部工具服务。
              </p>
            ) : (
              <div className="provider-list">
                {mcpServers.map((server) => {
                  const anyMcpBusy = Boolean(mcpBusyId);
                  const probe = probeById[server.id];
                  const attempt = authAttemptById[server.id];
                  const effectiveAuth =
                    server.auth === 'authorizing' &&
                    attempt?.state === 'authorizing'
                      ? attempt.state
                      : server.auth;
                  return (
                    <div key={server.id} className="provider-item">
                      <div className="provider-item-head">
                        <strong className="truncate text-sm text-foreground">
                          {server.name}
                        </strong>
                        <Badge variant="secondary">
                          {MCP_ORIGIN_LABELS[server.origin]}
                        </Badge>
                        <span className="ml-auto text-xs text-faint">
                          {MCP_TRANSPORT_LABELS[server.transport]}
                        </span>
                      </div>
                      <div className="account-row">
                        <span className="text-xs text-muted-foreground">
                          授权状态：{MCP_AUTH_LABELS[effectiveAuth]}
                        </span>
                        <label className="account-check ml-auto">
                          <input
                            type="checkbox"
                            checked={server.enabled}
                            disabled={!server.editable || anyMcpBusy}
                            onChange={(e) =>
                              void handleToggleMcp(server, e.target.checked)
                            }
                          />
                          <span>{server.enabled ? '已启用' : '已停用'}</span>
                        </label>
                      </div>

                      {probe && (
                        <div
                          className="account-banner"
                          data-tone={
                            probe.state === 'connected' ? 'ok' : 'error'
                          }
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
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={anyMcpBusy}
                          onClick={() => void handleProbeMcp(server)}
                        >
                          <Plug className="size-3.5" aria-hidden="true" />
                          <span>检查连接</span>
                        </Button>

                        {effectiveAuth !== 'not-required' &&
                          effectiveAuth !== 'unavailable' &&
                          (effectiveAuth === 'authorizing' &&
                          attempt?.attemptId ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={anyMcpBusy}
                              onClick={() => void handleCancelMcpAuth(server)}
                            >
                              取消授权
                            </Button>
                          ) : effectiveAuth === 'connected' ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={anyMcpBusy}
                              onClick={() => void handleClearMcpAuth(server)}
                            >
                              清除授权
                            </Button>
                          ) : (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={anyMcpBusy}
                              onClick={() => void handleStartMcpAuth(server)}
                            >
                              <KeyRound
                                className="size-3.5"
                                aria-hidden="true"
                              />
                              <span>前往授权</span>
                            </Button>
                          ))}

                        {server.editable && (
                          <>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={Boolean(mcpBusyId)}
                              onClick={() => void handleEditMcp(server)}
                            >
                              <Pencil className="size-3.5" aria-hidden="true" />
                              <span>编辑</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              disabled={Boolean(mcpBusyId)}
                              onClick={() => setConfirmDeleteMcpId(server.id)}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                              <span>删除</span>
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {activeConversationId && (
            <div className="tb-card">
              <div className="account-card-head">
                <strong>当前对话外部工具范围</strong>
                <span className="ml-auto text-xs text-faint">
                  {sessionOverride.kind === 'inherit'
                    ? '跟随默认'
                    : `仅用所选（${sessionOverride.serverIds.length}）`}
                </span>
              </div>
              <div className="account-actions">
                <fieldset className="tb-seg" aria-label="对话外部工具范围">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="tb-seg-btn"
                    aria-pressed={sessionDraftMode === 'inherit'}
                    disabled={sessionSaving}
                    onClick={() => selectSessionDraftMode('inherit')}
                  >
                    {sessionDraftMode === 'inherit' && (
                      <MotionSwitchPill layoutId={`${mcpScopePillId}-pill`} />
                    )}
                    <span className="motion-switch-label">跟随默认</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="tb-seg-btn"
                    aria-pressed={sessionDraftMode === 'replace'}
                    disabled={sessionSaving}
                    onClick={() => selectSessionDraftMode('replace')}
                  >
                    {sessionDraftMode === 'replace' && (
                      <MotionSwitchPill layoutId={`${mcpScopePillId}-pill`} />
                    )}
                    <span className="motion-switch-label">仅用所选</span>
                  </Button>
                </fieldset>
                <Button
                  variant="secondary"
                  size="sm"
                  className="ml-auto"
                  disabled={sessionSaving || !sessionDraftReady}
                  title={
                    sessionDraftLoadFailed
                      ? '当前对话工具范围读取失败，请点击右上角刷新重试'
                      : !sessionDraftReady
                        ? '正在读取当前对话工具范围…'
                        : undefined
                  }
                  onClick={() => void handleSaveSessionMcp()}
                >
                  {sessionSaving
                    ? '保存中…'
                    : sessionDraftLoadFailed
                      ? '读取失败'
                      : !sessionDraftReady
                        ? '读取中…'
                        : '保存范围'}
                </Button>
              </div>
              {sessionDraftMode === 'replace' &&
                (mcpServers.length === 0 ? (
                  <p className="account-hint">暂无可选的外部工具服务。</p>
                ) : (
                  <div className="sandbox-folder-checks">
                    {mcpServers.map((server) => (
                      <label
                        key={`sess-mcp-${server.id}`}
                        className="account-check"
                      >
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
                ))}
            </div>
          )}
        </>
      )}

      {/* ---------------- TAB 2: PLUGINS & MINIAPPS ---------------- */}
      {tab === 'plugins' && (
        <div className="tb-card">
          <div className="account-card-head">
            <strong>
              <Blocks className="size-3.5" aria-hidden="true" />{' '}
              {mode === 'discover' ||
              (mode === 'apps' && pluginSubTab !== 'installed')
                ? '插件市场与本地导入'
                : '已安装的小程序与插件'}
            </strong>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              disabled={
                pluginsLoading || discoveryLoading || Boolean(pluginBusyId)
              }
              onClick={() =>
                void loadPlugins(true, {
                  includeMarketplace:
                    mode !== 'installed' && pluginSubTab === 'marketplace',
                  includeLocal:
                    mode !== 'installed' && pluginSubTab === 'local',
                })
              }
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>
                {pluginsLoading || discoveryLoading ? '刷新中…' : '刷新'}
              </span>
            </Button>
            {mode !== 'installed' &&
              !(mode === 'apps' && pluginSubTab === 'installed') && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={Boolean(pluginBusyId)}
                  onClick={() => void handleImportLocalPlugin()}
                >
                  <FolderInput className="size-3.5" aria-hidden="true" />
                  <span>导入本地插件</span>
                </Button>
              )}
          </div>

          {mode !== 'installed' &&
            !(mode === 'apps' && pluginSubTab === 'installed') && (
              <div className="account-actions">
                <fieldset className="tb-seg" aria-label="插件分类">
                  {mode === 'all' && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="tb-seg-btn"
                      aria-pressed={pluginSubTab === 'installed'}
                      onClick={() => setPluginSubTab('installed')}
                    >
                      {pluginSubTab === 'installed' && (
                        <MotionSwitchPill
                          layoutId={`${pluginSubTabPillId}-pill`}
                        />
                      )}
                      <span className="motion-switch-label">
                        已安装（{installedPlugins.length}）
                      </span>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="tb-seg-btn"
                    aria-pressed={pluginSubTab === 'marketplace'}
                    onClick={() => setPluginSubTab('marketplace')}
                  >
                    {pluginSubTab === 'marketplace' && (
                      <MotionSwitchPill
                        layoutId={`${pluginSubTabPillId}-pill`}
                      />
                    )}
                    <span className="motion-switch-label">
                      插件市场
                      {marketplaceLoaded
                        ? `（${marketplacePlugins.length}）`
                        : ''}
                    </span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="tb-seg-btn"
                    aria-pressed={pluginSubTab === 'local'}
                    onClick={() => setPluginSubTab('local')}
                  >
                    {pluginSubTab === 'local' && (
                      <MotionSwitchPill
                        layoutId={`${pluginSubTabPillId}-pill`}
                      />
                    )}
                    <span className="motion-switch-label">
                      本地发现
                      {localPluginsLoaded ? `（${localPlugins.length}）` : ''}
                    </span>
                  </Button>
                </fieldset>
              </div>
            )}

          {(mode === 'installed' ||
            ((mode === 'all' || mode === 'apps') &&
              pluginSubTab === 'installed')) &&
            (installedPlugins.length === 0 ? (
              <div className="space-y-2">
                <p className="account-hint">
                  尚未安装任何小程序或插件。可切换到「发现」安装官方市场或本地目录插件。
                </p>
                {mode === 'apps' ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setPluginSubTab('marketplace')}
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                    <span>去发现与安装</span>
                  </Button>
                ) : (
                  onOpenPluginDiscover && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={onOpenPluginDiscover}
                    >
                      <Download className="size-3.5" aria-hidden="true" />
                      <span>去安装插件或小程序</span>
                    </Button>
                  )
                )}
              </div>
            ) : (
              <div className="provider-list">
                {[...installedPlugins]
                  .sort((a, b) => Number(b.hasMiniApp) - Number(a.hasMiniApp))
                  .map((plugin) => {
                    const anyPluginBusy = Boolean(pluginBusyId);
                    const enabled = plugin.state === 'enabled';
                    return (
                      <div
                        key={`${plugin.source}:${plugin.id}`}
                        className="provider-item"
                      >
                        <div className="provider-item-head">
                          <strong className="truncate text-sm text-foreground">
                            {plugin.name}
                          </strong>
                          {plugin.version && (
                            <span className="text-xs text-faint">
                              v{plugin.version}
                            </span>
                          )}
                          {plugin.hasMiniApp && (
                            <Badge variant="secondary">小程序</Badge>
                          )}
                          <Badge variant="outline">
                            {plugin.source === 'marketplace' ? '市场' : '本地'}
                          </Badge>
                        </div>
                        {plugin.description && (
                          <span className="text-xs text-muted-foreground">
                            {plugin.description}
                          </span>
                        )}
                        <div className="account-actions">
                          {plugin.hasMiniApp && enabled && onOpenMiniApp && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={anyPluginBusy}
                              onClick={() => onOpenMiniApp(plugin.id)}
                            >
                              打开小程序
                            </Button>
                          )}
                          <label className="account-check">
                            <input
                              type="checkbox"
                              checked={enabled}
                              disabled={anyPluginBusy}
                              onChange={(e) =>
                                void handleTogglePlugin(
                                  plugin,
                                  e.target.checked,
                                )
                              }
                            />
                            <span>
                              {plugin.state === 'enabled'
                                ? '已启用'
                                : plugin.state === 'disabled'
                                  ? '已停用'
                                  : '需留意'}
                            </span>
                          </label>
                          <div className="account-actions ml-auto">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                              disabled={anyPluginBusy}
                              onClick={() => setConfirmUninstallId(plugin.id)}
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                              <span>卸载</span>
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                {onOpenPluginDiscover && (
                  <div className="account-actions">
                    <Button
                      variant="link"
                      size="sm"
                      onClick={onOpenPluginDiscover}
                    >
                      在高级区浏览插件市场或导入本地插件…
                    </Button>
                  </div>
                )}
              </div>
            ))}

          {mode !== 'installed' &&
            pluginSubTab === 'marketplace' &&
            (marketplacePlugins.length === 0 ? (
              <p className="account-hint">
                插件市场暂无可用条目，可点击右上角刷新重试。
              </p>
            ) : (
              <div className="provider-list">
                {marketplacePlugins.map((item) => {
                  const sameSourceInstalled = installedPluginKeySet.has(
                    `${item.source}:${item.id}`,
                  );
                  const conflictSource = !sameSourceInstalled
                    ? installedPluginSourceById.get(item.id)
                    : undefined;
                  return (
                    <div
                      key={`${item.source}:${item.id}`}
                      className="provider-item"
                    >
                      <div className="provider-item-head">
                        <strong className="truncate text-sm text-foreground">
                          {item.name}
                        </strong>
                        {item.version && (
                          <span className="text-xs text-faint">
                            v{item.version}
                          </span>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          className="ml-auto"
                          disabled={
                            !effectiveInstalledReady ||
                            sameSourceInstalled ||
                            Boolean(conflictSource) ||
                            Boolean(pluginBusyId)
                          }
                          title={
                            !effectiveInstalledReady
                              ? '正在确认已安装插件状态，请稍候'
                              : conflictSource
                                ? '已安装同名的本地插件，请先卸载后再安装市场版本'
                                : undefined
                          }
                          onClick={() => void handleInstallListing(item)}
                        >
                          {!effectiveInstalledReady ? (
                            '确认状态中…'
                          ) : sameSourceInstalled ? (
                            <>
                              <CheckCircle2
                                className="size-3.5"
                                aria-hidden="true"
                              />
                              <span>已安装</span>
                            </>
                          ) : conflictSource ? (
                            '同名冲突（已装本地版）'
                          ) : (
                            <>
                              <Download
                                className="size-3.5"
                                aria-hidden="true"
                              />
                              <span>安装</span>
                            </>
                          )}
                        </Button>
                      </div>
                      {item.description && (
                        <span className="text-xs text-muted-foreground">
                          {item.description}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}

          {mode !== 'installed' &&
            pluginSubTab === 'local' &&
            (localPlugins.length === 0 ? (
              <p className="account-hint">
                暂未发现可安装的本地插件包，可点击「导入本地插件」手动选择目录。
              </p>
            ) : (
              <div className="provider-list">
                {localPlugins.map((item) => {
                  const sameSourceInstalled = installedPluginKeySet.has(
                    `${item.source}:${item.id}`,
                  );
                  const conflictSource = !sameSourceInstalled
                    ? installedPluginSourceById.get(item.id)
                    : undefined;
                  return (
                    <div
                      key={`${item.source}:${item.id}`}
                      className="provider-item"
                    >
                      <div className="provider-item-head">
                        <strong className="truncate text-sm text-foreground">
                          {item.name}
                        </strong>
                        {item.version && (
                          <span className="text-xs text-faint">
                            v{item.version}
                          </span>
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          className="ml-auto"
                          disabled={
                            !effectiveInstalledReady ||
                            sameSourceInstalled ||
                            Boolean(conflictSource) ||
                            Boolean(pluginBusyId)
                          }
                          title={
                            !effectiveInstalledReady
                              ? '正在确认已安装插件状态，请稍候'
                              : conflictSource
                                ? '已安装同名的市场插件，请先卸载后再安装本地版本'
                                : undefined
                          }
                          onClick={() => void handleInstallListing(item)}
                        >
                          {!effectiveInstalledReady
                            ? '确认状态中…'
                            : sameSourceInstalled
                              ? '已安装'
                              : conflictSource
                                ? '同名冲突（已装市场版）'
                                : '安装'}
                        </Button>
                      </div>
                      {item.description && (
                        <span className="text-xs text-muted-foreground">
                          {item.description}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
        </div>
      )}

      {/* ---------------- TAB 3: SKILLS & SKILLHUB ---------------- */}
      {tab === 'skills' && (
        <>
          <div className="tb-card">
            <div className="account-card-head">
              <strong>
                <Sparkles className="size-3.5" aria-hidden="true" /> 已加载技能
              </strong>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                disabled={skillsLoading}
                onClick={() => void loadSkills()}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>{skillsLoading ? '刷新中…' : '刷新'}</span>
              </Button>
            </div>
            <p className="account-hint">
              启用的技能会自动加入输入框的 /
              快捷命令；系统内置与插件技能为只读。
            </p>
            {skills.length === 0 ? (
              <p className="account-hint text-faint">当前没有已加载的技能。</p>
            ) : (
              <div className="provider-list">
                {skills.map((skill) => (
                  <div key={skill.id} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate text-sm text-foreground">
                        {skill.name}
                      </strong>
                      <Badge variant="secondary">
                        {SKILL_ORIGIN_LABELS[skill.origin]}
                      </Badge>
                      <label className="account-check ml-auto">
                        <input
                          type="checkbox"
                          checked={skill.enabled}
                          disabled={!skill.editable || Boolean(skillBusyId)}
                          onChange={(e) =>
                            void handleToggleSkill(skill, e.target.checked)
                          }
                        />
                        <span>
                          {!skill.editable
                            ? '只读'
                            : skill.enabled
                              ? '已启用'
                              : '已停用'}
                        </span>
                      </label>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {skill.description}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="tb-card">
            <div className="account-card-head">
              <strong>技能库</strong>
              <Button
                variant="ghost"
                size="sm"
                className="ml-auto"
                disabled={hubLoading}
                onClick={() => void loadSkillHub()}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>
                  {hubLoading ? '读取中…' : hubCatalog ? '刷新' : '浏览技能库'}
                </span>
              </Button>
            </div>

            <div className="inline-panel-row">
              <Search
                className="size-4 shrink-0 text-faint"
                aria-hidden="true"
              />
              <input
                type="search"
                className="tb-input h-8 text-xs"
                placeholder="搜索技能库名称或用途…"
                value={hubQuery}
                onChange={(e) => setHubQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void loadSkillHub(hubQuery);
                }}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={hubLoading}
                onClick={() => void loadSkillHub(hubQuery)}
              >
                搜索
              </Button>
            </div>

            {!hubCatalog && !hubLoading ? (
              <p className="account-hint">
                按需加载：点击「浏览技能库」或输入关键词搜索远端技能。
              </p>
            ) : hubCatalog && hubCatalog.state !== 'available' ? (
              <div className="account-banner" data-tone="error">
                <span>
                  {hubCatalog.state === 'disabled'
                    ? '技能库未开启：'
                    : '技能库暂不可用：'}
                  {hubCatalog.reason}
                </span>
              </div>
            ) : hubCatalog && hubCatalog.items.length === 0 ? (
              <p className="account-hint">没有找到匹配的技能库条目。</p>
            ) : hubCatalog ? (
              <div className="provider-list">
                {hubCatalog.items.map((item) => (
                  <div key={item.id} className="provider-item">
                    <div className="provider-item-head">
                      <strong className="truncate text-sm text-foreground">
                        {item.name}
                      </strong>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="ml-auto"
                        disabled={skillInstalling}
                        onClick={() => void handlePreviewCatalogSkill(item.id)}
                      >
                        预览安装
                      </Button>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {item.description}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="account-divider" />

            <p className="account-hint">
              也可通过远端安全链接预览并安装技能（仅支持 https:// 链接）：
            </p>
            <div className="inline-panel-row">
              <Link2
                className="size-4 shrink-0 text-faint"
                aria-hidden="true"
              />
              <input
                type="text"
                className="tb-input h-8 text-xs"
                aria-label="远端技能链接"
                placeholder="https://example.com/skills/demo"
                value={remoteSkillUrl}
                disabled={skillInstalling}
                onChange={(e) => setRemoteSkillUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handlePreviewRemoteUrl();
                }}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={skillInstalling || !remoteSkillUrl.trim()}
                onClick={() => void handlePreviewRemoteUrl()}
              >
                预览
              </Button>
            </div>

            {skillPreview && (
              <div className="provider-editor">
                <div className="account-card-head">
                  <strong>安装前预览确认</strong>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="ml-auto"
                    aria-label="取消安装预览"
                    onClick={() => setSkillPreview(null)}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
                <strong className="text-sm text-foreground">
                  {skillPreview.name}
                </strong>
                <span className="text-xs text-muted-foreground">
                  {skillPreview.description}
                </span>
                <span className="text-xs text-faint">
                  来源：{skillPreview.sourceLabel}
                </span>
                <div className="account-actions justify-end">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={skillInstalling}
                    onClick={() => setSkillPreview(null)}
                  >
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={skillInstalling}
                    onClick={() => void handleConfirmInstallSkill()}
                  >
                    {skillInstalling ? '安装中…' : '确认安装'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {(() => {
        const mcpTarget = confirmDeleteMcpId
          ? mcpServers.find((s) => s.id === confirmDeleteMcpId)
          : undefined;
        const pluginTarget = confirmUninstallId
          ? installedPlugins.find((p) => p.id === confirmUninstallId)
          : undefined;
        return (
          <>
            <ConfirmAlertDialog
              open={Boolean(mcpTarget)}
              onOpenChange={(open) => {
                if (!open) setConfirmDeleteMcpId(null);
              }}
              title="确认删除外部工具？"
              description={
                mcpTarget
                  ? `将移除外部工具「${mcpTarget.name}」的配置与授权状态。`
                  : ''
              }
              confirmLabel="确认删除"
              destructive
              busy={Boolean(mcpBusyId)}
              onConfirm={() => {
                if (mcpTarget) return handleDeleteMcp(mcpTarget);
                return undefined;
              }}
            />
            <ConfirmAlertDialog
              open={Boolean(pluginTarget)}
              onOpenChange={(open) => {
                if (!open) setConfirmUninstallId(null);
              }}
              title="确认卸载插件？"
              description={
                pluginTarget
                  ? `将卸载「${pluginTarget.name}」${pluginTarget.hasMiniApp ? '及其附带的小程序' : ''}，不会删除已归档的成果文件。`
                  : ''
              }
              confirmLabel="确认卸载"
              destructive
              busy={Boolean(pluginBusyId)}
              onConfirm={() => {
                if (pluginTarget) return handleUninstallPlugin(pluginTarget);
                return undefined;
              }}
            />
          </>
        );
      })()}
    </div>
  );
}
