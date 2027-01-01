import type {
  CliChatBridge,
  CliUsageSummary,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import { RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AnimatedNumber, NumberFlowGroup } from '@/components/AnimatedNumber';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useCliChatBridge } from '@/context/BridgeContext';
import { useLatestRequest } from '@/hooks/useLatestRequest';
import { formatUserFacingError, SERVICE_NAME } from '@/lib/copy';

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

export interface UsageStatsSectionProps {
  readonly conversationId: ConversationId;
  readonly visible?: boolean;
  readonly cliChat?: CliChatBridge;
  readonly onNotify?: (message: string) => void;
}

export function UsageStatsSection({
  conversationId,
  visible = true,
  cliChat: cliChatProp,
  onNotify,
}: UsageStatsSectionProps) {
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
      setUsageError(`当前未连接到${SERVICE_NAME}，无法读取实时用量。`);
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
      const msg = formatUserFacingError(err, '读取用量失败');
      setUsageError(msg);
      setBanner({ ok: false, text: msg });
      onNotify?.(msg);
    } finally {
      if (token.isCurrent()) setUsageLoading(false);
    }
  }, [cliChat, conversationId, onNotify, usageRequest]);

  useEffect(() => {
    if (!visible) return;
    setBanner(null);
    void loadUsage();
  }, [visible, loadUsage]);

  return (
    <div className="account-center" data-testid="usage-stats-section">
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

      <div className="tb-section-label">
        <span>当前对话用量统计</span>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={usageLoading || !cliChat}
          onClick={() => void loadUsage()}
        >
          <RefreshCw className="size-3.5" aria-hidden="true" />
          <span>{usageLoading ? '刷新中…' : '刷新'}</span>
        </Button>
      </div>

      {usageError ? (
        <div className="tb-card">
          <p className="account-hint">{usageError}</p>
          {cliChat && (
            <div className="account-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={usageLoading}
                onClick={() => void loadUsage()}
              >
                重试
              </Button>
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
            <div className="tb-card">
              <div className="account-card-head">
                <strong>剩余额度</strong>
                <span className="ml-auto text-sm font-medium text-foreground">
                  <AnimatedNumber value={usage.quota.remaining} />{' '}
                  {usage.quota.unit}
                </span>
              </div>
              {usage.quota.resetsAt && (
                <span className="text-xs text-muted-foreground">
                  重置时间：
                  {usage.quota.resetsAt.slice(0, 16).replace('T', ' ')}
                </span>
              )}
            </div>
          )}

          <div className="tb-card">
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
                      <strong className="truncate text-sm text-foreground">
                        {row.modelId}
                      </strong>
                      <Badge variant="secondary" className="ml-auto">
                        {row.providerId}
                      </Badge>
                    </div>
                    <span className="text-xs text-muted-foreground">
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
                    </span>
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
  );
}
