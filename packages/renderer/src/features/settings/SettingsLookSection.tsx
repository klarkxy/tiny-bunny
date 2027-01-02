import type {
  CliChatBridge,
  ConversationId,
  PreferencesPatch,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { SettingRow } from '@/components/blocks';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { defaultPalette } from '@/lib/palette';
import { PalettePicker } from './PalettePicker';
import { UsageStatsSection } from './UsageStatsSection';

const THEME_OPTIONS: readonly {
  readonly value: SettingsData['preferences']['theme'];
  readonly label: string;
}[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];

export interface SettingsLookSectionProps {
  readonly visible: boolean;
  readonly theme: string;
  readonly settings: SettingsData;
  readonly activeConversationId?: ConversationId;
  readonly cliChat?: CliChatBridge;
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  readonly onUpdatePreferences?: (
    patch: PreferencesPatch,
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
  const handleSelectTheme = (
    nextTheme: SettingsData['preferences']['theme'],
  ) => {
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
  };

  return (
    <section data-testid="settings-section-look">
      <h4 className="sr-only">外观与数据</h4>

      <div className="tb-rows">
        <SettingRow
          label="外观"
          control={
            <fieldset className="tb-seg" aria-label="外观">
              {THEME_OPTIONS.map((opt) => (
                <Button
                  key={opt.value}
                  variant="ghost"
                  size="sm"
                  className="tb-seg-btn h-7 min-h-7 rounded-sm border-0 px-3 text-xs aria-[pressed=true]:bg-card aria-[pressed=true]:font-semibold aria-[pressed=true]:text-foreground aria-[pressed=true]:shadow-xs"
                  aria-pressed={theme === opt.value}
                  data-testid={`theme-option-${opt.value}`}
                  onClick={() => handleSelectTheme(opt.value)}
                >
                  {opt.label}
                </Button>
              ))}
            </fieldset>
          }
        />

        <SettingRow
          label="关窗后常驻托盘"
          htmlFor="settings-keep-in-tray"
          description="关闭主窗口后后台任务会继续完成"
          control={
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
          }
        />
      </div>

      <PalettePicker
        palette={settings.preferences.palette ?? defaultPalette}
        onSelect={(palette) => {
          if (onUpdatePreferences) void onUpdatePreferences({ palette });
          else
            void onChange?.({
              kind: 'preferences',
              preferences: { palette },
            });
        }}
      />

      <p className="account-hint mt-2 text-faint">
        数据保存在本机，无遥测上报。纯净历史只保留你的原话与最终答复。项目约定与纯净历史独立生效，不受记忆开关影响。
      </p>

      <div className="mt-5">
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
