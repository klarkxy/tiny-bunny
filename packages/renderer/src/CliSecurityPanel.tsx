import type {
  CliBridgesBridge,
  CliPermissionMode,
  CliPermissionModeState,
  CliPermissionRule,
  CliPermissionRuleEffect,
  CliPermissionRuleInput,
  CliPermissionRules,
  CliSandboxConfig,
  CliSandboxFilesystemMode,
  CliSandboxNetworkMode,
  CliSandboxStatus,
  CliSandboxViolation,
  CliSecurityBridge,
  FolderGrant,
} from '@tiny-bunny/shared-contract';
import {
  ChevronRight,
  FolderPlus,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmAlertDialog } from './components/ConfirmAlertDialog';
import { Badge } from './components/ui/badge';
import { Button } from './components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from './components/ui/collapsible';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './components/ui/select';
import { useLatestRequest } from './hooks/useLatestRequest';
import {
  COPY_GLOSSARY,
  formatUserFacingError,
  isOfflineRuntimeUnavailableError,
} from './lib/copy';
import { cn } from './lib/utils';

const VIOLATION_OP_LABELS: Record<CliSandboxViolation['operation'], string> = {
  delete_denied: '拦截删除',
  write_denied: '拦截写入',
  read_denied: '拦截读取',
  network_denied: '拦截外网访问',
  local_access_denied: '拦截本机服务访问',
  unknown: '拦截未知操作',
};

const VIOLATION_TARGET_LABELS: Record<CliSandboxViolation['target'], string> = {
  workspace: '工作区',
  git: '代码仓库元数据',
  'runtime-data': '核心数据区',
  'session-temp': '临时目录',
  'filesystem-other': '其他文件位置',
  network: '外部网络',
  'local-service': '本机服务',
  unknown: '未知目标',
};

const VIOLATION_SOURCE_LABELS: Record<CliSandboxViolation['source'], string> = {
  profile: '系统策略',
  proxy: '网络代理',
  backend: '沙箱后端',
  runtime: '运行时',
};

const COMMON_MODES: readonly {
  readonly id: CliPermissionMode;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'default', label: '每次询问', desc: '读写或执行敏感操作前先问你确认' },
  {
    id: 'auto',
    label: '智能判断',
    desc: '低风险操作自动放行，高风险仍请你确认',
  },
  {
    id: 'bypassPermissions',
    label: '自动放行',
    desc: '跳过逐次弹窗，仅建议在信任环境中开启',
  },
];

const ADVANCED_MODES: readonly {
  readonly id: CliPermissionMode;
  readonly label: string;
  readonly desc: string;
}[] = [
  {
    id: 'acceptEdits',
    label: '自动接受编辑',
    desc: '自动允许文件修改，其余操作仍按规则确认',
  },
  {
    id: 'off',
    label: '关闭自动拦截',
    desc: '关闭权限审批拦截（注意：不等于禁用工具，工具仍可被调用）',
  },
];

const MODE_LABELS: Record<CliPermissionMode, string> = {
  default: '每次询问',
  auto: '智能判断',
  bypassPermissions: '自动放行',
  acceptEdits: '自动接受编辑',
  off: '关闭自动拦截',
};

const EFFECT_LABELS: Record<CliPermissionRuleEffect, string> = {
  allow: '允许',
  ask: '询问',
  deny: '拒绝',
};

const SOURCE_LABELS: Record<CliPermissionRule['source'], string> = {
  user: '用户规则',
  workspace: '工作区规则',
  managed: '系统受管',
};

const FS_MODE_OPTIONS: readonly {
  readonly id: CliSandboxFilesystemMode;
  readonly label: string;
}[] = [
  { id: 'read_only', label: '只读（禁止写入文件）' },
  { id: 'workspace_write', label: '仅工作区可写' },
  { id: 'delete_guard', label: '删除保护（允许修改，拦截删除）' },
  { id: 'full_access', label: '完全访问' },
];

function isValidSandboxPort(port: string | undefined): boolean {
  if (port === undefined) return true;
  const value = Number(port);
  return (
    /^[1-9][0-9]{0,4}$/u.test(port) &&
    Number.isInteger(value) &&
    value <= 65_535
  );
}

function isValidSandboxIpv6(host: string): boolean {
  if (!host.includes(':') || /\s|%/u.test(host)) return false;
  try {
    const parsed = new URL(`http://[${host}]/`);
    return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']');
  } catch {
    return false;
  }
}

function isValidSandboxDomainHost(host: string): boolean {
  if (
    host.includes('://') ||
    host.includes('/') ||
    host.includes(':') ||
    /\s/u.test(host)
  ) {
    return false;
  }
  if (host === 'localhost') return true;
  if (host.startsWith('*.')) {
    const parts = host.slice(2).split('.');
    return (
      parts.length >= 2 &&
      parts.every((part) => part.length > 0 && !part.includes('*'))
    );
  }
  if (host.includes('*')) return false;
  return host.includes('.') && !host.startsWith('.') && !host.endsWith('.');
}

function isValidSandboxDeniedDomain(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 255) return false;
  const bracketedIpv6 = /^\[([^\]]+)\](?::(.+))?$/u.exec(trimmed);
  if (bracketedIpv6) {
    return (
      isValidSandboxIpv6(bracketedIpv6[1] ?? '') &&
      isValidSandboxPort(bracketedIpv6[2])
    );
  }
  if ((trimmed.match(/:/gu) ?? []).length > 1) return false;
  const portSeparator = trimmed.lastIndexOf(':');
  const host = portSeparator > -1 ? trimmed.slice(0, portSeparator) : trimmed;
  const port =
    portSeparator > -1 ? trimmed.slice(portSeparator + 1) : undefined;
  if (!isValidSandboxPort(port)) return false;
  if (host === '*') return true;
  return isValidSandboxDomainHost(host);
}

function isRevisionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /409|REVISION_CONFLICT|expectedRevision|\brevision\b|版本冲突|版本已变化|版本已过期/iu.test(
    msg,
  );
}

