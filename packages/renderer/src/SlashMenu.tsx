import type { CliSlashCommand } from '@tiny-bunny/shared-contract';
import { useEffect, useRef } from 'react';
import { Button } from './components/ui/button';

export interface ParsedSlashDraft {
  readonly mode: 'menu' | 'args';
  readonly commandToken: string;
  readonly args: string;
}

const SOURCE_LABELS: Record<CliSlashCommand['source'], string> = {
  builtin: '内置',
  skill: '技能',
  bunny: 'Bunny',
};

export function normalizeCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/u, '').toLowerCase();
}

export function parseSlashDraft(draft: string): ParsedSlashDraft | null {
  if (!draft.startsWith('/') || draft.includes('\n')) return null;
  const body = draft.slice(1);
  const spaceIndex = body.search(/\s/u);
  const commandToken = spaceIndex === -1 ? body : body.slice(0, spaceIndex);
  if (commandToken.includes('/')) return null;
  if (spaceIndex === -1) {
    return {
      mode: 'menu',
      commandToken,
      args: '',
    };
  }
  return {
    mode: 'args',
    commandToken,
    args: body.slice(spaceIndex + 1).trim(),
  };
}

export function findSlashCommandByToken(
  commands: readonly CliSlashCommand[],
  token: string,
): CliSlashCommand | undefined {
  const normalized = normalizeCommandName(token);
  if (!normalized) return undefined;
  return commands.find((cmd) => {
    if (normalizeCommandName(cmd.name) === normalized) return true;
    return cmd.aliases.some(
      (alias) => normalizeCommandName(alias) === normalized,
    );
  });
}

export function filterSlashCommands(
  commands: readonly CliSlashCommand[],
  query: string,
): readonly CliSlashCommand[] {
  const normalized = normalizeCommandName(query);
  const scored: { cmd: CliSlashCommand; rank: number }[] = [];

  for (const cmd of commands) {
    const name = normalizeCommandName(cmd.name);
    const aliases = cmd.aliases.map(normalizeCommandName);
    const desc = cmd.description.toLowerCase();
    const availableBonus = cmd.availability === 'available' ? 0 : 100;

    if (!normalized) {
      scored.push({ cmd, rank: availableBonus + 10 });
      continue;
    }

    if (name === normalized || aliases.includes(normalized)) {
      scored.push({ cmd, rank: availableBonus + 0 });
    } else if (
      name.startsWith(normalized) ||
      aliases.some((a) => a.startsWith(normalized))
    ) {
      scored.push({ cmd, rank: availableBonus + 1 });
    } else if (
      name.includes(normalized) ||
      aliases.some((a) => a.includes(normalized))
    ) {
      scored.push({ cmd, rank: availableBonus + 2 });
    } else if (desc.includes(normalized)) {
      scored.push({ cmd, rank: availableBonus + 3 });
    }
  }

  scored.sort(
    (a, b) => a.rank - b.rank || a.cmd.name.localeCompare(b.cmd.name),
  );
  return scored.map((entry) => entry.cmd);
}

export interface SlashMenuProps {
  readonly commands: readonly CliSlashCommand[];
  readonly activeIndex: number;
  readonly loading?: boolean;
  readonly onActiveIndexChange: (index: number) => void;
  readonly onSelect: (command: CliSlashCommand) => void;
}

export function SlashMenu({
  commands,
  activeIndex,
  loading = false,
  onActiveIndexChange,
  onSelect,
}: SlashMenuProps) {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (activeIndex < 0 || commands.length === 0) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(
      '[data-active="true"]',
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, commands.length]);

  return (
    <div
      className="slash-menu popover"
      role="listbox"
      aria-label="快捷命令"
      ref={listRef}
    >
      {loading && commands.length === 0 ? (
        <p className="slash-empty">正在读取可用命令…</p>
      ) : commands.length === 0 ? (
        <p className="slash-empty">没有匹配的快捷命令</p>
      ) : (
        commands.map((cmd, index) => {
          const active = index === activeIndex;
          const unavailable = cmd.availability !== 'available';
          const displayName = `/${normalizeCommandName(cmd.name)}`;
          const aliasText =
            cmd.aliases.length > 0
              ? cmd.aliases.map((a) => `/${normalizeCommandName(a)}`).join('、')
              : '';
          return (
            <Button
              key={cmd.id}
              variant="ghost"
              role="option"
              aria-selected={active}
              data-active={active ? 'true' : undefined}
              data-unavailable={unavailable ? 'true' : undefined}
              className="slash-item font-normal whitespace-normal"
              onMouseEnter={() => onActiveIndexChange(index)}
              onMouseDown={(e) => {
                // Keep textarea focus intact while clicking an option.
                e.preventDefault();
                onSelect(cmd);
              }}
            >
              <div className="slash-item-head">
                <strong>{displayName}</strong>
                {aliasText && (
                  <small className="slash-alias">别名 {aliasText}</small>
                )}
                <span className="slash-source ml-auto">
                  {SOURCE_LABELS[cmd.source]}
                </span>
              </div>
              <small className="slash-desc truncate">
                {unavailable && cmd.unavailableReason
                  ? `暂不可用：${cmd.unavailableReason}`
                  : cmd.description}
              </small>
            </Button>
          );
        })
      )}
    </div>
  );
}
