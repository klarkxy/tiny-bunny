import type {
  CliAccountBridge,
  ModelRef,
  ModelSettings,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CliAccountPanel } from '@/CliAccountPanel';
import { SettingRow } from '@/components/blocks';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const MODEL_ROLES = {
  bunny: 'Bunny · 主对话',
  worker: 'Worker · 后台任务',
  planner: 'Planner · 规划',
  detail: 'MiniApp · 专属 Agent',
} as const;

const MODEL_ROLE_DESCRIPTIONS: Record<keyof typeof MODEL_ROLES, string> = {
  bunny: '理解需求、分派任务与汇报',
  worker: '后台动手执行具体任务',
  planner: '复杂任务先调研、拆方案（只读）',
  detail: '陪你在小程序中细磨与施工',
};

const ALL_MODEL_ROLES: readonly (keyof typeof MODEL_ROLES)[] = [
  'bunny',
  'worker',
  'planner',
  'detail',
];

function encodeModelRef(ref: ModelRef): string {
  return `${encodeURIComponent(ref.providerId)}:${encodeURIComponent(ref.modelId)}`;
}

function decodeModelRef(raw: string): ModelRef | undefined {
  const sep = raw.indexOf(':');
  if (sep <= 0) return undefined;
  try {
    const providerId = decodeURIComponent(raw.slice(0, sep));
    const modelId = decodeURIComponent(raw.slice(sep + 1));
    if (!providerId || !modelId) return undefined;
    return { providerId, modelId };
  } catch {
    return undefined;
  }
}

export interface SettingsAccountSectionProps {
  readonly visible: boolean;
  readonly settings: SettingsData;
  readonly cliAccount?: CliAccountBridge;
  readonly activeConversationId?: string;
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  readonly onNotify?: (message: string) => void;
  readonly onAccountUpdated?: () =>
    | Promise<SettingsData | undefined>
    | undefined;
}

