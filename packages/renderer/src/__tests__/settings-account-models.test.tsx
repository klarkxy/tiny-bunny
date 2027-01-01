import type { Settings } from '@tiny-bunny/shared-contract';
import { mockSettings } from '@tiny-bunny/shared-contract/mock-data';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModelPicker, matchModel } from '../features/settings/ModelPicker';
import {
  planRoleFallback,
  SettingsAccountSection,
} from '../features/settings/SettingsAccountSection';

const fallbackModel = { providerId: 'new', modelId: 'default' };
const saved = { providerId: 'old', modelId: 'retired' };
const override = { providerId: 'new', modelId: 'custom' };
const models: Settings['models'] = {
  providers: [
    {
      id: 'new',
      name: 'Cloud',
      keyConfigured: true,
      models: ['custom', 'default'],
    },
    { id: 'old', name: 'Archive', keyConfigured: false, models: ['retired'] },
  ],
  roles: {
    bunny: saved,
    worker: saved,
    planner: override,
    detail: { inheritWorker: true },
  },
  fallbackModel,
};

function renderAccount(catalog: Settings['models']) {
  return renderToStaticMarkup(
    <SettingsAccountSection
      visible
      settings={{ ...mockSettings, models: catalog }}
    />,
  );
}

describe('account model settings', () => {
  it('shows the saved reference and effective fallback without changing the selection', () => {
    const markup = renderAccount(models);
    expect(markup).toContain('已保存：retired（old）');
    expect(markup).toContain('当前使用 default（new）');
    expect(markup).toContain('跟随后台助手（default）');
    expect(markup).toContain('替换 2 个不可用的角色模型');
    expect(markup).not.toContain('已失效');
    expect(markup).not.toContain('当前模型不可用或来源已移除');
    expect(models.roles.bunny).toEqual(saved);
  });
  it('replaces only unavailable explicit roles, keeping valid overrides and inheritance', () => {
    const { replacement, unavailable } = planRoleFallback(models);
    expect(unavailable).toEqual(['bunny', 'worker']);
    expect(replacement).toEqual({
      bunny: fallbackModel,
      worker: fallbackModel,
      planner: override,
      detail: { inheritWorker: true },
    });
    expect(
      planRoleFallback({ ...models, roles: replacement }).replacement,
    ).toBe(replacement);
    const refreshed = {
      ...replacement,
      bunny: override,
      detail: { inheritWorker: false as const, model: saved },
    };
    expect(
      planRoleFallback({ ...models, roles: refreshed }).replacement,
    ).toEqual({
      ...refreshed,
      detail: { inheritWorker: false, model: fallbackModel },
    });
  });
  it('keeps the old invalid state when Core supplies no fallback', () => {
    const noFallback = { ...models, fallbackModel: undefined };
    const markup = renderAccount(noFallback);
    expect(markup).toContain('已失效：retired（old）');
    expect(markup).toContain('当前模型不可用或来源已移除');
    expect(markup).not.toContain('替换 2 个');
    expect(planRoleFallback(noFallback).replacement).toBe(models.roles);
  });
  it('matches every search term across model IDs, display names and providers', () => {
    const keywords = ['Fast', 'org/custom:1', 'Cloud', 'endpoint-2'];
    expect(matchModel('', '  CLOUD  custom:1 fast ', keywords)).toBe(1);
    expect(matchModel('', 'endpoint-2 fast', keywords)).toBe(1);
    expect(matchModel('', 'cloud other', keywords)).toBe(0);
  });
  it('disambiguates matching provider names and exposes full IDs for truncated labels', () => {
    const name = 'long-model-name'.repeat(12);
    const groups = ['a', 'b'].map((id) => ({
      id,
      name: 'Cloud',
      choices: [{ label: name, modelId: 'org/model', value: id }],
    }));
    const markup = renderToStaticMarkup(
      <ModelPicker
        groups={groups}
        label="选择模型"
        value="b"
        onValueChange={() => {}}
      />,
    );
    expect(markup).toContain(`title="${name} · org/model · Cloud (b)"`);
  });
});
