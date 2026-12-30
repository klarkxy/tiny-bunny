import { cjk } from '@streamdown/cjk';
import { memo } from 'react';
import {
  type ControlsConfig,
  type LinkSafetyConfig,
  type PluginConfig,
  Streamdown,
  type StreamdownTranslations,
} from 'streamdown';
import { offlineCodePlugin } from '../lib/shiki-code-plugin';
import { cn } from '../lib/utils';

export const STREAMDOWN_PLUGINS: PluginConfig = {
  code: offlineCodePlugin,
  cjk,
};

const STREAMDOWN_CONTROLS: ControlsConfig = {
  code: {
    copy: true,
    download: false,
  },
  table: {
    copy: true,
    download: false,
    fullscreen: false,
  },
};

const STREAMDOWN_LINK_SAFETY: LinkSafetyConfig = {
  enabled: false,
};

const STREAMDOWN_TRANSLATIONS: Partial<StreamdownTranslations> = {
  copyCode: '复制代码',
  copied: '已复制',
  copyTable: '复制表格',
  copyTableAsCsv: '复制为 CSV',
  copyTableAsMarkdown: '复制为 Markdown',
  copyTableAsTsv: '复制为 TSV',
  close: '关闭',
};

export interface MarkdownReplyProps {
  readonly text: string;
  readonly streaming?: boolean;
  readonly className?: string;
}

/**
 * Streaming-aware Markdown renderer backed by Streamdown with CJK emphasis fixes
 * and a pure-JS offline Shiki syntax highlighter (zero WASM, zero unsafe-eval, zero CDN).
 * Memoized so completed messages skip re-parsing while later replies stream.
 */
export const MarkdownReply = memo(function MarkdownReply({
  text,
  streaming = false,
  className,
}: MarkdownReplyProps) {
  return (
    <Streamdown
      plugins={STREAMDOWN_PLUGINS}
      mode={streaming ? 'streaming' : 'static'}
      isAnimating={streaming}
      parseIncompleteMarkdown={streaming}
      controls={STREAMDOWN_CONTROLS}
      linkSafety={STREAMDOWN_LINK_SAFETY}
      translations={STREAMDOWN_TRANSLATIONS}
      lineNumbers={false}
      codeBlockMaxHeight={320}
      tableMaxHeight={260}
      className={cn('tb-markdown', className)}
    >
      {text}
    </Streamdown>
  );
});
