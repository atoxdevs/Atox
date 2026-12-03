/** Событие выхода, которое можно отменить. */
export interface QuitEvent {
  preventDefault(): void
}

/** Часть `app` из Electron, через которую идёт выход. */
export interface QuitApp {
  on(event: 'before-quit' | 'will-quit', listener: (event: QuitEvent) => void): unknown
  quit(): void
}

/** Что остановит выход. */
export interface QuitWork {
  /** Сколько чатов сейчас работает. */
  chats: number
  /** Сколько фоновых задач агентов идёт: выход их остановит, а после запуска агенты их перезапустят. */
  backgroundJobs: number
}

/** Описание фоновых задач в окне подтверждения выхода; пустая строка — их нет. */
export function describeBackgroundJobs(count: number): string {
  if (count === 0) {
    return ''
  }
  return count === 1
    ? '1 background job will be stopped and restarted after relaunch.'
    : `${count} background jobs will be stopped and restarted after relaunch.`
}

export interface QuitSteps {
  /** Что сейчас работает: если хоть что-то, выход нужно подтвердить. */
  working(): QuitWork
  /** Спрашивает, выходить ли; `true` — пользователь подтвердил. */
  confirm(working: QuitWork): Promise<boolean>
  /** Пользователь отказался выходить в окне подтверждения. */
  cancelled(): void
  /** Останавливает агентов и терминалы. После этого Atox уже не работает — только выходит. */
  tearDown(): void
  /** Дожидается записи данных на диск. */
  flush(): Promise<void>
}

/**
 * Дольше этого запись перед выходом не ждут: зависшая запись не должна оставить Atox висеть
 * без окон и без агентов.
 */
export const QUIT_FLUSH_TIMEOUT_MS = 10_000

/**
 * Выход из приложения: подтверждение, если работают агенты, остановка агентов и запись данных.
 *
 * Агенты останавливаются только в `will-quit`, а не в `before-quit`. `before-quit` — лишь
 * начало выхода: после него Electron закрывает окна, и выход ещё может сорваться — например,
 * окно не закрылось сразу после окна подтверждения. Тогда приложение остаётся работать, а
 * остановленные в `before-quit` агенты и разговоры уже не оживут: все чаты крутятся вечно, и
 * ни одно сообщение не уходит агенту. `will-quit` приходит, когда все окна уже закрыты и
 * выход точно состоится.
 */
export function handleQuit(
  app: QuitApp,
  steps: QuitSteps,
  { flushTimeoutMs = QUIT_FLUSH_TIMEOUT_MS }: { flushTimeoutMs?: number } = {}
): { confirmQuit(): void } {
  let quitConfirmed = false
  let tornDown = false
  let flushed = false

  app.on('before-quit', (event) => {
    if (quitConfirmed) {
      return
    }
    const working = steps.working()
    if (working.chats === 0 && working.backgroundJobs === 0) {
      quitConfirmed = true
      return
    }
    event.preventDefault()
    void steps.confirm(working).then(
      (confirmed) => {
        if (confirmed) {
          quitConfirmed = true
          // Выход — в следующем тике: окно подтверждения ещё закрывается, и Electron мог
          // не закончить разбирать прерванный выход.
          setImmediate(() => app.quit())
        } else {
          steps.cancelled()
        }
      },
      (error) => {
        console.error('Failed to confirm quitting', error)
        steps.cancelled()
      }
    )
  })

  // Все окна закрыты: выход точно состоится. Агенты останавливаются только теперь, а выход
  // откладывается, пока не допишутся изменения — последние из них приходят из окна, которое
  // закрылось уже после начала выхода.
  app.on('will-quit', (event) => {
    if (flushed) {
      return
    }
    event.preventDefault()
    if (tornDown) {
      return
    }
    tornDown = true
    try {
      steps.tearDown()
    } catch (error) {
      console.error('Failed to stop agents before quitting', error)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.error(`Data was not written in ${flushTimeoutMs} ms; quitting anyway`)
        resolve()
      }, flushTimeoutMs)
    })
    void Promise.race([steps.flush().catch((error) => console.error(error)), deadline]).finally(
      () => {
        clearTimeout(timer)
        flushed = true
        // Повторный выход — в следующем тике: пока Electron обрабатывает прерванный will-quit,
        // app.quit() молча игнорируется, а запись могла завершиться ещё до конца обработки.
        setImmediate(() => app.quit())
      }
    )
  })

  return {
    /** Явная команда выйти (Ctrl+C, сигнал остановки): без вопросов. */
    confirmQuit: () => {
      quitConfirmed = true
      app.quit()
    }
  }
}
