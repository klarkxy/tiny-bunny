import type {
  DynamicImportLanguageRegistration,
  DynamicImportThemeRegistration,
  GrammarState,
  HighlighterGeneric,
  ThemedToken,
  ThemeRegistrationAny,
  ThemeRegistrationResolved,
} from 'shiki/core';
import { createBundledHighlighter, normalizeTheme } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import type {
  CodeHighlighterPlugin,
  HighlightOptions,
  HighlightResult,
  ThemeInput,
} from 'streamdown';

// Curated offline language bundle loaded lazily from local Shiki JS grammars.
// Uses strictly shiki/core + createJavaScriptRegexEngine() — zero WASM, zero unsafe-eval, zero CDN.
const OFFLINE_LANGS = {
  bash: () => import('shiki/dist/langs/bash.mjs'),
  c: () => import('shiki/dist/langs/c.mjs'),
  cpp: () => import('shiki/dist/langs/cpp.mjs'),
  csharp: () => import('shiki/dist/langs/csharp.mjs'),
  css: () => import('shiki/dist/langs/css.mjs'),
  csv: () => import('shiki/dist/langs/csv.mjs'),
  dart: () => import('shiki/dist/langs/dart.mjs'),
  diff: () => import('shiki/dist/langs/diff.mjs'),
  docker: () => import('shiki/dist/langs/docker.mjs'),
  dotenv: () => import('shiki/dist/langs/dotenv.mjs'),
  go: () => import('shiki/dist/langs/go.mjs'),
  graphql: () => import('shiki/dist/langs/graphql.mjs'),
  html: () => import('shiki/dist/langs/html.mjs'),
  http: () => import('shiki/dist/langs/http.mjs'),
  ini: () => import('shiki/dist/langs/ini.mjs'),
  java: () => import('shiki/dist/langs/java.mjs'),
  javascript: () => import('shiki/dist/langs/javascript.mjs'),
  json: () => import('shiki/dist/langs/json.mjs'),
  jsonc: () => import('shiki/dist/langs/jsonc.mjs'),
  jsx: () => import('shiki/dist/langs/jsx.mjs'),
  kotlin: () => import('shiki/dist/langs/kotlin.mjs'),
  latex: () => import('shiki/dist/langs/latex.mjs'),
  log: () => import('shiki/dist/langs/log.mjs'),
  lua: () => import('shiki/dist/langs/lua.mjs'),
  make: () => import('shiki/dist/langs/make.mjs'),
  markdown: () => import('shiki/dist/langs/markdown.mjs'),
  mermaid: () => import('shiki/dist/langs/mermaid.mjs'),
  php: () => import('shiki/dist/langs/php.mjs'),
  powershell: () => import('shiki/dist/langs/powershell.mjs'),
  python: () => import('shiki/dist/langs/python.mjs'),
  regexp: () => import('shiki/dist/langs/regexp.mjs'),
  ruby: () => import('shiki/dist/langs/ruby.mjs'),
  rust: () => import('shiki/dist/langs/rust.mjs'),
  scss: () => import('shiki/dist/langs/scss.mjs'),
  shellscript: () => import('shiki/dist/langs/shellscript.mjs'),
  sql: () => import('shiki/dist/langs/sql.mjs'),
  swift: () => import('shiki/dist/langs/swift.mjs'),
  toml: () => import('shiki/dist/langs/toml.mjs'),
  tsx: () => import('shiki/dist/langs/tsx.mjs'),
  typescript: () => import('shiki/dist/langs/typescript.mjs'),
  xml: () => import('shiki/dist/langs/xml.mjs'),
  yaml: () => import('shiki/dist/langs/yaml.mjs'),
  zig: () => import('shiki/dist/langs/zig.mjs'),
} as const satisfies Record<string, DynamicImportLanguageRegistration>;

const OFFLINE_THEMES = {
  'github-light': () => import('shiki/dist/themes/github-light.mjs'),
  'github-dark': () => import('shiki/dist/themes/github-dark.mjs'),
} as const satisfies Record<string, DynamicImportThemeRegistration>;

