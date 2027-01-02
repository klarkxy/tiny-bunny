import type { CliProviderCandidate } from '@tiny-bunny/shared-contract';
import { X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { matchModel } from './ModelPicker';

type Models = CliProviderCandidate['models'];

export function mergeManualModels(ids: readonly string[], text: string) {
  return [
    ...new Set([
      ...ids,
      ...text
        .split(/[,，\r\n]/u)
        .map((id) => id.trim())
        .filter(Boolean),
    ]),
  ];
}

export function filterCandidates(models: Models, query: string) {
  return models.filter((model) =>
    matchModel(model.id, query, [model.id, model.displayName ?? '']),
  );
}

export function updateSelection(
  ids: readonly string[],
  changed: readonly string[],
  checked: boolean,
) {
  const next = new Set(ids);
  for (const id of changed) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return [...next];
}

export function ProviderModelsEditor({
  candidate,
  ids,
  text,
  disabled,
  onTextChange,
  onSelectionChange,
}: {
  candidate: CliProviderCandidate | null;
  ids: readonly string[];
  text: string;
  disabled: boolean;
  onTextChange: (value: string) => void;
  onSelectionChange: (ids: readonly string[], text?: string) => void;
}) {
  const [query, setQuery] = useState('');
  const visible = useMemo(
    () => (candidate ? filterCandidates(candidate.models, query) : []),
    [candidate, query],
  );
  const selected = new Set(ids);
  const visibleSelected = visible.filter((model) =>
    selected.has(model.id),
  ).length;
  const allVisible = visible.length > 0 && visibleSelected === visible.length;
  return (
    <>
      {candidate &&
        (candidate.models.length > 0 ? (
          <div className="candidate-box min-w-0">
            <input
              className="tb-input min-w-0 text-xs"
              type="search"
              spellCheck={false}
              aria-label="搜索候选模型"
              placeholder="按模型名称或 ID 搜索"
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
            />
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span
                aria-live="polite"
                className="text-xs text-muted-foreground"
              >
                匹配 {visible.length} / {candidate.models.length}，其中已选{' '}
                {visibleSelected}
              </span>
              <Button
                variant="link"
                size="sm"
                disabled={disabled || visible.length === 0}
                onClick={() =>
                  onSelectionChange(
                    updateSelection(
                      ids,
                      visible.map((model) => model.id),
                      !allVisible,
                    ),
                  )
                }
              >
                {allVisible ? '取消全选' : '全选'}
                {query.trim() && '匹配项'}
              </Button>
            </div>
            <div className="candidate-list min-w-0">
              {visible.length === 0 && (
                <p className="account-hint">
                  没有匹配的模型，试试其他名称或 ID。
                </p>
              )}
              {visible.map(({ id, displayName }) => (
                <label key={id} className="account-check min-w-0 py-1">
                  <input
                    type="checkbox"
                    className="shrink-0"
                    disabled={disabled}
                    checked={selected.has(id)}
                    onChange={(event) =>
                      onSelectionChange(
                        updateSelection(ids, [id], event.currentTarget.checked),
                      )
                    }
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {displayName && displayName !== id && (
                      <span className="block text-foreground">
                        {displayName}
                      </span>
                    )}
                    {id}
                  </span>
                </label>
              ))}
            </div>
          </div>
        ) : (
          <p className="account-hint">
            接口已连通，但未返回模型列表。手动添加模型 ID
            后，可用已验证的凭据保存。
          </p>
        ))}
      <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
        <span>手动添加模型 ID</span>
        <textarea
          className="tb-input min-h-16 min-w-0 resize-y py-2 text-xs"
          rows={2}
          spellCheck={false}
          placeholder="每行一个或用逗号分隔，例如 gpt-4.1, o4-mini"
          value={text}
          disabled={disabled}
          onChange={(e) => onTextChange(e.currentTarget.value)}
        />
      </label>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span aria-live="polite" className="text-xs font-medium">
          共选 {ids.length} 个模型
        </span>
        {text.trim() ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onSelectionChange(ids)}
          >
            整理列表
          </Button>
        ) : (
          ids.length > 0 &&
          ids.every((id) => !/[,，\r\n]/u.test(id)) && (
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              onClick={() => onSelectionChange([], ids.join('\n'))}
            >
              批量编辑
            </Button>
          )
        )}
      </div>
      {ids.length > 0 && (
        <ul aria-label="已选模型" className="candidate-list min-w-0">
          {ids.map((id) => (
            <li key={id} className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 text-xs [overflow-wrap:anywhere]">
                {id}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`移除 ${id}`}
                disabled={disabled}
                onClick={() =>
                  onSelectionChange(updateSelection(ids, [id], false))
                }
              >
                <X aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
