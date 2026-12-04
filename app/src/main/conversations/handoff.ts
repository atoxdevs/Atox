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
  /**
   * Ответвление сделал агент командой `atox fork` и первое сообщение написал он, а не
   * пользователь: `self` — агент исходного чата, `parent` — агент, запустивший исходный чат
   * помощником. Нет — ответвил пользователь.
   */
  requestedBy?: 'self' | 'parent'
  /**
   * Исходный чат был помощником, а ответвление — нет: в разговоре агента осталось задание
   * отчитаться, но `atox report` и `atox send parent` здесь не работают.
   */
  leftWorker?: true
}

/** Кто написал сообщение, перед которым идёт пояснение. */
function messageAuthor({ requestedBy }: ForkOrigin): string {
  return requestedBy === 'self'
    ? 'the message you wrote for this fork'
    : requestedBy === 'parent'
      ? 'the message from that agent'
      : "the user's message"
}

/**
 * Пояснение агенту ответвлённого чата перед первым сообщением. Без него агент, чей ход
 * оборвало ответвление, принимается выяснять, почему работа остановилась, и повторять её.
 */
export function forkNote(origin: ForkOrigin): string {
  const { title, midTurn, requestedBy, leftWorker } = origin
  const source = `“${title}”`
  const when = midTurn ? 'while you were in the middle of a turn' : 'after your last reply'
  const made =
    requestedBy === 'self'
      ? `that you made yourself with "atox fork" ${midTurn ? 'in the middle of a turn' : when}`
      : requestedBy === 'parent'
        ? `, made with "atox fork" by the agent that started that chat as its worker, ${when}`
        : `, made ${when}`
  const intro = `[Atox] This chat is a fork of ${source}${made.startsWith(',') ? '' : ' '}${made}`
  // Своё ответвление агент делает посреди хода: команда `atox fork` в этой копии не доработала.
  const running =
    requestedBy === 'self'
      ? 'tool calls that were running, including that "atox fork" command,'
      : 'tool calls that were running'
  const asker = requestedBy ? 'you are asked' : 'the user asks'
  const note = midTurn
    ? `${intro}. The original chat continues that work on its own. In this fork the turn ` +
      `was cut off at the fork point: ${running} did not finish here, and their results are ` +
      "missing on purpose. Don't investigate why the work stopped and don't redo it unless " +
      `${asker}; follow ${messageAuthor(origin)} below.`
    : `${intro}; the original chat continues separately. ` +
      `Follow ${messageAuthor(origin)} below.`
  return leftWorker
    ? `${note} This fork is not a worker: "atox report" and "atox send parent" do not work ` +
        'here, and your replies go to the user.'
    : note
}

/** Сообщение, перед которым идёт пояснение об ответвлении. */
export function withForkNote(origin: ForkOrigin, message: string): string {
  const author = messageAuthor(origin)
  return `${forkNote(origin)}\n\n${author[0]!.toUpperCase()}${author.slice(1)}:\n${message}`
}

/** Пояснение об ответвлении из файла чата: повреждённое просто не уходит агенту. */
export function isForkOrigin(value: unknown): value is ForkOrigin {
  const origin = value as Partial<ForkOrigin> | null
  return (
    typeof origin === 'object' &&
    origin !== null &&
    typeof origin.title === 'string' &&
    typeof origin.midTurn === 'boolean' &&
    (origin.replayFrom === undefined || isAgentId(origin.replayFrom)) &&
    (origin.requestedBy === undefined ||
      origin.requestedBy === 'self' ||
      origin.requestedBy === 'parent') &&
    (origin.leftWorker === undefined || origin.leftWorker === true)
  )
}
