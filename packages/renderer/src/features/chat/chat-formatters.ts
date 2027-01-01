import type {
  CompactionResult,
  TurnOverResult,
} from '@tiny-bunny/shared-contract';
import { SERVICE_NAME } from '@/lib/copy';

export function extractMessageIdFromHistoryEntryId(
  entryId: string,
  segmentId: string,
): string | undefined {
  const prefix = `hist-${segmentId}-`;
  if (!entryId.startsWith(prefix)) return undefined;
  let remainder = entryId.slice(prefix.length);
  if (remainder.endsWith('-term')) {
    remainder = remainder.slice(0, -'-term'.length);
  }
  return remainder.length > 0 ? remainder : undefined;
}

let requestNumber = 0;
export function nextRequestId(): string {
  return typeof crypto !== 'undefined' &&
    typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `req-${Date.now()}-${++requestNumber}`;
}

export function formatTurnOverFailure(
  code: Extract<TurnOverResult, { status: 'failed' }>['code'],
): string {
  switch (code) {
    case 'busy':
      return '当前回复还在进行中，已为你保留全部对话、草稿和排队消息，请等完成或停止后再试。';
    case 'confirmation-expired':
      return '翻篇确认已过期，已为你保留当前内容，请再点一次确认翻篇。';
    case 'stale-segment':
      return '页面状态刚刚更新，已为你保留当前内容，请重新确认翻篇。';
    case 'runtime-unavailable':
      return `${SERVICE_NAME}暂不可用，已为你保留全部对话、草稿和排队消息，请稍后再试。`;
    case 'reset-failed':
      return '重置上下文未成功，已为你保留全部对话、草稿和排队消息，可稍后重试。';
  }
}

export function formatCompactionResult(result: CompactionResult): string {
  if (result.status === 'compacted') {
    if (
      typeof result.beforeTokens === 'number' &&
      typeof result.afterTokens === 'number' &&
      Number.isFinite(result.beforeTokens) &&
      Number.isFinite(result.afterTokens) &&
      result.beforeTokens > 0 &&
      result.afterTokens >= 0 &&
      result.beforeTokens > result.afterTokens
    ) {
      const pct = Math.max(
        1,
        Math.min(
          99,
          Math.round(
            ((result.beforeTokens - result.afterTokens) / result.beforeTokens) *
              100,
          ),
        ),
      );
      return `上下文压缩完成，节省约 ${pct}% 空间`;
    }
    return '上下文压缩完成';
  }
  if (result.status === 'not-needed') {
    return '当前上下文还很精简，暂不需要压缩';
  }
  switch (result.code) {
    case 'busy':
      return '当前正在回复中，请等完成或停止后再压缩上下文';
    case 'runtime-unavailable':
      return `${SERVICE_NAME}暂不可用，稍后再试压缩上下文`;
    case 'compaction-failed':
      return '压缩上下文未成功，原有对话均已保留';
  }
}
