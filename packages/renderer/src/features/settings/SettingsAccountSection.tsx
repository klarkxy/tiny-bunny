import type {
  CliAccountBridge,
  ModelRef,
  ModelSettings,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CliAccountPanel } from '@/CliAccountPanel';

const MODEL_ROLES = {
  bunny: 'Bunny · 主对话',
  worker: 'Worker · 后台任务',
  planner: 'Planner · 规划',
  detail: 'MiniApp · 专属 Agent',
} as const;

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

  function renderRoleModelSelect(k: keyof typeof MODEL_ROLES) {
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
      <div key={k} data-role-model={k}>
        <label>
          {MODEL_ROLES[k]}
          <select
            aria-label={MODEL_ROLES[k]}
            value={currentValue}
            onChange={(e) => {
              const next = e.target.value;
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
            {k === 'detail' && (
              <option value="inherit">
                跟随 Worker{workerModel ? `（${workerModel}）` : ''}
              </option>
            )}
            {isInvalidRef && currentRef && (
              <option value={currentValue}>
                已失效：{currentRef.modelId}（{currentRef.providerId}）
              </option>
            )}
            {runnableProviders.length > 1
              ? runnableProviders.map((p) => (
                  <optgroup key={p.id} label={p.name}>
                    {p.models.map((modelId) => (
                      <option
                        key={encodeModelRef({ providerId: p.id, modelId })}
                        value={encodeModelRef({ providerId: p.id, modelId })}
                      >
                        {modelId}
                      </option>
                    ))}
                  </optgroup>
                ))
              : (() => {
                  const onlyProvider = runnableProviders[0];
                  return onlyProvider?.models.map((modelId) => (
                    <option
                      key={encodeModelRef({
                        providerId: onlyProvider.id,
                        modelId,
                      })}
                      value={encodeModelRef({
                        providerId: onlyProvider.id,
                        modelId,
                      })}
                    >
                      {modelId}
                    </option>
                  ));
                })()}
          </select>
        </label>
        {isInvalidRef && (
          <small
            style={{ display: 'block', color: 'var(--rose)', marginTop: 2 }}
          >
            当前模型不可用或来源已移除，请重新选择可用模型。
          </small>
        )}
      </div>
    );
  }

  return (
    <section data-testid="settings-section-account">
      <h3>账号与模型</h3>
      <p className="account-hint" style={{ marginTop: 4 }}>
        模型来源与各角色分工（包括规划模型 Planner）统一在这里配置。
      </p>

      {cliAccount ? (
        <div style={{ marginTop: 10 }}>
          <CliAccountPanel
            cliAccount={cliAccount}
            visible={visible}
            activeConversationId={activeConversationId}
            showAdvisor={false}
            modelsRefreshSeq={accountModelsRefreshSeq}
            onNotify={onNotify}
            onAccountUpdated={handleAccountUpdated}
          />
        </div>
      ) : (
        <p className="account-hint" style={{ marginTop: 8 }}>
          账号与模型来源服务暂不可用，请确认 Core 处于在线运行状态。
        </p>
      )}

      <div style={{ marginTop: 14 }}>
        <small style={{ display: 'block', marginBottom: 6 }}>
          角色分工模型
        </small>
        {runnableProviders.length === 0 && (
          <p className="account-hint" style={{ marginBottom: 6 }}>
            当前尚无可用模型来源，请先在上方登录 MiniMax/Codex、填入 API
            密钥或添加自定义端点。
          </p>
        )}
        {ALL_MODEL_ROLES.map((role) => renderRoleModelSelect(role))}
      </div>
    </section>
  );
}
