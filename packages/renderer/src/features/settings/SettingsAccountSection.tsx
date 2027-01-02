import type {
  CliAccountBridge,
  ModelRef,
  ModelSettings,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { ChevronDown } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CliAccountPanel } from '@/CliAccountPanel';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  COPY_GLOSSARY,
  MODEL_ROLE_DESCRIPTIONS,
  MODEL_ROLE_LABELS,
  SERVICE_NAME,
} from '@/lib/copy';
import { ModelPicker } from './ModelPicker';

const ALL_MODEL_ROLES: readonly (keyof typeof MODEL_ROLE_LABELS)[] = [
  'bunny',
  'worker',
  'planner',
  'detail',
];

function encodeModelRef(ref: ModelRef): string {
  return `${encodeURIComponent(ref.providerId)}:${encodeURIComponent(ref.modelId)}`;
}

type Role = keyof ModelSettings;

function explicitRole(roles: ModelSettings, role: Role) {
  if (role !== 'detail') return roles[role];
  return roles.detail.inheritWorker ? undefined : roles.detail.model;
}

export function planRoleFallback({
  roles,
  providers,
  fallbackModel,
}: SettingsData['models']) {
  const available = new Set(
    providers
      .filter((p) => p.keyConfigured)
      .flatMap((p) =>
        p.models.map((modelId) =>
          encodeModelRef({ providerId: p.id, modelId }),
        ),
      ),
  );
  const unavailable = ALL_MODEL_ROLES.filter((role) => {
    const saved = explicitRole(roles, role);
    return saved && !available.has(encodeModelRef(saved));
  });
  const replacement = { ...roles };
  if (fallbackModel) {
    for (const role of unavailable) {
      if (role === 'detail')
        replacement.detail = { inheritWorker: false, model: fallbackModel };
      else replacement[role] = fallbackModel;
    }
  }
  return {
    unavailable,
    replacement: fallbackModel && unavailable.length ? replacement : roles,
  };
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
  const groups = useMemo(
    () =>
      runnableProviders.map((p) => ({
        id: p.id,
        name: p.name,
        choices: p.models.map((modelId) => ({
          label: modelId,
          value: encodeModelRef({ providerId: p.id, modelId }),
        })),
      })),
    [runnableProviders],
  );
  const latestCatalog = useRef(settings.models);
  useEffect(() => {
    latestCatalog.current = settings.models;
  }, [settings.models]);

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
  const { fallbackModel } = settings.models;
  const { unavailable, replacement } = useMemo(
    () => planRoleFallback({ ...settings.models, roles: effectiveRoles }),
    [settings.models, effectiveRoles],
  );
  const workerModel = replacement.worker.modelId;
  const fallbackLabel =
    fallbackModel && `${fallbackModel.modelId}（${fallbackModel.providerId}）`;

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
          latestCatalog.current = refreshed.models;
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
    (patch: (prev: ModelSettings) => ModelSettings) => {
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
              latestCatalog.current = refreshed.models;
              latestRolesRef.current = refreshed.models.roles;
            } else {
              onNotify?.('未能确认最新全局模型设置，请稍后重试角色修改');
              return;
            }
          }
          const prevRoles = latestRolesRef.current;
          const nextRoles = patch(prevRoles);
          if (nextRoles === prevRoles) return;
          const bunnyChanged =
            prevRoles.bunny.providerId !== nextRoles.bunny.providerId ||
            prevRoles.bunny.modelId !== nextRoles.bunny.modelId;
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

  function renderRoleModelRow(k: keyof typeof MODEL_ROLE_LABELS) {
    const currentRef = explicitRole(effectiveRoles, k);
    const currentValue = currentRef ? encodeModelRef(currentRef) : 'inherit';
    const isInvalidRef = unavailable.includes(k);
    return (
      <div
        key={k}
        data-role-model={k}
        className="tb-setting flex-col items-stretch gap-2"
      >
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-sm font-medium">{MODEL_ROLE_LABELS[k]}</span>
          <span className="text-xs text-muted-foreground">
            {MODEL_ROLE_DESCRIPTIONS[k]}
          </span>
        </div>
        {isInvalidRef && fallbackLabel && (
          <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            原选择暂不可用，当前使用 {fallbackLabel}
          </span>
        )}
        {isInvalidRef && !fallbackModel && (
          <span className="text-xs text-destructive">
            当前模型不可用或来源已移除，请重新选择可用模型。
          </span>
        )}
        <ModelPicker
          label={MODEL_ROLE_LABELS[k]}
          groups={groups}
          special={
            k === 'detail'
              ? {
                  value: 'inherit',
                  label: workerModel
                    ? `跟随后台助手（${workerModel}）`
                    : '跟随后台助手',
                }
              : undefined
          }
          value={currentValue}
          placeholder={
            isInvalidRef && currentRef
              ? `${fallbackModel ? '已保存' : '已失效'}：${currentRef.modelId}（${currentRef.providerId}）`
              : undefined
          }
          onValueChange={(next) => {
            if (k === 'detail') {
              if (next === 'inherit') {
                enqueueRoleModelPatch((prev) => ({
                  ...prev,
                  detail: { inheritWorker: true },
                }));
              } else {
                const decoded = decodeModelRef(next);
                if (decoded) {
                  enqueueRoleModelPatch((prev) => ({
                    ...prev,
                    detail: { inheritWorker: false, model: decoded },
                  }));
                }
              }
              return;
            }
            const decoded = decodeModelRef(next);
            if (!decoded) return;
            enqueueRoleModelPatch((prev) => ({ ...prev, [k]: decoded }));
          }}
        />
      </div>
    );
  }

  return (
    <section data-testid="settings-section-account">
      <h4 className="sr-only">账号与模型</h4>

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
            账号与模型来源服务暂不可用，请确认{SERVICE_NAME}正在运行。
          </p>
        </div>
      )}

      <Collapsible className="tb-rows mt-3">
        <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-2 px-4 py-3 text-left text-sm font-medium">
          角色模型
          <span className="min-w-0 flex-1 text-xs font-normal text-muted-foreground">
            {unavailable.length && fallbackModel
              ? `${unavailable.length} 个角色暂用默认模型`
              : 'Bunny · 后台助手 · 规划助手 · 小程序助手'}
          </span>
          <ChevronDown
            aria-hidden="true"
            className="size-4 group-data-[state=open]:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsibleContent forceMount className="data-[state=closed]:hidden">
          {runnableProviders.length === 0 && !fallbackModel ? (
            <div
              className="tb-card"
              data-testid="account-roles-unconfigured-hint"
            >
              <p className="account-hint">
                {COPY_GLOSSARY.accountRolesUnconfiguredHint}
              </p>
            </div>
          ) : (
            <div>
              <p className="account-hint px-4">
                选择后立即保存。Bunny 与全局默认模型同步。
              </p>
              {fallbackLabel && unavailable.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-2 px-4">
                  <span className="min-w-0 text-xs [overflow-wrap:anywhere]">
                    默认模型为 {fallbackLabel}。仅替换不可用的选择。
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!onChange}
                    onClick={() =>
                      enqueueRoleModelPatch((roles) => {
                        const catalog = latestCatalog.current;
                        if (
                          !catalog.fallbackModel ||
                          !fallbackModel ||
                          encodeModelRef(catalog.fallbackModel) !==
                            encodeModelRef(fallbackModel)
                        ) {
                          onNotify?.('默认模型已变化，请确认后重试');
                          return roles;
                        }
                        return planRoleFallback({ ...catalog, roles })
                          .replacement;
                      })
                    }
                  >
                    替换 {unavailable.length} 个不可用的角色模型
                  </Button>
                </div>
              )}
              {ALL_MODEL_ROLES.map((role) => renderRoleModelRow(role))}
            </div>
          )}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