type OfflineLang = keyof typeof OFFLINE_LANGS;
type OfflineTheme = keyof typeof OFFLINE_THEMES;
type OfflineHighlighter = HighlighterGeneric<OfflineLang, OfflineTheme>;

const LANGUAGE_ALIASES: Readonly<Record<string, OfflineLang>> = {
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  cs: 'csharp',
  'c#': 'csharp',
  dockerfile: 'docker',
  env: 'dotenv',
  gql: 'graphql',
  htm: 'html',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  kt: 'kotlin',
  kts: 'kotlin',
  tex: 'latex',
  makefile: 'make',
  md: 'markdown',
  ps: 'powershell',
  ps1: 'powershell',
  pwsh: 'powershell',
  py: 'python',
  regex: 'regexp',
  rb: 'ruby',
  rs: 'rust',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  yml: 'yaml',
};

const LANGUAGE_ALIAS_MAP = new Map<string, OfflineLang>(
  Object.entries(LANGUAGE_ALIASES),
);

const jsRegexEngine = createJavaScriptRegexEngine({ forgiving: true });

const createOfflineShikiHighlighter = createBundledHighlighter({
  langs: OFFLINE_LANGS,
  themes: OFFLINE_THEMES,
  engine: () => jsRegexEngine,
});

const SUPPORTED_LANGUAGE_SET = new Set<string>(Object.keys(OFFLINE_LANGS));
const SUPPORTED_THEME_SET = new Set<string>(Object.keys(OFFLINE_THEMES));

export const SUPPORTED_CODE_LANGUAGES: readonly string[] =
  Object.keys(OFFLINE_LANGS);

function resolveLanguageId(rawLanguage: string): OfflineLang | 'text' {
  const normalized = rawLanguage.trim().toLowerCase();
  if (!normalized) return 'text';
  const aliased = LANGUAGE_ALIAS_MAP.get(normalized);
  if (aliased) return aliased;
  if (SUPPORTED_LANGUAGE_SET.has(normalized)) {
    return normalized as OfflineLang;
  }
  return 'text';
}

interface NormalizedThemeEntry {
  readonly key: string;
  readonly value: OfflineTheme | ThemeRegistrationResolved;
}

const normalizedThemeCache = new WeakMap<
  object,
  Map<string, NormalizedThemeEntry>
>();
let nextCustomThemeKey = 0;

function normalizeThemeInput(
  theme: ThemeInput,
  fallbackName: string,
): NormalizedThemeEntry {
  if (typeof theme === 'string') {
    const resolved: OfflineTheme = SUPPORTED_THEME_SET.has(theme)
      ? (theme as OfflineTheme)
      : fallbackName.includes('dark')
        ? 'github-dark'
        : 'github-light';
    return { key: resolved, value: resolved };
  }
  let cacheForObj = normalizedThemeCache.get(theme);
  if (!cacheForObj) {
    cacheForObj = new Map();
    normalizedThemeCache.set(theme, cacheForObj);
  }
  const existing = cacheForObj.get(fallbackName);
  if (existing) return existing;

  const rawSettings = theme.settings ?? theme.tokenColors ?? [];
  const themeRegistration: ThemeRegistrationAny = {
    name: fallbackName,
    type: theme.type ?? 'light',
    ...(theme.displayName ? { displayName: theme.displayName } : {}),
    ...(theme.fg ? { fg: theme.fg } : {}),
    ...(theme.bg ? { bg: theme.bg } : {}),
    ...(theme.semanticHighlighting !== undefined
      ? { semanticHighlighting: theme.semanticHighlighting }
      : {}),
    colors: { ...theme.colors },
    settings: Array.isArray(rawSettings)
      ? ([...rawSettings] as NonNullable<ThemeRegistrationAny['settings']>)
      : [],
  };
  const normalized = normalizeTheme(themeRegistration);
  const entry: NormalizedThemeEntry = {
    key: `custom-${nextCustomThemeKey++}`,
    value: normalized,
  };
  cacheForObj.set(fallbackName, entry);
  return entry;
}

