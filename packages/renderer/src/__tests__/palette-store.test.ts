import type {
  BunnyBridge,
  ColorPalette,
  SettingsChange,
} from '@tiny-bunny/shared-contract';
import { expect, it, vi } from 'vitest';
import { paletteStyle, palettes } from '../lib/palette';
import { createAppStores } from '../stores';

it('uses saved colors only while the custom palette is active', () => {
  const colors = { accent: '#bb0088', background: '#009955' };
  expect(paletteStyle({ ...colors, preset: 'ocean' })).toEqual({
    '--tint': palettes.ocean.background,
    '--highlight': palettes.ocean.accent,
  });
  expect(paletteStyle({ ...colors, preset: 'custom' })).toEqual({
    '--tint': colors.background,
    '--highlight': colors.accent,
  });
});

it('does not send stale custom colors after an overlapping folder write', async () => {
  const stores = createAppStores();
  const { shell, conversation, account } = stores;
  const settings = shell.getState().shell.settings;
  const palette: ColorPalette = {
    preset: 'custom',
    accent: '#226688',
    background: '#444444',
  };
  shell.updateSettings({
    ...settings,
    preferences: { ...settings.preferences, palette },
  });
  let saved = shell.getState().shell.settings;
  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const started = gate();
  const folder = gate();
  const colors = gate();
  const bridge = {
    updateSettings: async (change: SettingsChange) => {
      if (change.kind === 'preferences') {
        if (change.preferences.palette) {
          started.resolve();
          await colors.promise;
        }
        saved = {
          ...saved,
          preferences: { ...saved.preferences, ...change.preferences },
        };
      } else await folder.promise;
      return saved;
    },
    getSettings: async () => saved,
  } as unknown as BunnyBridge;
  try {
    const next = { ...palette, accent: '#00bbaa' };
    const first = account.updatePreferences(bridge, shell, conversation, {
      palette: next,
    });
    await started.promise;
    const second = account.updateSettings(bridge, shell, conversation, {
      kind: 'revoke-folder',
      folderId: 'test',
    });
    colors.resolve();
    await first;
    expect(shell.getState().shell.settings.preferences.palette).toEqual(
      palette,
    );
    await account.updatePreferences(bridge, shell, conversation, {
      theme: 'dark',
    });
    folder.resolve();
    await second;
    expect(saved.preferences.palette).toEqual(next);
  } finally {
    stores.dispose();
  }
});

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
    expect(updateSettings).toHaveBeenNthCalledWith(1, {
      kind: 'preferences',
      preferences: { palette },
    });
    expect(updateSettings).toHaveBeenLastCalledWith({
      kind: 'preferences',
      preferences: { theme: 'dark', keepInTray: false },
    });
    expect(shell.getState().shell.settings.preferences.palette).toEqual(ocean);
  } finally {
    stores.dispose();
  }
});
