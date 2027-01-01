import type {
  AuthMode,
  BunnyBridge,
  ExternalBackendId,
  ExternalWorkerProbePublic,
  Settings,
  WorkerAccessMode,
  WorkerApprovalPolicy,
  WorkerBucketOccupancy,
  WorkerBuiltinProfileOverride,
  WorkerConcurrencyConfig,
  WorkerConcurrencyDimension,
  WorkerConcurrencyUpdateInput,
  WorkerCostTier,
  WorkerOccupancySnapshot,
  WorkerProfile,
  WorkerProfilesResponse,
  WorkerRoleHint,
  WorkerRoutingMode,
  WorkerSandboxMode,
} from '@tiny-bunny/shared-contract';
import {
  Activity,
  ChevronRight,
  Cpu,
  Plus,
  RefreshCw,
  Save,
  Server,
  Trash2,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatedNumber } from '@/components/AnimatedNumber';
import {
  type TechnicalDetailItem,
  TechnicalDetails,
} from '@/components/blocks';
import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useWorkersBridge } from '@/context/BridgeContext';
import { RetainedWorktreesSection } from '@/features/settings/RetainedWorktreesSection';
import {
  CONCURRENCY_DIMENSION_LABELS,
  COPY_GLOSSARY,
  formatBuiltinProfileLabel,
  formatExternalBackendLabel,
  formatUserFacingError,
  SERVICE_NAME,
  WORKER_ROLE_HINT_LABELS,
} from '@/lib/copy';
import { cn } from '@/lib/utils';

export type WorkersBridgeSlice = Pick<
  BunnyBridge,
  | 'listWorkerProfiles'
  | 'updateWorkerProfiles'
  | 'getWorkerOccupancy'
  | 'getWorkerConcurrency'
  | 'updateWorkerConcurrency'
  | 'listWorkerAdapters'
  | 'listRetainedWorktrees'
  | 'cleanupRetainedWorktree'
>;

export type WorkerProviderOption = Settings['models']['providers'][number];

export interface WorkersConfigPanelProps {
  readonly bridge?: WorkersBridgeSlice;
  readonly providers?: readonly WorkerProviderOption[];
  readonly visible?: boolean;
  readonly liveOccupancy?: WorkerOccupancySnapshot | null;
  readonly onNotify?: (message: string) => void;
  readonly onProfilesChanged?: () => void;
}

const DIMENSION_ORDER: readonly WorkerConcurrencyDimension[] = [
  'global',
  'backend',
  'adapter',
  'provider',
  'model',
  'profile',
  'external-pool',
  'workspace',
];

const DIMENSION_LABELS: Record<WorkerConcurrencyDimension, string> =
  CONCURRENCY_DIMENSION_LABELS;

const ROUTING_MODE_LABELS: Record<WorkerRoutingMode, string> = {
  'profiles-only': '仅配置档（推荐）',
  'static-roles': '仅默认角色',
  'profiles-and-allowlist': '配置档 + 模型白名单',
};

const ROLE_HINT_LABELS: Record<WorkerRoleHint, string> =
  WORKER_ROLE_HINT_LABELS;

const COST_TIER_LABELS: Record<WorkerCostTier, string> = {
  low: '低成本',
  medium: '均衡',
  high: '高性能',
};

const EXTERNAL_BACKENDS: readonly ExternalBackendId[] = [
  'acp:agy',
  'acp:gemini',
  'acp:opencode',
  'native:claude-sdk',
  'native:codex-app-server',
];

const VALID_BACKEND_LIMIT_KEYS: readonly string[] = [
  'builtin',
  'external-acp',
  'external-native',
];
const VALID_BACKEND_LIMIT_KEY_SET = new Set<string>(VALID_BACKEND_LIMIT_KEYS);
const VALID_ADAPTER_LIMIT_KEY_SET = new Set<string>(EXTERNAL_BACKENDS);

function filterAllowedLimitRecord(
  record: Readonly<Record<string, number>>,
  allowed: ReadonlySet<string>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(record)) {
    if (allowed.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

const AUTH_STATUS_META: Record<
  ExternalWorkerProbePublic['authStatus'],
  { readonly label: string; readonly variant: BadgeProps['variant'] }
> = {
  ready: { label: '已登录', variant: 'success' },
  unauthenticated: { label: '未登录', variant: 'warning' },
  unknown: { label: '待确认', variant: 'secondary' },
  unsupported: { label: '不支持', variant: 'secondary' },
};

type CapCategoryKey =
  | 'backendLimits'
  | 'adapterLimits'
  | 'providerAuthLimits'
  | 'modelLimits'
  | 'profileLimits';

const CAP_CATEGORY_LABELS: Record<CapCategoryKey, string> = {
  backendLimits: '按执行方式限制',
  adapterLimits: '按外部助手限制',
  providerAuthLimits: '按模型来源与认证限制',
  modelLimits: COPY_GLOSSARY.concurrencyPerModelLabel,
  profileLimits: '按助手配置限制',
};

const WORKER_PROFILE_ID_RE = /^[a-z0-9][a-z0-9:._-]{0,63}$/u;
const FORBIDDEN_PROFILE_IDS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);
const RESERVED_BUILTIN_PROFILE_IDS = new Set([
  'builtin:bunny',
  'builtin:planner',
  'builtin:worker',
  'builtin:detail',
]);
const MAX_PROFILE_NAME_LENGTH = 80;
const MAX_PROFILE_DESCRIPTION_LENGTH = 280;

interface ProfileDraft {
  readonly isEditing: boolean;
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly roleHint: WorkerRoleHint;
  readonly costTier: WorkerCostTier;
  readonly targetKind: 'builtin' | 'external';
  readonly providerId: string;
  readonly modelId: string;
  readonly backendId: ExternalBackendId;
  readonly authMode: AuthMode;
  readonly access: WorkerAccessMode;
  readonly sandboxMode: WorkerSandboxMode;
  readonly approvalPolicy: WorkerApprovalPolicy;
  readonly maxConcurrencyOverride: string;
}

function defaultAuthModeForTarget(
  targetKind: 'builtin' | 'external',
  backendId?: ExternalBackendId,
): AuthMode {
  if (targetKind === 'builtin') return 'api-key';
  if (backendId === 'native:claude-sdk') {
    return 'api-key';
  }
  return 'local-cli-session';
}

function createEmptyProfileDraft(
  providers?: readonly WorkerProviderOption[],
): ProfileDraft {
  const firstProvider = providers?.find(
    (p) => p.keyConfigured && p.models.length > 0,
  );
  return {
    isEditing: false,
    id: '',
    name: '',
    description: '',
    enabled: true,
    roleHint: 'worker',
    costTier: 'medium',
    targetKind: 'builtin',
    providerId: firstProvider?.id ?? '',
    modelId: firstProvider?.models[0] ?? '',
    backendId: 'acp:gemini',
    authMode: defaultAuthModeForTarget('builtin'),
    access: 'read-write',
    sandboxMode: 'workspace-write',
    approvalPolicy: 'host-interactive',
    maxConcurrencyOverride: '',
  };
}

function profileToDraft(profile: WorkerProfile): ProfileDraft {
  if (profile.target.kind === 'builtin') {
    return {
      isEditing: true,
      id: profile.id,
      name: profile.name,
      description: profile.description ?? '',
      enabled: profile.enabled,
      roleHint: profile.roleHint,
      costTier: profile.costTier,
      targetKind: 'builtin',
      providerId: profile.target.providerId,
      modelId: profile.target.modelId,
      backendId: 'acp:gemini',
      authMode: profile.target.authMode ?? 'api-key',
      access: profile.target.access ?? 'read-write',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'host-interactive',
      maxConcurrencyOverride:
        profile.maxConcurrencyOverride !== undefined
          ? String(profile.maxConcurrencyOverride)
          : '',
    };
  }
  return {
    isEditing: true,
    id: profile.id,
    name: profile.name,
    description: profile.description ?? '',
    enabled: profile.enabled,
    roleHint: profile.roleHint,
    costTier: profile.costTier,
    targetKind: 'external',
    providerId: profile.target.model?.providerId ?? '',
    modelId: profile.target.model?.modelId ?? '',
    backendId: profile.target.backendId,
    authMode: profile.target.authMode,
    access: profile.target.access,
    sandboxMode: profile.target.sandboxMode,
    approvalPolicy: profile.target.approvalPolicy,
    maxConcurrencyOverride:
      profile.maxConcurrencyOverride !== undefined
        ? String(profile.maxConcurrencyOverride)
        : '',
  };
}

function formatTargetBadge(profile: WorkerProfile): string {
  if (profile.target.kind === 'builtin') {
    return `内置 · ${profile.target.providerId}/${profile.target.modelId}`;
  }
  const modelPart = profile.target.model?.modelId
    ? `:${profile.target.model.modelId}`
    : '';
  return `${profile.target.backendId}${modelPart}`;
}

function getActiveCooldownLabel(iso: string | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const remainingSec = Math.ceil((ms - Date.now()) / 1000);
  if (remainingSec <= 0) return null;
  return `冷却 ${remainingSec}s`;
}

function clampConcurrencyValue(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(32, parsed));
}

