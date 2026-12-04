import { useCallback, useEffect, useRef, useState } from 'react'
import type { BackgroundTask } from '../../../shared/conversation'

const { atox } = window

/**
 * Сколько ждём ответа main на просьбу остановить задачу. Main сам ограничивает ожидание
 * агента и отвечает раньше; этот срок — на случай, если ответа нет совсем.
 */
const STOP_RESPONSE_TIMEOUT_MS = 30_000

/** Сколько держится подсказка над списком, что задачу убрали без агента. */
const NOTICE_MS = 6_000

const STOP_TIMEOUT_MESSAGE = 'The agent did not stop the task. Try again.'
const STOP_FAILED_MESSAGE = 'Could not stop the task.'
const STILL_RUNNING_MESSAGE = 'The agent says the task is still running. Try again.'

export interface StopTaskState {
  /** Задачи, которые просили остановить и от которых ждут подтверждения агента. */
  stopping: ReadonlySet<string>
  /** Почему задачу не удалось остановить — до следующей попытки. */
  errors: ReadonlyMap<string, string>
  /** Короткая подсказка над списком: задачу убрали, хотя агент её не подтвердил. */
  notice: string | null
  stop(taskId: string): void
}

/**
 * Остановка фоновых задач чата. Строка задачи пропадает, когда агент подтвердил остановку или
 * когда оказалось, что агент её уже не выполняет: тогда Atox убирает её сам и показывает
 * подсказку. Агент сказал, что задача всё ещё идёт, или не ответил — строка остаётся с ошибкой.
 */
export function useStopTask(chatId: string | null, tasks: readonly BackgroundTask[]): StopTaskState {
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set())
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map())
  const [notice, setNotice] = useState<string | null>(null)
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const settle = useCallback((taskId: string, error?: string) => {
    clearTimeout(timers.current.get(taskId))
    timers.current.delete(taskId)
    setStopping((current) => without(current, taskId))
    setErrors((current) => withError(current, taskId, error))
  }, [])

  const showNotice = useCallback((text: string) => {
    clearTimeout(noticeTimer.current)
    setNotice(text)
    noticeTimer.current = setTimeout(() => setNotice(null), NOTICE_MS)
  }, [])

  const stop = useCallback(
    (taskId: string) => {
      if (!chatId) {
        return
      }
      const description = tasks.find(({ id }) => id === taskId)?.description ?? 'The task'
      setStopping((current) => new Set(current).add(taskId))
      setErrors((current) => withError(current, taskId))
      timers.current.set(
        taskId,
        setTimeout(() => settle(taskId, STOP_TIMEOUT_MESSAGE), STOP_RESPONSE_TIMEOUT_MS)
      )
      atox.conversations.stopTask(chatId, taskId).then(
        (result) => {
          if (result === 'running') {
            settle(taskId, STILL_RUNNING_MESSAGE)
            return
          }
          settle(taskId)
          if (result === 'removed') {
            showNotice(`“${description}” was no longer running and was removed.`)
          }
        },
        (error) => {
          console.error('Failed to stop the task', error)
          settle(taskId, STOP_FAILED_MESSAGE)
        }
      )
    },
    [chatId, tasks, settle, showNotice]
  )

  // Задача пропала из списка — агент подтвердил остановку, ждать больше нечего.
  useEffect(() => {
    const present = new Set(tasks.map(({ id }) => id))
    for (const taskId of [...timers.current.keys()]) {
      if (!present.has(taskId)) {
        settle(taskId)
      }
    }
  }, [tasks, settle])

  useEffect(() => {
    const pending = timers.current
    return () => {
      pending.forEach((timer) => clearTimeout(timer))
      clearTimeout(noticeTimer.current)
    }
  }, [])

  return { stopping, errors, notice, stop }
}

function without(set: ReadonlySet<string>, value: string): ReadonlySet<string> {
  if (!set.has(value)) {
    return set
  }
  const next = new Set(set)
  next.delete(value)
  return next
}

function withError(
  errors: ReadonlyMap<string, string>,
  taskId: string,
  error?: string
): ReadonlyMap<string, string> {
  if (!errors.has(taskId) && error === undefined) {
    return errors
  }
  const next = new Map(errors)
  if (error === undefined) {
    next.delete(taskId)
  } else {
    next.set(taskId, error)
  }
  return next
}
