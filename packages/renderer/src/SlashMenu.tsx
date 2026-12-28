import { useEffect, useRef } from 'react'
import type { CliSlashCommand } from '@tiny-bunny/shared-contract'
import { LiveRegion, getComboBoxOptionId } from './a11y'

export interface ParsedSlashDraft {
  readonly mode: 'menu' | 'args'
  readonly commandToken: string
  readonly args: string
}

export const PREVIEW_SLASH_COMMANDS: readonly CliSlashCommand[] = [
  {
    id: 'usage',
    name: 'usage',
    aliases: ['cost'],
    source: 'builtin',
    description: '查看当前对话用量、输出速度与费用明细',
    availability: 'available',
  },
  {
    id: 'sessions',
    name: 'sessions',
    aliases: ['resume'],
    source: 'builtin',
    description: '浏览、搜索、分叉、编辑或预览回退会话',
    availability: 'available',
  },
  {
    id: 'goal',
    name: 'goal',
    aliases: [],
    source: 'builtin',
    description: '设置、暂停或调整当前对话目标与预算',
    availability: 'available',
  },
  {
    id: 'plan',
    name: 'plan',
    aliases: [],
    source: 'builtin',
    description: '进入或退出计划模式，先梳理方案再执行',
    availability: 'available',
  },
  {
    id: 'review',
    name: 'review',
    aliases: [],
    source: 'builtin',
    description: '发起未提交改动、基线分支或指定提交的代码评审',
    availability: 'available',
  },
  {
    id: 'btw',
    name: 'btw',
    aliases: [],
    source: 'builtin',
    description: '临时旁问一句，不打断当前任务也不混入主对话',
    availability: 'available',
  },
  {
    id: 'compact',
    name: 'compact',
    aliases: [],
    source: 'builtin',
    description: '压缩较早上下文并保留工具执行脉络',
    availability: 'available',
  },
  {
    id: 'tasks',
    name: 'tasks',
    aliases: [],
    source: 'bunny',
    description: '打开正在进行的任务看板',
    availability: 'available',
  },
  {
    id: 'library',
    name: 'library',
    aliases: [],
    source: 'bunny',
    description: '打开抽屉资料库',
    availability: 'available',
  },
  {
    id: 'account',
    name: 'account',
    aliases: [],
    source: 'bunny',
    description: '打开账号与模型设置',
    availability: 'available',
  },
  {
    id: 'security',
    name: 'security',
    aliases: [],
    source: 'bunny',
    description: '打开权限模式、规则与系统级沙箱设置',
    availability: 'available',
  },
  {
    id: 'mcp',
    name: 'mcp',
    aliases: [],
    source: 'builtin',
    description: '打开扩展中心管理外部工具连接与授权',
    availability: 'unavailable',
    unavailableReason: '仅桌面端支持扩展中心管理',
  },
  {
    id: 'plugins',
    name: 'plugins',
    aliases: ['plugin'],
    source: 'builtin',
    description: '打开扩展中心安装、启停或管理插件与小程序',
    availability: 'unavailable',
    unavailableReason: '仅桌面端支持扩展中心管理',
  },
  {
    id: 'skills',
    name: 'skills',
    aliases: ['skill'],
    source: 'builtin',
    description: '打开扩展中心管理已加载技能与技能库',
    availability: 'unavailable',
    unavailableReason: '仅桌面端支持扩展中心管理',
  },
]

const SOURCE_LABELS: Record<CliSlashCommand['source'], string> = {
  builtin: '内置',
  skill: '技能',
  bunny: 'Bunny',
}

export function normalizeCommandName(raw: string): string {
  return raw.trim().replace(/^\/+/u, '').toLowerCase()
}

export function parseSlashDraft(draft: string): ParsedSlashDraft | null {
  if (!draft.startsWith('/') || draft.includes('\n')) return null
  const body = draft.slice(1)
  const spaceIndex = body.search(/\s/u)
  if (spaceIndex === -1) {
    return {
      mode: 'menu',
      commandToken: body,
      args: '',
    }
  }
  return {
    mode: 'args',
    commandToken: body.slice(0, spaceIndex),
    args: body.slice(spaceIndex + 1).trim(),
  }
}

