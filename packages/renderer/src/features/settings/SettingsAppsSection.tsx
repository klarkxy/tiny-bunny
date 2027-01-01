import type {
  CliExtensionsBridge,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { useCallback, useMemo, useState } from 'react';
import { CliExtensionsPanel } from '@/CliExtensionsPanel';
import { SettingRow } from '@/components/blocks';
import { Switch } from '@/components/ui/switch';

export interface SettingsAppsSectionProps {
  readonly visible: boolean;
  readonly settings: SettingsData;
  readonly cliExtensions?: CliExtensionsBridge;
  readonly activeConversationId?: string;
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  readonly onNotify?: (message: string) => void;
  readonly onExtensionsUpdated?: () => void;
  readonly onSkillsChanged?: () => void;
  readonly onOpenMiniApp?: (pluginId: string) => void;
}

export function SettingsAppsSection({
  visible,
  settings,
  cliExtensions,
  activeConversationId,
  onChange,
  onNotify,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
}: SettingsAppsSectionProps) {
  const [installedPluginIds, setInstalledPluginIds] = useState<
    readonly string[]
  >([]);

  const standaloneConnections = useMemo(() => {
    const pluginIds = new Set(installedPluginIds);
    return settings.connections.filter(
      (c) =>
        c.managedBy !== 'plugin' && c.kind !== 'plugin' && !pluginIds.has(c.id),
    );
  }, [installedPluginIds, settings.connections]);

  const handleInstalledPluginIdsChange = useCallback(
    (ids: readonly string[]) => {
      setInstalledPluginIds(ids);
    },
    [],
  );

  return (
    <section data-testid="settings-section-apps">
      <h4 className="tb-page-title">小程序与插件</h4>
      <p className="tb-page-lead">
        装上之后，Bunny 和小程序助手就能用上它们。外部工具通过 MCP 协议接入。
      </p>

      {cliExtensions ? (
        <CliExtensionsPanel
          cliExtensions={cliExtensions}
          visible={visible}
          mode="apps"
          activeConversationId={activeConversationId}
          onNotify={onNotify}
          onExtensionsUpdated={onExtensionsUpdated}
          onSkillsChanged={onSkillsChanged}
          onOpenMiniApp={onOpenMiniApp}
          onInstalledPluginIdsChange={handleInstalledPluginIdsChange}
        />
      ) : standaloneConnections.length === 0 ? (
        <div className="tb-card">
          <p className="account-hint">尚未安装任何插件或小程序。</p>
        </div>
      ) : null}

      {standaloneConnections.length > 0 && (
        <>
          <div className="tb-section-label">独立连接</div>
          <div className="tb-rows">
            {standaloneConnections.map((c) => (
              <SettingRow
                key={c.id}
                label={c.name}
                htmlFor={`standalone-conn-${c.id}`}
                control={
                  <Switch
                    id={`standalone-conn-${c.id}`}
                    checked={c.enabled}
                    aria-label={c.name}
                    onCheckedChange={(checked) =>
                      void onChange?.({
                        kind: 'connection',
                        id: c.id,
                        enabled: checked,
                      })
                    }
                  />
                }
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