function resolveThemePair(themes: [ThemeInput, ThemeInput]): {
  readonly light: NormalizedThemeEntry;
  readonly dark: NormalizedThemeEntry;
} {
  const lightName =
    (typeof themes[0] === 'string' ? themes[0] : themes[0].name) ||
    'custom-light';
  const darkName =
    (typeof themes[1] === 'string' ? themes[1] : themes[1].name) ||
    'custom-dark';
  const sameName = lightName === darkName;
  return {
    light: normalizeThemeInput(
      themes[0],
      sameName ? `${lightName}-light` : lightName,
    ),
    dark: normalizeThemeInput(
      themes[1],
      sameName ? `${darkName}-dark` : darkName,
    ),
  };
}

interface CacheEntry {
  readonly cost: number;
  readonly result: HighlightResult;
}

const MAX_CACHE_COST = 200_000;
const MAX_CACHE_ENTRIES = 2_000;
const CHARS_PER_TOKEN_COST = 64;
const tokenCache = new Map<string, CacheEntry>();
let totalCacheCost = 0;

function computeCacheCost(code: string, result: HighlightResult): number {
  let cost =
    result.tokens.length + Math.ceil(code.length / CHARS_PER_TOKEN_COST);
  for (const row of result.tokens) {
    cost += row.length;
  }
  return cost;
}

function readCache(key: string): HighlightResult | undefined {
  const entry = tokenCache.get(key);
  if (!entry) return undefined;
  tokenCache.delete(key);
  tokenCache.set(key, entry);
  return entry.result;
}

function evictCacheKey(key: string): void {
  const entry = tokenCache.get(key);
  if (!entry) return;
  tokenCache.delete(key);
  totalCacheCost -= entry.cost;
}

function writeCache(key: string, code: string, result: HighlightResult): void {
  evictCacheKey(key);
  const cost = computeCacheCost(code, result);
  if (cost > MAX_CACHE_COST) return;
  tokenCache.set(key, { cost, result });
  totalCacheCost += cost;
  while (
    (totalCacheCost > MAX_CACHE_COST || tokenCache.size > MAX_CACHE_ENTRIES) &&
    tokenCache.size > 0
  ) {
    const oldestKey = tokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    evictCacheKey(oldestKey);
  }
}

interface PrefixSnapshot {
  readonly id: number;
  readonly bucketKey: string;
  readonly cost: number;
  readonly grammarState: GrammarState | undefined;
  readonly prefix: string;
  readonly rows: ThemedToken[][];
  readonly lightKey: string;
  readonly darkKey: string;
}

const MAX_PREFIX_SNAPSHOT_COST = 40_000;
const MAX_PREFIX_SNAPSHOT_ENTRIES = 16;
const MAX_PREFIX_SNAPSHOTS_PER_BUCKET = 2;
const prefixSnapshots = new Map<number, PrefixSnapshot>();
let totalPrefixSnapshotCost = 0;
let nextPrefixSnapshotId = 1;

function computePrefixSnapshotCost(
  prefix: string,
  rows: ThemedToken[][],
): number {
  let cost = rows.length + Math.ceil(prefix.length / CHARS_PER_TOKEN_COST);
  for (const row of rows) {
    cost += row.length;
  }
  return cost;
}

function removePrefixSnapshot(id: number): PrefixSnapshot | undefined {
  const existing = prefixSnapshots.get(id);
  if (!existing) return undefined;
  prefixSnapshots.delete(id);
  totalPrefixSnapshotCost -= existing.cost;
  return existing;
}

function takePrefixSnapshot(
  bucketKey: string,
  code: string,
  lightKey: string,
  darkKey: string,
): PrefixSnapshot | undefined {
  const entries = Array.from(prefixSnapshots.values());
  for (let i = entries.length - 1; i >= 0; i--) {
    const snap = entries[i];
    if (
      snap &&
      snap.bucketKey === bucketKey &&
      snap.lightKey === lightKey &&
      snap.darkKey === darkKey &&
      code.startsWith(snap.prefix)
    ) {
      return removePrefixSnapshot(snap.id);
    }
  }
  return undefined;
}

