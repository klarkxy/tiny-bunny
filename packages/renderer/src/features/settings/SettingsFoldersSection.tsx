import type {
  FolderGrant,
  FolderRef,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { Folder, FolderPlus } from 'lucide-react';
import { useState } from 'react';
import { SettingRow } from '@/components/blocks';
import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export interface SettingsFoldersSectionProps {
  readonly folders: readonly FolderGrant[];
  readonly onChange?: (change: SettingsChange) => Promise<boolean> | undefined;
  readonly onChooseAndGrantFolder?: () => Promise<void> | undefined;
  readonly onUpdateFolderAccess?: (
    folder: FolderRef,
    access: FolderGrant['access'],
  ) => Promise<boolean> | undefined;
  readonly onRevokeFolder?: (folderId: string) => Promise<void> | undefined;
  readonly onAccountUpdated?: () =>
    | Promise<SettingsData | undefined>
    | undefined;
}

export function SettingsFoldersSection({
  folders,
  onChange,
  onChooseAndGrantFolder,
  onUpdateFolderAccess,
  onRevokeFolder,
  onAccountUpdated,
}: SettingsFoldersSectionProps) {
  const [folderBusy, setFolderBusy] = useState(false);
  const [confirmUpgradeFolderId, setConfirmUpgradeFolderId] = useState<
    string | null
  >(null);

  async function handleGrantFolder() {
    if (!onChooseAndGrantFolder || folderBusy) return;
    setFolderBusy(true);
    try {
      await onChooseAndGrantFolder();
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleChangeFolderAccess(
    grant: FolderGrant,
    nextAccess: FolderGrant['access'],
  ) {
    if (!onUpdateFolderAccess || folderBusy) return;
    setFolderBusy(true);
    try {
      const ok = await onUpdateFolderAccess(grant.folder, nextAccess);
      if (ok !== false) {
        setConfirmUpgradeFolderId(null);
        onAccountUpdated?.();
      }
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleRevokeFolder(folderId: string) {
    if (folderBusy) return;
    setFolderBusy(true);
    try {
      if (onRevokeFolder) {
        await onRevokeFolder(folderId);
      } else if (onChange) {
        await onChange({ kind: 'revoke-folder', folderId });
      }
      setConfirmUpgradeFolderId((prev) => (prev === folderId ? null : prev));
    } finally {
      setFolderBusy(false);
    }
  }

  const upgradeTarget = confirmUpgradeFolderId
    ? folders.find((f) => f.folder.id === confirmUpgradeFolderId)
    : undefined;

  return (
    <section data-testid="settings-section-folders">
      <div className="mb-1 flex items-center gap-2">
        <h4 className="tb-page-title mb-0">文件夹访问</h4>
        {onChooseAndGrantFolder && (
          <Button
            variant="secondary"
            size="sm"
            className="ml-auto"
            disabled={folderBusy}
            onClick={() => void handleGrantFolder()}
          >
            <FolderPlus className="size-3.5" aria-hidden="true" />
            <span>授权文件夹</span>
          </Button>
        )}
      </div>
      <p className="tb-page-lead">
        Bunny 只能访问你允许过的文件夹，也可以直接将目录拖入输入框授权。
      </p>

      {folders.length === 0 ? (
        <div className="tb-card">
          <p className="account-hint">
            还没有已授权的文件夹，可点击右上角按钮或直接将目录拖入输入框授权。
          </p>
        </div>
      ) : (
        <div className="tb-rows">
          {folders.map((grant) => {
            const shortTag = grant.folder.id
              .replace(/^folder-/u, '')
              .slice(0, 6);
            return (
              <SettingRow
                key={grant.folder.id}
                leading={<Folder className="size-4" aria-hidden="true" />}
                label={
                  <span className="inline-flex items-center gap-2">
                    <span className="truncate">
                      @{grant.folder.name} · {shortTag}
                    </span>
                    <Badge
                      variant={
                        grant.access === 'read-write' ? 'warning' : 'secondary'
                      }
                    >
                      {grant.access === 'read-write' ? '读写' : '只读'}
                    </Badge>
                  </span>
                }
                description={`授权于 ${grant.grantedAt.slice(0, 10)}`}
                control={
                  <div className="flex items-center gap-1">
                    {onUpdateFolderAccess &&
                      (grant.access === 'read' ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={folderBusy}
                          onClick={() =>
                            setConfirmUpgradeFolderId(grant.folder.id)
                          }
                        >
                          升级为读写
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={folderBusy}
                          onClick={() =>
                            void handleChangeFolderAccess(grant, 'read')
                          }
                        >
                          改为只读
                        </Button>
                      ))}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={folderBusy}
                      onClick={() => void handleRevokeFolder(grant.folder.id)}
                    >
                      撤销
                    </Button>
                  </div>
                }
              />
            );
          })}
        </div>
      )}

      <p className="account-hint mt-3 text-faint">
        已生效的权限模式与系统级沙箱保护保持运行，如需微调规则请前往左侧「高级」。
      </p>

      <ConfirmAlertDialog
        open={Boolean(upgradeTarget)}
        onOpenChange={(open) => {
          if (!open) setConfirmUpgradeFolderId(null);
        }}
        title="确认升级为读写授权？"
        description={
          upgradeTarget
            ? `升级后，Bunny 与后台任务将可以在「@${upgradeTarget.folder.name} (#${upgradeTarget.folder.id.replace(/^folder-/u, '').slice(0, 6)})」中直接修改文件。`
            : ''
        }
        confirmLabel="确认升级读写"
        destructive={false}
        busy={folderBusy}
        onConfirm={() => {
          if (upgradeTarget) {
            return handleChangeFolderAccess(upgradeTarget, 'read-write');
          }
          return undefined;
        }}
      />
    </section>
  );
}
