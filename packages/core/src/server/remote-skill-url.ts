import { lookup as dnsLookupCallback } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';

import { HttpError } from './validation.js';

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const REMOTE_SKILL_DNS_TIMEOUT_MS = 5_000;
const REMOTE_SKILL_REQUEST_TIMEOUT_MS = 30_000;
const REMOTE_SKILL_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUS_CODES = new Set([204, 205, 304]);

export const REMOTE_SKILL_URL_MESSAGES = {
  invalidCharacters: '技能链接无效，不能包含空白或控制字符。',
  localFilePath: '技能预览仅支持远端 HTTPS 链接，不支持本地文件路径。',
  invalidUrl: '技能链接不是合法的远端地址。',
  embeddedCredentials: '技能链接不允许内嵌凭据。',
  privateOrDisallowedHost: '不允许从本机或内网地址导入技能。',
  httpsOnly: '技能预览仅支持安全的 HTTPS 链接。',
  dnsTimeout: '远端技能链接主机解析超时，请稍后重试。',
  dnsUnresolvable: '无法解析远端技能链接的主机地址。',
  tooManyRedirects: '远端技能链接重定向次数过多。',
  invalidRedirectTarget: '远端技能链接重定向目标无效。',
} as const;

const INVALID_SKILL_URL_POLICY_MESSAGES: readonly string[] = [
  REMOTE_SKILL_URL_MESSAGES.invalidCharacters,
  REMOTE_SKILL_URL_MESSAGES.localFilePath,
  REMOTE_SKILL_URL_MESSAGES.invalidUrl,
  REMOTE_SKILL_URL_MESSAGES.embeddedCredentials,
  REMOTE_SKILL_URL_MESSAGES.privateOrDisallowedHost,
  REMOTE_SKILL_URL_MESSAGES.httpsOnly,
  REMOTE_SKILL_URL_MESSAGES.dnsUnresolvable,
  REMOTE_SKILL_URL_MESSAGES.tooManyRedirects,
  REMOTE_SKILL_URL_MESSAGES.invalidRedirectTarget,
];

export interface ResolvedSkillHostAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type RemoteSkillDnsLookup = (
  hostname: string,
  signal?: AbortSignal | null,
) => Promise<readonly ResolvedSkillHostAddress[]>;

export interface ValidatedRemoteSkillUrl {
  readonly url: string;
  readonly sourceLabel: string;
  readonly resolvedAddresses: readonly ResolvedSkillHostAddress[];
}

export interface ValidateRemoteSkillUrlOptions {
  readonly dnsLookup?: RemoteSkillDnsLookup;
  readonly signal?: AbortSignal | null;
}

export interface SafeRemoteSkillHopRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly resolvedAddresses: readonly ResolvedSkillHostAddress[];
  readonly signal?: AbortSignal | null;
}

export interface SafeRemoteSkillHopResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly cancelBody: () => void;
}

export type SafeRemoteSkillHopTransport = (
  req: SafeRemoteSkillHopRequest,
) => Promise<SafeRemoteSkillHopResponse>;

export interface CreateSafeRemoteSkillFetchOptions {
  readonly getDnsLookup?: () => RemoteSkillDnsLookup | undefined;
  readonly fallbackFetch?: typeof fetch;
  readonly transport?: SafeRemoteSkillHopTransport;
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/gu, '');
}

function stripZoneIdentifier(raw: string): string {
  const idx = raw.indexOf('%');
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

function parseIpv4Octets(
  ip: string,
): readonly [number, number, number, number] | null {
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(ip)) {
    return null;
  }
  const parts = ip.split('.').map((p) => Number(p));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return null;
  }
  return parts as unknown as readonly [number, number, number, number];
}

export function isPrivateIpv4Octets(
  a: number,
  b: number,
  c: number,
  _d: number,
): boolean {
  // 0.0.0.0/8 (unspecified / "this" network), 10.0.0.0/8 (RFC 1918), 127.0.0.0/8 (loopback)
  if (a === 0 || a === 10 || a === 127) return true;
  // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 0) return true;
  // 192.168.0.0/16 (RFC 1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (RFC 2544 benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved + broadcast)
  if (a >= 224) return true;
  return false;
}

export function isPrivateIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  return isPrivateIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
}

/**
 * Parses an IPv6 literal (with optional brackets, zone identifier, `::` compression,
 * and optional trailing dotted-quad IPv4 suffix) into 8 16-bit hextets (128 bits).
 * Returns `null` if the literal is not a valid IPv6 address.
 */
