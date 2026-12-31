import type {
  ArtifactFileStatus,
  ArtifactKind,
  HistoryEntryContext,
  HistoryLocationRef,
  MiniApp,
} from '@tiny-bunny/shared-contract';

export type HistoryLocateResult =
  | { readonly status: 'ok'; readonly context: HistoryEntryContext }
  | { readonly status: 'not-found' }
  | { readonly status: 'error'; readonly message: string };

export type HistoryJumpOutcome =
  | { readonly mode: 'jumped-active' }
  | { readonly mode: 'archived-segment'; readonly appUnavailable?: boolean };

export type ArtifactOpenAction =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'link' }
  | { readonly kind: 'miniapp'; readonly app: MiniApp }
  | { readonly kind: 'system' };

export function resolveArtifactOpenAction(
  item: {
    readonly kind?: ArtifactKind;
    readonly appId?: string;
    readonly fileStatus?: ArtifactFileStatus;
  },
  miniappsById: ReadonlyMap<string, MiniApp>,
): ArtifactOpenAction {
  if (item.fileStatus === 'missing' || item.fileStatus === 'unavailable') {
    return { kind: 'unavailable' };
  }
  if (item.kind === 'link') {
    return { kind: 'link' };
  }
  const linkedApp = item.appId ? miniappsById.get(item.appId) : undefined;
  if (linkedApp) {
    return { kind: 'miniapp', app: linkedApp };
  }
  return { kind: 'system' };
}

export function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/gu, '\\$&');
}

export function formatHistoryExcerpt(text: string, maxLength = 24): string {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (!normalized) return '该条记录';
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}…`;
}

export type HistoryJumpHandler = (
  location: HistoryLocationRef,
  context: HistoryEntryContext,
) => HistoryJumpOutcome;