export function findSlashCommandByToken(
  commands: readonly CliSlashCommand[],
  token: string,
): CliSlashCommand | undefined {
  const normalized = normalizeCommandName(token)
  if (!normalized) return undefined
  return commands.find(cmd => {
    if (normalizeCommandName(cmd.name) === normalized) return true
    return cmd.aliases.some(alias => normalizeCommandName(alias) === normalized)
  })
}

export function filterSlashCommands(
  commands: readonly CliSlashCommand[],
  query: string,
): readonly CliSlashCommand[] {
  const normalized = normalizeCommandName(query)
  const scored: { cmd: CliSlashCommand; rank: number }[] = []

  for (const cmd of commands) {
    const name = normalizeCommandName(cmd.name)
    const aliases = cmd.aliases.map(normalizeCommandName)
    const desc = cmd.description.toLowerCase()
    const availableBonus = cmd.availability === 'available' ? 0 : 100

    if (!normalized) {
      scored.push({ cmd, rank: availableBonus + 10 })
      continue
    }

    if (name === normalized || aliases.includes(normalized)) {
      scored.push({ cmd, rank: availableBonus + 0 })
    } else if (name.startsWith(normalized) || aliases.some(a => a.startsWith(normalized))) {
      scored.push({ cmd, rank: availableBonus + 1 })
    } else if (name.includes(normalized) || aliases.some(a => a.includes(normalized))) {
      scored.push({ cmd, rank: availableBonus + 2 })
    } else if (desc.includes(normalized)) {
      scored.push({ cmd, rank: availableBonus + 3 })
    }
  }

  scored.sort((a, b) => a.rank - b.rank || a.cmd.name.localeCompare(b.cmd.name))
  return scored.map(entry => entry.cmd)
}

export interface SlashMenuProps {
  readonly listboxId: string
  readonly commands: readonly CliSlashCommand[]
  readonly activeIndex: number
  readonly loading?: boolean
  readonly onActiveIndexChange: (index: number) => void
  readonly onSelect: (command: CliSlashCommand) => void
}

export function SlashMenu({
  listboxId,
  commands,
  activeIndex,
  loading = false,
  onActiveIndexChange,
  onSelect,
}: SlashMenuProps) {
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const container = listRef.current
    if (!container) return
    const activeEl = container.querySelector<HTMLElement>('[data-active="true"]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, commands.length])

  const statusText =
    loading && commands.length === 0
      ? '正在读取可用命令…'
      : commands.length === 0
        ? '没有匹配的快捷命令'
        : ''

  return (
    <div className="slash-menu popover">
      <LiveRegion politeness="polite" className={statusText ? 'slash-empty' : undefined}>
        {statusText ? <p>{statusText}</p> : null}
      </LiveRegion>
      <div id={listboxId} role="listbox" aria-label="快捷命令" ref={listRef}>
        {commands.map((cmd, index) => {
          const active = index === activeIndex
          const unavailable = cmd.availability !== 'available'
          const displayName = `/${normalizeCommandName(cmd.name)}`
          const aliasText =
            cmd.aliases.length > 0
              ? cmd.aliases.map(a => `/${normalizeCommandName(a)}`).join('、')
              : ''
          return (
            <button
              key={cmd.id}
              id={getComboBoxOptionId(listboxId, cmd.id)}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={active}
              aria-disabled={unavailable ? true : undefined}
              data-active={active ? 'true' : undefined}
              data-unavailable={unavailable ? 'true' : undefined}
              className="slash-item"
              onMouseEnter={() => onActiveIndexChange(index)}
              onMouseDown={e => {
                // Keep textarea focus intact while clicking an option.
                e.preventDefault()
              }}
              onClick={() => {
                onSelect(cmd)
              }}
            >
              <div className="slash-item-head">
                <strong>{displayName}</strong>
                {aliasText && <small className="slash-alias">别名 {aliasText}</small>}
                <span className="slash-source ml-auto">{SOURCE_LABELS[cmd.source]}</span>
              </div>
              <small className="slash-desc truncate">
                {unavailable && cmd.unavailableReason
                  ? `暂不可用：${cmd.unavailableReason}`
                  : cmd.description}
              </small>
            </button>
          )
        })}
      </div>
    </div>
  )
}
