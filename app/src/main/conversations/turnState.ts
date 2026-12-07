import type { TimelineItem } from '../../shared/conversation'
import type { InFlightTurn } from './inFlight'

/**
 * Сколько агент должен ничего не делать, пока чат всё ещё считается занятым, чтобы ход
 * закрылся сам: конец хода потерялся, и без этого чат «писал» бы вечно.
 */
export const STUCK_TURN_MS = 3 * 60_000

/** Как часто сверять, работает ли агент на самом деле, с тем, что видно в чате. */
export const STUCK_TURN_CHECK_INTERVAL_MS = 60_000

/**
 * Элемент, который значит, что агент работает. Вывод команд самого Atox (вход в аккаунт,
 * Remote Control) — не работа агента: после него конца хода не будет, и чат, который счёл бы
 * его работой, остался бы занятым навсегда.
 */
export function isAgentWork(item: TimelineItem): boolean {
  switch (item.kind) {
    case 'assistant':
      return !item.commandOutput
    case 'reasoning':
    case 'tool':
      return true
    default:
      return false
  }
}

/**
 * Запись о прерванной работе, продолжать которую нельзя: она испорчена или работа уже
 * кончилась. Такая запись не должна ни продолжать ход, ни держать чат занятым.
 *
 * Запись без сообщения и без времени начала — от сборки, которая записывала работу агента
 * «самого по себе» и тогда, когда это был лишь вывод команды Atox: понять, кончилась ли она,
 * нельзя. Сообщение, которое в ленте закончилось после начала работы и не остановкой
 * (на выходе из Atox ход заканчивается остановкой), уже отвечено. `items` — лента чата;
 * `null` — она ещё не загружена, и проверяется только сама запись.
 */
export function isStaleInFlight(
  entry: InFlightTurn,
  items: readonly TimelineItem[] | null
): boolean {
  if (!entry.turn && entry.since === undefined) {
    return true
  }
  if (!items) {
    return false
  }
  const id = entry.turn?.item.id
  const message = id
    ? items.findLast((item) => item.id === id)
    : items.findLast((item) => item.kind === 'user')
  if (message?.kind !== 'user' || message.finishedAt === undefined || message.stopped) {
    return false
  }
  return entry.since === undefined || message.finishedAt >= entry.since
}

/** Что чат думает о работе агента и что о ней знает сессия. */
export interface WorkState {
  /** Агент отвечает на сообщение. */
  turn: boolean
  /** Сообщение уже ушло агенту. */
  delivered: boolean
  /** Агент работает сам, без сообщения. */
  unprompted: boolean
  /** Ход ждёт повтора после обрыва или ответа пользователя: агент и не должен работать. */
  waiting: boolean
  /** У чата есть сессия с агентом. */
  hasSession: boolean
  /**
   * С какого времени агент ничего не делает: закончил ход и ничего не ждёт. `null` — работает
   * или не сообщает этого.
   */
  agentIdleSince: number | null
  /** Когда чат стал занят. */
  since: number | null
}

/**
 * Чат считается занятым, а агент давно ничего не делает: конец хода потерялся, и ход нужно
 * закрыть. Работа «сама по себе» без сессии не кончится уже никогда — она закрывается сразу.
 */
export function isStuckWork(state: WorkState, now: number): boolean {
  if (state.waiting || (!state.turn && !state.unprompted)) {
    return false
  }
  if (state.unprompted && !state.turn && !state.hasSession) {
    return true
  }
  if ((state.turn && !state.delivered) || !state.hasSession || state.agentIdleSince === null) {
    return false
  }
  return now - Math.max(state.agentIdleSince, state.since ?? 0) >= STUCK_TURN_MS
}
