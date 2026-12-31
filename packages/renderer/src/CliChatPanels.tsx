import type {
  CliChatBridge,
  ConversationId,
} from '@tiny-bunny/shared-contract';
import { BarChart3, X } from 'lucide-react';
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
    <aside className="cli-chat-drawer" aria-label="用量统计">
      <header>
        <BarChart3 size={16} />
        <strong>用量统计</strong>
        <button
          type="button"
          className="ml-auto"
          title="收起面板"
          aria-label="收起用量统计"
          onClick={onClose}
        >
          <X />
        </button>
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