function savePrefixSnapshot(
  bucketKey: string,
  snap: Omit<PrefixSnapshot, 'id' | 'bucketKey' | 'cost'>,
): void {
  const cost = computePrefixSnapshotCost(snap.prefix, snap.rows);
  if (cost > MAX_PREFIX_SNAPSHOT_COST) return;

  // Enforce per-bucket cap (oldest matching bucket entries first).
  const sameBucketIds: number[] = [];
  for (const existing of prefixSnapshots.values()) {
    if (existing.bucketKey === bucketKey) {
      sameBucketIds.push(existing.id);
    }
  }
  while (sameBucketIds.length >= MAX_PREFIX_SNAPSHOTS_PER_BUCKET) {
    const oldestBucketId = sameBucketIds.shift();
    if (oldestBucketId !== undefined) {
      removePrefixSnapshot(oldestBucketId);
    }
  }

  const id = nextPrefixSnapshotId++;
  prefixSnapshots.set(id, { ...snap, id, bucketKey, cost });
  totalPrefixSnapshotCost += cost;

  // Enforce global entry count and global cost budget via LRU eviction.
  while (
    (totalPrefixSnapshotCost > MAX_PREFIX_SNAPSHOT_COST ||
      prefixSnapshots.size > MAX_PREFIX_SNAPSHOT_ENTRIES) &&
    prefixSnapshots.size > 0
  ) {
    const oldestId = prefixSnapshots.keys().next().value;
    if (oldestId === undefined) break;
    removePrefixSnapshot(oldestId);
  }
}

export interface OfflineCodeCacheStats {
  readonly tokenEntries: number;
  readonly tokenCost: number;
  readonly maxTokenCost: number;
  readonly prefixSnapshotEntries: number;
  readonly prefixSnapshotCost: number;
  readonly maxPrefixSnapshotEntries: number;
  readonly maxPrefixSnapshotCost: number;
}

export function getOfflineCodeCacheStats(): OfflineCodeCacheStats {
  return {
    tokenEntries: tokenCache.size,
    tokenCost: totalCacheCost,
    maxTokenCost: MAX_CACHE_COST,
    prefixSnapshotEntries: prefixSnapshots.size,
    prefixSnapshotCost: totalPrefixSnapshotCost,
    maxPrefixSnapshotEntries: MAX_PREFIX_SNAPSHOT_ENTRIES,
    maxPrefixSnapshotCost: MAX_PREFIX_SNAPSHOT_COST,
  };
}

export function clearOfflineCodeCaches(): void {
  tokenCache.clear();
  totalCacheCost = 0;
  prefixSnapshots.clear();
  totalPrefixSnapshotCost = 0;
}

function shiftTokenOffsets(rows: ThemedToken[][], offset: number): void {
  if (offset === 0) return;
  for (const row of rows) {
    for (const token of row) {
      token.offset += offset;
    }
  }
}

function highlightWithPrefixCache(
  highlighter: OfflineHighlighter,
  code: string,
  bucketKey: string,
  lang: OfflineLang | 'text',
  light: NormalizedThemeEntry,
  dark: NormalizedThemeEntry,
  isIncomplete: boolean,
): HighlightResult {
  const themes = {
    light: light.value,
    dark: dark.value,
  };
  const snapshot = takePrefixSnapshot(bucketKey, code, light.key, dark.key);
  let prefix = snapshot ? snapshot.prefix : '';
  let rows = snapshot ? snapshot.rows : [];
  let grammarState = snapshot?.grammarState;

  const lastNewlineEnd = code.lastIndexOf('\n') + 1;
  if (lastNewlineEnd > prefix.length) {
    const chunk = highlighter.codeToTokens(
      code.slice(prefix.length, lastNewlineEnd),
      {
        lang,
        themes,
        grammarState,
      },
    );
    const chunkRows = chunk.tokens.slice(0, -1);
    shiftTokenOffsets(chunkRows, prefix.length);
    rows = rows.concat(chunkRows);
    grammarState = chunk.grammarState;
    prefix = code.slice(0, lastNewlineEnd);
    if (isIncomplete) {
      savePrefixSnapshot(bucketKey, {
        grammarState,
        prefix,
        rows,
        lightKey: light.key,
        darkKey: dark.key,
      });
    }
  } else if (snapshot && isIncomplete) {
    savePrefixSnapshot(bucketKey, {
      grammarState: snapshot.grammarState,
      prefix: snapshot.prefix,
      rows: snapshot.rows,
      lightKey: snapshot.lightKey,
      darkKey: snapshot.darkKey,
    });
  }

  const tail = highlighter.codeToTokens(code.slice(lastNewlineEnd), {
    lang,
    themes,
    grammarState,
  });
  shiftTokenOffsets(tail.tokens, lastNewlineEnd);

  return {
    ...tail,
    tokens: rows.concat(tail.tokens),
  };
}

