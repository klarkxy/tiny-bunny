import type {
  Board as BoardData,
  BoardTab,
  CliAccountBridge,
  CliBridgesBridge,
  CliChatBridge,
  CliExtensionsBridge,
  CliSecurityBridge,
  FolderGrant,
  FolderRef,
  MiniApp,
  ModelRef,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { mockBoard, mockSettings } from '@tiny-bunny/shared-contract/mock-data';
import {
  BarChart3,
  Calendar,
  ChevronRight,
  Compass,
  FileText,
  Flower2,
  History,
  Images,
  Paintbrush,
  Sheet,
  X,
} from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { Progress } from './Chat';
import { CliAccountPanel } from './CliAccountPanel';
import { CliBridgesPanel } from './CliBridgesPanel';
import { type CliChatDrawerTab, CliChatFlagsSection } from './CliChatPanels';
import { CliExtensionsPanel, type ExtensionsTab } from './CliExtensionsPanel';
import { CliSecurityPanel } from './CliSecurityPanel';

const HISTORY_SEARCH_DEBOUNCE_MS = 150;
const tabs = { tasks: '正在做', library: '抽屉', miniapps: '小程序' };
const icons = [FileText, Sheet, Paintbrush, Calendar, Images];
export function Board({
  tab,
  show,
  enter,
  history,
  decision,
  board = mockBoard,
  onSearch,
  onOpenCliPanel,
}: {
  tab: BoardTab;
  show: (tab?: BoardTab) => void;
  enter: (app: MiniApp) => void;
  history: { who: string; text: string }[];
  decision?: string;
  board?: BoardData;
  onSearch?: (query: string) => void;
  onOpenCliPanel?: (drawer: CliChatDrawerTab) => void;
}) {
  const [query, search] = useState('');
  const onSearchRef = useRef(onSearch);
  onSearchRef.current = onSearch;
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    return () => {
      if (searchTimerRef.current !== undefined) {
        clearTimeout(searchTimerRef.current);
        searchTimerRef.current = undefined;
      }
    };
  }, []);

  const handleSearchChange = (value: string) => {
    search(value);
    if (searchTimerRef.current !== undefined) {
      clearTimeout(searchTimerRef.current);
      searchTimerRef.current = undefined;
    }
    if (!onSearchRef.current) return;
    searchTimerRef.current = setTimeout(() => {
      searchTimerRef.current = undefined;
      onSearchRef.current?.(value);
    }, HISTORY_SEARCH_DEBOUNCE_MS);
  };

  const term = query.trim().toLowerCase();
  const results = onSearch
    ? history
    : history.filter((item) => item.text.toLowerCase().includes(term));
  return (
    <aside>
      <header>
        {(Object.keys(tabs) as BoardTab[]).map((t) => (
          <button
            type="button"
            key={t}
            aria-pressed={tab === t}
            onClick={() => show(t)}
          >
            {tabs[t]}
          </button>
        ))}
        <button
          type="button"
          className="ml-auto"
          title="收起"
          onClick={() => show()}
        >
          <X />
        </button>
      </header>
      <div className="pages">
        {tab === 'tasks' &&
          board.tasks.map((task) =>
            task.progress ? (
              <Progress key={task.id} task={task} />
            ) : (
              <div className="row" key={task.id}>
                <i
                  data-state={
                    task.id === 'costs' && decision ? 'completed' : task.state
                  }
                />
                <div>
                  <strong>{task.title}</strong>
                  <p>
                    {task.id === 'costs' && decision ? decision : task.label}
                  </p>
                </div>
                <small className="ml-auto">
                  {task.updatedAt.slice(11, 16)}
                </small>
              </div>
            ),
          )}
        {tab === 'library' &&
          board.library.map((item) => {
            const app = board.miniapps.find((a) => a.id === item.appId);
            const body = (
              <>
                {item.kind === 'table' ? <Sheet /> : <FileText />}
                <div>
                  <strong>{item.title}</strong>
                  <p>{item.summary}</p>
                </div>
              </>
            );
            return app ? (
              <button
                type="button"
                className="row"
                key={item.id}
                onClick={() => enter(app)}
              >
                {body}
                <ChevronRight className="ml-auto" />
              </button>
            ) : (
              <details key={item.id}>
                <summary className="row">
                  {body}
                  <ChevronRight className="ml-auto" />
                </summary>
                <p>
                  确认摊位、联系摊主、定物料、核报价、排班、分工、布场、检查入口。
                </p>
              </details>
            );
          })}
        {tab === 'miniapps' &&
          board.miniapps.map((app, index) => {
            const Icon = icons[index] ?? FileText;
            return (
              <button
                type="button"
                className="row"
                key={app.id}
                onClick={() => enter(app)}
              >
                <span className="avatar">
                  <Icon />
                </span>
                <div>
                  <strong>{app.name}</strong>
                  <p>{app.errorMessage ?? app.purpose}</p>
                </div>
                <ChevronRight className="ml-auto" />
              </button>
            );
          })}
        <details className="history">
          <summary>
            <History />
            历史
            <ChevronRight className="ml-auto" />
          </summary>
          <input
            type="search"
            placeholder="搜索原话和最终答复"
            value={query}
            onChange={(e) => handleSearchChange(e.target.value)}
          />
          {results.length ? (
            results.map((item) => (
              <p key={`${item.who}:${item.text}`}>
                <b>{item.who}</b>　{item.text}
              </p>
            ))
          ) : (
            <p>没找到，换个词试试。</p>
          )}
        </details>
        {onOpenCliPanel && (
          <div className="board-cli-shortcuts">
            <button
              type="button"
              className="mini-btn"
              onClick={() => onOpenCliPanel('usage')}
            >
              <BarChart3 size={13} /> 用量统计
            </button>
            <button
              type="button"
              className="mini-btn"
              onClick={() => onOpenCliPanel('sessions')}
            >
              <History size={13} /> 会话管理
            </button>
            <button
              type="button"
              className="mini-btn"
              onClick={() => onOpenCliPanel('workflow')}
            >
              <Compass size={13} /> 目标与计划
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}

const roles = {
  bunny: 'Bunny · 对话',
  planner: 'Planner · 规划',
  worker: 'Worker · 执行',
  detail: '小程序 · 细节',
};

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

export function Settings({
  visible,
  close,
  theme,
  setTheme,
  settings = mockSettings,
  onChange,
  live = false,
  cliAccount,
  cliSecurity,
  cliChat,
  cliExtensions,
  cliBridges,
  extensionsTab = 'mcp',
  extensionsFocusSeq = 0,
  activeConversationId,
  onChooseAndGrantFolder,
  onUpdateFolderAccess,
  onRevokeFolder,
  onNotify,
  onAccountUpdated,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
}: {
  visible: boolean;
  close: () => void;
  theme: string;
  setTheme: (theme: string) => void;
  settings?: SettingsData;
  onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  live?: boolean;
  cliAccount?: CliAccountBridge;
  cliSecurity?: CliSecurityBridge;
  cliChat?: CliChatBridge;
  cliExtensions?: CliExtensionsBridge;
  cliBridges?: CliBridgesBridge;
  extensionsTab?: ExtensionsTab;
  extensionsFocusSeq?: number;
  activeConversationId?: string;
  onChooseAndGrantFolder?: () => Promise<void> | void;
  onUpdateFolderAccess?: (
    folder: FolderRef,
    access: FolderGrant['access'],
  ) => Promise<boolean> | undefined;
  onRevokeFolder?: (folderId: string) => Promise<void> | void;
  onNotify?: (message: string) => void;
  onAccountUpdated?: () => void;
  onExtensionsUpdated?: () => void;
  onSkillsChanged?: () => void;
  onOpenMiniApp?: (pluginId: string) => void;
}) {
  const [access, grant] = useState(true);
  const providers = settings.models.providers;
  const [selectedProviderId, setSelectedProviderId] = useState(
    providers[0]?.id ?? '',
  );
  const activeProvider =
    providers.find((p) => p.id === selectedProviderId) ?? providers[0];
  const activeProviderId = activeProvider?.id ?? '';
  const activeProviderBaseUrl = activeProvider?.baseUrl ?? '';
  const activeProviderModelsText = activeProvider
    ? activeProvider.models.join(', ')
    : '';
  const [keyDraft, setKeyDraft] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [baseUrlDraft, setBaseUrlDraft] = useState(activeProviderBaseUrl);
  const [modelsDraft, setModelsDraft] = useState(activeProviderModelsText);
  const [savingProviderCounts, setSavingProviderCounts] = useState<
    Record<string, number>
  >({});
  const [endpointFeedback, setEndpointFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const activeProviderIdRef = useRef(activeProviderId);
  activeProviderIdRef.current = activeProviderId;
  const latestSaveSeqByProviderRef = useRef<Record<string, number>>({});
  const extensionsSectionRef = useRef<HTMLElement>(null);
  const lastHandledExtensionsFocusSeqRef = useRef(0);
  const savingEndpoint = (savingProviderCounts[activeProviderId] ?? 0) > 0;
  const baseUrlInputId = useId();
  const modelsInputId = useId();
  const [configured, configure] = useState(
    activeProvider?.keyConfigured ?? false,
  );
  const [worker, select] = useState(settings.models.roles.worker.modelId);
  const keyConfigured = live
    ? (activeProvider?.keyConfigured ?? false)
    : configured;
  const workerModel = live ? settings.models.roles.worker.modelId : worker;
  const folders = live
    ? settings.files.folders
    : access
      ? settings.files.folders
      : [];

  useEffect(() => {
    void activeProviderId;
    setBaseUrlDraft(activeProviderBaseUrl);
    setModelsDraft(activeProviderModelsText);
  }, [activeProviderId, activeProviderBaseUrl, activeProviderModelsText]);

  useEffect(() => {
    void activeProviderId;
    setEndpointFeedback(null);
  }, [activeProviderId]);

  useEffect(() => {
    if (
      !visible ||
      extensionsFocusSeq <= lastHandledExtensionsFocusSeqRef.current
    )
      return;
    lastHandledExtensionsFocusSeqRef.current = extensionsFocusSeq;
    extensionsSectionRef.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'start',
    });
  }, [visible, extensionsFocusSeq]);

  const knownModelKeys = new Set<string>();
  for (const p of providers) {
    for (const modelId of p.models) {
      knownModelKeys.add(encodeModelRef({ providerId: p.id, modelId }));
    }
  }

  async function submitKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!live || !onChange || !activeProvider) return;
    const trimmed = keyDraft.trim();
    if (!trimmed) return;
    setSavingKey(true);
    try {
      const ok = await onChange({
        kind: 'set-key',
        providerId: activeProvider.id,
        value: trimmed,
      });
      if (ok !== false) {
        setKeyDraft('');
      }
    } finally {
      setSavingKey(false);
    }
  }

  async function removeKey() {
    if (!live || !onChange || !activeProvider) return;
    setSavingKey(true);
    try {
      await onChange({ kind: 'remove-key', providerId: activeProvider.id });
    } finally {
      setSavingKey(false);
    }
  }

  async function saveProviderConfig() {
    if (!live || !onChange || !activeProvider) return;
    const targetProviderId = activeProvider.id;
    const initialBaseUrl = activeProviderBaseUrl;
    const initialModels = activeProvider.models;
    const trimmedUrl = baseUrlDraft.trim();
    const parsedModels = Array.from(
      new Set(
        modelsDraft
          .split(/[,，\n]/u)
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    );
    const baseUrlChanged = trimmedUrl !== initialBaseUrl;
    const modelsChanged =
      parsedModels.length !== initialModels.length ||
      parsedModels.some((item, idx) => item !== initialModels[idx]);
    if (!baseUrlChanged && !modelsChanged) {
      setEndpointFeedback({ ok: true, text: '接口配置未变更' });
      return;
    }
    const saveSeq =
      (latestSaveSeqByProviderRef.current[targetProviderId] ?? 0) + 1;
    latestSaveSeqByProviderRef.current[targetProviderId] = saveSeq;
    setSavingProviderCounts((prev) => ({
      ...prev,
      [targetProviderId]: (prev[targetProviderId] ?? 0) + 1,
    }));
    setEndpointFeedback(null);
    try {
      const ok = await onChange({
        kind: 'configure-provider',
        providerId: targetProviderId,
        ...(baseUrlChanged ? { baseUrl: trimmedUrl } : {}),
        ...(modelsChanged ? { models: parsedModels } : {}),
      });
      if (
        activeProviderIdRef.current !== targetProviderId ||
        latestSaveSeqByProviderRef.current[targetProviderId] !== saveSeq
      ) {
        return;
      }
      if (ok !== false) {
        if (baseUrlChanged) setBaseUrlDraft(trimmedUrl);
        if (modelsChanged) setModelsDraft(parsedModels.join(', '));
        setEndpointFeedback({ ok: true, text: '接口配置已保存' });
      } else {
        setEndpointFeedback({
          ok: false,
          text: '保存失败，请检查地址和模型名称',
        });
      }
    } catch {
      if (
        activeProviderIdRef.current !== targetProviderId ||
        latestSaveSeqByProviderRef.current[targetProviderId] !== saveSeq
      ) {
        return;
      }
      setEndpointFeedback({
        ok: false,
        text: '保存失败，请检查地址和模型名称',
      });
    } finally {
      setSavingProviderCounts((prev) => {
        const nextCount = (prev[targetProviderId] ?? 1) - 1;
        if (nextCount <= 0) {
          const { [targetProviderId]: _, ...rest } = prev;
          return rest;
        }
        return { ...prev, [targetProviderId]: nextCount };
      });
    }
  }

  return (
    <aside hidden={!visible}>
      <header>
        <strong>设置</strong>
        <small>{live ? '本地生效 · 无遥测' : '仅本次预览有效'}</small>
        <button
          type="button"
          className="ml-auto"
          title="关闭设置"
          onClick={close}
        >
          <X />
        </button>
      </header>
      <div className="pages settings">
        {live && cliAccount && (
          <section>
            <CliAccountPanel
              cliAccount={cliAccount}
              visible={visible}
              activeConversationId={activeConversationId}
              onNotify={onNotify}
              onAccountUpdated={onAccountUpdated}
            />
          </section>
        )}
        <section>
          <h3>{live && cliAccount ? '角色分工模型' : '模型与密钥'}</h3>
          {activeProvider ? (
            <>
              {!(live && cliAccount) && (
                <>
                  {live && providers.length > 1 && (
                    <label>
                      密钥服务商
                      <select
                        value={activeProvider.id}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          const nextProvider = providers.find(
                            (p) => p.id === nextId,
                          );
                          setSelectedProviderId(nextId);
                          setKeyDraft('');
                          setBaseUrlDraft(nextProvider?.baseUrl ?? '');
                          setModelsDraft(
                            nextProvider ? nextProvider.models.join(', ') : '',
                          );
                          setEndpointFeedback(null);
                        }}
                      >
                        {providers.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <div className="setting-action">
                    {activeProvider.name} · 自备密钥
                    {live ? (
                      <>
                        <small>{keyConfigured ? '已配置' : '未配置'}</small>
                        {keyConfigured && (
                          <button
                            type="button"
                            className="link ml-auto"
                            disabled={savingKey}
                            onClick={() => void removeKey()}
                          >
                            移除密钥
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="link ml-auto"
                        onClick={() => configure(!configured)}
                      >
                        {configured ? '移除示例密钥' : '使用示例密钥'}
                      </button>
                    )}
                  </div>
                  {live && (
                    <form
                      className="mt-1 flex items-center gap-2"
                      onSubmit={(e) => void submitKey(e)}
                    >
                      <input
                        type="password"
                        aria-label={`${activeProvider.name} API 密钥`}
                        autoComplete="off"
                        spellCheck={false}
                        className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-[13px] text-[var(--ink)]"
                        placeholder={
                          keyConfigured
                            ? '输入新密钥以更新（不回显）'
                            : '输入自备 API 密钥（不回显）'
                        }
                        value={keyDraft}
                        disabled={savingKey}
                        onChange={(e) => setKeyDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="primary shrink-0"
                        disabled={savingKey || !keyDraft.trim()}
                      >
                        保存密钥
                      </button>
                    </form>
                  )}
                  {live && activeProvider.supportsCustomEndpoint === true && (
                    <div className="mt-2 space-y-2 rounded-lg border border-[var(--line)] bg-[var(--alt)]/40 p-2.5">
                      <div>
                        <label
                          htmlFor={baseUrlInputId}
                          style={{ minHeight: 'auto', marginTop: 0 }}
                        >
                          接口地址
                        </label>
                        <input
                          id={baseUrlInputId}
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          className="mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-[13px] text-[var(--ink)]"
                          placeholder="例如 https://api.example.com/v1"
                          value={baseUrlDraft}
                          disabled={savingEndpoint}
                          onChange={(e) => {
                            setBaseUrlDraft(e.target.value);
                            if (endpointFeedback) setEndpointFeedback(null);
                          }}
                        />
                      </div>
                      <div>
                        <label
                          htmlFor={modelsInputId}
                          style={{ minHeight: 'auto', marginTop: 0 }}
                        >
                          可用模型
                        </label>
                        <input
                          id={modelsInputId}
                          type="text"
                          autoComplete="off"
                          spellCheck={false}
                          className="mt-1 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 py-1 text-[13px] text-[var(--ink)]"
                          placeholder="逗号分隔，例如 model-a, model-b"
                          value={modelsDraft}
                          disabled={savingEndpoint}
                          onChange={(e) => {
                            setModelsDraft(e.target.value);
                            if (endpointFeedback) setEndpointFeedback(null);
                          }}
                        />
                      </div>
                      <div className="setting-action" style={{ marginTop: 0 }}>
                        {endpointFeedback && (
                          <small
                            role="status"
                            style={{
                              color: endpointFeedback.ok
                                ? 'var(--green)'
                                : 'var(--rose)',
                            }}
                          >
                            {endpointFeedback.text}
                          </small>
                        )}
                        <button
                          type="button"
                          className="primary ml-auto shrink-0"
                          disabled={savingEndpoint}
                          onClick={() => void saveProviderConfig()}
                        >
                          {savingEndpoint ? '保存中…' : '保存接口配置'}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
              {(Object.keys(roles) as (keyof typeof roles)[]).map((k) => {
                const currentRef =
                  k === 'detail'
                    ? settings.models.roles.detail.inheritWorker
                      ? undefined
                      : settings.models.roles.detail.model
                    : settings.models.roles[k];
                const currentValue =
                  k === 'detail' && !currentRef
                    ? 'inherit'
                    : currentRef
                      ? encodeModelRef(currentRef)
                      : 'inherit';
                const hasUnknownCurrent =
                  currentRef && !knownModelKeys.has(currentValue);
                return (
                  <label key={k}>
                    {roles[k]}
                    <select
                      value={currentValue}
                      onChange={(e) => {
                        const next = e.target.value;
                        if (k === 'detail') {
                          if (next === 'inherit') {
                            void onChange?.({
                              kind: 'models',
                              roles: {
                                ...settings.models.roles,
                                detail: { inheritWorker: true },
                              },
                            });
                          } else {
                            const decoded = decodeModelRef(next);
                            if (decoded) {
                              void onChange?.({
                                kind: 'models',
                                roles: {
                                  ...settings.models.roles,
                                  detail: {
                                    inheritWorker: false,
                                    model: decoded,
                                  },
                                },
                              });
                            }
                          }
                          return;
                        }
                        const decoded = decodeModelRef(next);
                        if (!decoded) return;
                        if (k === 'worker') select(decoded.modelId);
                        void onChange?.({
                          kind: 'models',
                          roles: { ...settings.models.roles, [k]: decoded },
                        });
                      }}
                    >
                      {k === 'detail' && (
                        <option value="inherit">
                          跟随 Worker（{workerModel}）
                        </option>
                      )}
                      {hasUnknownCurrent && currentRef && (
                        <option value={currentValue}>
                          {currentRef.modelId}（{currentRef.providerId}）
                        </option>
                      )}
                      {(() => {
                        const nonEmptyProviders = providers.filter(
                          (p) => p.models.length > 0,
                        );
                        if (nonEmptyProviders.length > 1) {
                          return nonEmptyProviders.map((p) => (
                            <optgroup key={p.id} label={p.name}>
                              {p.models.map((modelId) => (
                                <option
                                  key={encodeModelRef({
                                    providerId: p.id,
                                    modelId,
                                  })}
                                  value={encodeModelRef({
                                    providerId: p.id,
                                    modelId,
                                  })}
                                >
                                  {modelId}
                                </option>
                              ))}
                            </optgroup>
                          ));
                        }
                        const singleProvider =
                          nonEmptyProviders[0] ?? activeProvider;
                        return singleProvider.models.map((modelId) => (
                          <option
                            key={encodeModelRef({
                              providerId: singleProvider.id,
                              modelId,
                            })}
                            value={encodeModelRef({
                              providerId: singleProvider.id,
                              modelId,
                            })}
                          >
                            {modelId}
                          </option>
                        ));
                      })()}
                    </select>
                  </label>
                );
              })}
            </>
          ) : (
            <p>尚未配置服务</p>
          )}
        </section>
        <section>
          <h3>小程序与插件连接</h3>
          {settings.connections.map((c) => (
            <label key={c.id}>
              {c.name}
              <input
                className="ml-auto"
                type="checkbox"
                checked={live ? c.enabled : undefined}
                defaultChecked={live ? undefined : c.enabled}
                onChange={(e) =>
                  void onChange?.({
                    kind: 'connection',
                    id: c.id,
                    enabled: e.target.checked,
                  })
                }
              />
            </label>
          ))}
        </section>
        {live && cliExtensions && (
          <section ref={extensionsSectionRef}>
            <CliExtensionsPanel
              cliExtensions={cliExtensions}
              visible={visible}
              initialTab={extensionsTab}
              focusSeq={extensionsFocusSeq}
              activeConversationId={activeConversationId}
              connectionsFingerprint={settings.connections
                .map((c) => `${c.id}:${c.enabled}`)
                .join(',')}
              onNotify={onNotify}
              onExtensionsUpdated={onExtensionsUpdated ?? onAccountUpdated}
              onSkillsChanged={onSkillsChanged}
              onOpenMiniApp={onOpenMiniApp}
            />
          </section>
        )}
        {live && cliSecurity ? (
          <section>
            <CliSecurityPanel
              cliSecurity={cliSecurity}
              cliBridges={cliBridges}
              visible={visible}
              activeConversationId={activeConversationId}
              authorizedFolders={folders}
              onChooseAndGrantFolder={onChooseAndGrantFolder}
              onUpdateFolderAccess={onUpdateFolderAccess}
              onRevokeFolder={onRevokeFolder}
              onNotify={onNotify}
              onSecurityUpdated={onAccountUpdated}
            />
          </section>
        ) : (
          <section>
            <h3>访问中的文件夹</h3>
            {folders.length ? (
              folders.map((f) => (
                <div className="setting-action" key={f.folder.id}>
                  {f.folder.name}
                  <small>{f.grantedAt.slice(0, 10)} 授权</small>
                  <button
                    type="button"
                    className="link ml-auto"
                    onClick={() => {
                      if (live && onChange)
                        void onChange({
                          kind: 'revoke-folder',
                          folderId: f.folder.id,
                        });
                      else grant(false);
                    }}
                  >
                    撤销
                  </button>
                </div>
              ))
            ) : (
              <p>没有已授权的文件夹。</p>
            )}
          </section>
        )}
        {live && cliBridges && (
          <section>
            <CliBridgesPanel
              cliBridges={cliBridges}
              visible={visible}
              activeConversationId={activeConversationId}
              authorizedFolders={folders}
              providers={providers}
              onUpdateFolderAccess={onUpdateFolderAccess}
              onNotify={onNotify}
            />
          </section>
        )}
        {live && cliChat && (
          <section>
            <CliChatFlagsSection
              cliChat={cliChat}
              visible={visible}
              onNotify={onNotify}
            />
          </section>
        )}
        <section>
          <h3>外观、运行与数据</h3>
          <label>
            外观
            <select
              value={theme}
              onChange={(e) => {
                const nextTheme = e.target
                  .value as SettingsData['preferences']['theme'];
                if (live && onChange) {
                  void onChange({
                    kind: 'preferences',
                    preferences: {
                      theme: nextTheme,
                      keepInTray: settings.preferences.keepInTray,
                    },
                  });
                } else {
                  setTheme(nextTheme);
                }
              }}
            >
              <option value="system">跟随系统</option>
              <option value="light">暖白</option>
              <option value="dark">夜梅</option>
            </select>
          </label>
          <label>
            关窗后常驻托盘
            <input
              className="ml-auto"
              type="checkbox"
              checked={live ? settings.preferences.keepInTray : undefined}
              defaultChecked={
                live ? undefined : settings.preferences.keepInTray
              }
              onChange={(e) =>
                void onChange?.({
                  kind: 'preferences',
                  preferences: {
                    theme: settings.preferences.theme,
                    keepInTray: e.target.checked,
                  },
                })
              }
            />
          </label>
          <p>无遥测。历史只保留你的原话和最终答复。</p>
        </section>
      </div>
    </aside>
  );
}

export function Paper({
  app,
  edits,
  signature,
  back,
  board = mockBoard,
}: {
  app: MiniApp;
  edits: string[];
  signature?: string;
  back: () => void;
  board?: BoardData;
}) {
  const item = board.library.find((i) => i.appId === app.id);
  return (
    <aside className="paper">
      <header>
        <button type="button" className="mobile" onClick={back}>
          返回对话
        </button>
        <strong>{item?.title ?? app.name}</strong>
        <small className="ml-auto">预览</small>
      </header>
      <div className="pages">
        <article>
          {app.id === 'notes' ? (
            <>
              <Flower2 size={40} />
              <h1>春日市集</h1>
              <h2>给摊主的一封邀请函</h2>
              <p>春天来了，要不要一起摆个摊？</p>
              <p>
                我们在河边的草坪上留了一排小摊位。带上你的手作、花束，或者刚出炉的面包，和老朋友一起过个慢悠悠的周末吧。
              </p>
              <p>请在 3 月 20 日前告诉我们你的摊位名和想带来的东西。</p>
              <p className="text-right">{signature || '春日市集筹备组'}</p>
            </>
          ) : app.id === 'sheets' ? (
            <>
              <h2>场地与物料预算表</h2>
              <table>
                <tbody>
                  {[
                    ['场地', '1,200'],
                    ['物料', '360'],
                    ['实际支出', '1,560'],
                    ['可退押金', '500'],
                  ].map(([name, cost]) => (
                    <tr key={name}>
                      <th>{name}</th>
                      <td>¥ {cost}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : (
            <>
              <h2>{app.name}</h2>
              <p>{app.purpose}。在对话里写下第一条想法。</p>
            </>
          )}
          {edits.map((text) => (
            <blockquote key={text}>{text}</blockquote>
          ))}
        </article>
      </div>
    </aside>
  );
}
