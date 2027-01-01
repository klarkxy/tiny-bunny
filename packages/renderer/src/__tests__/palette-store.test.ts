import type {
  BunnyBridge,
  ColorPalette,
  SettingsChange,
} from '@tiny-bunny/shared-contract';
import { expect, it, vi } from 'vitest';
import { createAppStores } from '../stores';

it('keeps custom seeds across queued preset, theme and tray writes', async () => {
  const stores = createAppStores();
  const { shell, conversation, account } = stores;
  const updateSettings = vi.fn(async (change: SettingsChange) => {
    if (change.kind !== 'preferences') throw new Error('Unexpected change');
    const settings = shell.getState().shell.settings;
    return {
      ...settings,
      preferences: { ...settings.preferences, ...change.preferences },
    };
  });
  const bridge = { updateSettings } as unknown as BunnyBridge;
  const palette: ColorPalette = {
    preset: 'custom',
    accent: '#ABCDEF',
    background: '#123456',
  };
  const ocean: ColorPalette = { ...palette, preset: 'ocean' };
  try {
    await Promise.all([
      account.updatePreferences(bridge, shell, conversation, { palette }),
      account.updatePreferences(bridge, shell, conversation, {
        palette: ocean,
      }),
      account.updatePreferences(bridge, shell, conversation, { theme: 'dark' }),
      account.updatePreferences(bridge, shell, conversation, {
        keepInTray: false,
      }),
    ]);
    expect(updateSettings).toHaveBeenCalledTimes(4);
    expect(updateSettings).toHaveBeenLastCalledWith({
      kind: 'preferences',
      preferences: { palette: ocean, theme: 'dark', keepInTray: false },
    });
    expect(shell.getState().shell.settings.preferences.palette).toEqual(ocean);
  } finally {
    stores.dispose();
  }
});
