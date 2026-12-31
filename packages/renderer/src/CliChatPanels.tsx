import type {
  CliChatBridge,
  CliUsageSummary,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import { BarChart3, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AnimatedNumber, NumberFlowGroup } from './components/AnimatedNumber';
import { useCliChatBridge } from './context/BridgeContext';
import { useLatestRequest } from './hooks/useLatestRequest';

export type CliChatDrawerTab = 'usage';

const RATE_FORMAT = {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
} as const;

const COST_FORMAT = {
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
} as const;

/** Never fabricate $0 when costUsd is omitted. */
function renderCostUsd(costUsd?: number) {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd)) return '未知';
  if (costUsd > 0 && costUsd < 0.0001) return '< $0.0001';
  return (
    <AnimatedNumber
      value={costUsd}
      locales="en-US"
      prefix="$"
      format={COST_FORMAT}
    />
  );
}

export interface CliChatDrawerProps {
  readonly tab: CliChatDrawerTab;
  readonly onClose: () => void;
  readonly conversationId: ConversationId;
  readonly cliChat?: CliChatBridge;
  readonly onNotify?: (message: string) => void;
}

export function CliChatDrawer({
  tab,
  onClose,
  conversationId,
  cliChat: cliChatProp,
  onNotify,
}: CliChatDrawerProps) {
  const cliChat = useCliChatBridge(cliChatProp);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const [usage, setUsage] = useState<CliUsageSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const usageRequest = useLatestRequest();

  const loadUsage = useCallback(async () => {
    if (!cliChat) {
      setUsage(null);
      setUsageError('当前未连接到核心服务，无法读取实时用量。');
      return;
    }
    const token = usageRequest.next();
    setUsageLoading(true);
    setUsageError(null);
    try {
      const next = await cliChat.getUsage(conversationId);
      if (!token.isCurrent()) return;
      setUsage(next);
      setUsageError(null);
    } catch (err) {
      if (!token.isCurrent()) return;
      const msg = err instanceof Error ? err.message : '读取用量失败';
      setUsageError(msg);
      setBanner({ ok: false, text: msg });
      onNotify?.(msg);
    } finally {
      if (token.isCurrent()) setUsageLoading(false);
    }
  }, [cliChat, conversationId, onNotify, usageRequest]);

  useEffect(() => {
    setBanner(null);
    if (tab === 'usage') void loadUsage();
  }, [tab, loadUsage]);

  return (
    <aside className="cli-chat-drawer" aria-label="用量统计">
      <header>
        <BarChart3 size={16} />
        <strong>用量统计</strong>
        <button
          type="button"
          className="ml-auto"
          title="收起面板"
          aria-label="收起用量统计"
          onClick={onClose}
        >
          <X />
        </button>
      </header>

      <div className="pages settings">
        {banner && (
          <div
            className="account-banner"
            style={{ marginBottom: 10 }}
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

        <div className="account-center">
          <div className="setting-action" style={{ marginTop: 0 }}>
            <h3>当前对话用量统计</h3>
            <button
              type="button"
              className="mini-btn ml-auto"
              disabled={usageLoading || !cliChat}
              onClick={() => void loadUsage()}
            >
              <RefreshCw size={13} />
              {usageLoading ? '刷新中…' : '刷新'}
            </button>
          </div>

          {usageError ? (
            <div className="account-card">
              <p className="account-hint">{usageError}</p>
              {cliChat && (
                <div className="account-actions">
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={usageLoading}
                    onClick={() => void loadUsage()}
                  >
                    重试
                  </button>
                </div>
              )}
            </div>
          ) : usageLoading && !usage ? (
            <p className="account-hint">正在读取用量数据…</p>
          ) : usage ? (
            <NumberFlowGroup>
              <div className="usage-grid">
                <div className="usage-stat">
                  <small>输入用量</small>
                  <strong>
                    <AnimatedNumber value={usage.totals.inputTokens} />
                  </strong>
                </div>
                <div className="usage-stat">
                  <small>输出用量</small>
                  <strong>
                    <AnimatedNumber value={usage.totals.outputTokens} />
                  </strong>
                </div>
                <div className="usage-stat">
                  <small>估算费用</small>
                  <strong>{renderCostUsd(usage.totals.costUsd)}</strong>
                </div>
                {usage.outputTokensPerSecond !== undefined && (
                  <div className="usage-stat">
                    <small>输出速度</small>
                    <strong>
                      <AnimatedNumber
                        value={usage.outputTokensPerSecond}
                        format={RATE_FORMAT}
                        suffix=" / 秒"
                      />
                    </strong>
                  </div>
                )}
                {usage.totals.cacheReadTokens !== undefined && (
                  <div className="usage-stat">
                    <small>缓存读取</small>
                    <strong>
                      <AnimatedNumber value={usage.totals.cacheReadTokens} />
                    </strong>
                  </div>
                )}
                {usage.totals.cacheWriteTokens !== undefined && (
                  <div className="usage-stat">
                    <small>缓存写入</small>
                    <strong>
                      <AnimatedNumber value={usage.totals.cacheWriteTokens} />
                    </strong>
                  </div>
                )}
              </div>

              {usage.quota && (
                <div className="account-card">
                  <div className="account-card-head">
                    <strong>剩余额度</strong>
                    <span className="ml-auto">
                      <AnimatedNumber value={usage.quota.remaining} />{' '}
                      {usage.quota.unit}
                    </span>
                  </div>
                  {usage.quota.resetsAt && (
                    <small>
                      重置时间：
                      {usage.quota.resetsAt.slice(0, 16).replace('T', ' ')}
                    </small>
                  )}
                </div>
              )}

              <div className="account-card">
                <div className="account-card-head">
                  <strong>分模型明细</strong>
                </div>
                {usage.byModel.length === 0 ? (
                  <p className="account-hint">本段还没有产生模型调用记录。</p>
                ) : (
                  <div className="provider-list">
                    {usage.byModel.map((row) => (
                      <div
                        key={`${row.providerId}:${row.modelId}`}
                        className="provider-item"
                      >
                        <div className="provider-item-head">
                          <strong className="truncate">{row.modelId}</strong>
                          <small className="provider-badge ml-auto">
                            {row.providerId}
                          </small>
                        </div>
                        <small>
                          输入 <AnimatedNumber value={row.inputTokens} /> · 输出{' '}
                          <AnimatedNumber value={row.outputTokens} />
                          {row.cacheReadTokens !== undefined && (
                            <>
                              {' '}
                              · 缓存读{' '}
                              <AnimatedNumber value={row.cacheReadTokens} />
                            </>
                          )}
                          {' · '}费用 {renderCostUsd(row.costUsd)}
                        </small>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </NumberFlowGroup>
          ) : (
            <p className="account-hint">本段还没有产生用量记录。</p>
          )}
        </div>
      </div>
    </aside>
  );
}