function parseDeniedDomains(raw: string): {
  readonly domains: readonly string[];
  readonly invalid?: string;
} {
  const items = Array.from(
    new Set(
      raw
        .split(/[,，\n\s]+/u)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
  for (const domain of items) {
    if (!isValidSandboxDeniedDomain(domain)) {
      return { domains: [], invalid: domain };
    }
  }
  return { domains: items };
}

interface RuleEditorState {
  readonly mode: 'create' | 'edit';
  readonly ruleId?: string;
  readonly expectedRevision: string;
  readonly staleConflict?: boolean;
  readonly effect: CliPermissionRuleEffect;
  readonly targetKind: 'tool' | 'folder';
  readonly toolName: string;
  readonly folderId: string;
}

interface SandboxDraft {
  readonly enabled: boolean;
  readonly fsMode: CliSandboxFilesystemMode;
  readonly denyReadFolderIds: readonly string[];
  readonly denyWriteFolderIds: readonly string[];
  readonly networkMode: CliSandboxNetworkMode;
  readonly deniedDomainsText: string;
  readonly localAccess: 'open' | 'restricted';
}

function sandboxConfigToDraft(config: CliSandboxConfig): SandboxDraft {
  return {
    enabled: config.enabled,
    fsMode: config.filesystem.mode,
    denyReadFolderIds: [...config.filesystem.denyReadFolderIds],
    denyWriteFolderIds: [...config.filesystem.denyWriteFolderIds],
    networkMode: config.network.mode,
    deniedDomainsText: config.network.deniedDomains.join(', '),
    localAccess: config.localAccess,
  };
}

export interface CliSecurityPanelProps {
  readonly cliSecurity: CliSecurityBridge;
  readonly cliBridges?: CliBridgesBridge;
  readonly visible: boolean;
  readonly activeConversationId?: string;
  readonly authorizedFolders: readonly FolderGrant[];
  readonly showFolders?: boolean;
  readonly onChooseAndGrantFolder?: () => Promise<void> | void;
  readonly onUpdateFolderAccess?: (
    folder: FolderGrant['folder'],
    access: FolderGrant['access'],
  ) => Promise<boolean> | undefined;
  readonly onRevokeFolder?: (folderId: string) => Promise<void> | void;
  readonly onNotify?: (message: string) => void;
  readonly onSecurityUpdated?: () => void;
}

export function CliSecurityPanel({
  cliSecurity,
  cliBridges,
  visible,
  authorizedFolders,
  showFolders = true,
  onChooseAndGrantFolder,
  onUpdateFolderAccess,
  onRevokeFolder,
  onNotify,
  onSecurityUpdated,
}: CliSecurityPanelProps) {
  const [loading, setLoading] = useState(false);
  const [offlineRuntime, setOfflineRuntime] = useState(false);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  // 1. Permission mode (process-wide global setting)
  const [modeLoadError, setModeLoadError] = useState<string | null>(null);
  const [modeState, setModeState] = useState<CliPermissionModeState | null>(
    null,
  );
  const [savingMode, setSavingMode] = useState(false);

  // 2. Persistent permission rules
  const [rulesData, setRulesData] = useState<CliPermissionRules>({
    revision: '',
    rules: [],
  });
  const [ruleEditor, setRuleEditor] = useState<RuleEditorState | null>(null);
  const [ruleBusy, setRuleBusy] = useState(false);
  const [confirmDeleteRuleId, setConfirmDeleteRuleId] = useState<string>();

  // 3. Cross-platform honest sandbox
  const [sandboxStatus, setSandboxStatus] = useState<CliSandboxStatus | null>(
    null,
  );
  const [sandboxDraft, setSandboxDraft] = useState<SandboxDraft | null>(null);
  const [savingSandbox, setSavingSandbox] = useState(false);
  const [violations, setViolations] = useState<readonly CliSandboxViolation[]>(
    [],
  );
  const [violationsLoaded, setViolationsLoaded] = useState(false);
  const [violationsLoading, setViolationsLoading] = useState(false);
  const [violationsError, setViolationsError] = useState<string | null>(null);
  const violationsGuard = useLatestRequest();

  // 4. Folder grant action state
  const [folderBusy, setFolderBusy] = useState(false);
  const [confirmUpgradeFolderId, setConfirmUpgradeFolderId] = useState<
    string | null
  >(null);

  const refreshGuard = useLatestRequest();
  const modeLoadGuard = useLatestRequest();
  const rulesMutationSeqRef = useRef(0);
  const sandboxMutationSeqRef = useRef(0);
  const sandboxDirtyRef = useRef(false);
  const prevFoldersFingerprintRef = useRef<string | null>(null);

  const folderNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const grant of authorizedFolders) {
      map.set(grant.folder.id, grant.folder.name);
    }
    return map;
  }, [authorizedFolders]);

  const authorizedFolderIdSet = useMemo(
    () => new Set(authorizedFolders.map((g) => g.folder.id)),
    [authorizedFolders],
  );

  const report = useCallback(
    (ok: boolean, text: string) => {
      setBanner({ ok, text });
      onNotify?.(text);
    },
    [onNotify],
  );

  const loadPermissionMode = useCallback(async () => {
    const token = modeLoadGuard.next();
    setModeLoadError(null);
    try {
      const nextMode = await cliSecurity.getPermissionMode();
      if (!token.isCurrent()) return;
      setOfflineRuntime(false);
      setModeState(nextMode);
      setModeLoadError(null);
    } catch (err) {
      if (!token.isCurrent()) return;
      if (isOfflineRuntimeUnavailableError(err)) {
        setOfflineRuntime(true);
        return;
      }
      const msg = formatUserFacingError(err, '读取权限模式失败，请重试');
      setModeLoadError(msg);
      setBanner({ ok: false, text: msg });
    }
  }, [cliSecurity, modeLoadGuard]);

  const refreshAll = useCallback(
    async (options?: { readonly preserveSandboxDraft?: boolean }) => {
      const token = refreshGuard.next();
      const modeToken = modeLoadGuard.next();
      const startRulesSeq = rulesMutationSeqRef.current;
      const startSandboxSeq = sandboxMutationSeqRef.current;
      if (!options?.preserveSandboxDraft) {
        sandboxDirtyRef.current = false;
      }
      setLoading(true);
      try {
        const [nextMode, nextRules, nextSandbox] = await Promise.all([
          cliSecurity.getPermissionMode(),
          cliSecurity.listRules(),
          cliSecurity.getSandbox(),
        ]);
        if (!token.isCurrent()) return;
        if (modeToken.isCurrent()) {
          setOfflineRuntime(false);
          setModeState(nextMode);
          setModeLoadError(null);
        }
        if (rulesMutationSeqRef.current === startRulesSeq) {
          setRulesData(nextRules);
        }
        if (sandboxMutationSeqRef.current === startSandboxSeq) {
          setSandboxStatus(nextSandbox);
          if (!options?.preserveSandboxDraft || !sandboxDirtyRef.current) {
            setSandboxDraft(sandboxConfigToDraft(nextSandbox.configured));
            sandboxDirtyRef.current = false;
          }
        }
      } catch (err) {
        if (!token.isCurrent()) return;
        if (isOfflineRuntimeUnavailableError(err)) {
          setOfflineRuntime(true);
          return;
        }
        const msg = formatUserFacingError(
          err,
          '读取权限与沙箱配置失败，请稍后重试',
        );
        if (modeToken.isCurrent()) {
          setModeLoadError(msg);
        }
        setBanner({ ok: false, text: msg });
      } finally {
        if (token.isCurrent()) setLoading(false);
      }
    },
    [cliSecurity, modeLoadGuard, refreshGuard],
  );

  const loadViolations = useCallback(async () => {
    if (!cliBridges) return;
    const token = violationsGuard.next();
    setViolationsLoading(true);
    setViolationsError(null);
    try {
      const list = await cliBridges.listSandboxViolations();
      if (!token.isCurrent()) return;
      setViolations(list);
      setViolationsLoaded(true);
    } catch (err) {
      if (!token.isCurrent()) return;
      setViolationsError(formatUserFacingError(err, '读取沙箱拦截记录失败'));
    } finally {
      if (token.isCurrent()) setViolationsLoading(false);
    }
  }, [cliBridges, violationsGuard]);

  const hasLoadedOnceRef = useRef(false);

  useEffect(() => {
    if (!visible) return;
    if (!hasLoadedOnceRef.current) {
      hasLoadedOnceRef.current = true;
      sandboxDirtyRef.current = false;
      void refreshAll({ preserveSandboxDraft: false });
    } else {
      void refreshAll({ preserveSandboxDraft: true });
    }
  }, [visible, refreshAll]);

  // Sync rules and prune revoked folders from sandbox draft whenever authorized folders change,
  // including revocations performed while this mounted Advanced tab was hidden.
  const authorizedFoldersFingerprint = useMemo(
    () =>
      JSON.stringify(
        authorizedFolders.map(
          (f) => [f.folder.id, f.access, f.grantedAt] as const,
        ),
      ),
    [authorizedFolders],
  );

  useEffect(() => {
    if (prevFoldersFingerprintRef.current === null) {
      prevFoldersFingerprintRef.current = authorizedFoldersFingerprint;
      return;
    }
    if (prevFoldersFingerprintRef.current === authorizedFoldersFingerprint) {
      return;
    }
    prevFoldersFingerprintRef.current = authorizedFoldersFingerprint;

    setSandboxDraft((prev) => {
      if (!prev) return prev;
      const nextDenyRead = prev.denyReadFolderIds.filter((id) =>
        authorizedFolderIdSet.has(id),
      );
      const nextDenyWrite = prev.denyWriteFolderIds.filter((id) =>
        authorizedFolderIdSet.has(id),
      );
      if (
        nextDenyRead.length === prev.denyReadFolderIds.length &&
        nextDenyWrite.length === prev.denyWriteFolderIds.length
      ) {
        return prev;
      }
      return {
        ...prev,
        denyReadFolderIds: nextDenyRead,
        denyWriteFolderIds: nextDenyWrite,
      };
    });
    if (!visible) return;

    let cancelled = false;
    const startRulesSeq = rulesMutationSeqRef.current;
    const startSandboxSeq = sandboxMutationSeqRef.current;
    void Promise.all([cliSecurity.listRules(), cliSecurity.getSandbox()])
      .then(([nextRules, nextSandbox]) => {
        if (cancelled) return;
        if (rulesMutationSeqRef.current === startRulesSeq) {
          setRulesData(nextRules);
        }
        if (sandboxMutationSeqRef.current === startSandboxSeq) {
          setSandboxStatus(nextSandbox);
          if (!sandboxDirtyRef.current) {
            setSandboxDraft(sandboxConfigToDraft(nextSandbox.configured));
          }
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    visible,
    authorizedFoldersFingerprint,
    authorizedFolderIdSet,
    cliSecurity,
  ]);

  async function handleSelectMode(nextMode: CliPermissionMode) {
    if (savingMode) return;
    if (!modeState || modeLoadError) {
      report(false, '权限模式尚未加载完成，请稍后重试');
      return;
    }
    const token = modeLoadGuard.next();

    setSavingMode(true);
    try {
      const updated = await cliSecurity.setPermissionMode(nextMode);
      if (token.isCurrent()) {
        setModeState(updated);
        setModeLoadError(null);
      }
      onSecurityUpdated?.();
      report(
        true,
        updated.configured === updated.effective
          ? `全局权限模式已设为「${MODE_LABELS[updated.effective]}」`
          : `全局权限模式已保存为「${MODE_LABELS[updated.configured]}」（当前生效「${MODE_LABELS[updated.effective]}」）`,
      );
    } catch (err) {
      report(false, formatUserFacingError(err, '保存权限模式失败'));
    } finally {
      setSavingMode(false);
    }
  }

  function openCreateRuleEditor() {
    setRuleEditor({
      mode: 'create',
      expectedRevision: rulesData.revision,
      effect: 'allow',
      targetKind: 'tool',
      toolName: '',
      folderId: authorizedFolders[0]?.folder.id ?? '',
    });
  }

  function openEditRuleEditor(rule: CliPermissionRule) {
    if (!rule.editable) return;
    setRuleEditor({
      mode: 'edit',
      ruleId: rule.id,
      expectedRevision: rulesData.revision,
      staleConflict: false,
      effect: rule.effect,
      targetKind: rule.target.kind,
      toolName: rule.target.toolName,
      folderId:
        rule.target.kind === 'folder'
          ? rule.target.folderId
          : (authorizedFolders[0]?.folder.id ?? ''),
    });
  }

  async function handleSaveRule() {
    if (!ruleEditor || ruleBusy || ruleEditor.staleConflict) return;
    const trimmedTool = ruleEditor.toolName.trim();
    if (!trimmedTool) {
      report(false, '请填写要匹配的工具名称');
      return;
    }
    if (ruleEditor.targetKind === 'folder') {
      if (
        !ruleEditor.folderId ||
        !authorizedFolderIdSet.has(ruleEditor.folderId)
      ) {
        report(false, '请先选择一个已授权的文件夹');
        return;
      }
    }
    const ruleInput: CliPermissionRuleInput = {
      effect: ruleEditor.effect,
      target:
        ruleEditor.targetKind === 'folder'
          ? {
              kind: 'folder',
              toolName: trimmedTool,
              folderId: ruleEditor.folderId,
            }
          : { kind: 'tool', toolName: trimmedTool },
    };
    setRuleBusy(true);
    rulesMutationSeqRef.current += 1;
    try {
      const updated = await cliSecurity.changeRule(
        ruleEditor.mode === 'edit' && ruleEditor.ruleId
          ? {
              expectedRevision: ruleEditor.expectedRevision,
              kind: 'update',
              id: ruleEditor.ruleId,
              rule: ruleInput,
            }
          : {
              expectedRevision: ruleEditor.expectedRevision,
              kind: 'create',
              rule: ruleInput,
            },
      );
      rulesMutationSeqRef.current += 1;
      setRulesData(updated);
      setRuleEditor(null);
      onSecurityUpdated?.();
      report(
        true,
        ruleEditor.mode === 'edit' ? '权限规则已更新' : '已添加新的权限规则',
      );
    } catch (err) {
      if (isRevisionConflictError(err)) {
        const fresh = await cliSecurity.listRules().catch(() => undefined);
        if (fresh) setRulesData(fresh);
        setRuleEditor((prev) =>
          prev
            ? prev.mode === 'edit'
              ? { ...prev, staleConflict: true }
              : {
                  ...prev,
                  expectedRevision: fresh?.revision ?? prev.expectedRevision,
                }
            : prev,
        );
        report(
          false,
          '规则列表已在别处更新，已为你刷新最新规则，请核对后再保存',
        );
      } else {
        report(false, formatUserFacingError(err, '保存权限规则失败'));
      }
    } finally {
      setRuleBusy(false);
    }
  }

  async function handleDeleteRule(rule: CliPermissionRule) {
    if (!rule.editable || ruleBusy) return;
    setRuleBusy(true);
    rulesMutationSeqRef.current += 1;
    try {
      const updated = await cliSecurity.changeRule({
        expectedRevision: rulesData.revision,
        kind: 'delete',
        id: rule.id,
      });
      rulesMutationSeqRef.current += 1;
      setRulesData(updated);
      setConfirmDeleteRuleId(undefined);
      if (ruleEditor?.ruleId === rule.id) setRuleEditor(null);
      onSecurityUpdated?.();
      report(true, '已删除该权限规则');
    } catch (err) {
      if (isRevisionConflictError(err)) {
        const fresh = await cliSecurity.listRules().catch(() => undefined);
        if (fresh) setRulesData(fresh);
        report(false, '规则版本已变化，已刷新最新列表，请再次确认删除');
      } else {
        report(false, formatUserFacingError(err, '删除权限规则失败'));
      }
    } finally {
      setRuleBusy(false);
    }
  }

  function toggleSandboxFolderList(
    field: 'denyReadFolderIds' | 'denyWriteFolderIds',
    folderId: string,
  ) {
    sandboxDirtyRef.current = true;
    setSandboxDraft((prev) => {
      if (!prev) return prev;
      const current = prev[field];
      const exists = current.includes(folderId);
      return {
        ...prev,
        [field]: exists
          ? current.filter((id) => id !== folderId)
          : [...current, folderId],
      };
    });
  }

  async function handleSaveSandbox() {
    if (!sandboxDraft || savingSandbox) return;
    const parsedDomains = parseDeniedDomains(sandboxDraft.deniedDomainsText);
    if (parsedDomains.invalid) {
      report(
        false,
        `域名「${parsedDomains.invalid}」格式无效，可填域名、localhost、通配符或带端口地址（如 example.com、*.internal.local:8443）`,
      );
      return;
    }
    const validDenyRead = sandboxDraft.denyReadFolderIds.filter((id) =>
      authorizedFolderIdSet.has(id),
    );
    const validDenyWrite = sandboxDraft.denyWriteFolderIds.filter((id) =>
      authorizedFolderIdSet.has(id),
    );
    const config: CliSandboxConfig = {
      enabled: sandboxDraft.enabled,
      filesystem: {
        mode: sandboxDraft.fsMode,
        denyReadFolderIds: validDenyRead,
        denyWriteFolderIds: validDenyWrite,
      },
      network: {
        mode: sandboxDraft.networkMode,
        deniedDomains: parsedDomains.domains,
      },
      localAccess: sandboxDraft.localAccess,
    };
    setSavingSandbox(true);
    const mutationSeq = ++sandboxMutationSeqRef.current;
    try {
      const updated = await cliSecurity.configureSandbox(config);
      if (mutationSeq === sandboxMutationSeqRef.current) {
        sandboxDirtyRef.current = false;
        setSandboxStatus(updated);
        setSandboxDraft(sandboxConfigToDraft(updated.configured));
      }
      onSecurityUpdated?.();
      if (updated.state === 'enforced') {
        report(true, `沙箱配置已保存并生效（${updated.backend}）`);
      } else if (updated.state === 'disabled') {
        report(true, '沙箱配置已保存（当前未开启）');
      } else {
        report(true, `沙箱配置已保存，但当前系统未强制隔离：${updated.reason}`);
      }
    } catch (err) {
      report(false, formatUserFacingError(err, '保存沙箱配置失败'));
    } finally {
      setSavingSandbox(false);
    }
  }

  async function handleAddFolder() {
    if (!onChooseAndGrantFolder || folderBusy) return;
    setFolderBusy(true);
    try {
      await onChooseAndGrantFolder();
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleRemoveFolder(folderId: string) {
    if (!onRevokeFolder || folderBusy) return;
    setFolderBusy(true);
    try {
      await onRevokeFolder(folderId);
      setConfirmUpgradeFolderId((prev) => (prev === folderId ? null : prev));
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleChangeFolderAccess(
    grant: FolderGrant,
    nextAccess: FolderGrant['access'],
  ) {
    if (!onUpdateFolderAccess || folderBusy) return;
    setFolderBusy(true);
    try {
      const ok = await onUpdateFolderAccess(grant.folder, nextAccess);
      if (ok !== false) {
        setConfirmUpgradeFolderId(null);
        onSecurityUpdated?.();
      }
    } finally {
      setFolderBusy(false);
    }
  }

  const modeReady = !modeLoadError && Boolean(modeState);
  const isAdvancedModeSelected =
    modeState?.configured === 'acceptEdits' || modeState?.configured === 'off';
  const [advancedModesOpen, setAdvancedModesOpen] = useState(
    isAdvancedModeSelected,
  );
  const [violationsOpen, setViolationsOpen] = useState(false);

  useEffect(() => {
    if (isAdvancedModeSelected) {
      setAdvancedModesOpen(true);
    }
  }, [isAdvancedModeSelected]);

  return (
    <div className="account-center">
      <div className="tb-section-label">
        <span>权限、规则与沙箱</span>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={loading}
          onClick={() => void refreshAll({ preserveSandboxDraft: true })}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>{loading ? '刷新中…' : '刷新'}</span>
        </Button>
      </div>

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

      {/* 1. 权限模式 */}
      <div className="tb-card">
        <div className="account-card-head">
          <strong>
            <Shield className="size-3.5" aria-hidden="true" /> 权限模式
          </strong>
          <span className="ml-auto text-xs text-faint">全局生效</span>
        </div>

        <p className="account-hint">
          全局生效（适用于主对话与所有小程序），控制执行文件改动、命令或工具前是否先询问你确认。
        </p>

        {modeLoadError ? (
          <div className="account-banner" role="alert" data-tone="error">
            <span>{modeLoadError}</span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadPermissionMode()}
            >
              重试
            </Button>
          </div>
        ) : offlineRuntime && !modeState ? (
          <div
            className="account-banner"
            role="status"
            data-tone="info"
            data-testid="security-offline-hint"
          >
            <span>{COPY_GLOSSARY.offlineRuntimeCalmHint}</span>
          </div>
        ) : !modeReady || !modeState ? (
          <p className="account-hint">正在读取权限模式…</p>
        ) : (
          <>
            {modeState.configured !== modeState.effective && (
              <p className="account-hint">
                已配置「{MODE_LABELS[modeState.configured]}」，当前实际生效「
                {MODE_LABELS[modeState.effective]}」。
              </p>
            )}
            <div
              className="security-mode-grid"
              role="radiogroup"
              aria-label="常用权限模式"
            >
              {COMMON_MODES.map((item) => {
                const active = modeState.configured === item.id;
                return (
                  <Button
                    key={item.id}
                    variant="secondary"
                    className="security-mode-item h-auto min-h-12 w-full flex-col items-start justify-center gap-0.5 px-3 py-2 text-left whitespace-normal aria-[pressed=true]:border-foreground aria-[pressed=true]:bg-card"
                    aria-pressed={active}
                    disabled={savingMode}
                    onClick={() => void handleSelectMode(item.id)}
                  >
                    <strong className="text-sm text-foreground">
                      {item.label}
                    </strong>
                    <span className="text-xs font-normal text-muted-foreground">
                      {item.desc}
                    </span>
                  </Button>
                );
              })}
            </div>

            <Collapsible
              open={advancedModesOpen}
              onOpenChange={setAdvancedModesOpen}
              className="mt-1"
            >
              <CollapsibleTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start px-1 text-faint"
                >
                  <ChevronRight
                    className={cn(
                      'size-3.5 transition-transform',
                      advancedModesOpen && 'rotate-90',
                    )}
                    aria-hidden="true"
                  />
                  <span>高级模式（自动接受编辑 / 关闭自动拦截）</span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="mt-1.5">
                <div className="security-mode-grid">
                  {ADVANCED_MODES.map((item) => {
                    const active = modeState.configured === item.id;
                    return (
                      <Button
                        key={item.id}
                        variant="secondary"
                        className="security-mode-item h-auto min-h-12 w-full flex-col items-start justify-center gap-0.5 px-3 py-2 text-left whitespace-normal aria-[pressed=true]:border-foreground aria-[pressed=true]:bg-card"
                        aria-pressed={active}
                        disabled={savingMode}
                        onClick={() => void handleSelectMode(item.id)}
                      >
                        <strong className="text-sm text-foreground">
                          {item.label}
                        </strong>
                        <span className="text-xs font-normal text-muted-foreground">
                          {item.desc}
                        </span>
                      </Button>
                    );
                  })}
                </div>
              </CollapsibleContent>
            </Collapsible>
          </>
        )}
      </div>

      {/* 2. 持久权限规则 */}
      <div className="tb-card">
        <div className="account-card-head">
          <strong>持久化权限规则</strong>
          <Button
            variant="secondary"
            size="sm"
            className="ml-auto"
            disabled={ruleBusy}
            onClick={openCreateRuleEditor}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>新增规则</span>
          </Button>
        </div>
        <p className="account-hint">
          审批卡片点击「始终允许」会自动记在这里；受管规则为只读，无法修改或删除。
        </p>

        {rulesData.rules.length === 0 ? (
          <p className="account-hint text-faint">还没有持久化规则。</p>
        ) : (
          <div className="provider-list">
            {rulesData.rules.map((rule) => {
              const folderLabel =
                rule.target.kind === 'folder'
                  ? (folderNameById.get(rule.target.folderId) ??
                    rule.target.folderId)
                  : undefined;
              return (
                <div key={rule.id} className="provider-item">
                  <div className="provider-item-head">
                    <span className="rule-effect" data-effect={rule.effect}>
                      {EFFECT_LABELS[rule.effect]}
                    </span>
                    <strong className="truncate text-sm text-foreground">
                      {rule.target.toolName}
                    </strong>
                    <span className="ml-auto text-xs text-faint">
                      {SOURCE_LABELS[rule.source]}
                    </span>
                  </div>
                  <span className="truncate text-xs text-muted-foreground">
                    {folderLabel
                      ? `限定文件夹：@${folderLabel}`
                      : '适用范围：全部位置'}
                    {!rule.editable ? ' · 只读' : ''}
                  </span>
                  {rule.editable && (
                    <div className="account-actions">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={ruleBusy}
                        onClick={() => openEditRuleEditor(rule)}
                      >
                        编辑
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        disabled={ruleBusy}
                        onClick={() => setConfirmDeleteRuleId(rule.id)}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        <span>删除</span>
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {ruleEditor && (
          <div className="provider-editor">
            <div className="account-card-head">
              <strong>
                {ruleEditor.mode === 'create' ? '新增权限规则' : '编辑权限规则'}
              </strong>
              <Button
                variant="ghost"
                size="icon-xs"
                className="ml-auto"
                aria-label="关闭规则表单"
                onClick={() => setRuleEditor(null)}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>

            {ruleEditor.staleConflict && (
              <div className="account-banner" role="alert" data-tone="error">
                <span>规则列表已在别处变更，请加载最新规则后再编辑。</span>
                {ruleEditor.ruleId && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const latest = rulesData.rules.find(
                        (r) => r.id === ruleEditor.ruleId,
                      );
                      if (latest?.editable) openEditRuleEditor(latest);
                      else setRuleEditor(null);
                    }}
                  >
                    加载最新规则
                  </Button>
                )}
              </div>
            )}

            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-muted-foreground">
                规则动作
              </span>
              <Select
                value={ruleEditor.effect}
                disabled={ruleBusy || ruleEditor.staleConflict}
                onValueChange={(next) =>
                  setRuleEditor((prev) =>
                    prev
                      ? {
                          ...prev,
                          effect: next as CliPermissionRuleEffect,
                        }
                      : prev,
                  )
                }
              >
                <SelectTrigger size="sm" aria-label="规则动作" className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="allow">允许（直接放行）</SelectItem>
                  <SelectItem value="ask">询问（每次弹窗确认）</SelectItem>
                  <SelectItem value="deny">拒绝（禁止执行）</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>工具名称</span>
              <input
                type="text"
                className="tb-input h-8 text-xs"
                placeholder="例如 bash、write_file、edit_file"
                value={ruleEditor.toolName}
                disabled={ruleBusy || ruleEditor.staleConflict}
                onChange={(e) =>
                  setRuleEditor((prev) =>
                    prev ? { ...prev, toolName: e.target.value } : prev,
                  )
                }
              />
            </label>

            <div className="flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-muted-foreground">
                限定范围
              </span>
              <Select
                value={ruleEditor.targetKind}
                disabled={ruleBusy || ruleEditor.staleConflict}
                onValueChange={(next) =>
                  setRuleEditor((prev) =>
                    prev
                      ? {
                          ...prev,
                          targetKind: next as 'tool' | 'folder',
                          folderId:
                            prev.folderId ||
                            authorizedFolders[0]?.folder.id ||
                            '',
                        }
                      : prev,
                  )
                }
              >
                <SelectTrigger size="sm" aria-label="限定范围" className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="tool">全部位置</SelectItem>
                  <SelectItem value="folder">指定已授权文件夹</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {ruleEditor.targetKind === 'folder' &&
              (authorizedFolders.length > 0 ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium text-muted-foreground">
                    已授权文件夹
                  </span>
                  <Select
                    value={
                      ruleEditor.folderId ||
                      authorizedFolders[0]?.folder.id ||
                      ''
                    }
                    disabled={ruleBusy || ruleEditor.staleConflict}
                    onValueChange={(next) =>
                      setRuleEditor((prev) =>
                        prev ? { ...prev, folderId: next } : prev,
                      )
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label="已授权文件夹"
                      className="w-48"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      {authorizedFolders.map((grant) => (
                        <SelectItem
                          key={grant.folder.id}
                          value={grant.folder.id}
                        >
                          @{grant.folder.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <p className="account-hint">
                  还没有已授权的文件夹，请先在下方授权文件夹后再按目录创建规则。
                </p>
              ))}

            <div className="account-actions justify-end">
              <Button
                variant="ghost"
                size="sm"
                disabled={ruleBusy}
                onClick={() => setRuleEditor(null)}
              >
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={
                  ruleBusy ||
                  ruleEditor.staleConflict ||
                  !ruleEditor.toolName.trim() ||
                  (ruleEditor.targetKind === 'folder' && !ruleEditor.folderId)
                }
                onClick={() => void handleSaveRule()}
              >
                {ruleBusy ? '保存中…' : '保存规则'}
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* 3. 已授权文件夹（仅在未独立分组展示时显示） */}
      {showFolders && (
        <div className="tb-card">
          <div className="account-card-head">
            <strong>已授权文件夹</strong>
            {onChooseAndGrantFolder && (
              <Button
                variant="secondary"
                size="sm"
                className="ml-auto"
                disabled={folderBusy}
                onClick={() => void handleAddFolder()}
              >
                <FolderPlus className="size-3.5" aria-hidden="true" />
                <span>授权文件夹</span>
              </Button>
            )}
          </div>
          {authorizedFolders.length === 0 ? (
            <p className="account-hint">
              还没有已授权的文件夹，可通过上方按钮或直接拖入目录授权。
            </p>
          ) : (
            <div className="provider-list">
              {authorizedFolders.map((grant) => {
                const shortTag = grant.folder.id
                  .replace(/^folder-/u, '')
                  .slice(0, 6);
                return (
                  <div className="provider-item" key={grant.folder.id}>
                    <div className="provider-item-head">
                      <strong className="truncate text-sm text-foreground">
                        @{grant.folder.name} · {shortTag}
                      </strong>
                      <Badge variant="secondary">
                        {grant.access === 'read-write' ? '读写' : '只读'}
                      </Badge>
                      <span className="ml-auto text-xs text-faint">
                        {grant.grantedAt.slice(0, 10)}
                      </span>
                    </div>
                    <div className="account-actions">
                      {onUpdateFolderAccess &&
                        (grant.access === 'read' ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={folderBusy}
                            onClick={() =>
                              setConfirmUpgradeFolderId(grant.folder.id)
                            }
                          >
                            升级为读写
                          </Button>
                        ) : (
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={folderBusy}
                            onClick={() =>
                              void handleChangeFolderAccess(grant, 'read')
                            }
                          >
                            改为只读
                          </Button>
                        ))}
                      {onRevokeFolder && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
                          disabled={folderBusy}
                          onClick={() =>
                            void handleRemoveFolder(grant.folder.id)
                          }
                        >
                          撤销
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 4. 跨平台诚实系统级沙箱 */}
      <div className="tb-card">
        <div className="account-card-head">
          <strong>系统级沙箱</strong>
          {sandboxStatus && (
            <span
              className="ml-auto sandbox-pill"
              data-state={sandboxStatus.state}
            >
              {sandboxStatus.state === 'enforced' ? (
                <>
                  <ShieldCheck className="size-3" aria-hidden="true" />
                  <span>已生效（{sandboxStatus.backend}）</span>
                </>
              ) : sandboxStatus.state === 'disabled' ? (
                <>
                  <ShieldOff className="size-3" aria-hidden="true" />
                  <span>未开启</span>
                </>
              ) : (
                <>
                  <ShieldAlert className="size-3" aria-hidden="true" />
                  <span>
                    {sandboxStatus.state === 'unsupported'
                      ? '当前系统不支持'
                      : sandboxStatus.state === 'unavailable'
                        ? '当前不可用'
                        : '准备中'}
                  </span>
                </>
              )}
            </span>
          )}
        </div>
        <p className="account-hint">
          沙箱由操作系统限制文件读写与网络访问，与上方权限模式相互独立。
        </p>

        {sandboxStatus &&
          (sandboxStatus.state === 'unsupported' ||
            sandboxStatus.state === 'unavailable' ||
            sandboxStatus.state === 'pending') && (
            <div className="account-banner" role="status" data-tone="error">
              <span>
                {sandboxStatus.reason}
                {sandboxStatus.configured.enabled
                  ? '（你的偏好配置已保存，但当前系统不会执行操作系统级强制隔离。）'
                  : ''}
              </span>
            </div>
          )}

        {sandboxDraft && (
          <>
            <label className="account-check">
              <input
                type="checkbox"
                checked={sandboxDraft.enabled}
                disabled={savingSandbox}
                onChange={(e) => {
                  sandboxDirtyRef.current = true;
                  const enabled = e.target.checked;
                  setSandboxDraft((prev) =>
                    prev ? { ...prev, enabled } : prev,
                  );
                }}
              />
              <span>
                启用系统级沙箱
                {sandboxStatus?.state === 'unsupported'
                  ? '（当前系统不支持强制隔离）'
                  : ''}
              </span>
            </label>

            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-foreground">文件访问范围</span>
              <Select
                value={sandboxDraft.fsMode}
                disabled={savingSandbox}
                onValueChange={(next) => {
                  sandboxDirtyRef.current = true;
                  const fsMode = next as CliSandboxFilesystemMode;
                  setSandboxDraft((prev) =>
                    prev ? { ...prev, fsMode } : prev,
                  );
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="文件访问范围"
                  className="w-52"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {FS_MODE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.id} value={opt.id}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {authorizedFolders.length > 0 && (
              <>
                <div className="sandbox-folder-group">
                  <span className="text-xs text-faint">
                    禁止读取的已授权文件夹
                  </span>
                  <div className="sandbox-folder-checks">
                    {authorizedFolders.map((grant) => (
                      <label
                        key={`deny-read-${grant.folder.id}`}
                        className="account-check"
                      >
                        <input
                          type="checkbox"
                          checked={sandboxDraft.denyReadFolderIds.includes(
                            grant.folder.id,
                          )}
                          disabled={savingSandbox}
                          onChange={() =>
                            toggleSandboxFolderList(
                              'denyReadFolderIds',
                              grant.folder.id,
                            )
                          }
                        />
                        <span>@{grant.folder.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="sandbox-folder-group">
                  <span className="text-xs text-faint">
                    禁止写入的已授权文件夹
                  </span>
                  <div className="sandbox-folder-checks">
                    {authorizedFolders.map((grant) => (
                      <label
                        key={`deny-write-${grant.folder.id}`}
                        className="account-check"
                      >
                        <input
                          type="checkbox"
                          checked={sandboxDraft.denyWriteFolderIds.includes(
                            grant.folder.id,
                          )}
                          disabled={savingSandbox}
                          onChange={() =>
                            toggleSandboxFolderList(
                              'denyWriteFolderIds',
                              grant.folder.id,
                            )
                          }
                        />
                        <span>@{grant.folder.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </>
            )}

            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-foreground">网络策略</span>
              <Select
                value={sandboxDraft.networkMode}
                disabled={savingSandbox}
                onValueChange={(next) => {
                  sandboxDirtyRef.current = true;
                  const networkMode = next as CliSandboxNetworkMode;
                  setSandboxDraft((prev) =>
                    prev ? { ...prev, networkMode } : prev,
                  );
                }}
              >
                <SelectTrigger size="sm" aria-label="网络策略" className="w-52">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="deny">拒绝外网访问</SelectItem>
                  <SelectItem value="allow_all">允许外网访问</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              <span>禁止访问域名</span>
              <input
                type="text"
                className="tb-input h-8 text-xs"
                placeholder="逗号分隔，例如 example.com, localhost:8080, *.internal.local:8443"
                value={sandboxDraft.deniedDomainsText}
                disabled={savingSandbox}
                onChange={(e) => {
                  sandboxDirtyRef.current = true;
                  const deniedDomainsText = e.target.value;
                  setSandboxDraft((prev) =>
                    prev ? { ...prev, deniedDomainsText } : prev,
                  );
                }}
              />
            </label>

            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-foreground">本机服务访问</span>
              <Select
                value={sandboxDraft.localAccess}
                disabled={savingSandbox}
                onValueChange={(next) => {
                  sandboxDirtyRef.current = true;
                  const localAccess = next as 'open' | 'restricted';
                  setSandboxDraft((prev) =>
                    prev ? { ...prev, localAccess } : prev,
                  );
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="本机服务访问"
                  className="w-52"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="restricted">
                    受限（仅限必要本机服务）
                  </SelectItem>
                  <SelectItem value="open">允许访问本机其他服务</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="account-actions justify-end">
              <Button
                variant="secondary"
                size="sm"
                disabled={savingSandbox}
                onClick={() => void handleSaveSandbox()}
              >
                {savingSandbox ? '保存中…' : '保存沙箱配置'}
              </Button>
            </div>
          </>
        )}

        {cliBridges && (
          <Collapsible
            open={violationsOpen}
            onOpenChange={(open) => {
              setViolationsOpen(open);
              if (open && !violationsLoaded && !violationsLoading) {
                void loadViolations();
              }
            }}
            className="mt-1"
          >
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-start px-1 text-faint"
              >
                <ChevronRight
                  className={cn(
                    'size-3.5 transition-transform',
                    violationsOpen && 'rotate-90',
                  )}
                  aria-hidden="true"
                />
                <span>
                  最近拦截记录
                  {violationsLoaded ? `（${violations.length}）` : ''}
                </span>
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="mt-1.5">
              <div className="candidate-box">
                <div className="account-card-head">
                  <span className="text-xs text-muted-foreground">
                    仅展示脱敏类别与时间，不含本机路径
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto"
                    disabled={violationsLoading}
                    onClick={() => void loadViolations()}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    <span>{violationsLoading ? '刷新中…' : '刷新'}</span>
                  </Button>
                </div>
                {violationsError ? (
                  <span className="text-xs text-destructive">
                    {violationsError}
                  </span>
                ) : violations.length === 0 ? (
                  <span className="text-xs text-muted-foreground">
                    暂无沙箱拦截记录。
                  </span>
                ) : (
                  <div className="provider-list">
                    {violations.map((v) => (
                      <div key={v.sequence} className="account-row">
                        <Badge variant="secondary">
                          {VIOLATION_OP_LABELS[v.operation]}
                        </Badge>
                        <span className="text-xs text-muted-foreground">
                          {VIOLATION_TARGET_LABELS[v.target]} ·{' '}
                          {VIOLATION_SOURCE_LABELS[v.source]} ·{' '}
                          {new Date(v.timestampMs).toLocaleTimeString('zh-CN', {
                            hour12: false,
                          })}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>

      {(() => {
        const ruleTarget = confirmDeleteRuleId
          ? rulesData.rules.find((r) => r.id === confirmDeleteRuleId)
          : undefined;
        const folderTarget = confirmUpgradeFolderId
          ? authorizedFolders.find(
              (f) => f.folder.id === confirmUpgradeFolderId,
            )
          : undefined;
        const formatShortId = (folderId: string) =>
          folderId.replace(/^folder-/u, '').slice(0, 6);
        const ruleScopeDesc = ruleTarget
          ? ruleTarget.target.kind === 'folder'
            ? `限定文件夹：@${folderNameById.get(ruleTarget.target.folderId) ?? ruleTarget.target.folderId} (#${formatShortId(ruleTarget.target.folderId)})`
            : '适用范围：全部位置'
          : '';
        return (
          <>
            <ConfirmAlertDialog
              open={Boolean(ruleTarget)}
              onOpenChange={(open) => {
                if (!open) setConfirmDeleteRuleId(undefined);
              }}
              title="确认删除权限规则？"
              description={
                ruleTarget
                  ? `将删除针对「${ruleTarget.target.toolName}」的持久化权限规则（${EFFECT_LABELS[ruleTarget.effect]} · 来源：${SOURCE_LABELS[ruleTarget.source]} · ${ruleScopeDesc}）。`
                  : ''
              }
              confirmLabel="确认删除"
              destructive
              busy={ruleBusy}
              onConfirm={() => {
                if (ruleTarget) return handleDeleteRule(ruleTarget);
                return undefined;
              }}
            />
            <ConfirmAlertDialog
              open={Boolean(folderTarget)}
              onOpenChange={(open) => {
                if (!open) setConfirmUpgradeFolderId(null);
              }}
              title="确认升级为读写授权？"
              description={
                folderTarget
                  ? `升级后，Bunny 与后台任务将可以在「@${folderTarget.folder.name} (#${formatShortId(folderTarget.folder.id)})」中直接修改文件。`
                  : ''
              }
              confirmLabel="确认升级读写"
              destructive={false}
              busy={folderBusy}
              onConfirm={() => {
                if (folderTarget) {
                  return handleChangeFolderAccess(folderTarget, 'read-write');
                }
                return undefined;
              }}
            />
          </>
        );
      })()}
    </div>
  );
}
