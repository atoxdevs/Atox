import type { AgentId } from '../../../shared/agents'
import type { TimelineItem, ToolKind } from '../../../shared/conversation'

/** Названия уровней эффорта; неизвестный уровень показывается как есть, с заглавной буквы. */
const EFFORT_LABELS: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra'
}

/** Названия уровней, которые агент называет по-своему: в приложении Codex `low` — «Light». */
const AGENT_EFFORT_LABELS: Partial<Record<AgentId, Record<string, string>>> = {
  codex: { low: 'Light' }
}

export function effortLabel(effort: string, agent?: AgentId): string {
  const label = (agent && AGENT_EFFORT_LABELS[agent]?.[effort]) ?? EFFORT_LABELS[effort]
  return label ?? effort.charAt(0).toUpperCase() + effort.slice(1)
}

/** Подпись строки действия: глагол по виду инструмента. */
export function toolVerb(tool: ToolKind, running: boolean): string {
  switch (tool) {
    case 'command':
      return running ? 'Running' : 'Ran'
    case 'edit':
      return running ? 'Editing' : 'Edited'
    case 'read':
      return running ? 'Reading' : 'Read'
    case 'search':
      return running ? 'Searching' : 'Searched'
    case 'web':
      return running ? 'Browsing' : 'Browsed'
    case 'agent':
      return running ? 'Running agent' : 'Agent'
    case 'other':
      return running ? 'Using' : 'Used'
  }
}

/** «12s», «1m 20s», «1h 5m». */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) {
    return `${seconds}s`
  }
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) {
    return `${minutes}m ${seconds % 60}s`
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** «950», «16k», «1.2M», «1.4B» — токены коротко, как у агентов. */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) {
    return String(tokens)
  }
  if (tokens < 1_000_000) {
    return `${Number((tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0))}k`
  }
  if (tokens < 1_000_000_000) {
    return `${Number((tokens / 1_000_000).toFixed(1))}M`
  }
  return `${Number((tokens / 1_000_000_000).toFixed(1))}B`
}

/** Подпись сжатия разговора: что происходит и сколько контекста освободилось. */
export function compactionText(item: Extract<TimelineItem, { kind: 'compaction' }>): string {
  switch (item.status) {
    case 'running':
      return 'Compacting conversation…'
    case 'failed':
      return item.error ? `Could not compact the conversation: ${item.error}` : 'Compaction stopped'
    case 'done': {
      const title =
        item.trigger === 'auto'
          ? 'Context was full — conversation compacted'
          : 'Conversation compacted'
      const { tokensBefore, tokensAfter } = item
      if (tokensBefore === undefined) {
        return title
      }
      return tokensAfter === undefined
        ? `${title} · ${formatTokens(tokensBefore)} tokens summarized`
        : `${title} · ${formatTokens(tokensBefore)} → ${formatTokens(tokensAfter)} tokens`
    }
  }
}

/** Чем занят агент, пока не видно действий: глагол выбирается на весь ответ. */
const WORKING_VERBS = [
  'Thinking',
  'Pondering',
  'Brewing',
  'Tinkering',
  'Mulling',
  'Crafting',
  'Noodling',
  'Percolating',
  'Simmering',
  'Musing'
] as const

/**
 * Подпись работающего агента: рассуждает он или пишет ответ, а в остальное время — глагол
 * на весь ответ. Какую команду он выполняет, видно в группе действий над подписью.
 */
export function workingLabel(items: readonly TimelineItem[], seed: string): string {
  const last = items.at(-1)
  switch (last?.kind) {
    case 'approval':
      if (last.status === 'pending') {
        return 'Waiting for approval'
      }
      break
    case 'question':
      if (last.status === 'pending') {
        return 'Waiting for your answer'
      }
      break
    case 'reasoning':
      return 'Thinking'
    case 'assistant':
      return 'Writing'
    case 'compaction':
      if (last.status === 'running') {
        return 'Compacting'
      }
      break
    case 'image':
      if (last.status === 'running') {
        return 'Generating image'
      }
      break
    case 'reconnect':
      if (last.status === 'offline') {
        return 'Waiting for the network'
      }
      if (last.status === 'retrying') {
        return last.cause === 'restart' ? 'Resuming' : 'Reconnecting'
      }
      break
  }
  return WORKING_VERBS[hashString(seed) % WORKING_VERBS.length]!
}

/** Простой устойчивый хеш строки: один и тот же ответ всегда получает один и тот же глагол. */
function hashString(value: string): number {
  let hash = 0
  for (const char of value) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  }
  return hash
}
