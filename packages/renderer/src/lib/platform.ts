/**
 * OS-aware platform and keyboard shortcut helpers for the Renderer UI.
 * Ensures Windows and Linux users see `Ctrl+K` instead of macOS `⌘K`.
 */

export interface PlatformNavigatorLike {
  readonly platform?: string;
  readonly userAgent?: string;
}

export function isMacPlatform(
  nav: PlatformNavigatorLike | undefined = typeof navigator !== 'undefined'
    ? navigator
    : undefined,
): boolean {
  if (!nav) return false;
  const platform = nav.platform ?? '';
  if (platform.length > 0) {
    return /mac|iphone|ipad|ipod/iu.test(platform);
  }
  return /macintosh|mac os x/iu.test(nav.userAgent ?? '');
}

export interface FormatShortcutOptions {
  readonly shift?: boolean;
  readonly alt?: boolean;
  readonly isMac?: boolean;
}

export function formatShortcut(
  key: string,
  options?: FormatShortcutOptions,
): string {
  const mac = options?.isMac ?? isMacPlatform();
  const normalizedKey = key.length === 1 ? key.toUpperCase() : key;
  if (mac) {
    const parts: string[] = [];
    if (options?.alt) parts.push('⌥');
    if (options?.shift) parts.push('⇧');
    parts.push('⌘', normalizedKey);
    return parts.join('');
  }
  const parts: string[] = ['Ctrl'];
  if (options?.alt) parts.push('Alt');
  if (options?.shift) parts.push('Shift');
  parts.push(normalizedKey);
  return parts.join('+');
}
