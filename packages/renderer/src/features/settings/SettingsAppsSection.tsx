import type {
  CliExtensionsBridge,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { useCallback, useMemo, useState } from 'react';
import { CliExtensionsPanel } from '@/CliExtensionsPanel';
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
      <h3>小程序与插件</h3>
      <p className="account-hint" style={{ marginTop: 4 }}>
        统一管理已安装的小程序、插件市场、本地导入与外部工具（MCP）。
      </p>

      {cliExtensions ? (
        <div style={{ marginTop: 10 }}>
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
        </div>
      ) : standaloneConnections.length === 0 ? (
        <p className="account-hint" style={{ marginTop: 8 }}>
          尚未安装任何插件或小程序。
        </p>
      ) : null}

      {standaloneConnections.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <small style={{ display: 'block', marginBottom: 4 }}>独立连接</small>
          {standaloneConnections.map((c) => (
            <div key={c.id} className="setting-action justify-between">
              <label htmlFor={`standalone-conn-${c.id}`}>{c.name}</label>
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
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
