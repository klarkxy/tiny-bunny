import type {
  CliAccountBridge,
  CliBridgesBridge,
  CliChatBridge,
  CliExtensionsBridge,
  CliSecurityBridge,
  FolderGrant,
  FolderRef,
  SettingsChange,
  Settings as SettingsData,
  WorkerOccupancySnapshot,
} from '@tiny-bunny/shared-contract';
import { X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { WorkersBridgeSlice } from '@/components/WorkersConfigPanel';
import {
  useCliAccountBridge,
  useCliBridgesBridge,
  useCliChatBridge,
  useCliExtensionsBridge,
  useCliSecurityBridge,
  useWorkersBridge,
} from '@/context/BridgeContext';
import { SettingsAccountSection } from '@/features/settings/SettingsAccountSection';
import {
  type AdvancedSubTab,
  SettingsAdvancedSection,
} from '@/features/settings/SettingsAdvancedSection';
import { SettingsAppsSection } from '@/features/settings/SettingsAppsSection';
import { SettingsFoldersSection } from '@/features/settings/SettingsFoldersSection';
import { SettingsLookSection } from '@/features/settings/SettingsLookSection';
import type { SettingsSection } from '@/stores';

const PRIMARY_NAV_ITEMS: readonly {
  readonly id: Exclude<SettingsSection, 'advanced'>;
  readonly label: string;
}[] = [
  { id: 'account', label: '账号与模型' },
  { id: 'apps', label: '小程序与插件' },
  { id: 'folders', label: '文件夹' },
  { id: 'look', label: '外观与数据' },
];

export interface SettingsScreenProps {
  readonly visible: boolean;
  readonly section?: SettingsSection;
  readonly advancedTab?: AdvancedSubTab;
  readonly onSelectSection?: (section: SettingsSection) => void;
  readonly close: () => void;
  readonly theme: string;
  readonly settings: SettingsData;
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  readonly onUpdatePreferences?: (
    patch: Partial<Pick<SettingsData['preferences'], 'theme' | 'keepInTray'>>,
  ) => Promise<boolean> | undefined;
  readonly cliAccount?: CliAccountBridge;
  readonly cliSecurity?: CliSecurityBridge;
  readonly cliExtensions?: CliExtensionsBridge;
  readonly cliBridges?: CliBridgesBridge;
  readonly cliChat?: CliChatBridge;
  readonly workersBridge?: WorkersBridgeSlice;
  readonly liveOccupancy?: WorkerOccupancySnapshot | null;
  readonly activeConversationId?: string;
  readonly onChooseAndGrantFolder?: () => Promise<void> | undefined;
  readonly onUpdateFolderAccess?: (
    folder: FolderRef,
    access: FolderGrant['access'],
  ) => Promise<boolean> | undefined;
  readonly onRevokeFolder?: (folderId: string) => Promise<void> | undefined;
  readonly onNotify?: (message: string) => void;
  readonly onAccountUpdated?: () =>
    | Promise<SettingsData | undefined>
    | undefined;
  readonly onExtensionsUpdated?: () => void;
  readonly onSkillsChanged?: () => void;
  readonly onOpenMiniApp?: (pluginId: string) => void;
}

export function SettingsScreen({
  visible,
  section: controlledSection,
  advancedTab,
  onSelectSection,
  close,
  theme,
  settings,
  onChange,
  onUpdatePreferences,
  cliAccount: cliAccountProp,
  cliSecurity: cliSecurityProp,
  cliExtensions: cliExtensionsProp,
  cliBridges: cliBridgesProp,
  cliChat: cliChatProp,
  workersBridge: workersBridgeProp,
  liveOccupancy,
  activeConversationId,
  onChooseAndGrantFolder,
  onUpdateFolderAccess,
  onRevokeFolder,
  onNotify,
  onAccountUpdated,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
}: SettingsScreenProps) {
  const cliAccount = useCliAccountBridge(cliAccountProp);
  const cliSecurity = useCliSecurityBridge(cliSecurityProp);
  const cliExtensions = useCliExtensionsBridge(cliExtensionsProp);
  const cliBridges = useCliBridgesBridge(cliBridgesProp);
  const cliChat = useCliChatBridge(cliChatProp);
  const workersBridge = useWorkersBridge(workersBridgeProp);

  const [localSection, setLocalSection] = useState<SettingsSection>(
    controlledSection ?? 'account',
  );

  useEffect(() => {
    if (controlledSection) {
      setLocalSection(controlledSection);
    }
  }, [controlledSection]);

  const activeSection: SettingsSection = controlledSection ?? localSection;

  const handleSelectSection = (next: SettingsSection) => {
    setLocalSection(next);
    onSelectSection?.(next);
  };

  return (
    <aside
      hidden={!visible}
      className="tb-side"
      aria-label="设置"
      data-testid="settings-screen"
      data-settings-section={activeSection}
    >
      <header className="tb-side-head">
        <h3 className="m-0 text-lg font-semibold text-foreground">设置</h3>
        <span className="text-xs text-faint">本地生效 · 无遥测</span>
        <Button
          variant="ghost"
          size="icon"
          className="ml-auto"
          title="关闭设置"
          aria-label="关闭设置"
          data-testid="settings-close-btn"
          onClick={close}
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </header>

      <div className="settings-shell">
        <nav className="settings-nav" aria-label="设置分节">
          {PRIMARY_NAV_ITEMS.map((item) => (
            <Button
              key={item.id}
              variant="ghost"
              className="settings-nav-item w-full justify-start text-left aria-[current=page]:bg-card aria-[current=page]:font-semibold aria-[current=page]:text-foreground"
              aria-current={activeSection === item.id ? 'page' : undefined}
              data-settings-nav={item.id}
              data-testid={`settings-nav-${item.id}`}
              onClick={() => handleSelectSection(item.id)}
            >
              {item.label}
            </Button>
          ))}
          <hr className="settings-nav-divider" />
          <Button
            variant="ghost"
            className="settings-nav-item w-full justify-start text-left aria-[current=page]:bg-card aria-[current=page]:font-semibold aria-[current=page]:text-foreground"
            aria-current={activeSection === 'advanced' ? 'page' : undefined}
            data-settings-nav="advanced"
            data-testid="settings-nav-advanced"
            onClick={() => handleSelectSection('advanced')}
          >
            高级
          </Button>
        </nav>

        <div className="pages settings settings-page">
          {activeSection === 'account' && (
            <SettingsAccountSection
              visible={visible}
              settings={settings}
              cliAccount={cliAccount}
              activeConversationId={activeConversationId}
              onChange={onChange}
              onNotify={onNotify}
              onAccountUpdated={onAccountUpdated}
            />
          )}

          {activeSection === 'apps' && (
            <SettingsAppsSection
              visible={visible}
              settings={settings}
              cliExtensions={cliExtensions}
              activeConversationId={activeConversationId}
              onChange={onChange}
              onNotify={onNotify}
              onExtensionsUpdated={onExtensionsUpdated ?? onAccountUpdated}
              onSkillsChanged={onSkillsChanged}
              onOpenMiniApp={onOpenMiniApp}
            />
          )}

          {activeSection === 'folders' && (
            <SettingsFoldersSection
              folders={settings.files.folders}
              onChange={onChange}
              onChooseAndGrantFolder={onChooseAndGrantFolder}
              onUpdateFolderAccess={onUpdateFolderAccess}
              onRevokeFolder={onRevokeFolder}
              onAccountUpdated={onAccountUpdated}
            />
          )}

          {activeSection === 'look' && (
            <SettingsLookSection
              visible={visible}
              theme={theme}
              settings={settings}
              activeConversationId={activeConversationId}
              cliChat={cliChat}
              onChange={onChange}
              onUpdatePreferences={onUpdatePreferences}
              onNotify={onNotify}
            />
          )}

          {activeSection === 'advanced' && (
            <SettingsAdvancedSection
              visible={visible}
              settings={settings}
              folders={settings.files.folders}
              initialSubTab={advancedTab}
              cliSecurity={cliSecurity}
              cliBridges={cliBridges}
              cliExtensions={cliExtensions}
              workersBridge={workersBridge}
              liveOccupancy={liveOccupancy}
              activeConversationId={activeConversationId}
              onNotify={onNotify}
              onAccountUpdated={onAccountUpdated}
              onExtensionsUpdated={onExtensionsUpdated ?? onAccountUpdated}
              onSkillsChanged={onSkillsChanged}
              onOpenMiniApp={onOpenMiniApp}
            />
          )}
        </div>
      </div>
    </aside>
  );
}
