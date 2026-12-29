import { useEffect, useRef } from 'react'
import { Download, Gauge, Zap } from 'lucide-react'
import type { AgentCliStatus } from '../../../shared/agentCli'
import { AGENTS, findAgent, isAgentId } from '../../../shared/agents'
import type { AgentCatalog, AgentModel } from '../../../shared/conversation'
import type { Chat } from '../../../shared/models'
import { useProjectsContext } from '../hooks/ProjectsContext'
import { loadAgentCatalog, useAgentCatalog } from '../hooks/useAgentCatalog'
import { useAgentCli } from '../hooks/useAgentCli'
import { effortLabel } from '../lib/conversationText'
import { getOpenMenu, showMenu, updateMenu, type MenuItem } from '../lib/menu'
import { currentModel, modelConfiguration } from '../lib/modelSelection'
import { AgentIcon } from './AgentIcon'

const { atox } = window

/**
 * Действия меню: `agent:claude`, `model:opus`, `effort:high`, `tier:priority`; пустой эффорт —
 * по умолчанию, пустой режим — обычный. `cli:update` — обновить программу агента.
 */
type PickerAction =
  | `agent:${string}`
  | `model:${string}`
  | `effort:${string}`
  | `tier:${string}`
  | 'cli:update'

interface ModelPickerProps {
  chat: Chat
  /** Растёт, когда меню просят открыть без клика — командой `/model` или `/effort`. */
  openRequest: number
}

/** Кнопка «Opus 5.5 High» в поле ввода: меню с агентом, моделью и эффортом. */
export function ModelPicker({ chat, openRequest }: ModelPickerProps) {
  const { configureChat } = useProjectsContext()
  const catalog = useAgentCatalog(chat.agent)
  const cli = useAgentCli(chat.agent)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const model = catalog && currentModel(chat, catalog)
  const effort = chat.effort ?? model?.defaultEffort
  // Меню открыто, пока ждёт выбора: пока оно открыто, список моделей может догрузиться.
  const openedMenu = useRef<{ id: number; agents: string[] } | null>(null)
  // Свежие чат и модели для действий, которые доделываются после ожидания.
  const latest = useRef({ chat, catalog, model, cli })
  latest.current = { chat, catalog, model, cli }

  const openMenu = async () => {
    const button = buttonRef.current
    if (!button) {
      return
    }
    // Агента могли обновить, а список — устареть: меню открывается с прежним и обновится само.
    loadAgentCatalog(chat.agent)
    // Агента можно сменить в любой момент: новый продолжит разговор с того же места.
    const agents = await atox.agents.available()
    const choice = showMenu(buildMenu({ ...latest.current, agents }), button)
    const menu = getOpenMenu()
    openedMenu.current = menu && { id: menu.id, agents }
    const action = await choice
    if (openedMenu.current?.id === menu?.id) {
      openedMenu.current = null
    }
    if (!action) {
      return
    }
    const current = latest.current
    const [kind, value = ''] = splitAction(action)
    if (kind === 'agent' && isAgentId(value)) {
      await configureChat(current.chat.id, { agent: value })
    } else if (kind === 'model' && current.catalog) {
      await configureChat(current.chat.id, modelConfiguration(current.chat, current.catalog, value))
    } else if (kind === 'effort') {
      await configureChat(current.chat.id, { effort: value || null })
    } else if (kind === 'tier') {
      await configureChat(current.chat.id, { serviceTier: value || null })
    } else if (kind === 'cli') {
      // Ход обновления и ошибку команды показывает уведомление над полем ввода.
      await atox.agentCli
        .update(current.chat.agent)
        .catch((error) => console.error('Failed to update the agent CLI', error))
    }
  }

  // Список моделей догрузился или сменился агент, пока меню открыто: меню показывает новое.
  useEffect(() => {
    const menu = openedMenu.current
    if (menu) {
      updateMenu(menu.id, buildMenu({ chat, catalog, model, cli, agents: menu.agents }))
    }
  }, [chat, catalog, model, cli])

  // Последняя версия openMenu: эффект ниже срабатывает только на новый запрос открыть меню.
  const openMenuRef = useRef(openMenu)
  openMenuRef.current = openMenu
  useEffect(() => {
    if (openRequest > 0) {
      void openMenuRef.current()
    }
  }, [openRequest])

  const agentName = findAgent(chat.agent)?.name ?? chat.agent
  const tier = model?.serviceTiers?.find(({ id }) => id === chat.serviceTier)
  const label =
    catalog === undefined
      ? agentName
      : [
          model?.name ?? chat.model ?? agentName,
          effort && effortLabel(effort, chat.agent),
          tier?.name
        ]
          .filter(Boolean)
          .join(' ')

  return (
    <button
      ref={buttonRef}
      type="button"
      className="model-picker"
      title="Choose the model"
      onClick={() => void openMenu()}
    >
      <AgentIcon agent={chat.agent} className="agent-icon" />
      <span className="model-picker__label">{label}</span>
    </button>
  )
}