function buildOccupancyBucketsWithFallback(
  occupancy: WorkerOccupancySnapshot | null,
): readonly WorkerBucketOccupancy[] {
  if (!occupancy) return [];
  const byDimOrder = (a: WorkerBucketOccupancy, b: WorkerBucketOccupancy) => {
    const ai = DIMENSION_ORDER.indexOf(a.dimension);
    const bi = DIMENSION_ORDER.indexOf(b.dimension);
    if (ai !== bi) return ai - bi;
    return a.bucketKey.localeCompare(b.bucketKey, 'en');
  };
  return [...occupancy.buckets].sort(byDimOrder);
}

/**
 * Unified Workers, External Adapters & 8-Dim Concurrency observability + configuration view.
 * Accessible from both Settings and SwarmPanel. Guards every async fetch with monotonic
 * `requestSeq` refs and dispatches strictly separated, writable-field-only update payloads.
 */
export const WorkersConfigPanel = memo(function WorkersConfigPanel({
  bridge: bridgeProp,
  providers,
  visible = true,
  liveOccupancy,
  onNotify,
  onProfilesChanged,
}: WorkersConfigPanelProps) {
  const bridge = useWorkersBridge(bridgeProp) ?? ({} as WorkersBridgeSlice);
  const mountedRef = useRef(true);
  const refreshAllSeqRef = useRef(0);
  const profilesReqSeqRef = useRef(0);
  const occupancyReqSeqRef = useRef(0);
  const concurrencyReqSeqRef = useRef(0);
  const adaptersReqSeqRef = useRef(0);
  const concurrencyDirtyRef = useRef(false);
  const routingDirtyRef = useRef(false);

  const [profilesData, setProfilesData] =
    useState<WorkerProfilesResponse | null>(null);
  const [occupancy, setOccupancy] = useState<WorkerOccupancySnapshot | null>(
    liveOccupancy ?? null,
  );
  const [concurrency, setConcurrency] =
    useState<WorkerConcurrencyConfig | null>(null);
  const [adapters, setAdapters] = useState<
    readonly ExternalWorkerProbePublic[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [probingAdapters, setProbingAdapters] = useState(false);
  const [savingConcurrency, setSavingConcurrency] = useState(false);
  const [savingProfiles, setSavingProfiles] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Editable concurrency draft
  const [globalMaxDraft, setGlobalMaxDraft] = useState('4');
  const [externalPoolMaxDraft, setExternalPoolMaxDraft] = useState('4');
  const [externalIdleSecDraft, setExternalIdleSecDraft] = useState('300');
  const [routingModeDraft, setRoutingModeDraft] =
    useState<WorkerRoutingMode>('profiles-only');
  const [autoFallbackDraft, setAutoFallbackDraft] = useState(false);
  const [capCategory, setCapCategory] =
    useState<CapCategoryKey>('backendLimits');
  const [capKeyInput, setCapKeyInput] = useState('');
  const [capLimitInput, setCapLimitInput] = useState('2');
  const [capsOpen, setCapsOpen] = useState(false);
  const [limitsDraft, setLimitsDraft] = useState<{
    backendLimits: Record<string, number>;
    adapterLimits: Record<string, number>;
    providerAuthLimits: Record<string, number>;
    modelLimits: Record<string, number>;
    profileLimits: Record<string, number>;
  }>({
    backendLimits: {},
    adapterLimits: {},
    providerAuthLimits: {},
    modelLimits: {},
    profileLimits: {},
  });

  // Custom profile editor & delete confirmation
  const [editorOpen, setEditorOpen] = useState(false);
  const [profileDraft, setProfileDraft] = useState<ProfileDraft>(() =>
    createEmptyProfileDraft(providers),
  );
  const [deleteTargetProfile, setDeleteTargetProfile] =
    useState<WorkerProfile | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (liveOccupancy) {
      setOccupancy(liveOccupancy);
    }
  }, [liveOccupancy]);

  const hydrateConcurrencyDraft = useCallback(
    (cfg: WorkerConcurrencyConfig) => {
      setGlobalMaxDraft(String(cfg.globalMaxConcurrent));
      setExternalPoolMaxDraft(String(cfg.externalPoolMaxProcesses));
      setExternalIdleSecDraft(
        String(Math.max(5, Math.round(cfg.externalPoolIdleTtlMs / 1000))),
      );
      setLimitsDraft({
        backendLimits: filterAllowedLimitRecord(
          cfg.backendLimits,
          VALID_BACKEND_LIMIT_KEY_SET,
        ),
        adapterLimits: filterAllowedLimitRecord(
          cfg.adapterLimits,
          VALID_ADAPTER_LIMIT_KEY_SET,
        ),
        providerAuthLimits: { ...cfg.providerAuthLimits },
        modelLimits: { ...cfg.modelLimits },
        profileLimits: { ...cfg.profileLimits },
      });
    },
    [],
  );

  const loadProfiles = useCallback(async () => {
    if (!bridge.listWorkerProfiles) return;
    const seq = ++profilesReqSeqRef.current;
    try {
      const resp = await bridge.listWorkerProfiles();
      if (!mountedRef.current || seq !== profilesReqSeqRef.current) return;
      setProfilesData(resp);
      if (!routingDirtyRef.current) {
        setRoutingModeDraft(resp.routingPolicy.mode);
        setAutoFallbackDraft(resp.routingPolicy.autoFallback);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== profilesReqSeqRef.current) return;
      setErrorMessage(formatUserFacingError(err, '加载助手配置失败'));
    }
  }, [bridge]);

  const loadOccupancy = useCallback(async () => {
    if (!bridge.getWorkerOccupancy) return;
    const seq = ++occupancyReqSeqRef.current;
    try {
      const snap = await bridge.getWorkerOccupancy();
      if (!mountedRef.current || seq !== occupancyReqSeqRef.current) return;
      setOccupancy(snap);
    } catch (err) {
      if (!mountedRef.current || seq !== occupancyReqSeqRef.current) return;
      setErrorMessage(formatUserFacingError(err, '加载运行占用失败'));
    }
  }, [bridge]);

  const loadConcurrency = useCallback(async () => {
    if (!bridge.getWorkerConcurrency) return;
    const seq = ++concurrencyReqSeqRef.current;
    try {
      const cfg = await bridge.getWorkerConcurrency();
      if (!mountedRef.current || seq !== concurrencyReqSeqRef.current) return;
      setConcurrency(cfg);
      if (!concurrencyDirtyRef.current) {
        hydrateConcurrencyDraft(cfg);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== concurrencyReqSeqRef.current) return;
      setErrorMessage(formatUserFacingError(err, '加载并发设置失败'));
    }
  }, [bridge, hydrateConcurrencyDraft]);

  const loadAdapters = useCallback(async () => {
    if (!bridge.listWorkerAdapters) return;
    const seq = ++adaptersReqSeqRef.current;
    setProbingAdapters(true);
    try {
      const list = await bridge.listWorkerAdapters();
      if (!mountedRef.current || seq !== adaptersReqSeqRef.current) return;
      setAdapters(list);
    } catch (err) {
      if (!mountedRef.current || seq !== adaptersReqSeqRef.current) return;
      setErrorMessage(formatUserFacingError(err, '检测外部助手失败'));
    } finally {
      if (mountedRef.current && seq === adaptersReqSeqRef.current) {
        setProbingAdapters(false);
      }
    }
  }, [bridge]);

  const refreshAll = useCallback(async () => {
    const seq = ++refreshAllSeqRef.current;
    setLoading(true);
    setErrorMessage(null);
    await Promise.all([
      loadProfiles(),
      loadOccupancy(),
      loadConcurrency(),
      loadAdapters(),
    ]);
    if (mountedRef.current && seq === refreshAllSeqRef.current) {
      setLoading(false);
    }
  }, [loadProfiles, loadOccupancy, loadConcurrency, loadAdapters]);

  useEffect(() => {
    if (!visible) return;
    void refreshAll();
  }, [visible, refreshAll]);

  const orderedBuckets = useMemo(
    () => buildOccupancyBucketsWithFallback(occupancy),
    [occupancy],
  );

  const presentDimensions = useMemo(() => {
    const set = new Set<WorkerConcurrencyDimension>();
    for (const b of orderedBuckets) set.add(b.dimension);
    return set;
  }, [orderedBuckets]);

  const handleSaveConcurrency = async () => {
    if (!bridge.updateWorkerConcurrency || savingConcurrency || !concurrency) {
      return;
    }
    setSavingConcurrency(true);
    setErrorMessage(null);
    try {
      const globalMaxConcurrent = clampConcurrencyValue(
        globalMaxDraft,
        concurrency.globalMaxConcurrent,
      );
      const externalPoolMaxProcesses = clampConcurrencyValue(
        externalPoolMaxDraft,
        concurrency.externalPoolMaxProcesses,
      );
      const rawIdleSec = Number.parseInt(externalIdleSecDraft.trim(), 10);
      const externalPoolIdleTtlMs = Number.isFinite(rawIdleSec)
        ? Math.max(5_000, Math.min(3_600_000, rawIdleSec * 1000))
        : concurrency.externalPoolIdleTtlMs;

      // Strictly send ONLY writable WorkerConcurrencyConfig fields.
      const payload: WorkerConcurrencyUpdateInput = {
        globalMaxConcurrent,
        backendLimits: { ...limitsDraft.backendLimits },
        adapterLimits: { ...limitsDraft.adapterLimits },
        providerAuthLimits: { ...limitsDraft.providerAuthLimits },
        modelLimits: { ...limitsDraft.modelLimits },
        profileLimits: { ...limitsDraft.profileLimits },
        externalPoolMaxProcesses,
        externalPoolIdleTtlMs,
      };
      const updated = await bridge.updateWorkerConcurrency(payload);
      if (!mountedRef.current) return;
      concurrencyReqSeqRef.current += 1;
      concurrencyDirtyRef.current = false;
      setConcurrency(updated);
      hydrateConcurrencyDraft(updated);
      void loadOccupancy();
      onNotify?.('已保存并发设置');
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserFacingError(err, '保存并发设置失败');
      setErrorMessage(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setSavingConcurrency(false);
    }
  };

  const handleSaveRoutingPolicy = async (
    nextMode: WorkerRoutingMode,
    nextAutoFallback: boolean,
  ) => {
    const prevMode = profilesData?.routingPolicy.mode ?? 'profiles-only';
    const prevAutoFallback = profilesData?.routingPolicy.autoFallback ?? false;
    if (!bridge.updateWorkerProfiles || savingProfiles || !profilesData) {
      setRoutingModeDraft(prevMode);
      setAutoFallbackDraft(prevAutoFallback);
      return;
    }
    routingDirtyRef.current = true;
    setSavingProfiles(true);
    setErrorMessage(null);
    try {
      const updated = await bridge.updateWorkerProfiles({
        routingPolicy: {
          ...profilesData.routingPolicy,
          mode: nextMode,
          autoFallback: nextAutoFallback,
        },
      });
      if (!mountedRef.current) return;
      profilesReqSeqRef.current += 1;
      routingDirtyRef.current = false;
      setProfilesData(updated);
      setRoutingModeDraft(updated.routingPolicy.mode);
      setAutoFallbackDraft(updated.routingPolicy.autoFallback);
      onProfilesChanged?.();
      onNotify?.('已更新工作器路由策略');
    } catch (err) {
      if (!mountedRef.current) return;
      routingDirtyRef.current = false;
      setRoutingModeDraft(prevMode);
      setAutoFallbackDraft(prevAutoFallback);
      const msg = formatUserFacingError(err, '更新路由策略失败');
      setErrorMessage(msg);
      onNotify?.(msg);
    } finally {
      routingDirtyRef.current = false;
      if (mountedRef.current) setSavingProfiles(false);
    }
  };

  const handleToggleBuiltinProfile = async (
    profile: WorkerProfile,
    enabled: boolean,
  ) => {
    if (!bridge.updateWorkerProfiles || savingProfiles || !profilesData) return;
    setSavingProfiles(true);
    setErrorMessage(null);
    try {
      const nextOverrides: Record<string, WorkerBuiltinProfileOverride> = {
        ...(profilesData.builtinProfileOverrides ?? {}),
        [profile.id]: {
          ...(profilesData.builtinProfileOverrides?.[profile.id] ?? {}),
          enabled,
        },
      };
      const updated = await bridge.updateWorkerProfiles({
        builtinProfileOverrides: nextOverrides,
      });
      if (!mountedRef.current) return;
      profilesReqSeqRef.current += 1;
      setProfilesData(updated);
      onProfilesChanged?.();
      const displayName = formatBuiltinProfileLabel(profile.id, profile.name);
      onNotify?.(`${displayName} 已${enabled ? '启用' : '停用'}`);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserFacingError(err, '切换助手状态失败');
      setErrorMessage(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setSavingProfiles(false);
    }
  };

  const handleToggleCustomProfile = async (
    profile: WorkerProfile,
    enabled: boolean,
  ) => {
    if (!bridge.updateWorkerProfiles || savingProfiles || !profilesData) return;
    setSavingProfiles(true);
    setErrorMessage(null);
    try {
      const nextCustom = profilesData.customProfiles.map((item) =>
        item.id === profile.id ? { ...item, enabled } : item,
      );
      const updated = await bridge.updateWorkerProfiles({
        customProfiles: nextCustom,
      });
      if (!mountedRef.current) return;
      profilesReqSeqRef.current += 1;
      setProfilesData(updated);
      onProfilesChanged?.();
      onNotify?.(`${profile.name} 已${enabled ? '启用' : '停用'}`);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserFacingError(err, '更新自定义配置失败');
      setErrorMessage(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setSavingProfiles(false);
    }
  };

  const handleSaveCustomProfile = async () => {
    if (!bridge.updateWorkerProfiles || savingProfiles || !profilesData) return;
    const id = profileDraft.id.trim().toLowerCase();
    const name = profileDraft.name.trim();
    const description = profileDraft.description.trim();
    if (!id || !name) {
      setErrorMessage('请填写工作器配置档 ID 与名称。');
      return;
    }
    if (!WORKER_PROFILE_ID_RE.test(id) || FORBIDDEN_PROFILE_IDS.has(id)) {
      setErrorMessage(
        '配置档 ID 须以小写字母或数字开头，长度 1–64，仅可包含小写字母、数字、:、.、_ 或 -。',
      );
      return;
    }
    if (RESERVED_BUILTIN_PROFILE_IDS.has(id)) {
      setErrorMessage(
        '不能使用内置保留配置档 ID（builtin:bunny / planner / worker / detail）。',
      );
      return;
    }
    if (name.length > MAX_PROFILE_NAME_LENGTH) {
      setErrorMessage(`配置档名称不能超过 ${MAX_PROFILE_NAME_LENGTH} 个字符。`);
      return;
    }
    if (description.length > MAX_PROFILE_DESCRIPTION_LENGTH) {
      setErrorMessage(
        `配置档描述不能超过 ${MAX_PROFILE_DESCRIPTION_LENGTH} 个字符。`,
      );
      return;
    }
    if (
      profileDraft.targetKind === 'builtin' &&
      (!profileDraft.providerId.trim() || !profileDraft.modelId.trim())
    ) {
      setErrorMessage('内置工作器必须填写 Provider ID 与 Model ID。');
      return;
    }

    const parsedMax = profileDraft.maxConcurrencyOverride.trim()
      ? clampConcurrencyValue(profileDraft.maxConcurrencyOverride, 2)
      : undefined;

    const existingCustom = profilesData.customProfiles;
    const existingProfile = existingCustom.find((p) => p.id === id);
    const existingBuiltinTarget =
      existingProfile?.target.kind === 'builtin'
        ? existingProfile.target
        : undefined;
    const existingExternalTarget =
      existingProfile?.target.kind === 'external'
        ? existingProfile.target
        : undefined;

    const builtProfile: WorkerProfile = {
      id,
      name,
      ...(description ? { description } : {}),
      enabled: profileDraft.enabled,
      roleHint: profileDraft.roleHint,
      costTier: profileDraft.costTier,
      target:
        profileDraft.targetKind === 'builtin'
          ? {
              kind: 'builtin',
              providerId: profileDraft.providerId.trim(),
              modelId: profileDraft.modelId.trim(),
              ...(existingBuiltinTarget?.variant !== undefined
                ? { variant: existingBuiltinTarget.variant }
                : {}),
              ...(existingBuiltinTarget?.effort
                ? { effort: existingBuiltinTarget.effort }
                : {}),
              ...(existingBuiltinTarget?.agentName
                ? { agentName: existingBuiltinTarget.agentName }
                : {}),
              access: profileDraft.access,
              authMode: profileDraft.authMode,
            }
          : {
              kind: 'external',
              backendId: profileDraft.backendId,
              authMode: profileDraft.authMode,
              ...(profileDraft.modelId.trim()
                ? {
                    model: {
                      ...(profileDraft.providerId.trim()
                        ? { providerId: profileDraft.providerId.trim() }
                        : {}),
                      modelId: profileDraft.modelId.trim(),
                      ...(existingExternalTarget?.model?.variant !== undefined
                        ? { variant: existingExternalTarget.model.variant }
                        : {}),
                      ...(existingExternalTarget?.model?.effort
                        ? { effort: existingExternalTarget.model.effort }
                        : {}),
                    },
                  }
                : {}),
              access: profileDraft.access,
              sandboxMode: profileDraft.sandboxMode,
              approvalPolicy: profileDraft.approvalPolicy,
              ...(existingExternalTarget?.extraArgs
                ? { extraArgs: existingExternalTarget.extraArgs }
                : {}),
            },
      ...(existingProfile?.strengths
        ? { strengths: existingProfile.strengths }
        : {}),
      ...(existingProfile?.fallbackProfileIds
        ? { fallbackProfileIds: existingProfile.fallbackProfileIds }
        : {}),
      ...(parsedMax !== undefined ? { maxConcurrencyOverride: parsedMax } : {}),
      ...(existingProfile?.budgetCapUsdPerTask !== undefined
        ? { budgetCapUsdPerTask: existingProfile.budgetCapUsdPerTask }
        : {}),
    };

    setSavingProfiles(true);
    setErrorMessage(null);
    try {
      const exists = Boolean(existingProfile);
      const nextCustom = exists
        ? existingCustom.map((p) =>
            p.id === builtProfile.id ? builtProfile : p,
          )
        : [...existingCustom, builtProfile];
      const updated = await bridge.updateWorkerProfiles({
        customProfiles: nextCustom,
      });
      if (!mountedRef.current) return;
      profilesReqSeqRef.current += 1;
      setProfilesData(updated);
      setEditorOpen(false);
      setProfileDraft(createEmptyProfileDraft(providers));
      onProfilesChanged?.();
      onNotify?.(`已保存工作器配置档「${builtProfile.name}」`);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserFacingError(err, '保存助手配置失败');
      setErrorMessage(msg);
      onNotify?.(msg);
    } finally {
      if (mountedRef.current) setSavingProfiles(false);
    }
  };

  const handleConfirmDeleteProfile = async () => {
    if (
      !deleteTargetProfile ||
      !bridge.updateWorkerProfiles ||
      savingProfiles ||
      !profilesData
    ) {
      return;
    }
    const target = deleteTargetProfile;
    setSavingProfiles(true);
    setErrorMessage(null);
    try {
      const nextCustom = profilesData.customProfiles.filter(
        (p) => p.id !== target.id,
      );
      const updated = await bridge.updateWorkerProfiles({
        customProfiles: nextCustom,
      });
      if (!mountedRef.current) return;
      profilesReqSeqRef.current += 1;
      setProfilesData(updated);
      setDeleteTargetProfile(null);
      onProfilesChanged?.();
      onNotify?.(`已删除工作器配置档「${target.name}」`);
    } finally {
      if (mountedRef.current) setSavingProfiles(false);
    }
  };

  const handleAddBucketCap = () => {
    if (!concurrency) return;
    const key = capKeyInput.trim();
    if (!key) return;
    if (
      capCategory === 'backendLimits' &&
      !VALID_BACKEND_LIMIT_KEY_SET.has(key)
    ) {
      setErrorMessage(
        `无效的后端分桶键「${key}」，仅支持：${VALID_BACKEND_LIMIT_KEYS.join('、')}`,
      );
      return;
    }
    if (
      capCategory === 'adapterLimits' &&
      !VALID_ADAPTER_LIMIT_KEY_SET.has(key)
    ) {
      setErrorMessage(
        `无效的适配器分桶键「${key}」，仅支持：${EXTERNAL_BACKENDS.join('、')}`,
      );
      return;
    }
    setErrorMessage(null);
    const limit = clampConcurrencyValue(capLimitInput, 2);
    concurrencyDirtyRef.current = true;
    setLimitsDraft((prev) => ({
      ...prev,
      [capCategory]: { ...prev[capCategory], [key]: limit },
    }));
    setCapKeyInput('');
  };

  const handleRemoveBucketCap = (category: CapCategoryKey, key: string) => {
    if (!concurrency) return;
    concurrencyDirtyRef.current = true;
    setLimitsDraft((prev) => {
      const copy = { ...prev[category] };
      delete copy[key];
      return { ...prev, [category]: copy };
    });
  };

  const hasWorkersBridge = Boolean(
    bridge.listWorkerProfiles ||
      bridge.getWorkerOccupancy ||
      bridge.getWorkerConcurrency ||
      bridge.listWorkerAdapters,
  );

  if (!hasWorkersBridge) {
    return (
      <div className="account-card">
        <p className="account-hint">
          当前{SERVICE_NAME}暂未提供同时运行与外部助手管理接口。
        </p>
      </div>
    );
  }

  const globalLimit =
    occupancy?.globalLimit ?? concurrency?.globalMaxConcurrent ?? 4;
  const globalEffectiveActive =
    (occupancy?.globalActive ?? 0) + (occupancy?.globalMirroredActive ?? 0);
  const globalRatio =
    globalLimit > 0 ? Math.min(1, globalEffectiveActive / globalLimit) : 0;
  const globalHot = globalRatio >= 0.8 || (occupancy?.queuedCount ?? 0) > 0;

  const builtinProfiles = (profilesData?.profiles ?? []).filter(
    (p) => p.builtinDefault,
  );
  const customProfiles = profilesData?.customProfiles ?? [];
  const concurrencyReady = Boolean(concurrency);
  const profilesReady = Boolean(profilesData);
  const concurrencySaveDisabled =
    savingConcurrency || !concurrencyReady || !bridge.updateWorkerConcurrency;
  const routingControlsDisabled =
    savingProfiles || !profilesReady || !bridge.updateWorkerProfiles;

  return (
    <div
      data-slot="workers-config-panel"
      className="flex flex-col gap-3.5 text-foreground"
    >
      {errorMessage && (
        <div className="account-banner" role="alert" data-tone="error">
          <span>{errorMessage}</span>
        </div>
      )}

      {/* 1. Concurrency Controls (Plain top-level + Fine-tune Collapsible) */}
      <section
        data-section="occupancy-concurrency"
        className="flex flex-col gap-3 rounded-md border border-border bg-background p-3"
      >
        <div className="flex items-center gap-2">
          <Activity
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <h4 className="m-0 text-sm font-semibold text-foreground">
            {COPY_GLOSSARY.concurrencyTitle}
          </h4>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            onClick={() => void refreshAll()}
          >
            <RefreshCw
              className={cn('size-3.5', loading && 'animate-spin')}
              aria-hidden="true"
            />
            <span>刷新</span>
          </Button>
        </div>

        {/* Global Watermark Strip */}
        <div
          data-slot="global-occupancy"
          className="flex flex-col gap-1.5 rounded-sm border border-border bg-card p-2.5"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium text-foreground">当前同时运行</span>
            <span className="font-mono text-xs font-semibold text-foreground">
              <AnimatedNumber value={globalEffectiveActive} /> /{' '}
              <AnimatedNumber value={globalLimit} />
            </span>
            {(occupancy?.globalMirroredActive ?? 0) > 0 && (
              <Badge variant="secondary">
                含主对话{' '}
                <AnimatedNumber value={occupancy?.globalMirroredActive ?? 0} />
              </Badge>
            )}
            <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
              <span>
                排队 <AnimatedNumber value={occupancy?.queuedCount ?? 0} />
              </span>
              <span>
                等待 <AnimatedNumber value={occupancy?.waitingCount ?? 0} />
              </span>
            </span>
          </div>
          <progress
            className="tb-meter"
            data-tone={globalHot ? 'warning' : 'default'}
            aria-label="当前同时运行水位"
            value={Math.round(globalRatio * 100)}
            max={100}
          />
        </div>

        {/* Editable Concurrency & Routing Policy Controls */}
        <div className="flex flex-col gap-2 border-t border-border pt-2.5">
          {!loading && !concurrencyReady && bridge.getWorkerConcurrency && (
            <div
              data-slot="concurrency-load-required"
              role="status"
              className="rounded-sm border border-warning/40 bg-warning-soft px-2.5 py-1.5 text-xs text-foreground"
            >
              当前并发设置尚未加载成功，已锁定保存操作以防覆盖既有设置，请先点击「刷新」重试。
            </div>
          )}
          <div className="grid grid-cols-3 gap-2">
            <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
              <span>{COPY_GLOSSARY.concurrencyMaxTasksLabel} (1–32)</span>
              <input
                type="number"
                min={1}
                max={32}
                aria-label={COPY_GLOSSARY.concurrencyMaxTasksLabel}
                disabled={!concurrencyReady}
                className="tb-input h-7 text-xs"
                value={globalMaxDraft}
                onChange={(e) => {
                  concurrencyDirtyRef.current = true;
                  setGlobalMaxDraft(e.target.value);
                }}
              />
            </label>
            <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
              <span>{COPY_GLOSSARY.concurrencyExternalMaxLabel} (1–32)</span>
              <input
                type="number"
                min={1}
                max={32}
                aria-label={COPY_GLOSSARY.concurrencyExternalMaxLabel}
                disabled={!concurrencyReady}
                className="tb-input h-7 text-xs"
                value={externalPoolMaxDraft}
                onChange={(e) => {
                  concurrencyDirtyRef.current = true;
                  setExternalPoolMaxDraft(e.target.value);
                }}
              />
            </label>
            <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
              <span>{COPY_GLOSSARY.concurrencyIdleReleaseLabel}</span>
              <input
                type="number"
                min={5}
                max={3600}
                aria-label="空闲后自动释放秒数"
                disabled={!concurrencyReady}
                className="tb-input h-7 text-xs"
                value={externalIdleSecDraft}
                onChange={(e) => {
                  concurrencyDirtyRef.current = true;
                  setExternalIdleSecDraft(e.target.value);
                }}
              />
            </label>
          </div>

          <Collapsible open={capsOpen} onOpenChange={setCapsOpen}>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                data-testid="concurrency-fine-tune-trigger"
                className="w-full justify-start bg-secondary/70 px-2 text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <ChevronRight
                  className={cn(
                    'size-3.5 shrink-0 transition-transform',
                    capsOpen && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                <span>{COPY_GLOSSARY.concurrencyFineTuneLabel}</span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-2 flex flex-col gap-2.5 rounded-sm border border-border bg-card p-2.5">
              {/* Dimension Overview & Live Bucket Watermarks */}
              <div className="flex flex-wrap gap-1">
                {DIMENSION_ORDER.map((dim) => (
                  <Badge
                    key={dim}
                    variant={
                      presentDimensions.has(dim) ? 'outline' : 'secondary'
                    }
                    data-concurrency-dim={dim}
                  >
                    {DIMENSION_LABELS[dim]}
                  </Badge>
                ))}
              </div>

              {orderedBuckets.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {orderedBuckets.map((bucket) => {
                    const effActive = bucket.active + bucket.mirroredActive;
                    const pct =
                      bucket.limit > 0
                        ? Math.min(
                            100,
                            Math.round((effActive / bucket.limit) * 100),
                          )
                        : 0;
                    const activeCooldown = getActiveCooldownLabel(
                      bucket.cooldownUntil,
                    );
                    const saturated =
                      effActive >= bucket.limit ||
                      bucket.queued > 0 ||
                      Boolean(activeCooldown);
                    return (
                      <div
                        key={bucket.bucketKey}
                        data-bucket-key={bucket.bucketKey}
                        data-bucket-dimension={bucket.dimension}
                        className="flex flex-col gap-1 rounded-sm border border-border bg-background px-2.5 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline">
                            {DIMENSION_LABELS[bucket.dimension]}
                          </Badge>
                          <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
                            {bucket.bucketKey}
                          </code>
                          <span className="shrink-0 font-mono text-xs font-medium">
                            <AnimatedNumber value={effActive} /> /{' '}
                            <AnimatedNumber value={bucket.limit} />
                          </span>
                          {bucket.queued > 0 && (
                            <Badge variant="warning">
                              排队 <AnimatedNumber value={bucket.queued} />
                            </Badge>
                          )}
                          {activeCooldown && (
                            <Badge variant="destructive">
                              {activeCooldown}
                            </Badge>
                          )}
                        </div>
                        <progress
                          className="tb-meter"
                          data-tone={saturated ? 'warning' : 'default'}
                          aria-label={bucket.bucketKey}
                          value={pct}
                          max={100}
                        />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="m-0 text-xs text-muted-foreground">
                  当前没有运行中的细项占用。
                </p>
              )}

              <div className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
                <Select
                  value={capCategory}
                  onValueChange={(v) => setCapCategory(v as CapCategoryKey)}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="选择限制维度"
                    className="min-w-40"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {(
                        Object.keys(CAP_CATEGORY_LABELS) as CapCategoryKey[]
                      ).map((cat) => (
                        <SelectItem key={cat} value={cat}>
                          {CAP_CATEGORY_LABELS[cat]}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
                <input
                  type="text"
                  aria-label="分桶键名"
                  placeholder="如 minimax/MiniMax-M2.5 或 acp:gemini"
                  className="tb-input h-7 min-w-36 flex-1 text-xs"
                  value={capKeyInput}
                  onChange={(e) => setCapKeyInput(e.target.value)}
                />
                <input
                  type="number"
                  min={1}
                  max={32}
                  aria-label="分桶上限值"
                  className="tb-input h-7 w-14 text-xs"
                  value={capLimitInput}
                  onChange={(e) => setCapLimitInput(e.target.value)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!concurrencyReady || savingConcurrency}
                  onClick={handleAddBucketCap}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>设置</span>
                </Button>
              </div>

              <div className="flex flex-col gap-1.5">
                {(Object.keys(CAP_CATEGORY_LABELS) as CapCategoryKey[]).map(
                  (cat) => {
                    const entries = Object.entries(limitsDraft[cat]);
                    if (entries.length === 0) return null;
                    return (
                      <div key={cat} className="flex flex-col gap-1">
                        <span className="text-xs font-medium text-faint">
                          {CAP_CATEGORY_LABELS[cat]}
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {entries.map(([key, limit]) => (
                            <span
                              key={`${cat}:${key}`}
                              className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-xs"
                            >
                              <code className="font-mono">{key}</code>
                              <strong className="text-foreground">
                                {limit}
                              </strong>
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`移除上限 ${key}`}
                                disabled={
                                  !concurrencyReady || savingConcurrency
                                }
                                className="size-4 min-h-4 rounded-full p-0 text-muted-foreground hover:text-destructive"
                                onClick={() => handleRemoveBucketCap(cat, key)}
                              >
                                ×
                              </Button>
                            </span>
                          ))}
                        </div>
                      </div>
                    );
                  },
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button
              size="sm"
              variant="secondary"
              disabled={concurrencySaveDisabled}
              onClick={() => void handleSaveConcurrency()}
            >
              <Save className="size-3.5" aria-hidden="true" />
              <span>{savingConcurrency ? '保存中…' : '保存并发设置'}</span>
            </Button>

            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Select
                value={routingModeDraft}
                disabled={routingControlsDisabled}
                onValueChange={(next) => {
                  const mode = next as WorkerRoutingMode;
                  setRoutingModeDraft(mode);
                  void handleSaveRoutingPolicy(mode, autoFallbackDraft);
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="路由策略模式"
                  disabled={routingControlsDisabled}
                  className="min-w-36"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectGroup>
                    {(
                      Object.keys(ROUTING_MODE_LABELS) as WorkerRoutingMode[]
                    ).map((mode) => (
                      <SelectItem key={mode} value={mode}>
                        {ROUTING_MODE_LABELS[mode]}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <div className="flex items-center gap-1.5 text-xs">
                <label
                  htmlFor="workers-auto-fallback"
                  className="text-muted-foreground"
                >
                  自动回退
                </label>
                <Switch
                  id="workers-auto-fallback"
                  aria-label="自动回退"
                  checked={autoFallbackDraft}
                  disabled={routingControlsDisabled}
                  onCheckedChange={(checked) => {
                    setAutoFallbackDraft(checked);
                    void handleSaveRoutingPolicy(routingModeDraft, checked);
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 2. Worker Profiles (Auto-projected Built-in + Custom Multi-Model / External ACP) */}
      <section
        data-section="worker-profiles"
        className="flex flex-col gap-2 rounded-md border border-border bg-background p-3"
      >
        <div className="flex items-center gap-2">
          <Cpu
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <h4 className="m-0 text-sm font-semibold text-foreground">
            工作器配置档
          </h4>
          {bridge.updateWorkerProfiles && (
            <Button
              size="sm"
              variant="secondary"
              className="ml-auto"
              disabled={savingProfiles || !profilesReady}
              onClick={() => {
                setProfileDraft(createEmptyProfileDraft(providers));
                setEditorOpen((prev) => !prev);
              }}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>新建配置档</span>
            </Button>
          )}
        </div>

        {!loading && !profilesReady && bridge.listWorkerProfiles && (
          <div
            data-slot="profiles-load-required"
            role="status"
            className="rounded-sm border border-warning/40 bg-warning-soft px-2.5 py-1.5 text-xs text-foreground"
          >
            当前工作器配置档尚未加载成功，已锁定新建与路由策略修改以防覆盖既有配置，请先点击「刷新」重试。
          </div>
        )}

        {editorOpen && (
          <div
            data-slot="profile-editor"
            className="flex flex-col gap-2 rounded-md border border-line-strong bg-card p-3 text-xs"
          >
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                <span>配置档 ID</span>
                <input
                  type="text"
                  aria-label="配置档 ID"
                  placeholder="如 gemini-pro-reviewer"
                  disabled={profileDraft.isEditing}
                  className="tb-input h-7 text-xs"
                  value={profileDraft.id}
                  onChange={(e) =>
                    setProfileDraft((p) => ({ ...p, id: e.target.value }))
                  }
                />
              </label>
              <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                <span>显示名称</span>
                <input
                  type="text"
                  aria-label="配置档名称"
                  placeholder="如 Gemini 审查专员"
                  className="tb-input h-7 text-xs"
                  value={profileDraft.name}
                  onChange={(e) =>
                    setProfileDraft((p) => ({ ...p, name: e.target.value }))
                  }
                />
              </label>
            </div>

            <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
              <span>说明（可选，最多 280 字）</span>
              <input
                type="text"
                aria-label="配置档描述"
                placeholder="如 专用于只读安全与性能审查"
                className="tb-input h-7 text-xs"
                value={profileDraft.description}
                onChange={(e) =>
                  setProfileDraft((p) => ({
                    ...p,
                    description: e.target.value,
                  }))
                }
              />
            </label>

            <div className="grid grid-cols-3 gap-2">
              <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                <span>目标类型</span>
                <Select
                  value={profileDraft.targetKind}
                  onValueChange={(next) => {
                    const nextKind = next as 'builtin' | 'external';
                    setProfileDraft((p) => ({
                      ...p,
                      targetKind: nextKind,
                      authMode: defaultAuthModeForTarget(nextKind, p.backendId),
                    }));
                  }}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="目标类型"
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="builtin">内置模型</SelectItem>
                    <SelectItem value="external">
                      {COPY_GLOSSARY.externalAssistantLabel}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                <span>角色偏好</span>
                <Select
                  value={profileDraft.roleHint}
                  onValueChange={(next) =>
                    setProfileDraft((p) => ({
                      ...p,
                      roleHint: next as WorkerRoleHint,
                    }))
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="角色偏好"
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(ROLE_HINT_LABELS) as WorkerRoleHint[]).map(
                      (hint) => (
                        <SelectItem key={hint} value={hint}>
                          {ROLE_HINT_LABELS[hint]}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                <span>成本等级</span>
                <Select
                  value={profileDraft.costTier}
                  onValueChange={(next) =>
                    setProfileDraft((p) => ({
                      ...p,
                      costTier: next as WorkerCostTier,
                    }))
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="成本等级"
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(COST_TIER_LABELS) as WorkerCostTier[]).map(
                      (tier) => (
                        <SelectItem key={tier} value={tier}>
                          {COST_TIER_LABELS[tier]}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {profileDraft.targetKind === 'builtin' ? (
              <div className="grid grid-cols-2 gap-2">
                <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>Provider ID</span>
                  <input
                    type="text"
                    aria-label="Provider ID"
                    placeholder="如 minimax 或 openai"
                    className="tb-input h-7 text-xs"
                    value={profileDraft.providerId}
                    onChange={(e) =>
                      setProfileDraft((p) => ({
                        ...p,
                        providerId: e.target.value,
                      }))
                    }
                  />
                </label>
                <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>Model ID</span>
                  <input
                    type="text"
                    aria-label="Model ID"
                    placeholder="已配置的模型 ID"
                    className="tb-input h-7 text-xs"
                    value={profileDraft.modelId}
                    onChange={(e) =>
                      setProfileDraft((p) => ({
                        ...p,
                        modelId: e.target.value,
                      }))
                    }
                  />
                </label>
                <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>认证模式</span>
                  <Select
                    value={profileDraft.authMode}
                    onValueChange={(next) =>
                      setProfileDraft((p) => ({
                        ...p,
                        authMode: next as AuthMode,
                      }))
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="内置认证模式"
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="api-key">api-key</SelectItem>
                      <SelectItem value="cloud-iam">cloud-iam</SelectItem>
                      <SelectItem value="local-cli-session">
                        local-cli-session
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>权限访问</span>
                  <Select
                    value={profileDraft.access}
                    onValueChange={(next) =>
                      setProfileDraft((p) => ({
                        ...p,
                        access: next as WorkerAccessMode,
                      }))
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="内置权限访问"
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="read-write">
                        读写 (read-write)
                      </SelectItem>
                      <SelectItem value="read">只读 (read)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>外部适配器</span>
                  <Select
                    value={profileDraft.backendId}
                    onValueChange={(next) => {
                      const nextBackend = next as ExternalBackendId;
                      setProfileDraft((p) => ({
                        ...p,
                        backendId: nextBackend,
                        authMode: p.isEditing
                          ? p.authMode
                          : defaultAuthModeForTarget('external', nextBackend),
                      }));
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="外部适配器"
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {EXTERNAL_BACKENDS.map((bid) => (
                        <SelectItem key={bid} value={bid}>
                          {bid}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>认证模式</span>
                  <Select
                    value={profileDraft.authMode}
                    onValueChange={(next) =>
                      setProfileDraft((p) => ({
                        ...p,
                        authMode: next as AuthMode,
                      }))
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="认证模式"
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="local-cli-session">
                        local-cli-session
                      </SelectItem>
                      <SelectItem value="api-key">api-key</SelectItem>
                      <SelectItem value="cloud-iam">cloud-iam</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <label className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>模型覆盖（可选）</span>
                  <input
                    type="text"
                    aria-label="外部模型 ID"
                    placeholder="留空使用适配器默认模型"
                    className="tb-input h-7 text-xs"
                    value={profileDraft.modelId}
                    onChange={(e) =>
                      setProfileDraft((p) => ({
                        ...p,
                        modelId: e.target.value,
                      }))
                    }
                  />
                </label>
                <div className="flex flex-col items-start gap-1 text-xs text-muted-foreground">
                  <span>权限访问</span>
                  <Select
                    value={profileDraft.access}
                    onValueChange={(next) =>
                      setProfileDraft((p) => ({
                        ...p,
                        access: next as WorkerAccessMode,
                      }))
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="权限访问"
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="read-write">
                        读写 (read-write)
                      </SelectItem>
                      <SelectItem value="read">只读 (read)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setEditorOpen(false)}
              >
                取消
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={savingProfiles || !profilesReady}
                onClick={() => void handleSaveCustomProfile()}
              >
                {savingProfiles ? '保存中…' : '保存配置档'}
              </Button>
            </div>
          </div>
        )}

        {/* Built-in auto-projected profiles */}
        {builtinProfiles.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-faint">默认助手配置</span>
            {builtinProfiles.map((profile) => {
              const displayName = formatBuiltinProfileLabel(
                profile.id,
                profile.name,
              );
              const friendlySummary =
                profile.target.kind === 'builtin'
                  ? profile.target.modelId
                  : formatExternalBackendLabel(profile.target.backendId);
              return (
                <div
                  key={profile.id}
                  data-profile-id={profile.id}
                  className="flex flex-col gap-1.5 rounded-sm border border-border bg-card px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="text-foreground">
                          {displayName}
                        </strong>
                        <Badge variant="secondary">
                          {COST_TIER_LABELS[profile.costTier]}
                        </Badge>
                      </div>
                      <span className="truncate text-xs text-muted-foreground">
                        {friendlySummary}
                      </span>
                    </div>
                    <Switch
                      aria-label={`启用 ${displayName}`}
                      checked={profile.enabled}
                      disabled={routingControlsDisabled}
                      onCheckedChange={(checked) =>
                        void handleToggleBuiltinProfile(profile, checked)
                      }
                    />
                  </div>
                  <TechnicalDetails
                    testId={`profile-details-${profile.id}`}
                    items={[
                      { label: '配置档编号', value: profile.id },
                      { label: '目标', value: formatTargetBadge(profile) },
                    ]}
                  />
                </div>
              );
            })}
          </div>
        )}

        {/* Custom profiles */}
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-faint">
            自定义助手配置（{customProfiles.length}）
          </span>
          {customProfiles.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              尚未添加自定义配置档，点击上方「新建配置档」接入更多模型或外部助手。
            </p>
          ) : (
            customProfiles.map((profile) => {
              const friendlySummary =
                profile.target.kind === 'builtin'
                  ? profile.target.modelId
                  : `${formatExternalBackendLabel(profile.target.backendId)}${profile.target.model?.modelId ? ` · ${profile.target.model.modelId}` : ''}`;
              return (
                <div
                  key={profile.id}
                  data-profile-id={profile.id}
                  className="flex flex-col gap-1.5 rounded-sm border border-border bg-card px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <strong className="text-foreground">
                          {profile.name}
                        </strong>
                        <Badge variant="outline">
                          {ROLE_HINT_LABELS[profile.roleHint]}
                        </Badge>
                        <Badge variant="secondary">
                          {COST_TIER_LABELS[profile.costTier]}
                        </Badge>
                      </div>
                      <span className="truncate text-xs text-muted-foreground">
                        {friendlySummary}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      <Switch
                        aria-label={`启用 ${profile.name}`}
                        checked={profile.enabled}
                        disabled={routingControlsDisabled}
                        onCheckedChange={(checked) =>
                          void handleToggleCustomProfile(profile, checked)
                        }
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`编辑 ${profile.name}`}
                        disabled={savingProfiles || !profilesReady}
                        onClick={() => {
                          setProfileDraft(profileToDraft(profile));
                          setEditorOpen(true);
                        }}
                      >
                        编辑
                      </Button>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        aria-label={`删除 ${profile.name}`}
                        disabled={savingProfiles || !profilesReady}
                        onClick={() => setDeleteTargetProfile(profile)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                  <TechnicalDetails
                    testId={`profile-details-${profile.id}`}
                    items={[
                      { label: '配置档编号', value: profile.id },
                      { label: '目标', value: formatTargetBadge(profile) },
                    ]}
                  />
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* 3. External Assistant Probes (Strictly Public Sanitized DTOs) */}
      <section
        data-section="external-adapters"
        className="flex flex-col gap-2 rounded-md border border-border bg-background p-3"
      >
        <div className="flex items-center gap-2">
          <Server
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <h4 className="m-0 text-sm font-semibold text-foreground">
            可用的外部助手
          </h4>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={probingAdapters || !bridge.listWorkerAdapters}
            onClick={() => void loadAdapters()}
          >
            <RefreshCw
              className={cn('size-3.5', probingAdapters && 'animate-spin')}
              aria-hidden="true"
            />
            <span>{probingAdapters ? '检测中…' : '重新检测'}</span>
          </Button>
        </div>

        {adapters.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {probingAdapters
              ? '正在检测本机已安装的外部助手…'
              : '暂未获取到外部助手检测结果。'}
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {adapters.map((probe) => {
              const authMeta = AUTH_STATUS_META[probe.authStatus];
              const statusVariant: BadgeProps['variant'] = !probe.available
                ? 'secondary'
                : probe.healthy
                  ? 'success'
                  : 'warning';
              const statusText = !probe.available
                ? '未安装'
                : probe.healthy
                  ? '可用'
                  : '异常';
              const probeDetails: TechnicalDetailItem[] = [
                { label: '标识', value: probe.backendId },
              ];
              if (probe.version) {
                probeDetails.push({
                  label: '版本',
                  value: `v${probe.version}`,
                });
              }
              if (probe.reason) {
                probeDetails.push({ label: '诊断说明', value: probe.reason });
              }
              return (
                <div
                  key={probe.backendId}
                  data-adapter-id={probe.backendId}
                  className="flex flex-col gap-1 rounded-sm border border-border bg-card px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="text-xs font-semibold text-foreground">
                      {formatExternalBackendLabel(probe.backendId)}
                    </strong>
                    <Badge variant={statusVariant}>{statusText}</Badge>
                    <Badge variant={authMeta.variant}>{authMeta.label}</Badge>
                    <div className="ml-auto flex items-center gap-1">
                      {probe.supportsDynamicModel && (
                        <Badge variant="outline">动态模型</Badge>
                      )}
                      {probe.supportsEffort && (
                        <Badge variant="outline">推理强度</Badge>
                      )}
                    </div>
                  </div>
                  <TechnicalDetails
                    testId={`adapter-details-${probe.backendId}`}
                    items={probeDetails}
                  />
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. Retained / Orphan Worktrees (WP-C11) */}
      <RetainedWorktreesSection
        bridge={bridge}
        visible={visible}
        onNotify={onNotify}
      />

      <ConfirmAlertDialog
        open={Boolean(deleteTargetProfile)}
        onOpenChange={(open) => {
          if (!open) setDeleteTargetProfile(null);
        }}
        title="删除自定义工作器配置档？"
        description={
          deleteTargetProfile
            ? `确定删除配置档「${deleteTargetProfile.name} (${deleteTargetProfile.id})」吗？删除后新的蜂群任务将无法再选择该配置档。`
            : ''
        }
        confirmLabel="确认删除"
        destructive
        onConfirm={handleConfirmDeleteProfile}
      />
    </div>
  );
});