export function parseIpv6ToHextets(
  raw: string,
):
  | readonly [number, number, number, number, number, number, number, number]
  | null {
  const cleaned = stripZoneIdentifier(stripBrackets(raw.trim().toLowerCase()));
  if (!cleaned) return null;

  const doubleColonParts = cleaned.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (
    segmentStr: string,
    allowTrailingIpv4: boolean,
  ): number[] | null => {
    if (!segmentStr) return [];
    const tokens = segmentStr.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) return null;
      if (token.includes('.')) {
        if (!allowTrailingIpv4 || i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const firstPart = doubleColonParts[0];
    if (firstPart === undefined) return null;
    const hextets = parseSegmentList(firstPart, true);
    if (hextets?.length !== 8) return null;
    return hextets as unknown as readonly [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
  }

  const leftStr = doubleColonParts[0];
  const rightStr = doubleColonParts[1];
  if (leftStr === undefined || rightStr === undefined) return null;
  // Dotted IPv4 form is only legal at the very end of an IPv6 literal, never left of `::`.
  const left = parseSegmentList(leftStr, false);
  const right = parseSegmentList(rightStr, true);
  if (!left || !right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  const full = [...left, ...new Array<number>(missing).fill(0), ...right];
  if (full.length !== 8) return null;
  return full as unknown as readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
}

export function isPrivateOrDisallowedIpv6(raw: string): boolean {
  const hextets = parseIpv6ToHextets(raw);
  if (!hextets) {
    // Fail closed on malformed IPv6 literals.
    return true;
  }

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;

  // Unspecified (::/128)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 0
  ) {
    return true;
  }

  // Loopback (::1/128)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 1
  ) {
    return true;
  }

  const embeddedTailIsPrivate = (): boolean =>
    isPrivateIpv4Octets(
      (h6 >> 8) & 0xff,
      h6 & 0xff,
      (h7 >> 8) & 0xff,
      h7 & 0xff,
    );

  // IPv4-mapped IPv6 (::ffff:0:0/96) — covers both dotted-quad and hex-pair forms
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0xffff
  ) {
    return embeddedTailIsPrivate();
  }

  // IPv4-translated IPv6 (::ffff:0:0:0/96, RFC 2765)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0xffff &&
    h5 === 0
  ) {
    return embeddedTailIsPrivate();
  }

  // Deprecated IPv4-compatible IPv6 (::/96)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return embeddedTailIsPrivate();
  }

  // NAT64 well-known prefix (64:ff9b::/96) and local-use NAT64 (64:ff9b:1::/48)
  if (
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)
  ) {
    return true;
  }

  // Discard-only (100::/64)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // 6to4 (2002::/16) with embedded private IPv4 in h1..h2
  if (h0 === 0x2002) {
    if (
      isPrivateIpv4Octets(
        (h1 >> 8) & 0xff,
        h1 & 0xff,
        (h2 >> 8) & 0xff,
        h2 & 0xff,
      )
    ) {
      return true;
    }
  }

  // Unique Local Addresses (fc00::/7)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // Link-local (fe80::/10) and deprecated site-local (fec0::/10)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) {
    return true;
  }

  // Multicast (ff00::/8)
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = stripZoneIdentifier(
    stripBrackets(hostname.trim().toLowerCase()),
  ).replace(/\.+$/u, '');
  if (lower === 'localhost') return true;
  const ipVersion = isIP(lower);
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(lower);
    return octets !== null && octets[0] === 127;
  }
  if (ipVersion === 6) {
    const hextets = parseIpv6ToHextets(lower);
    if (!hextets) return false;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;
    return (
      h0 === 0 &&
      h1 === 0 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      h6 === 0 &&
      h7 === 1
    );
  }
  return false;
}

export function isPrivateOrDisallowedHost(hostname: string): boolean {
  const unbracketed = stripBrackets(hostname.trim().toLowerCase());
  if (!unbracketed) return true;
  const zoneStripped = stripZoneIdentifier(unbracketed);
  if (!zoneStripped) return true;

  const ipVersion = isIP(zoneStripped);
  if (ipVersion === 4) {
    return isPrivateIpv4(zoneStripped);
  }
  if (ipVersion === 6 || zoneStripped.includes(':')) {
    return isPrivateOrDisallowedIpv6(zoneStripped);
  }

  // Domain name rules only: never reject public domains such as `fcode.example.org`.
  const normalizedDomain = zoneStripped.replace(/\.+$/u, '');
  if (!normalizedDomain) return true;
  if (
    normalizedDomain === 'localhost' ||
    normalizedDomain.endsWith('.localhost')
  )
    return true;
  if (
    normalizedDomain.endsWith('.local') ||
    normalizedDomain.endsWith('.internal')
  )
    return true;
  return false;
}

