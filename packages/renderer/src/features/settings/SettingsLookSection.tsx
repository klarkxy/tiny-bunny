import type {
  CliChatBridge,
  ConversationId,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { UsageStatsSection } from './UsageStatsSection';

export interface SettingsLookSectionProps {
  readonly visible: boolean;
  readonly theme: string;
  readonly settings: SettingsData;
  readonly activeConversationId?: ConversationId;
  readonly cliChat?: CliChatBridge;
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  readonly onUpdatePreferences?: (
    patch: Partial<Pick<SettingsData['preferences'], 'theme' | 'keepInTray'>>,
  ) => Promise<boolean> | undefined;
  readonly onNotify?: (message: string) => void;
}

export function SettingsLookSection({
  visible,
  theme,
  settings,
  activeConversationId = 'bunny',
  cliChat,
  onChange,
  onUpdatePreferences,
  onNotify,
}: SettingsLookSectionProps) {
  return (
    <section data-testid="settings-section-look">
      <h3>外观与数据</h3>
      <p className="account-hint" style={{ marginTop: 4 }}>
        所有数据均仅保存在本机，无遥测上报。
      </p>

      <div className="setting-action justify-between" style={{ marginTop: 10 }}>
        <span>外观</span>
        <Select
          value={theme}
          onValueChange={(next) => {
            const nextTheme = next as SettingsData['preferences']['theme'];
            if (onUpdatePreferences) {
              void onUpdatePreferences({ theme: nextTheme });
            } else {
              void onChange?.({
                kind: 'preferences',
                preferences: {
                  theme: nextTheme,
                  keepInTray: settings.preferences.keepInTray,
                },
              });
            }
          }}
        >
          <SelectTrigger aria-label="外观" className="min-w-[128px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            <SelectGroup>
              <SelectItem value="system">跟随系统</SelectItem>
              <SelectItem value="light">暖白</SelectItem>
              <SelectItem value="dark">夜梅</SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>

      <div className="setting-action justify-between">
        <label htmlFor="settings-keep-in-tray">关窗后常驻托盘</label>
        <Switch
          id="settings-keep-in-tray"
          checked={settings.preferences.keepInTray}
          aria-label="关窗后常驻托盘"
          onCheckedChange={(checked) => {
            if (onUpdatePreferences) {
              void onUpdatePreferences({ keepInTray: checked });
            } else {
              void onChange?.({
                kind: 'preferences',
                preferences: {
                  theme: settings.preferences.theme,
                  keepInTray: checked,
                },
              });
            }
          }}
        />
      </div>

      <p className="account-hint" style={{ marginTop: 6 }}>
        无遥测。纯净历史仅保留你的原话与最终答复；项目约定与纯净历史独立生效，不受记忆开关影响。
      </p>

      <div style={{ marginTop: 16 }}>
        <UsageStatsSection
          conversationId={activeConversationId}
          visible={visible}
          cliChat={cliChat}
          onNotify={onNotify}
        />
      </div>
    </section>
  );
}
