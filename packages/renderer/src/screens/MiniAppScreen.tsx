import type {
  ActiveMiniAppArtifact,
  Board as BoardData,
  MiniApp,
} from '@tiny-bunny/shared-contract';
import { memo } from 'react';
import { MiniAppListView } from '@/features/miniapp/MiniAppListView';
import { MiniAppSurface } from '@/features/miniapp/MiniAppSurfaceView';

export interface MiniAppScreenProps {
  readonly app?: MiniApp;
  readonly board: BoardData;
  readonly activeArtifact?: ActiveMiniAppArtifact;
  readonly onEnterMiniApp: (app: MiniApp) => void;
  readonly onBackFromMiniApp: () => void;
  readonly onRetryOpen?: (appId: string) => void;
  readonly onTellBunny?: (text: string) => void;
  readonly onOpenInstallApps?: () => void;
  readonly onClose: () => void;
}

export const MiniAppScreen = memo(function MiniAppScreen({
  app,
  board,
  activeArtifact,
  onEnterMiniApp,
  onBackFromMiniApp,
  onRetryOpen,
  onTellBunny,
  onOpenInstallApps,
  onClose,
}: MiniAppScreenProps) {
  if (app) {
    return (
      <MiniAppSurface
        app={app}
        back={onBackFromMiniApp}
        onRetryOpen={onRetryOpen}
        onTellBunny={onTellBunny}
        board={board}
        activeArtifact={activeArtifact}
      />
    );
  }

  return (
    <MiniAppListView
      miniapps={board.miniapps}
      onEnterMiniApp={onEnterMiniApp}
      onOpenInstallApps={onOpenInstallApps}
      onClose={onClose}
    />
  );
});
