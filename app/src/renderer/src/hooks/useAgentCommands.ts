import { useEffect, useState } from 'react'
import type { AgentId } from '../../../shared/agents'
import type { AgentCommand } from '../../../shared/conversation'
import {
  LOCAL_COMMANDS,
  RESERVED_COMMAND_NAMES,
  templateSummary
} from '../../../shared/slashCommands'
import { useSettings } from './SettingsContext'

const { atox } = window

/** Последний ответ агента по чату: поле ввода другого чата или открытое заново видит его сразу. */
const rememberedCommands = new Map<string, AgentCommand[]>()

export interface AgentCommands {
  commands: readonly AgentCommand[]
  /** Команд агента ещё нет: подсказки пока только из команд Atox и шаблонов. */
  loading: boolean
}

/**
 * Команды для подсказок после «/»: свои команды Atox, шаблоны пользователя и команды агента.
 * Шаблон с тем же именем, что у команды агента, заменяет её: его завели сами. Список агента
 * загружается, как только поле ввода появилось, и ещё раз — когда подсказки понадобились: так
 * подхватываются новые скиллы и команды. Пока ответ идёт, видны прежние команды.
 */
export function useAgentCommands(chatId: string, agent: AgentId, needed: boolean): AgentCommands {
  const key = `${chatId}\0${agent}`
  const [loaded, setLoaded] = useState<{ key: string; commands: AgentCommand[] } | null>(null)
  const agentCommands = loaded?.key === key ? loaded.commands : (rememberedCommands.get(key) ?? null)
  const known = agentCommands !== null

  useEffect(() => {
    if (known && !needed) {
      return
    }
    let cancelled = false
    void atox.conversations
      .commands(chatId)
      .catch(() => rememberedCommands.get(key) ?? [])
      .then((commands) => {
        rememberedCommands.set(key, commands)
        if (!cancelled) {
          setLoaded({ key, commands })
        }
      })
    return () => {
      cancelled = true
    }
    // Ответ, который только что пришёл, не повод спрашивать снова: `known` не в зависимостях.
  }, [chatId, key, needed])

  const templates = useSettings().promptTemplates.map(
    (template): AgentCommand => ({ name: template.name, description: templateSummary(template) })
  )
  const taken = new Set([...RESERVED_COMMAND_NAMES, ...templates.map(({ name }) => name)])
  return {
    commands: [
      ...LOCAL_COMMANDS,
      ...templates,
      ...(agentCommands ?? []).filter(({ name }) => !taken.has(name))
    ],
    loading: !known
  }
}
