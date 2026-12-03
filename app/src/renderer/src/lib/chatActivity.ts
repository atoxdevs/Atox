import type { UserRequestKind } from '../../../shared/conversation'
import type { ChimeTone } from './chime'

/**
 * `waiting` — агент ждёт ответа пользователя, `working` — агент отвечает, `background` — ход
 * закончился, но у агента идут фоновые задачи (команды, наблюдатели, помощники), `unread` —
 * закончил, пока на чат не смотрели.
 */
export type ChatActivityStatus = 'idle' | 'working' | 'waiting' | 'background' | 'unread'

/** Уведомлять о завершении только долгой работы — быстрые ответы не должны отвлекать. */
const NOTIFY_MIN_WORK_MS = 10_000

/**
 * Сколько ждать после конца фоновых задач, прежде чем считать работу законченной: агент обычно
 * сам продолжает, получив их результат, — тогда уведомление пришло бы дважды.
 */
const BACKGROUND_SETTLE_MS = 5_000

/** Текст уведомления о том, чего ждёт агент. */
const REQUEST_MESSAGES: Record<UserRequestKind, string> = {
  approval: 'Needs your approval',
  question: 'Has a question for you'
}

export interface ChatActivityEnvironment {
  /** Пользователь сейчас видит этот чат: он выбран и окно в фокусе. */
  isChatInView(chatId: string): boolean
  /** Позвать пользователя к чату; `tone` — каким звуком, если звуки включены. */
  notify(chatId: string, message: string, tone: ChimeTone): void
}

interface ChatState {
  running: boolean
  waitingFor: UserRequestKind | null
  /** Сколько фоновых задач агента идёт сейчас. */
  backgroundTasks: number
  /** Агент закончил, пока пользователь смотрел в другое место. */
  unread: boolean
  /** Когда агент начал работать — над ходом или в фоне; `null` — сейчас не работает. */
  workStartedAt: number | null
  /** Фоновые задачи кончились, и работа будет законченной, если агент не продолжит сам. */
  finishTimer: ReturnType<typeof setTimeout> | null
}

/**
 * Состояние чатов для индикаторов в сайдбаре и числа на иконке приложения: работает ли агент,
 * ждёт ли он ответа, закончил ли он, пока пользователь смотрел в другое место, и нужно ли
 * его позвать.
 */
export class ChatActivityTracker {
  private readonly chats = new Map<string, ChatState>()
  private readonly listeners = new Set<() => void>()
  /**
   * Чаты помощников: у них не бывает «закончил, не прочитано» и уведомлений о завершении —
   * об их работе сообщает их агент, когда получит отчёт. Ответа пользователя они ждут как все.
   */
  private backgroundChatIds = new Set<string>()

  constructor(private readonly environment: ChatActivityEnvironment) {}

  status(chatId: string): ChatActivityStatus {
    const state = this.chats.get(chatId)
    if (!state) {
      return 'idle'
    }
    if (state.waitingFor) {
      return 'waiting'
    }
    if (state.running) {
      return 'working'
    }
    if (state.backgroundTasks > 0) {
      return 'background'
    }
    return state.unread ? 'unread' : 'idle'
  }

  /** Сколько фоновых задач идёт у агента чата. */
  backgroundTaskCount(chatId: string): number {
    return this.chats.get(chatId)?.backgroundTasks ?? 0
  }

  /** Сколько чатов ждут пользователя: ответа на запрос или просмотра законченной работы. */
  attentionCount(): number {
    let count = 0
    for (const state of this.chats.values()) {
      if (state.waitingFor || state.unread) {
        count++
      }
    }
    return count
  }

  setBackgroundChats(chatIds: Iterable<string>): void {
    this.backgroundChatIds = new Set(chatIds)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** О чате уже приходили события: сводка, запрошенная раньше, могла устареть. */
  isTracked(chatId: string): boolean {
    return this.chats.has(chatId)
  }

  /** Агент чата начал или закончил ход. */
  reportRunning(chatId: string, running: boolean): void {
    const state = this.state(chatId)
    if (state.running === running) {
      return
    }
    state.running = running
    if (running) {
      state.unread = false
    }
    this.updateWork(chatId, state, { settle: false })
    this.changed()
  }

  /** Сколько фоновых задач идёт у агента чата: `0` — ни одной. */
  reportBackgroundTasks(chatId: string, count: number): void {
    const state = this.state(chatId)
    if (state.backgroundTasks === count) {
      return
    }
    state.backgroundTasks = count
    this.updateWork(chatId, state, { settle: true })
    this.changed()
  }

  /** Агент чата начал (`waitingFor`) или перестал (`null`) ждать ответа пользователя. */
  reportWaiting(chatId: string, waitingFor: UserRequestKind | null): void {
    const state = this.state(chatId)
    if (state.waitingFor === waitingFor) {
      return
    }
    const started = waitingFor !== null && state.waitingFor === null
    state.waitingFor = waitingFor
    if (started && !this.environment.isChatInView(chatId)) {
      this.environment.notify(chatId, REQUEST_MESSAGES[waitingFor], 'attention')
    }
    this.changed()
  }

  markSeen(chatId: string): void {
    const state = this.chats.get(chatId)
    if (state?.unread) {
      state.unread = false
      this.changed()
    }
  }

  forget(chatId: string): void {
    const state = this.chats.get(chatId)
    if (state) {
      if (state.finishTimer) {
        clearTimeout(state.finishTimer)
      }
      this.chats.delete(chatId)
      this.changed()
    }
  }

  /**
   * Работа чата — ход и фоновые задачи вместе: она начинается с первого из них и кончается,
   * когда не осталось ни того, ни другого. Конец хода с идущими фоновыми задачами — ещё не
   * конец работы. После фоновых задач (`settle`) конец откладывается: агент может продолжить сам.
   */
  private updateWork(chatId: string, state: ChatState, { settle }: { settle: boolean }): void {
    if (state.running || state.backgroundTasks > 0) {
      if (state.finishTimer) {
        clearTimeout(state.finishTimer)
        state.finishTimer = null
      }
      state.workStartedAt ??= Date.now()
      return
    }
    if (state.workStartedAt === null || state.finishTimer) {
      return
    }
    if (!settle) {
      this.finishWork(chatId, state)
      return
    }
    state.finishTimer = setTimeout(() => {
      state.finishTimer = null
      if (this.chats.get(chatId) === state) {
        this.finishWork(chatId, state)
        this.changed()
      }
    }, BACKGROUND_SETTLE_MS)
  }

  private finishWork(chatId: string, state: ChatState): void {
    const startedAt = state.workStartedAt ?? Date.now()
    state.workStartedAt = null
    if (this.backgroundChatIds.has(chatId) || this.environment.isChatInView(chatId)) {
      return
    }
    state.unread = true
    if (Date.now() - startedAt >= NOTIFY_MIN_WORK_MS) {
      this.environment.notify(chatId, 'Finished working', 'done')
    }
  }

  private state(chatId: string): ChatState {
    let state = this.chats.get(chatId)
    if (!state) {
      state = {
        running: false,
        waitingFor: null,
        backgroundTasks: 0,
        unread: false,
        workStartedAt: null,
        finishTimer: null
      }
      this.chats.set(chatId, state)
    }
    return state
  }

  private changed(): void {
    this.listeners.forEach((listener) => listener())
  }
}
