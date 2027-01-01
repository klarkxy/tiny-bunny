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

// Mirror Pure History's token boundaries, including punctuation-only searches.
export function historySearchTerms(query: string): string[] {
  const normalized = query.normalize('NFKC').trim().toLowerCase();
  if (!normalized) return [];
  const tokens = normalized
    .split(/[\s,，。、；;：:！？!?（）()【】[\]「」『』《》〈〉"'“”‘’]+/u)
    .filter(Boolean);
  return tokens.length ? tokens : [normalized];
}

export function historyMatchSnippet(text: string, terms: readonly string[]) {
  if (!terms.length) return null;
  const normalized = text.normalize('NFKC');
  const folded = normalized.toLowerCase();
  let start = Infinity;
  let length = 0;
  for (const term of terms) {
    const index = folded.indexOf(term);
    if (
      index >= 0 &&
      (index < start || (index === start && term.length > length))
    ) {
      start = index;
      length = term.length;
    }
  }
  // The query may match only an artifact title or other indexed metadata.
  if (!length) return null;
  let end = start + length;
  if (normalized !== text || folded.length !== text.length) {
    // Resolve normalized offsets back to the original graphemes for display.
    const foldedStart = start;
    let offset = 0;
    for (const { segment, index } of new Intl.Segmenter().segment(text)) {
      const next = offset + segment.normalize('NFKC').toLowerCase().length;
      if (offset <= foldedStart && foldedStart < next) start = index;
      if (next >= end) {
        end = index + segment.length;
        break;
      }
      offset = next;
    }
  }
  let left = Math.max(0, start - 48);
  let right = end + 72;
  if (left && /[\uDC00-\uDFFF]/u.test(text.charAt(left))) left--;
  if (/[\uDC00-\uDFFF]/u.test(text.charAt(right))) right++;
  return {
    before: (left ? '…' : '') + text.slice(left, start),
    hit: text.slice(start, end),
    after: text.slice(end, right) + (right < text.length ? '…' : ''),
  };
}

export type HistoryJumpHandler = (
  location: HistoryLocationRef,
  context: HistoryEntryContext,
) => HistoryJumpOutcome;
