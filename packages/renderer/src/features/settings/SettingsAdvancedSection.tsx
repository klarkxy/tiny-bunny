import type {
  CliBridgesBridge,
  CliExtensionsBridge,
  CliSecurityBridge,
  FolderGrant,
  Settings as SettingsData,
  WorkerOccupancySnapshot,
} from '@tiny-bunny/shared-contract';
import { useEffect, useId, useState } from 'react';
import { CliExtensionsPanel } from '@/CliExtensionsPanel';
import { CliSecurityPanel } from '@/CliSecurityPanel';
import { Button } from '@/components/ui/button';
import {
  type WorkersBridgeSlice,
  WorkersConfigPanel,
} from '@/components/WorkersConfigPanel';
import { MotionSwitchPill } from '@/lib/motion';

export type AdvancedSubTab = 'security' | 'workers' | 'skills';

export interface SettingsAdvancedSectionProps {
  readonly visible: boolean;
  readonly settings: SettingsData;
  readonly folders: readonly FolderGrant[];
  readonly initialSubTab?: AdvancedSubTab;
  readonly cliSecurity?: CliSecurityBridge;
  readonly cliBridges?: CliBridgesBridge;
  readonly cliExtensions?: CliExtensionsBridge;
  readonly workersBridge?: WorkersBridgeSlice;
  readonly liveOccupancy?: WorkerOccupancySnapshot | null;
  readonly activeConversationId?: string;
  readonly onNotify?: (message: string) => void;
  readonly onAccountUpdated?: () =>
    | Promise<SettingsData | undefined>
    | undefined;
  readonly onExtensionsUpdated?: () => void;
  readonly onSkillsChanged?: () => void;
  readonly onOpenMiniApp?: (pluginId: string) => void;
}

export function SettingsAdvancedSection({
  visible,
  settings,
  folders,
  initialSubTab,
  cliSecurity,
  cliBridges,
  cliExtensions,
  workersBridge,
  liveOccupancy,
  activeConversationId,
  onNotify,
  onAccountUpdated,
  onExtensionsUpdated,
  onSkillsChanged,
  onOpenMiniApp,
}: SettingsAdvancedSectionProps) {
  const advancedTabsPillId = useId();
  const hasWorkersBridge = Boolean(
    workersBridge?.listWorkerProfiles ||
      workersBridge?.getWorkerOccupancy ||
      workersBridge?.getWorkerConcurrency ||
      workersBridge?.listWorkerAdapters ||
      workersBridge?.listRetainedWorktrees,
  );

  const [subTab, setSubTab] = useState<AdvancedSubTab>(
    () =>
      initialSubTab ??
      (cliSecurity ? 'security' : hasWorkersBridge ? 'workers' : 'skills'),
  );

  useEffect(() => {
    if (initialSubTab) setSubTab(initialSubTab);
  }, [initialSubTab]);

  const effectiveTab: AdvancedSubTab =
    subTab === 'security' && !cliSecurity
      ? hasWorkersBridge
        ? 'workers'
        : 'skills'
      : subTab === 'workers' && !hasWorkersBridge
        ? cliSecurity
          ? 'security'
          : 'skills'
        : subTab === 'skills' && !cliExtensions
          ? cliSecurity
            ? 'security'
            : 'workers'
          : subTab;

  const [mounted, setMounted] = useState<{
    readonly security: boolean;
    readonly workers: boolean;
    readonly skills: boolean;
  }>({
    security: effectiveTab === 'security',
    workers: effectiveTab === 'workers',
    skills: effectiveTab === 'skills',
  });

  useEffect(() => {
    if (!visible) return;
    setMounted((prev) =>
      prev[effectiveTab] ? prev : { ...prev, [effectiveTab]: true },
    );
  }, [visible, effectiveTab]);

  return (
    <section data-testid="settings-section-advanced">
      <h4 className="tb-page-title">高级</h4>
      <p className="tb-page-lead">
        权限与沙箱、工作器与并发配额（含保留工作树清理）及工作区技能管理。
      </p>

      {(cliSecurity || hasWorkersBridge || cliExtensions) && (
        <div className="tb-seg mb-4" role="tablist" aria-label="高级设置分组">
          {cliSecurity && (
            <Button
              variant="ghost"
              size="sm"
              role="tab"
              className="tb-seg-btn"
              aria-selected={effectiveTab === 'security'}
              data-testid="advanced-tab-security"
              onClick={() => setSubTab('security')}
            >
              {effectiveTab === 'security' && (
                <MotionSwitchPill layoutId={`${advancedTabsPillId}-pill`} />
              )}
              <span className="motion-switch-label">权限与沙箱</span>
            </Button>
          )}
          {hasWorkersBridge && (
            <Button
              variant="ghost"
              size="sm"
              role="tab"
              className="tb-seg-btn"
              aria-selected={effectiveTab === 'workers'}
              data-testid="advanced-tab-workers"
              onClick={() => setSubTab('workers')}
            >
              {effectiveTab === 'workers' && (
                <MotionSwitchPill layoutId={`${advancedTabsPillId}-pill`} />
              )}
              <span className="motion-switch-label">工作器与并发</span>
            </Button>
          )}
          {cliExtensions && (
            <Button
              variant="ghost"
              size="sm"
              role="tab"
              className="tb-seg-btn"
              aria-selected={effectiveTab === 'skills'}
              data-testid="advanced-tab-skills"
              onClick={() => setSubTab('skills')}
            >
              {effectiveTab === 'skills' && (
                <MotionSwitchPill layoutId={`${advancedTabsPillId}-pill`} />
              )}
              <span className="motion-switch-label">技能</span>
            </Button>
          )}
        </div>
      )}

      {cliSecurity && mounted.security && (
        <div hidden={effectiveTab !== 'security'}>
          <CliSecurityPanel
            cliSecurity={cliSecurity}
            cliBridges={cliBridges}
            visible={visible && effectiveTab === 'security'}
            activeConversationId={activeConversationId}
            authorizedFolders={folders}
            showFolders={false}
            onNotify={onNotify}
            onSecurityUpdated={onAccountUpdated}
          />
        </div>
      )}

      {hasWorkersBridge && workersBridge && mounted.workers && (
        <div hidden={effectiveTab !== 'workers'}>
          <WorkersConfigPanel
            bridge={workersBridge}
            providers={settings.models.providers}
            visible={visible && effectiveTab === 'workers'}
            liveOccupancy={liveOccupancy}
            onNotify={onNotify}
          />
        </div>
      )}

      {cliExtensions && mounted.skills && (
        <div hidden={effectiveTab !== 'skills'}>
          <CliExtensionsPanel
            cliExtensions={cliExtensions}
            visible={visible && effectiveTab === 'skills'}
            mode="skills"
            activeConversationId={activeConversationId}
            onNotify={onNotify}
            onExtensionsUpdated={onExtensionsUpdated}
            onSkillsChanged={onSkillsChanged}
            onOpenMiniApp={onOpenMiniApp}
          />
        </div>
      )}
    </section>
  );
}
