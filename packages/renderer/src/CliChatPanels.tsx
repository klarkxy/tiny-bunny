import type {
  CliChatBridge,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import { BarChart3, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { UsageStatsSection } from '@/features/settings/UsageStatsSection';

export type CliChatDrawerTab = 'usage';

export interface CliChatDrawerProps {
  readonly tab: CliChatDrawerTab;
  readonly onClose: () => void;
  readonly conversationId: ConversationId;
  readonly cliChat?: CliChatBridge;
  readonly onNotify?: (message: string) => void;
}

export function CliChatDrawer({
  onClose,
  conversationId,
  cliChat,
  onNotify,
}: CliChatDrawerProps) {
  return (
    <aside className="tb-side cli-chat-drawer" aria-label="用量统计">
      <header className="tb-side-head">
        <BarChart3
          className="size-4 text-muted-foreground"
          aria-hidden="true"
        />
        <h3 className="m-0 text-lg font-semibold text-foreground">用量统计</h3>
        <Button
          variant="ghost"
          size="icon"
          className="ml-auto"
          title="收起面板"
          aria-label="收起用量统计"
          onClick={onClose}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </header>
      <div className="pages settings">
        <UsageStatsSection
          conversationId={conversationId}
          visible
          cliChat={cliChat}
          onNotify={onNotify}
        />
      </div>
    </aside>
  );
}
