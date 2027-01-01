import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SwarmMessage, SwarmRecord } from '@tiny-bunny/shared-contract';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Button, buttonVariants } from '../components/ui/button';
import { ScrollArea, ScrollBar } from '../components/ui/scroll-area';
import { Switch } from '../components/ui/switch';
import { SwarmBoardTab } from '../features/swarm/SwarmBoardTab';

const __dirname = dirname(fileURLToPath(import.meta.url));
const STYLE_CSS = readFileSync(resolve(__dirname, '../style.css'), 'utf8');

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((ch) => ch + ch)
          .join('')
      : clean;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const channels = hexToRgb(hex).map((value) => {
    const srgb = value / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return (
    0.2126 * (channels[0] ?? 0) +
    0.7152 * (channels[1] ?? 0) +
    0.0722 * (channels[2] ?? 0)
  );
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssBlock(css: string, anchor: RegExp): string {
  const match = anchor.exec(css);
  expect(match, `Expected CSS block matching ${anchor}`).not.toBeNull();
  const start = (match?.index ?? 0) + (match?.[0].length ?? 0);
  let depth = 1;
  let cursor = start;
  while (cursor < css.length && depth > 0) {
    if (css[cursor] === '{') depth += 1;
    else if (css[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return css.slice(start, cursor - 1);
}

function extractLightDarkHexTokens(
  block: string,
  tokenName: string,
): { readonly light: string; readonly dark: string } {
  const escaped = tokenName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `${escaped}:\\s*light-dark\\(\\s*(#[0-9a-fA-F]{3,6})\\s*,\\s*(#[0-9a-fA-F]{3,6})\\s*\\);`,
  ).exec(block);
  expect(
    match?.[1] && match?.[2],
    `Expected light-dark() hex declaration for ${tokenName}`,
  ).toBeTruthy();
  return {
    light: match?.[1] ?? '#000000',
    dark: match?.[2] ?? '#000000',
  };
}

describe('Control contrast tokens and accessible Switch / Button / ScrollArea primitives', () => {
  it('defines --control-border and --control-track in @theme inline and :root light-dark() tokens with >= 3:1 WCAG 2.2 SC 1.4.11 contrast', () => {
    expect(STYLE_CSS).toContain(
      '--color-control-border: var(--control-border);',
    );
    expect(STYLE_CSS).toContain('--color-control-track: var(--control-track);');

    const rootBlock = extractCssBlock(STYLE_CSS, /:root\s*\{/);
    const darkBlock = extractCssBlock(
      STYLE_CSS,
      /:root:has\(main\[data-theme="dark"\]\),\s*main\[data-theme="dark"\]\s*\{/,
    );
    const systemDarkBlock = extractCssBlock(
      STYLE_CSS,
      /:root:has\(main\[data-theme="system"\]\),\s*main\[data-theme="system"\]\s*\{/,
    );

    // Preserves 14px root font, dark color-scheme triggers, and decorative --line tokens
    expect(rootBlock).toContain('14px / 1.6');
    expect(darkBlock).toContain('color-scheme: dark;');
    expect(systemDarkBlock).toContain('color-scheme: dark;');
    expect(extractLightDarkHexTokens(rootBlock, '--line')).toEqual({
      light: '#e5e6e8',
      dark: '#363638',
    });

    const controlBorder = extractLightDarkHexTokens(
      rootBlock,
      '--control-border',
    );
    const controlTrack = extractLightDarkHexTokens(
      rootBlock,
      '--control-track',
    );
    const surface = extractLightDarkHexTokens(rootBlock, '--surface');
    const paper = extractLightDarkHexTokens(rootBlock, '--paper');
    const alt = extractLightDarkHexTokens(rootBlock, '--alt');
    const highlight = extractLightDarkHexTokens(rootBlock, '--highlight-color');

    // Verify WCAG 2.2 SC 1.4.11 (>= 3:1) contrast directly from parsed light-dark() tokens
    for (const mode of ['light', 'dark'] as const) {
      for (const controlColor of [controlBorder[mode], controlTrack[mode]]) {
        expect(
          contrastRatio(controlColor, surface[mode]),
        ).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(controlColor, paper[mode])).toBeGreaterThanOrEqual(
          3,
        );
        expect(contrastRatio(controlColor, alt[mode])).toBeGreaterThanOrEqual(
          3,
        );
      }

      // Thumb (--surface) vs checked (--highlight-color) and unchecked (--control-track)
      expect(
        contrastRatio(surface[mode], highlight[mode]),
      ).toBeGreaterThanOrEqual(3);
      expect(
        contrastRatio(surface[mode], controlTrack[mode]),
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('renders Switch with >= 24px target minimums and high-contrast track/border tokens in SSR fallback mode', () => {
    const html = renderToStaticMarkup(
      <Switch checked={false} aria-label="测试开关" />,
    );
    expect(html).toContain('role="switch"');
    expect(html).toContain('data-state="unchecked"');
    expect(html).toContain('h-[24px]');
    expect(html).toContain('min-h-[24px]');
    expect(html).toContain('w-[42px]');
    expect(html).toContain('min-w-[42px]');
    expect(html).toContain('border-control-border');
    expect(html).toContain('data-[state=unchecked]:bg-control-track');
    expect(html).not.toContain('h-5');
    expect(html).not.toContain('min-h-0');
  });

  it('renders Radix Switch branch with 24x42px target, high-contrast track, and 18px thumb', () => {
    const globals = globalThis as Record<string, unknown>;
    const hadWindow = Object.hasOwn(globals, 'window');
    const hadDocument = Object.hasOwn(globals, 'document');
    const prevWindow = globals.window;
    const prevDocument = globals.document;
    try {
      globals.window = {};
      globals.document = {
        body: { closest: () => null },
      };
      let html = '';
      act(() => {
        html = renderToStaticMarkup(
          <Switch checked={false} aria-label="Radix 开关" />,
        );
      });
      expect(html).toContain('data-slot="switch"');
      expect(html).toContain('h-[24px]');
      expect(html).toContain('min-h-[24px]');
      expect(html).toContain('w-[42px]');
      expect(html).toContain('min-w-[42px]');
      expect(html).toContain('border-control-border');
      expect(html).toContain('data-[state=unchecked]:bg-control-track');
      expect(html).not.toContain('hover:bg-secondary');
      expect(html).toContain('data-slot="switch-thumb"');
      expect(html).toContain('size-[18px]');
      expect(html).toContain('data-[state=checked]:translate-x-[18px]');
      expect(html).toContain('bg-card');
    } finally {
      if (hadWindow) {
        globals.window = prevWindow;
      } else {
        delete globals.window;
      }
      if (hadDocument) {
        globals.document = prevDocument;
      } else {
        delete globals.document;
      }
    }
  });

  it('enforces 24px minimum target size on Button xs and icon-xs variants', () => {
    const xsClasses = buttonVariants({ size: 'xs' });
    const iconXsClasses = buttonVariants({ size: 'icon-xs' });
    expect(xsClasses).toContain('min-h-[24px]');
    expect(xsClasses).toContain('min-w-[24px]');
    expect(iconXsClasses).toContain('min-h-[24px]');
    expect(iconXsClasses).toContain('min-w-[24px]');

    const html = renderToStaticMarkup(
      <>
        <Button size="xs">编辑</Button>
        <Button size="icon-xs" aria-label="删除">
          ×
        </Button>
      </>,
    );
    expect(html).toContain('min-h-[24px]');
    expect(html).toContain('min-w-[24px]');

    // Verify icon-xs chip/badge remove buttons do not override size below 24px
    const chatSource = readFileSync(resolve(__dirname, '../Chat.tsx'), 'utf8');
    const workersSource = readFileSync(
      resolve(__dirname, '../components/WorkersConfigPanel.tsx'),
      'utf8',
    );
    expect(chatSource).not.toContain('size-5 min-h-5');
    expect(workersSource).not.toContain('size-4 min-h-4');
  });

  it('makes ScrollArea viewport keyboard-focusable by default, supports overrides, and uses bg-control-border on ScrollAreaThumb', () => {
    const defaultHtml = renderToStaticMarkup(
      <ScrollArea viewportRole="region" viewportAriaLabel="消息列表">
        <div>消息内容</div>
      </ScrollArea>,
    );
    expect(defaultHtml).toContain('data-slot="scroll-area-viewport"');
    expect(defaultHtml).toContain('tabindex="0"');
    expect(defaultHtml).toContain('role="region"');
    expect(defaultHtml).toContain('aria-label="消息列表"');
    expect(defaultHtml).toContain('focus-visible:outline-2');

    const optOutHtml = renderToStaticMarkup(
      <ScrollArea viewportTabIndex={-1}>
        <button type="button">内部按钮</button>
      </ScrollArea>,
    );
    expect(optOutHtml).toContain('tabindex="-1"');

    // Verify ScrollBar thumb uses bg-control-border instead of bg-border
    const scrollBarSource = readFileSync(
      resolve(__dirname, '../components/ui/scroll-area.tsx'),
      'utf8',
    );
    expect(scrollBarSource).toContain('bg-control-border');
    expect(scrollBarSource).not.toContain('bg-border');
    expect(ScrollBar).toBeTypeOf('function');
  });

  it('renders SwarmBoardTab ScrollArea viewport as a keyboard-focusable accessible region', () => {
    const swarm: SwarmRecord = {
      id: 'swarm-1',
      title: '测试蜂群',
      goal: '验证无障碍滚动区域',
      status: 'active',
      mode: 'team',
      sourceConversationId: 'conv-1',
      rootWorkspacePath: '/tmp/workspace',
      coordinatorMemberId: 'member-coord',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    const messages: SwarmMessage[] = [
      {
        id: 'msg-1',
        swarmId: 'swarm-1',
        seq: 1,
        author: 'coordinator',
        authorType: 'member',
        kind: 'post',
        mentions: [],
        body: '第一条进度消息',
        createdAt: '2026-01-01T00:01:00Z',
      },
    ];
    const html = renderToStaticMarkup(
      <SwarmBoardTab
        activeSwarm={swarm}
        members={[]}
        messages={messages}
        lastSeq={1}
        draft=""
        onDraftChange={() => {}}
        postingMessage={false}
        canRefresh={true}
        canPost={true}
        onRefresh={() => {}}
        onInsertMention={() => {}}
        onPost={() => {}}
      />,
    );
    expect(html).toContain('data-slot="scroll-area-viewport"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="蜂群留言板消息流"');
  });
});