export function SettingsAccountSection({
  visible,
  settings,
  cliAccount,
  activeConversationId,
  onChange,
  onNotify,
  onAccountUpdated,
}: SettingsAccountSectionProps) {
  const runnableProviders = useMemo(
    () =>
      settings.models.providers.filter(
        (p) => p.keyConfigured && p.models.length > 0,
      ),
    [settings.models.providers],
  );
  const knownModelKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const p of runnableProviders) {
      for (const modelId of p.models) {
        keys.add(encodeModelRef({ providerId: p.id, modelId }));
      }
    }
    return keys;
  }, [runnableProviders]);

  const [accountModelsRefreshSeq, setAccountModelsRefreshSeq] = useState(0);
  const [optimisticRoles, setOptimisticRoles] = useState<ModelSettings | null>(
    null,
  );
  const latestRolesRef = useRef<ModelSettings>(settings.models.roles);
  const pendingRoleOpsRef = useRef(0);
  const rolesCommitChainRef = useRef<Promise<void>>(Promise.resolve());
  const accountRefreshFailedRef = useRef(false);
  const mountedEpochRef = useRef(1);

  useEffect(() => {
    const epoch = ++mountedEpochRef.current;
    if (!visible) {
      pendingRoleOpsRef.current = 0;
      setOptimisticRoles(null);
    }
    return () => {
      if (mountedEpochRef.current === epoch) {
        mountedEpochRef.current += 1;
      }
    };
  }, [visible]);

  useEffect(() => {
    if (pendingRoleOpsRef.current === 0) {
      latestRolesRef.current = settings.models.roles;
      setOptimisticRoles(null);
    }
  }, [settings.models.roles]);

  const effectiveRoles = optimisticRoles ?? settings.models.roles;
  const workerModel = effectiveRoles.worker.modelId;

  const handleAccountUpdated = useCallback(() => {
    if (!onAccountUpdated) return;
    const capturedEpoch = mountedEpochRef.current;
    pendingRoleOpsRef.current += 1;
    rolesCommitChainRef.current = rolesCommitChainRef.current
      .catch(() => undefined)
      .then(async () => {
        if (mountedEpochRef.current !== capturedEpoch) return;
        const refreshed = await onAccountUpdated();
        if (mountedEpochRef.current !== capturedEpoch) return;
        if (
          refreshed &&
          typeof refreshed === 'object' &&
          'models' in refreshed
        ) {
          accountRefreshFailedRef.current = false;
          latestRolesRef.current = refreshed.models.roles;
          setOptimisticRoles(refreshed.models.roles);
        } else {
          accountRefreshFailedRef.current = true;
        }
      })
      .finally(() => {
        if (mountedEpochRef.current !== capturedEpoch) return;
        pendingRoleOpsRef.current = Math.max(0, pendingRoleOpsRef.current - 1);
        if (pendingRoleOpsRef.current === 0) {
          setOptimisticRoles(null);
        }
      });
  }, [onAccountUpdated]);

  const enqueueRoleModelPatch = useCallback(
    (
      roleKey: keyof typeof MODEL_ROLES,
      patch: (prev: ModelSettings) => ModelSettings,
    ) => {
      if (!onChange) return;
      const capturedEpoch = mountedEpochRef.current;
      pendingRoleOpsRef.current += 1;
      rolesCommitChainRef.current = rolesCommitChainRef.current
        .catch(() => undefined)
        .then(async () => {
          if (mountedEpochRef.current !== capturedEpoch) return;
          if (accountRefreshFailedRef.current && onAccountUpdated) {
            const refreshed = await onAccountUpdated();
            if (mountedEpochRef.current !== capturedEpoch) return;
            if (
              refreshed &&
              typeof refreshed === 'object' &&
              'models' in refreshed
            ) {
              accountRefreshFailedRef.current = false;
              latestRolesRef.current = refreshed.models.roles;
            } else {
              onNotify?.('未能确认最新全局模型设置，请稍后重试角色修改');
              return;
            }
          }
          const prevRoles = latestRolesRef.current;
          const nextRoles = patch(prevRoles);
          const bunnyChanged =
            roleKey === 'bunny' &&
            (prevRoles.bunny.providerId !== nextRoles.bunny.providerId ||
              prevRoles.bunny.modelId !== nextRoles.bunny.modelId);
          latestRolesRef.current = nextRoles;
          setOptimisticRoles(nextRoles);
          const ok = await onChange({ kind: 'models', roles: nextRoles });
          if (mountedEpochRef.current !== capturedEpoch) return;
          if (ok === false) {
            latestRolesRef.current = prevRoles;
            setOptimisticRoles(prevRoles);
            return;
          }
          if (bunnyChanged) {
            setAccountModelsRefreshSeq((seq) => seq + 1);
          }
        })
        .finally(() => {
          if (mountedEpochRef.current !== capturedEpoch) return;
          pendingRoleOpsRef.current = Math.max(
            0,
            pendingRoleOpsRef.current - 1,
          );
          if (pendingRoleOpsRef.current === 0) {
            setOptimisticRoles(null);
          }
        });
    },
    [onChange, onAccountUpdated, onNotify],
  );

  function renderRoleModelRow(k: keyof typeof MODEL_ROLES) {
    const currentRef =
      k === 'detail'
        ? effectiveRoles.detail.inheritWorker
          ? undefined
          : effectiveRoles.detail.model
        : effectiveRoles[k];
    const currentValue = currentRef ? encodeModelRef(currentRef) : 'inherit';
    const isInvalidRef = Boolean(
      currentRef && !knownModelKeys.has(currentValue),
    );
    return (
      <div
        key={k}
        data-role-model={k}
        className="border-b border-border last:border-b-0"
      >
        <SettingRow
          label={MODEL_ROLES[k]}
          description={
            isInvalidRef ? (
              <span className="text-destructive">
                当前模型不可用或来源已移除，请重新选择可用模型。
              </span>
            ) : (
              MODEL_ROLE_DESCRIPTIONS[k]
            )
          }
          className="border-b-0"
          control={
            <Select
              value={currentValue}
              onValueChange={(next) => {
                if (k === 'detail') {
                  if (next === 'inherit') {
                    enqueueRoleModelPatch('detail', (prev) => ({
                      ...prev,
                      detail: { inheritWorker: true },
                    }));
                  } else {
                    const decoded = decodeModelRef(next);
                    if (decoded) {
                      enqueueRoleModelPatch('detail', (prev) => ({
                        ...prev,
                        detail: { inheritWorker: false, model: decoded },
                      }));
                    }
                  }
                  return;
                }
                const decoded = decodeModelRef(next);
                if (!decoded) return;
                enqueueRoleModelPatch(k, (prev) => ({ ...prev, [k]: decoded }));
              }}
            >
              <SelectTrigger
                aria-label={MODEL_ROLES[k]}
                className="w-48 max-w-56"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {k === 'detail' && (
                  <SelectItem value="inherit">
                    跟随 Worker{workerModel ? `（${workerModel}）` : ''}
                  </SelectItem>
                )}
                {isInvalidRef && currentRef && (
                  <SelectItem value={currentValue}>
                    已失效：{currentRef.modelId}（{currentRef.providerId}）
                  </SelectItem>
                )}
                {runnableProviders.length > 1
                  ? runnableProviders.map((p) => (
                      <SelectGroup key={p.id}>
                        <SelectLabel>{p.name}</SelectLabel>
                        {p.models.map((modelId) => {
                          const encoded = encodeModelRef({
                            providerId: p.id,
                            modelId,
                          });
                          return (
                            <SelectItem key={encoded} value={encoded}>
                              {modelId}
                            </SelectItem>
                          );
                        })}
                      </SelectGroup>
                    ))
                  : (() => {
                      const onlyProvider = runnableProviders[0];
                      return onlyProvider?.models.map((modelId) => {
                        const encoded = encodeModelRef({
                          providerId: onlyProvider.id,
                          modelId,
                        });
                        return (
                          <SelectItem key={encoded} value={encoded}>
                            {modelId}
                          </SelectItem>
                        );
                      });
                    })()}
              </SelectContent>
            </Select>
          }
        />
      </div>
    );
  }

  return (
    <section data-testid="settings-section-account">
      <h4 className="tb-page-title">账号与模型</h4>
      <p className="tb-page-lead">
        模型来源与各角色分工（包括规划模型 Planner）统一在这里配置。
      </p>

      {cliAccount ? (
        <CliAccountPanel
          cliAccount={cliAccount}
          visible={visible}
          activeConversationId={activeConversationId}
          showAdvisor={false}
          modelsRefreshSeq={accountModelsRefreshSeq}
          onNotify={onNotify}
          onAccountUpdated={handleAccountUpdated}
        />
      ) : (
        <div className="tb-card">
          <p className="account-hint">
            账号与模型来源服务暂不可用，请确认 Core 处于在线运行状态。
          </p>
        </div>
      )}

      <div className="tb-section-label">角色分工模型</div>
      {runnableProviders.length === 0 && (
        <p className="account-hint mb-2">
          当前尚无可用模型来源，请先在上方登录 MiniMax/Codex、填入 API
          密钥或添加自定义端点。
        </p>
      )}
      <div className="tb-rows">
        {ALL_MODEL_ROLES.map((role) => renderRoleModelRow(role))}
      </div>
    </section>
  );
}
