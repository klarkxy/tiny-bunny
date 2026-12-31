import type {
  FolderGrant,
  FolderRef,
  SettingsChange,
  Settings as SettingsData,
} from '@tiny-bunny/shared-contract';
import { FolderPlus } from 'lucide-react';
import { useState } from 'react';
import { ConfirmAlertDialog } from '@/components/ConfirmAlertDialog';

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
      <div className="setting-action" style={{ marginTop: 0 }}>
        <h3>文件夹访问</h3>
        {onChooseAndGrantFolder && (
          <button
            type="button"
            className="mini-btn primary-soft ml-auto"
            disabled={folderBusy}
            onClick={() => void handleGrantFolder()}
          >
            <FolderPlus size={13} /> 授权文件夹
          </button>
        )}
      </div>

      {folders.length === 0 ? (
        <p className="account-hint" style={{ marginTop: 6 }}>
          还没有已授权的文件夹，可点击右上角按钮或直接将目录拖入输入框授权。
        </p>
      ) : (
        <div className="provider-list" style={{ marginTop: 8 }}>
          {folders.map((grant) => {
            const shortTag = grant.folder.id
              .replace(/^folder-/u, '')
              .slice(0, 6);
            return (
              <div className="provider-item" key={grant.folder.id}>
                <div className="provider-item-head">
                  <strong className="truncate">
                    @{grant.folder.name} · {shortTag}
                  </strong>
                  <span className="provider-badge">
                    {grant.access === 'read-write' ? '读写' : '只读'}
                  </span>
                  <small className="ml-auto">
                    {grant.grantedAt.slice(0, 10)}
                  </small>
                </div>
                <div className="account-actions">
                  {onUpdateFolderAccess &&
                    (grant.access === 'read' ? (
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={folderBusy}
                        onClick={() =>
                          setConfirmUpgradeFolderId(grant.folder.id)
                        }
                      >
                        升级为读写
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={folderBusy}
                        onClick={() =>
                          void handleChangeFolderAccess(grant, 'read')
                        }
                      >
                        改为只读
                      </button>
                    ))}
                  <button
                    type="button"
                    className="mini-btn ml-auto"
                    disabled={folderBusy}
                    onClick={() => void handleRevokeFolder(grant.folder.id)}
                  >
                    撤销
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p className="account-hint" style={{ marginTop: 8 }}>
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