const highlighterPromises = new Map<string, Promise<OfflineHighlighter>>();

function getOfflineHighlighter(
  lang: OfflineLang | 'text',
  themes: [ThemeInput, ThemeInput],
): Promise<OfflineHighlighter> {
  const themeNames = themes
    .filter((t): t is string => typeof t === 'string')
    .filter((t): t is OfflineTheme => SUPPORTED_THEME_SET.has(t));
  const resolvedThemes: OfflineTheme[] =
    themeNames.length > 0 ? themeNames : ['github-light', 'github-dark'];
  const cacheKey = `${lang}:${resolvedThemes.join(':')}`;

  const existing = highlighterPromises.get(cacheKey);
  if (existing) return existing;

  const langsToLoad: OfflineLang[] = lang !== 'text' ? [lang] : [];

  const promise = createOfflineShikiHighlighter({
    themes: resolvedThemes,
    langs: langsToLoad,
  });
  highlighterPromises.set(cacheKey, promise);
  promise.catch(() => {
    highlighterPromises.delete(cacheKey);
  });
  return promise;
}

export interface OfflineCodePluginOptions {
  readonly themes?: [ThemeInput, ThemeInput];
}

export function createOfflineCodePlugin(
  options: OfflineCodePluginOptions = {},
): CodeHighlighterPlugin {
  const configuredThemes: [ThemeInput, ThemeInput] = options.themes ?? [
    'github-light',
    'github-dark',
  ];

  return {
    name: 'shiki',
    type: 'code-highlighter',
    supportsLanguage(language: string): boolean {
      return resolveLanguageId(language) !== 'text';
    },
    getSupportedLanguages(): string[] {
      return [...SUPPORTED_CODE_LANGUAGES];
    },
    getThemes(): [ThemeInput, ThemeInput] {
      return configuredThemes;
    },
    highlight(
      { code, language, themes, isIncomplete = false }: HighlightOptions,
      callback?: (result: HighlightResult) => void,
    ): HighlightResult | null {
      const resolvedLang = resolveLanguageId(language);
      const { light, dark } = resolveThemePair(themes);
      const cacheKey = `${resolvedLang}:${light.key}:${dark.key}\n${code}`;

      const cached = readCache(cacheKey);
      if (cached) return cached;

      void getOfflineHighlighter(resolvedLang, themes)
        .then((highlighter) => {
          const loaded = highlighter.getLoadedLanguages();
          const effectiveLang: OfflineLang | 'text' =
            resolvedLang !== 'text' && loaded.includes(resolvedLang)
              ? resolvedLang
              : 'text';
          let result = readCache(cacheKey);
          if (!result) {
            const bucketKey = `${resolvedLang}:${light.key}:${dark.key}:${effectiveLang}`;
            result = highlightWithPrefixCache(
              highlighter,
              code,
              bucketKey,
              effectiveLang,
              light,
              dark,
              isIncomplete,
            );
            if (!isIncomplete) {
              writeCache(cacheKey, code, result);
            }
          }
          callback?.(result);
        })
        .catch(() => {
          callback?.({
            tokens: code.split('\n').map((line) => [
              {
                content: line,
                offset: 0,
              },
            ]),
          });
        });

      return null;
    },
  };
}

export const offlineCodePlugin: CodeHighlighterPlugin = createOfflineCodePlugin(
  {
    themes: ['github-light', 'github-dark'],
  },
);
