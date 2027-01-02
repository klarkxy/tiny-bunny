import {
  AudioLines,
  Columns2,
  FilePenLine,
  KeyRound,
  LogIn,
  type LucideIcon,
  Plus,
} from 'lucide-react';
import { Button } from '@/components/ui/button';

export type FirstLaunchAccountIntent = 'login' | 'api-key' | 'custom-provider';

export interface FirstLaunchCardProps {
  readonly onOpenAccountSettings: (intent: FirstLaunchAccountIntent) => void;
}

/**
 * First-launch onboarding card shown on an empty main conversation when no
 * runnable model source is configured yet. Matches `docs/design/prototype/index.html`
 * `.welcome` layout and copy.
 */
export function FirstLaunchCard({
  onOpenAccountSettings,
}: FirstLaunchCardProps) {
  return (
    <section
      className="tb-welcome"
      data-testid="first-launch-card"
      aria-label="首次启动引导"
    >
      <div className="tb-bunny-welcome" aria-hidden="true" />
      <h2 className="tb-welcome-title">先给 Bunny 接上一个模型</h2>
      <p className="tb-welcome-text">
        接好之后就能直接把活交给它。账号和密钥只保存在这台电脑上。
      </p>
      <div className="tb-welcome-choices">
        <Button
          variant="ghost"
          className="tb-welcome-choice tb-welcome-choice-main h-auto min-h-14 w-full justify-start gap-3 rounded-md border border-primary/45 bg-accent px-3 py-3 text-left whitespace-normal hover:border-primary/65 hover:bg-accent/80"
          data-testid="first-launch-login"
          onClick={() => onOpenAccountSettings('login')}
        >
          <LogIn
            className="tb-welcome-choice-icon size-5 shrink-0"
            aria-hidden="true"
          />
          <span className="tb-welcome-choice-body">
            <strong className="tb-welcome-choice-title">
              登录 MiniMax 账号
            </strong>
            <span className="tb-welcome-choice-sub">在浏览器里完成，推荐</span>
          </span>
        </Button>

        <Button
          variant="ghost"
          className="tb-welcome-choice h-auto min-h-14 w-full justify-start gap-3 rounded-md border border-border bg-background px-3 py-3 text-left whitespace-normal hover:border-line-strong hover:bg-secondary"
          data-testid="first-launch-api-key"
          onClick={() => onOpenAccountSettings('api-key')}
        >
          <KeyRound
            className="tb-welcome-choice-icon size-5 shrink-0"
            aria-hidden="true"
          />
          <span className="tb-welcome-choice-body">
            <strong className="tb-welcome-choice-title">我有 API 密钥</strong>
            <span className="tb-welcome-choice-sub">
              MiniMax、OpenAI、Anthropic、Gemini 都可以
            </span>
          </span>
        </Button>

        <Button
          variant="ghost"
          className="tb-welcome-choice h-auto min-h-14 w-full justify-start gap-3 rounded-md border border-border bg-background px-3 py-3 text-left whitespace-normal hover:border-line-strong hover:bg-secondary"
          data-testid="first-launch-custom-provider"
          onClick={() => onOpenAccountSettings('custom-provider')}
        >
          <Plus
            className="tb-welcome-choice-icon size-5 shrink-0"
            aria-hidden="true"
          />
          <span className="tb-welcome-choice-body">
            <strong className="tb-welcome-choice-title">
              添加其他模型来源
            </strong>
            <span className="tb-welcome-choice-sub">
              兼容 OpenAI 接口的服务
            </span>
          </span>
        </Button>
      </div>
    </section>
  );
}

const EMPTY_CHAT_SUGGESTIONS: readonly {
  readonly id: string;
  readonly icon: LucideIcon;
  readonly label: string;
  readonly prompt: string;
}[] = [
  {
    id: 'meeting-notes',
    icon: AudioLines,
    label: '整理会议纪要',
    prompt: '帮我把这份会议录音整理成纪要',
  },
  {
    id: 'compare-quotes',
    icon: Columns2,
    label: '对比几份报价',
    prompt: '对比一下这三份报价',
  },
  {
    id: 'rewrite-readme',
    icon: FilePenLine,
    label: '改写 README',
    prompt: '把这个仓库的 README 改得更好读',
  },
];

export interface EmptyChatWelcomeProps {
  readonly onSelectSuggestion?: (prompt: string) => void;
}

/**
 * Calm empty state shown on an empty main conversation when at least one
 * runnable model source is ready. Matches prototype `.empty-hello`.
 */
export function EmptyChatWelcome({
  onSelectSuggestion,
}: EmptyChatWelcomeProps) {
  return (
    <section
      className="tb-empty-hello"
      data-testid="empty-chat-welcome"
      aria-label="新对话引导"
    >
      <div className="tb-bunny-welcome" aria-hidden="true" />
      <h2 className="tb-empty-hello-title">新的一页</h2>
      <p className="tb-empty-hello-sub">说说想做的事，或者把文件拖进来。</p>
      {onSelectSuggestion && (
        <div className="tb-empty-suggests">
          {EMPTY_CHAT_SUGGESTIONS.map((item) => (
            <Button
              key={item.id}
              variant="ghost"
              size="sm"
              title={item.prompt}
              className="tb-empty-suggest-chip font-normal"
              data-testid={`empty-suggest-${item.id}`}
              onClick={() => onSelectSuggestion(item.prompt)}
            >
              <item.icon className="size-3.5" aria-hidden="true" />
              {item.label}
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}
