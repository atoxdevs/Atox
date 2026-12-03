import { findAgent, isAgentId, type AgentId } from '../../shared/agents'
import type { TimelineItem } from '../../shared/conversation'

/**
 * Сколько переписки передавать агенту, который продолжает чат за другим: хватает, чтобы
 * понять, о чём шла речь, и не съедает его контекст. Обрезается начало — конец важнее.
 */
const HANDOFF_LIMIT_CHARS = 60_000

/** Длинный ответ или команда в пересказе сокращаются: целиком их можно перечитать в файлах. */
const ENTRY_LIMIT_CHARS = 4_000

/**
 * Сообщение агенту, у которого нет памяти о разговоре в чате: чат переключили на него
 * с другого агента или его собственный прежний разговор не удалось продолжить (`agent`
 * совпадает с `previousAgent`). Он получает переписку целиком, а за ней — новое сообщение
 * пользователя.
 */
export function handoffMessage(
  previousAgent: AgentId,
  agent: AgentId,
  history: readonly TimelineItem[],
  message: string
): string {
  const previousName = findAgent(previousAgent)?.name ?? previousAgent
  const transcript = limitFromStart(history.flatMap(describe).join('\n\n'))
  const intro =
    previousAgent === agent
      ? 'Your previous session for this chat could not be restored'
      : `The user switched this chat from ${previousName} to you`
  return [
    `[Atox] ${intro}. You have no memory of the conversation so far, so here it is ` +
      '(oldest first; earlier parts may be cut). Continue from where it left off; files in ' +
      `the project may already contain changes made by ${previousName}.`,
    `<conversation>\n${transcript}\n</conversation>`,
    `The user's new message:\n${message}`
  ].join('\n\n')
}

/** Ответы подписаны «Assistant»: чат мог переходить между агентами не один раз. */
function describe(item: TimelineItem): string[] {
  switch (item.kind) {
    case 'user': {
      const attachments = [...(item.images ?? []), ...(item.files ?? [])]
      const attached = attachments.length > 0 ? `\n(attached: ${attachments.join(', ')})` : ''
      return [`User: ${shorten(item.text)}${attached}`]
    }
    case 'assistant':
      return item.text.trim() ? [`Assistant: ${shorten(item.text)}`] : []
    case 'tool':
      return [`(assistant used ${item.name}: ${shorten(item.title)})`]
    case 'error':
      return [`(error: ${shorten(item.message)})`]
    case 'image':
      return item.path ? [`(assistant generated an image: ${item.path})`] : []
    default:
      return []
  }
}

function shorten(text: string): string {
  const trimmed = text.trim()
  return trimmed.length > ENTRY_LIMIT_CHARS ? `${trimmed.slice(0, ENTRY_LIMIT_CHARS)}…` : trimmed
}

function limitFromStart(text: string): string {
  return text.length > HANDOFF_LIMIT_CHARS ? `…${text.slice(-HANDOFF_LIMIT_CHARS)}` : text
}

/** Откуда ответвился чат: агент узнаёт об этом с первым сообщением ответвления. */
export interface ForkOrigin {
  /** Название исходного чата в момент ответвления. */
  title: string
  /**
   * Агент исходного чата был посреди хода: в копии ход оборван, инструменты не доработали.
   * Агенту надо сказать об этом прямо — иначе он видит оборванную работу и ищет, почему она встала.
   */
  midTurn: boolean
  /**
   * Агент не смог скопировать разговор: первое сообщение несёт переписку этого агента,
   * как при смене агента. Хранится с ответвлением, чтобы пережить перезапуск Atox.
   */
  replayFrom?: AgentId
}

/**
 * Пояснение агенту ответвлённого чата перед первым сообщением пользователя. Без него агент,
 * чей ход оборвало ответвление, принимается выяснять, почему работа остановилась, и повторять её.
 */
export function forkNote({ title, midTurn }: ForkOrigin): string {
  const source = `“${title}”`
  return midTurn
    ? `[Atox] This chat is a fork of ${source}, made while you were in the middle of a turn. ` +
        'The original chat continues that work on its own. In this fork the turn was cut off ' +
        'at the fork point: tool calls that were running did not finish here, and their ' +
        "results are missing on purpose. Don't investigate why the work stopped and don't " +
        "redo it unless the user asks; follow the user's message below."
    : `[Atox] This chat is a fork of ${source}, made after your last reply; the original chat ` +
        "continues separately. Follow the user's message below."
}

/** Сообщение, перед которым идёт пояснение об ответвлении. */
export function withForkNote(origin: ForkOrigin, message: string): string {
  return `${forkNote(origin)}\n\nThe user's message:\n${message}`
}

/** Пояснение об ответвлении из файла чата: повреждённое просто не уходит агенту. */
export function isForkOrigin(value: unknown): value is ForkOrigin {
  const origin = value as Partial<ForkOrigin> | null
  return (
    typeof origin === 'object' &&
    origin !== null &&
    typeof origin.title === 'string' &&
    typeof origin.midTurn === 'boolean' &&
    (origin.replayFrom === undefined || isAgentId(origin.replayFrom))
  )
}