function createAbortError(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException('The operation was aborted.', 'AbortError')
  );
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

async function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  throwIfAborted(signal);

  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      onAbort = () => {
        if (settled) return;
        settled = true;
        reject(createAbortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          reject(error);
        },
      );
    });
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

class DnsLookupTimeoutError extends Error {
  readonly code = 'ETIMEOUT';
  constructor() {
    super('DNS lookup timed out');
  }
}

type NodeDnsLookupAllCallback = (
  hostname: string,
  options: { all: true; verbatim: true },
  callback: (
    err: NodeJS.ErrnoException | null,
    addresses: readonly { address: string; family: number }[],
  ) => void,
) => void;

export interface RemoteSkillDnsLookupDeps {
  readonly lookup?: NodeDnsLookupAllCallback;
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
}

export interface DefaultRemoteSkillDnsLookup {
  (
    hostname: string,
    signal?: AbortSignal | null,
  ): Promise<readonly ResolvedSkillHostAddress[]>;
  (
    hostname: string,
    timeoutMs?: number,
    signal?: AbortSignal | null,
  ): Promise<readonly ResolvedSkillHostAddress[]>;
}

export function createDefaultRemoteSkillDnsLookup(
  deps: RemoteSkillDnsLookupDeps = {},
): DefaultRemoteSkillDnsLookup {
  const lookupImpl: NodeDnsLookupAllCallback =
    deps.lookup ?? (dnsLookupCallback as unknown as NodeDnsLookupAllCallback);
  const scheduleTimeout = deps.setTimeout ?? globalThis.setTimeout;
  const cancelTimeout = deps.clearTimeout ?? globalThis.clearTimeout;

  function lookup(
    hostname: string,
    signal?: AbortSignal | null,
  ): Promise<readonly ResolvedSkillHostAddress[]>;
  function lookup(
    hostname: string,
    timeoutMs?: number,
    signal?: AbortSignal | null,
  ): Promise<readonly ResolvedSkillHostAddress[]>;
  async function lookup(
    hostname: string,
    timeoutMsOrSignal:
      | number
      | AbortSignal
      | null = REMOTE_SKILL_DNS_TIMEOUT_MS,
    signal?: AbortSignal | null,
  ): Promise<readonly ResolvedSkillHostAddress[]> {
    const timeoutMs =
      typeof timeoutMsOrSignal === 'number'
        ? timeoutMsOrSignal
        : REMOTE_SKILL_DNS_TIMEOUT_MS;
    const effectiveSignal =
      typeof timeoutMsOrSignal === 'number'
        ? signal
        : (timeoutMsOrSignal ?? signal);

    throwIfAborted(effectiveSignal);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    try {
      return await new Promise<readonly ResolvedSkillHostAddress[]>(
        (resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            fn();
          };

          timer = scheduleTimeout(() => {
            finish(() => reject(new DnsLookupTimeoutError()));
          }, timeoutMs);
          timer.unref?.();

          if (effectiveSignal) {
            onAbort = () => {
              finish(() => reject(createAbortError(effectiveSignal)));
            };
            effectiveSignal.addEventListener('abort', onAbort, { once: true });
          }

          lookupImpl(
            hostname,
            { all: true, verbatim: true },
            (err, addresses) => {
              finish(() => {
                if (err) {
                  reject(err);
                  return;
                }
                const list: ResolvedSkillHostAddress[] = [];
                for (const entry of addresses ?? []) {
                  if (
                    entry &&
                    typeof entry.address === 'string' &&
                    (entry.family === 4 || entry.family === 6)
                  ) {
                    list.push({ address: entry.address, family: entry.family });
                  }
                }
                resolve(list);
              });
            },
          );
        },
      );
    } finally {
      if (timer !== undefined) {
        cancelTimeout(timer);
      }
      if (effectiveSignal && onAbort) {
        effectiveSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  return lookup;
}

export const defaultRemoteSkillDnsLookup: DefaultRemoteSkillDnsLookup =
  createDefaultRemoteSkillDnsLookup();

function classifyDnsError(error: unknown): HttpError {
  const code =
    typeof (error as { code?: unknown } | undefined)?.code === 'string'
      ? ((error as { code: string }).code ?? '').toUpperCase()
      : '';
  if (code === 'ETIMEOUT' || code === 'EAI_AGAIN' || code === 'ESERVFAIL') {
    return new HttpError(
      502,
      'SKILL_URL_DNS_FAILED',
      REMOTE_SKILL_URL_MESSAGES.dnsTimeout,
    );
  }
  return new HttpError(
    400,
    'INVALID_SKILL_URL',
    REMOTE_SKILL_URL_MESSAGES.dnsUnresolvable,
  );
}

/**
 * Unwraps an upstream `LOCAL_SKILL_HUB_REMOTE_DOWNLOAD_FAILED` (or `error.cause` chain)
 * produced when `createSafeRemoteSkillFetch` rejects a redirect hop or DNS lookup.
 */
export function mapWrappedRemoteSkillUrlError(
  error: unknown,
): HttpError | null {
  const seen = new Set<unknown>();
  let cursor: unknown = error;
  for (
    let depth = 0;
    depth < 5 && cursor && typeof cursor === 'object' && !seen.has(cursor);
    depth += 1
  ) {
    seen.add(cursor);
    if (
      cursor instanceof HttpError &&
      (cursor.code === 'INVALID_SKILL_URL' ||
        cursor.code === 'SKILL_URL_DNS_FAILED')
    ) {
      return cursor;
    }
    cursor = (cursor as { cause?: unknown }).cause;
  }

  const record = error as { code?: unknown; message?: unknown } | undefined;
  const code = typeof record?.code === 'string' ? record.code.trim() : '';
  const message =
    typeof record?.message === 'string' ? record.message.trim() : '';
  if (code !== 'LOCAL_SKILL_HUB_REMOTE_DOWNLOAD_FAILED' || !message) {
    return null;
  }
  if (message.includes(REMOTE_SKILL_URL_MESSAGES.dnsTimeout)) {
    return new HttpError(
      502,
      'SKILL_URL_DNS_FAILED',
      REMOTE_SKILL_URL_MESSAGES.dnsTimeout,
    );
  }
  if (
    INVALID_SKILL_URL_POLICY_MESSAGES.some((policyMsg) =>
      message.includes(policyMsg),
    )
  ) {
    return new HttpError(400, 'INVALID_SKILL_URL', message);
  }
  return null;
}

export async function validateRemoteSkillUrl(
  rawUrl: string,
  options: ValidateRemoteSkillUrlOptions = {},
): Promise<ValidatedRemoteSkillUrl> {
  const signal = options.signal ?? undefined;
  throwIfAborted(signal);

  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlChar(trimmed) || /\s/u.test(trimmed)) {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      REMOTE_SKILL_URL_MESSAGES.invalidCharacters,
    );
  }
  if (
    /^[a-zA-Z]:[\\/]/u.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.toLowerCase().startsWith('file:')
  ) {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      REMOTE_SKILL_URL_MESSAGES.localFilePath,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      REMOTE_SKILL_URL_MESSAGES.invalidUrl,
    );
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      REMOTE_SKILL_URL_MESSAGES.embeddedCredentials,
    );
  }

  const allowLocalTest =
    process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL === '1';
  const resolvedAddresses: ResolvedSkillHostAddress[] = [];

  if (parsed.protocol === 'https:') {
    if (!allowLocalTest) {
      if (isPrivateOrDisallowedHost(parsed.hostname)) {
        throw new HttpError(
          400,
          'INVALID_SKILL_URL',
          REMOTE_SKILL_URL_MESSAGES.privateOrDisallowedHost,
        );
      }
      const unbracketed = stripZoneIdentifier(
        stripBrackets(parsed.hostname.trim().toLowerCase()),
      );
      const ipVersion = isIP(unbracketed);
      if (ipVersion === 4 || ipVersion === 6) {
        resolvedAddresses.push({ address: unbracketed, family: ipVersion });
      } else {
        throwIfAborted(signal);
        const lookupFn = options.dnsLookup ?? defaultRemoteSkillDnsLookup;
        let addresses: readonly ResolvedSkillHostAddress[];
        try {
          addresses = await raceWithAbortSignal(
            lookupFn(parsed.hostname, signal),
            signal,
          );
        } catch (error) {
          if (signal?.aborted) {
            throw createAbortError(signal);
          }
          if (error instanceof DOMException && error.name === 'AbortError') {
            throw error;
          }
          throw classifyDnsError(error);
        }
        throwIfAborted(signal);
        if (!addresses || addresses.length === 0) {
          throw new HttpError(
            400,
            'INVALID_SKILL_URL',
            REMOTE_SKILL_URL_MESSAGES.dnsUnresolvable,
          );
        }
        for (const addr of addresses) {
          if (!addr?.address || isPrivateOrDisallowedHost(addr.address)) {
            throw new HttpError(
              400,
              'INVALID_SKILL_URL',
              REMOTE_SKILL_URL_MESSAGES.privateOrDisallowedHost,
            );
          }
          resolvedAddresses.push({
            address: addr.address,
            family: addr.family,
          });
        }
      }
    }
  } else if (
    parsed.protocol === 'http:' &&
    allowLocalTest &&
    isLoopbackHost(parsed.hostname)
  ) {
    // Allowed strictly under explicit test environment variable for offline verification stubs.
  } else {
    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      REMOTE_SKILL_URL_MESSAGES.httpsOnly,
    );
  }

  const safeLabel =
    `${parsed.origin}${parsed.pathname}`.replace(/\/+$/u, '') || parsed.origin;
  return { url: trimmed, sourceLabel: safeLabel, resolvedAddresses };
}

