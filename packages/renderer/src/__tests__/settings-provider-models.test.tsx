import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  filterCandidates,
  mergeManualModels,
  ProviderModelsEditor,
  updateSelection,
} from '../features/settings/ProviderModelsEditor';

const models = [
  { id: 'org/v1', displayName: 'Alpha Fast' },
  { id: 'org/v2', displayName: 'Alpha Pro' },
  { id: 'elsewhere/v2' },
];

describe('provider model list', () => {
  it('searches names and IDs together, including models with no display name', () => {
    expect(filterCandidates(models, '  ALPHA  /v2 ')).toEqual([models[1]]);
    expect(filterCandidates(models, 'ELSEWHERE')).toEqual([models[2]]);
    expect(filterCandidates(models, '  ')).toEqual(models);
    expect(filterCandidates(models, 'missing')).toEqual([]);
  });
  it('adds and removes only matching rows while preserving hidden and manual IDs in order', () => {
    const saved = ['elsewhere/v2', 'manual', 'org/v2'];
    const visible = filterCandidates(models, 'alpha').map((item) => item.id);
    const selected = updateSelection(saved, visible, true);
    expect(selected).toEqual([...saved, 'org/v1']);
    expect(updateSelection(selected, visible, false)).toEqual([
      'elsewhere/v2',
      'manual',
    ]);
    expect(updateSelection(selected, [], false)).toEqual(selected);
    expect(updateSelection(saved, ['manual'], false)).toEqual([
      'elsewhere/v2',
      'org/v2',
    ]);
  });
  it('splits pasted lists, ignores empty entries and preserves case and existing literal IDs', () => {
    expect(
      mergeManualModels(
        ['org,v1', 'B'],
        ' A, B，A\r\n a \rC\n, ，\norg/model:v1 ',
      ),
    ).toEqual(['org,v1', 'B', 'A', 'a', 'C', 'org/model:v1']);
    expect(mergeManualModels([], ' , ， \r\n ')).toEqual([]);
  });
  it('shows separate visible and total counts, both labels, and accessible removal actions', () => {
    const markup = renderToStaticMarkup(
      <ProviderModelsEditor
        candidate={{ candidateId: 'hidden-handle', models }}
        ids={['org/v2', 'manual']}
        text=""
        disabled={false}
        onTextChange={() => {}}
        onSelectionChange={() => {}}
      />,
    );
    expect(markup).toContain('匹配 3 / 3，其中已选 1');
    expect(markup).toContain('共选 2 个模型');
    expect(markup).toContain('Alpha Fast');
    expect(markup).toContain('org/v1');
    expect(markup).toContain('aria-label="移除 manual"');
    expect(markup).not.toContain('hidden-handle');
  });
  it('retains manual entry when discovery returned no candidates and locks editing while saving', () => {
    const markup = renderToStaticMarkup(
      <ProviderModelsEditor
        candidate={{ candidateId: 'unused', models: [] }}
        ids={[]}
        text=""
        disabled
        onTextChange={() => {}}
        onSelectionChange={() => {}}
      />,
    );
    expect(markup).toContain('未返回模型列表');
    expect(markup).not.toContain('搜索候选模型');
    expect(markup).toMatch(/<textarea[^>]*disabled/);
  });
});