function splitAction(action: PickerAction): [string, string] {
  const separator = action.indexOf(':')
  return [action.slice(0, separator), action.slice(separator + 1)]
}

interface MenuSource {
  chat: Chat
  catalog: AgentCatalog | null | undefined
  model: AgentModel | null | undefined
  /** Программа агента: устаревшая не знает новых моделей. */
  cli: AgentCliStatus | null
  /** Установленные агенты; пустой список — выбор агента не показывается. */
  agents: string[]
}

/** Программа агента устарела: пункт, который её обновляет, — иначе новых моделей в списке нет. */
function updateItems(cli: AgentCliStatus | null): MenuItem<PickerAction>[] {
  if (!cli?.outdated) {
    return []
  }
  const name = findAgent(cli.agent)?.cliName ?? cli.agent
  const updating = cli.action?.state === 'running'
  return [
    { type: 'separator' },
    {
      action: 'cli:update',
      label: updating ? `Updating ${name}…` : `Update ${name} to get new models`,
      description:
        cli.updateCommand === null
          ? `${cli.version} → ${cli.target}, update it manually`
          : `${cli.version} → ${cli.target}`,
      icon: <Download />,
      enabled: !updating && cli.updateCommand !== null
    }
  ]
}

function buildMenu({ chat, catalog, model, cli, agents }: MenuSource): MenuItem<PickerAction>[] {
  const items: MenuItem<PickerAction>[] = []
  const installed = AGENTS.filter(({ id }) => agents.includes(id))
  if (installed.length > 1) {
    items.push(
      ...installed.map((agent): MenuItem<PickerAction> => ({
        action: `agent:${agent.id}`,
        label: agent.name,
        icon: <AgentIcon agent={agent.id} />,
        checked: agent.id === chat.agent
      })),
      { type: 'separator' }
    )
  }

  if (!catalog) {
    items.push({
      action: 'model:',
      label: catalog === null ? 'Models are unavailable' : 'Loading models…',
      enabled: false
    })
    items.push(...updateItems(cli))
    return items
  }

  const modelItem = (option: AgentModel): MenuItem<PickerAction> => ({
    action: `model:${option.id}`,
    label: option.name,
    checked: option.id === model?.id
  })
  const secondary = catalog.models.filter((option) => option.secondary)
  items.push(...catalog.models.filter((option) => !option.secondary).map(modelItem))
  if (secondary.length > 0) {
    items.push({
      type: 'submenu',
      label: 'Other Models',
      items: secondary.map(modelItem)
    })
  }

  if (model && model.efforts.length > 0) {
    const defaultLabel = model.defaultEffort
      ? `Default (${effortLabel(model.defaultEffort, chat.agent)})`
      : 'Default'
    items.push(
      { type: 'separator' },
      {
        type: 'submenu',
        label: 'Effort',
        icon: <Gauge />,
        items: [
          {
            action: 'effort:',
            label: defaultLabel,
            checked: chat.effort === undefined
          },
          { type: 'separator' },
          ...model.efforts.map((level): MenuItem<PickerAction> => ({
            action: `effort:${level}`,
            label: effortLabel(level, chat.agent),
            description: model.effortDescriptions?.[level],
            checked: level === chat.effort
          }))
        ]
      }
    )
  }

  // Режим обслуживания включается и выключается тем же пунктом: выбранный отмечен галочкой.
  const tiers = model?.serviceTiers ?? []
  items.push(
    ...tiers.map((tier): MenuItem<PickerAction> => {
      const active = tier.id === chat.serviceTier
      return {
        action: `tier:${active ? '' : tier.id}`,
        label: tier.name,
        description: tier.description,
        icon: <Zap />,
        checked: active
      }
    })
  )
  items.push(...updateItems(cli))
  return items
}
