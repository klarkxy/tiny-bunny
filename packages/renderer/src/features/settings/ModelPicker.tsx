import { Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';

interface Choice {
  value: string;
  label: string;
  modelId?: string;
  metadata?: string;
}

export interface ModelGroup {
  id: string;
  name: string;
  choices: Choice[];
}

export function matchModel(_value: string, query: string, keywords?: string[]) {
  const text = keywords?.join(' ').toLowerCase() ?? '';
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((token) => text.includes(token))
    ? 1
    : 0;
}

export function ModelPicker({
  label,
  value,
  groups,
  special,
  placeholder,
  disabled,
  onValueChange,
}: {
  placeholder?: string;
  label: string;
  value: string;
  groups: readonly ModelGroup[];
  special?: Choice;
  disabled?: boolean;
  onValueChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const names = new Set(groups.map((group) => group.name));
  const heading = (group: ModelGroup) =>
    names.size < groups.length &&
    groups.some((other) => other.name === group.name && other.id !== group.id)
      ? `${group.name} (${group.id})`
      : group.name;
  const group = groups.find((item) =>
    item.choices.some((choice) => choice.value === value),
  );
  const current =
    group?.choices.find((choice) => choice.value === value) ??
    (special?.value === value ? special : undefined);
  const source = group && heading(group);
  const title = [
    current?.label,
    current?.modelId !== current?.label && current?.modelId,
    source,
  ]
    .filter(Boolean)
    .join(' · ');

  function renderChoice(choice: Choice, provider?: ModelGroup) {
    const { label, modelId, metadata } = choice;
    return (
      <CommandItem
        key={choice.value}
        value={choice.value}
        keywords={[
          label,
          modelId ?? '',
          provider?.name ?? '',
          provider?.id ?? '',
        ]}
        onSelect={() => {
          setOpen(false);
          if (choice.value !== value) onValueChange(choice.value);
        }}
      >
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {label}
          {modelId && modelId !== label && (
            <span className="block text-xs text-muted-foreground">
              {modelId}
            </span>
          )}
        </span>
        {metadata && (
          <span className="text-xs text-muted-foreground">{metadata}</span>
        )}
        {choice.value === value && <Check aria-label="已选" />}
      </CommandItem>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="secondary"
          role="combobox"
          aria-expanded={open}
          aria-haspopup="dialog"
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setOpen(true);
            }
          }}
          disabled={disabled}
          aria-label={label}
          title={title || placeholder}
          aria-description={title || placeholder}
          className="w-full min-w-0 justify-between"
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {current?.label ?? placeholder ?? '选择模型…'}
          </span>
          {source && (
            <span className="max-w-[35%] truncate text-xs text-muted-foreground">
              {source}
            </span>
          )}
          <ChevronDown aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label={label}
        className="w-[var(--radix-popover-trigger-width)] p-0"
      >
        <Command
          label={label}
          loop
          filter={matchModel}
          className="max-h-[var(--radix-popover-content-available-height)] [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:[overflow-wrap:anywhere]"
        >
          <CommandInput
            aria-label="搜索模型或来源"
            placeholder="搜索模型或来源…"
          />
          <CommandList>
            <CommandEmpty>没有匹配的模型，试试其他名称或来源。</CommandEmpty>
            {special && <CommandGroup>{renderChoice(special)}</CommandGroup>}
            {groups.map((provider) => (
              <CommandGroup
                key={provider.id}
                value={provider.id}
                heading={heading(provider)}
              >
                {provider.choices.map((choice) =>
                  renderChoice(choice, provider),
                )}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