function normalizeHeadersToRecord(
  headersInit?: RequestInit['headers'],
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  const headers = new Headers(headersInit);
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function toWebHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

export function createPinnedSkillLookup(
  hostname: string,
  resolvedAddresses: readonly ResolvedSkillHostAddress[],
): NonNullable<http.RequestOptions['lookup']> {
  return (_host, lookupOptions, callback) => {
    let requestedFamily: 0 | 4 | 6 = 0;
    if (typeof lookupOptions === 'number') {
      if (lookupOptions === 4 || lookupOptions === 6)
        requestedFamily = lookupOptions;
    } else if (typeof lookupOptions === 'object' && lookupOptions !== null) {
      if (lookupOptions.family === 4 || lookupOptions.family === 'IPv4') {
        requestedFamily = 4;
      } else if (
        lookupOptions.family === 6 ||
        lookupOptions.family === 'IPv6'
      ) {
        requestedFamily = 6;
      }
    }

    const candidates =
      requestedFamily === 4 || requestedFamily === 6
        ? resolvedAddresses.filter((a) => a.family === requestedFamily)
        : resolvedAddresses;

    if (candidates.length === 0) {
      const notFoundErr = Object.assign(
        new Error(`getaddrinfo ENOTFOUND ${hostname}`),
        {
          code: 'ENOTFOUND',
          errno: -3008,
          syscall: 'getaddrinfo',
          hostname,
        },
      );
      callback(notFoundErr, '', requestedFamily === 6 ? 6 : 4);
      return;
    }

    if (
      typeof lookupOptions === 'object' &&
      lookupOptions !== null &&
      lookupOptions.all
    ) {
      callback(
        null,
        candidates.map((entry) => ({
          address: entry.address,
          family: entry.family,
        })),
      );
    } else {
      const first = candidates[0];
      if (!first) return;
      callback(null, first.address, first.family);
    }
  };
}

function defaultNodeHttpsTransport(
  req: SafeRemoteSkillHopRequest,
): Promise<SafeRemoteSkillHopResponse> {
  return new Promise<SafeRemoteSkillHopResponse>((resolve, reject) => {
    if (req.signal?.aborted) {
      reject(createAbortError(req.signal));
      return;
    }

    const hostname = stripBrackets(req.url.hostname);
    const pinnedLookup = createPinnedSkillLookup(
      hostname,
      req.resolvedAddresses,
    );

    const transportModule = req.url.protocol === 'http:' ? http : https;
    const clientReq = transportModule.request(
      {
        protocol: req.url.protocol,
        hostname,
        port: req.url.port ? Number(req.url.port) : undefined,
        path: `${req.url.pathname}${req.url.search}`,
        method: req.method,
        headers: req.headers,
        lookup: pinnedLookup,
        timeout: REMOTE_SKILL_REQUEST_TIMEOUT_MS,
        signal: req.signal ?? undefined,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const statusText = res.statusMessage ?? '';
        const headers = toWebHeaders(res.headers);
        const hasNullBody =
          req.method === 'HEAD' || NULL_BODY_STATUS_CODES.has(status);
        const body = hasNullBody
          ? null
          : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
        if (hasNullBody) {
          res.resume();
        }
        resolve({
          status,
          statusText,
          headers,
          body,
          cancelBody: () => {
            res.resume();
            res.destroy();
          },
        });
      },
    );

    clientReq.on('timeout', () => {
      const timeoutErr = new Error(
        'Remote skill download timed out',
      ) as NodeJS.ErrnoException;
      timeoutErr.code = 'ETIMEDOUT';
      clientReq.destroy(timeoutErr);
    });
    clientReq.on('error', reject);
    clientReq.end();
  });
}

/**
 * Creates a `fetch`-compatible function for outbound remote skill archive downloads that:
 * 1. Validates every URL and resolves DNS via `validateRemoteSkillUrl`, rejecting private/disallowed IPs.
 * 2. Pins the underlying socket connection to the validated IP(s) to prevent DNS rebinding.
 * 3. Follows redirects manually (up to 5 hops), re-validating every redirect target before connecting.
 *
 * When `TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL=1` is set, delegates to `fallbackFetch ?? globalThis.fetch`.
 */
export function createSafeRemoteSkillFetch(
  options: CreateSafeRemoteSkillFetchOptions = {},
): typeof fetch {
  const transport = options.transport ?? defaultNodeHttpsTransport;

  return (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if (process.env.TINY_BUNNY_ALLOW_LOCAL_SKILL_TEST_URL === '1') {
      return (options.fallbackFetch ?? globalThis.fetch)(input, init);
    }

    let currentUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const hasRequestBody =
      (init?.body !== undefined && init.body !== null) ||
      (input instanceof Request && input.body !== null);
    if (hasRequestBody) {
      throw new HttpError(
        400,
        'INVALID_SKILL_URL',
        REMOTE_SKILL_URL_MESSAGES.invalidUrl,
      );
    }
    const baseHeaders = normalizeHeadersToRecord(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);

    throwIfAborted(signal);

    let currentHeaders = { ...baseHeaders };

    for (
      let redirectCount = 0;
      redirectCount <= REMOTE_SKILL_MAX_REDIRECTS;
      redirectCount += 1
    ) {
      throwIfAborted(signal);
      const dnsLookup = options.getDnsLookup?.();
      const validated = await validateRemoteSkillUrl(currentUrl, {
        dnsLookup,
        signal,
      });
      throwIfAborted(signal);
      const parsedUrl = new URL(validated.url);

      const hopResponse = await transport({
        url: parsedUrl,
        method,
        headers: currentHeaders,
        resolvedAddresses: validated.resolvedAddresses,
        signal,
      });

      if (REDIRECT_STATUS_CODES.has(hopResponse.status)) {
        const location = hopResponse.headers.get('location');
        if (!location) {
          return new Response(hopResponse.body, {
            status: hopResponse.status,
            statusText: hopResponse.statusText,
            headers: hopResponse.headers,
          });
        }
        hopResponse.cancelBody();
        if (redirectCount >= REMOTE_SKILL_MAX_REDIRECTS) {
          throw new HttpError(
            400,
            'INVALID_SKILL_URL',
            REMOTE_SKILL_URL_MESSAGES.tooManyRedirects,
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, parsedUrl);
        } catch {
          throw new HttpError(
            400,
            'INVALID_SKILL_URL',
            REMOTE_SKILL_URL_MESSAGES.invalidRedirectTarget,
          );
        }
        if (nextUrl.origin !== parsedUrl.origin) {
          const sanitized: Record<string, string> = {};
          for (const [key, value] of Object.entries(currentHeaders)) {
            const lower = key.toLowerCase();
            if (lower === 'authorization' || lower === 'cookie') continue;
            sanitized[key] = value;
          }
          currentHeaders = sanitized;
        }
        if (
          hopResponse.status === 303 ||
          ((hopResponse.status === 301 || hopResponse.status === 302) &&
            method !== 'GET' &&
            method !== 'HEAD')
        ) {
          method = 'GET';
          const stripped: Record<string, string> = {};
          for (const [key, value] of Object.entries(currentHeaders)) {
            const lower = key.toLowerCase();
            if (lower === 'content-length' || lower === 'content-type')
              continue;
            stripped[key] = value;
          }
          currentHeaders = stripped;
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      return new Response(hopResponse.body, {
        status: hopResponse.status,
        statusText: hopResponse.statusText,
        headers: hopResponse.headers,
      });
    }

    throw new HttpError(
      400,
      'INVALID_SKILL_URL',
      REMOTE_SKILL_URL_MESSAGES.tooManyRedirects,
    );
  }) as typeof fetch;
}
