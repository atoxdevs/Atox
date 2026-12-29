import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { findAgent, type AgentId } from '../../shared/agents'
import { workerParentId } from '../../shared/chats'
import type { MessageAttachments } from '../../shared/attachments'
import {
  AGENT_LISTS_TTL_MS,
  INCOMPLETE_CATALOG_TTL_MS,
  applyConversationEvent,
  pendingRequest,
  summarizeConversation,
  titleFromMessage,
  type AgentCatalog,
  type AgentCommand,
  type BackgroundEndReason,
  type BackgroundTask,
  type ChatCommand,
  type ChatConfiguration,
  type ConversationEvent,
  type ConversationSnapshot,
  type ConversationSummary,
  type ContextReport,
  type PlanLimit,
  type ReconnectCause,
  type ReconnectStatus,
  type RequestAnswer,
  type StopTaskResult,
  type StreamedField,
  type TimelineItem,
  type UserMessage
} from '../../shared/conversation'
import type {
  IntegrationItems,
  IntegrationKind,
  IntegrationList
} from '../../shared/integrations'
import type { Chat, Project } from '../../shared/models'
import type { AccountService } from '../accounts/service'
import type { AgentDetector } from '../agents'
import type { ChatLocation, ProjectStore } from '../store'
import type { TokenCounts } from '../../shared/tokenSpend'
import { limitsKey } from '../../shared/accounts'
import { errorMessage } from './display'
import { forkNote, handoffMessage, withForkNote, type ForkOrigin } from './handoff'
import { PromiseCache } from './promiseCache'
import { LAUNCH_TIMEOUT_MS, withTimeout } from './timeout'
import type { InFlightStore, InFlightTurn, SavedBackgroundJob } from './inFlight'
import type { DraftStore } from '../drafts'
import {
  CONTINUE_PROMPT,
  NETWORK_CHECK_INTERVAL_MS,
  RECOVERY_ATTEMPTS,
  RECOVERY_BUDGET_MS,
  RESTART_CONTINUE_PROMPT,
  backgroundRestartMessage,
  isTransientError,
  recoveryDelay,
  restartResendPrompt,
  withBackgroundRestart
} from './recovery'
import { settleItem, type QueuedMessage, type TranscriptStore } from './transcripts'
import {
  STUCK_TURN_CHECK_INTERVAL_MS,
  isAgentWork,
  isStaleInFlight,
  isStuckWork
} from './turnState'
import type {
  AgentDriver,
  AgentLaunch,
  AgentSession,
  ChromeOutcome,
  ChromeRoute
} from './types'

/**
 * Как часто сохранять ленту, пока агент пишет ответ: если Atox закроют посреди долгого хода,
 * пропадут лишь последние секунды.
 */
const PERSIST_DELAY_MS = 2000

/**
 * Как часто отправлять окну накопленный текст ответа. Агент присылает его по слову, и
 * событие на каждое слово заставляло бы окно перерисовываться сотни раз в секунду.
 */
const STREAM_FLUSH_MS = 50

/**
 * Сколько ждать, пока агент остановит ход по «Стоп». Обычно он останавливается за секунду;
 * дольше — агент завис: сессию закрывают, а следующее сообщение продолжит разговор заново.
 */
const INTERRUPT_TIMEOUT_MS = 10_000

/** Каким вопросом к драйверу узнаётся каждый список на странице настроек. */
const INTEGRATION_READERS: {
  [Kind in IntegrationKind]: (
    driver: AgentDriver,
    launch: AgentLaunch
  ) => Promise<IntegrationItems[Kind]>
} = {
  plugins: (driver, launch) => driver.plugins(launch),
  skills: (driver, launch) => driver.skills(launch),
  mcp: (driver, launch) => driver.mcpServers(launch)
}

type EventPayload = ConversationEvent extends infer Event
  ? Event extends ConversationEvent
    ? Omit<Event, 'chatId' | 'seq'>
    : never
  : never


interface PendingDelta {
  itemId: string
  field: StreamedField
  delta: string
}

/**
 * Ход, который оборвался — пропала сеть, упал агент или Atox перезапустился, — и который Atox
 * продолжает сам.
 */
interface Recovery {
  turn: QueuedMessage
  cause: ReconnectCause
  /** Сколько попыток продолжить ход уже начато, пока сеть была. */
  attempts: number
  /** Сколько ждали между этими попытками: больше `RECOVERY_BUDGET_MS` — сдаёмся. */
  spentMs: number
  /** Строка о переподключении в ленте и что в ней сейчас. */
  itemId: string
  status: ReconnectStatus
  /** Пауза перед следующей попыткой или до следующей проверки, вернулась ли сеть. */
  timer: ReturnType<typeof setTimeout> | null
  /** Сейчас проверяется, есть ли сеть: попытка ещё не начата. */
  probing: boolean
}

/** Ход, который так и не удалось продолжить: кнопка «Retry» в его строке начнёт снова. */
interface FailedTurn {
  turn: QueuedMessage
  cause: ReconnectCause
  delivered: boolean
  answered: boolean
  itemId: string
}

interface Conversation {
  snapshot: ConversationSnapshot
  /**
   * Запущенный процесс агента. Фоновые задачи в `snapshot.backgroundTasks` — всегда его:
   * сессию закрывают и меняют только через `detachSession`, и задачи уходят вместе с ней.
   */
  session: AgentSession | null
  /** Дополнительный аккаунт, под которым запущена сессия; `undefined` — основной. */
  sessionAccount: string | undefined
  /** Путь сессии Claude к расширению Chrome (`ChromeRoute.key`); `undefined` — без браузера. */
  sessionChrome?: string
  /**
   * Разговор на стороне агента (сессия Claude, тред Codex): по нему сессия, перезапущенная
   * ради новой модели или после перезапуска Atox, продолжает тот же разговор.
   */
  sessionId: string | null
  /** Агент, с которым идёт разговор на его стороне; `null` — разговор ещё не начинался. */
  sessionAgent: AgentId | null
  /** Агент последнего отправленного сообщения: по нему видно, что следующее уходит другому. */
  lastAgent: AgentId | null
  /**
   * Чат перешёл к другому агенту: он ничего не знает о разговоре, и с первым сообщением
   * получит переписку прежнего агента — этого.
   */
  handoffFrom: AgentId | null
  /**
   * Чат ответвлён, и агент ещё не знает об этом: пояснение уйдёт с первым сообщением
   * пользователя и останется, пока агент на него не ответит — попытка могла сорваться.
   */
  forkedFrom: ForkOrigin | null
  /** Сообщение, с которым агенту ушло пояснение об ответвлении. */
  forkNoteTurn: QueuedMessage | null
  /** Чат удалён или приложение закрывается: новых сессий для него не запускают. */
  disposed: boolean
  /** Модель или эффорт сменились: сессию нужно перезапустить, как только агент освободится. */
  stale: boolean
  /**
   * В сессии включён Remote Control: новая сессия, сменившая её (другая модель, аккаунт,
   * обновление агента), включает его снова — иначе телефон останется с отключённым чатом.
   * Ссылка на чат в приложении Claude; `null` — выключен.
   */
  remoteControl: string | null
  /** Сообщения, которые агент ещё не начал обрабатывать. */
  queue: QueuedMessage[]
  /**
   * Очередь восстановлена после перезапуска Atox и ждёт пользователя: агент не запускается
   * сам при старте приложения — очередь уйдёт ему со следующим сообщением в чате.
   */
  queuePaused: boolean
  /** Сообщение, над которым агент работает сейчас. */
  turn: QueuedMessage | null
  /**
   * Агент работает сам, без сообщения: продолжил после фоновой задачи или ответ на сообщение
   * закончился раньше, чем агент перестал писать. Чат при этом занят, а работа относится к
   * последнему сообщению в ленте.
   */
  unprompted: boolean
  /** Когда чат стал занят — ходом или работой агента без сообщения; `null` — свободен. */
  workingSince: number | null
  /** Сообщение, которое остановили, пока агент ещё запускался: отправлять его не нужно. */
  interruptedTurn: QueuedMessage | null
  /**
   * Агент уже начал отвечать на текущее сообщение: оно дошло, и оборвавшийся ход продолжают
   * просьбой продолжить, а не этим сообщением ещё раз.
   */
  turnAnswered: boolean
  /** Текущее сообщение уже уходило агенту — хотя бы в одной из попыток хода. */
  turnDelivered: boolean
  /** Последний ход, который не удалось продолжить после обрыва. */
  failedTurn: FailedTurn | null
  /** Ошибки сети в текущей попытке хода: их покажут, только если ход не удастся продолжить. */
  networkErrors: TimelineItem[]
  /** В текущей попытке хода была ошибка, которую повтор не исправит, — например, нет входа. */
  turnFailed: boolean
  /** Ход оборвался, и Atox продолжает его сам; `null` — не обрывался. */
  recovery: Recovery | null
  /** Текст ответа, который ещё не отправлен окну, по элементу и полю. */
  pendingDeltas: Map<string, PendingDelta>
  /** Последний счётчик токенов хода, который ещё не отправлен окну. */
  pendingTokens: number | null
  streamTimer: ReturnType<typeof setTimeout> | null
  persistTimer: ReturnType<typeof setTimeout> | null
  /** Запасной путь «Стоп»: закроет сессию, если агент так и не остановит ход. */
  interruptTimer: ReturnType<typeof setTimeout> | null
  /**
   * Пользователь остановил агента кнопкой «Стоп»: его фоновые задачи после перезапуска Atox
   * заново не запускаются — до следующего сообщения в чате.
   */
  backgroundStopped: boolean
  /** Фоновые задачи, которые пользователь остановил сам: их не перезапускают после перезапуска Atox. */
  stoppedTasks: Set<string>
  /**
   * Фоновые задачи, которые остановил перезапуск Atox: просьба перезапустить их ушла вместе с
   * продолжением хода, а агент ещё не ответил. До ответа они остаются в файле: если Atox
   * перезапустится снова, агент получит просьбу ещё раз.
   */
  restartingJobs: SavedBackgroundJob[] | null
}

export interface ConversationServices {
  store: ProjectStore
  agents: AgentDetector
  drivers: Record<AgentId, AgentDriver>
  /** Дополнительные аккаунты агентов: чат может работать под одним из них. */
  accounts: Pick<AccountService, 'has' | 'environmentFor'>
  /** Claude in Chrome: как сессии аккаунта получить браузер. */
  chrome?: {
    route(account: string | undefined): ChromeRoute
    routeKey(account: string | undefined): string
    /** Чем кончился вызов браузера в сессии; возвращает подсказку агенту, если браузер не работает. */
    noteResult(account: string | undefined, routeKey: string, outcome: ChromeOutcome): string | undefined
  }
  transcripts: TranscriptStore
  /** Какие чаты посреди работы: после перезапуска Atox они продолжат её сами. */
  inFlight: InFlightStore
  /** Неотправленные сообщения чатов: удаляются вместе с чатом. */
  drafts?: Pick<DraftStore, 'delete'>
  /** Окружение процесса агента; с `chatId` — с переменными для команды `atox` этого чата. */
  environment(chatId?: string): Promise<Record<string, string>>
  onEvent(event: ConversationEvent): void
  /** Сессия агента сообщила лимиты подписки аккаунта `key` (`limitsKey`) — после очередного ответа. */
  onPlanLimits(key: string, limits: PlanLimit[]): void
  /** Агент потратил токены на очередной запрос. */
  onTokensSpent(agent: AgentId, counts: TokenCounts): void
  /** Список чатов изменился без участия окна — например, чат получил название. */
  onProjectsChanged(): void
  /** Открывает ссылку в браузере по просьбе агента, например для входа в аккаунт. */
  openLink(url: string): void
  /** Агент только что сменил аккаунт: обновлённые лимиты нужно показать сразу. */
  onAccountChanged(agent: AgentId): void
  /** Есть ли сеть: оборвавшийся ход продолжают, только когда она вернётся. */
  isOnline(): Promise<boolean>
  /** Списки моделей и команд агента устарели: окну нужно спросить их заново. */
  onAgentListsStale(agent: AgentId): void
  /** Программа агента уже не та, у которой спрашивали списки: её версию нужно узнать заново. */
  onProgramReplaced(agent: AgentId): void
}

/**
 * Разговоры в чатах: лента каждого чата, сессия с его агентом и очередь сообщений.
 * Агент получает сообщения по одному — следующее, когда закончит отвечать на предыдущее.
 * Лента и разговор на стороне агента сохраняются: после перезапуска Atox чат продолжается.
 */
export class ConversationManager {
  private readonly conversations = new Map<string, Promise<Conversation>>()
  /** Разговоры, которые уже загружены: по ним считается, кто сейчас работает. */
  private readonly loaded = new Map<string, Conversation>()
  private readonly catalogs = new PromiseCache<AgentId, AgentCatalog>(AGENT_LISTS_TTL_MS)
  /** Команды по агенту и папке проекта: у проектов бывают свои команды и навыки. */
  private readonly commandLists = new PromiseCache<string, AgentCommand[]>(AGENT_LISTS_TTL_MS)
  /**
   * Последний полученный от агента список команд по тому же ключу. Пока список перечитывается
   * (раз в `AGENT_LISTS_TTL_MS` агент запускается заново), подсказки берутся отсюда сразу: иначе
   * в первые секунды после «/» скиллов в них нет и Enter отправлял бы «/скилл» вслепую.
   */
  private readonly knownCommands = new Map<string, AgentCommand[]>()
  /** Отпечаток программы агента, у которой спрашивали эти списки: сменился — списки устарели. */
  private readonly listedPrograms = new Map<AgentId, string>()
  /** Приложение закрывается: агенты больше не запускаются. */
  private closing = false
  /** Страховка от хода, конец которого потерялся: см. `closeStuckWork`. */
  private readonly stuckTimer: ReturnType<typeof setInterval>
  /** Сверка фоновых задач с процессом агента — у чатов, где они сейчас идут. */
  private readonly backgroundTimers = new Map<string, ReturnType<typeof setInterval>>()
  /**
   * Номер последнего события. Счётчик общий для всех чатов, а не свой у каждого: разговор,
   * закрытый и загруженный заново, не начнёт нумерацию сначала.
   */
  private lastSeq = 0
  /** Чаты, заполненность контекста которых сейчас читается для кольца. */
  private readonly restoringContext = new Set<string>()
  /**
   * Чаты, которые работали, когда Atox закрылся в прошлый раз. Работа продолжается, как только
   * разговор загружен, — раньше, чем кто-нибудь успеет отправить в чат новое сообщение.
   */
  private readonly pendingResumes: Map<string, InFlightTurn>
  /**
   * Фоновые задачи агентов, которые шли, когда Atox закрылся в прошлый раз: агент чата получит
   * просьбу запустить нужные из них снова, как только разговор загружен.
   */
  private readonly pendingJobs: Map<string, SavedBackgroundJob[]>
  /** Процессы агентов, пережившие прошлый Atox, остановлены: продолжать ходы можно. */
  private readonly leftoversStopped: Promise<void>

  constructor(private readonly services: ConversationServices) {
    this.pendingResumes = new Map(services.inFlight.entries())
    this.pendingJobs = new Map(services.inFlight.backgroundEntries())
    this.leftoversStopped = services.inFlight.stopLeftovers()
    this.stuckTimer = setInterval(() => this.closeStuckWork(), STUCK_TURN_CHECK_INTERVAL_MS)
    this.stuckTimer.unref?.()
  }

  /**
   * Страховка: чат считается занятым, а агент давно закончил ход и ничего не ждёт — конец
   * хода потерялся. Ход закрывается, иначе чат «писал» бы вечно, а после перезапуска Atox
   * просил бы агента продолжить то, что тот уже закончил.
   */
  private closeStuckWork(now = Date.now()): void {
    if (this.closing) {
      return
    }
    for (const [chatId, conversation] of this.loaded) {
      const { session, turn } = conversation
      const stuck =
        !conversation.disposed &&
        isStuckWork(
          {
            turn: turn !== null,
            delivered: conversation.turnDelivered,
            unprompted: conversation.unprompted,
            waiting: conversation.recovery !== null || Boolean(conversation.snapshot.waitingFor),
            hasSession: session !== null,
            agentIdleSince: session?.idleSince?.() ?? null,
            since: conversation.workingSince
          },
          now
        )
      if (!stuck) {
        continue
      }
      console.warn(`Closing a turn the agent has already finished (chat ${chatId})`)
      if (turn) {
        this.finishTurn(chatId, conversation)
      } else {
        this.finishUnprompted(chatId, conversation)
      }
    }
  }

  /**
   * Продолжает работу, которую прервал прошлый выход из Atox, сбой или выключение компьютера:
   * агент получает просьбу продолжить (или само сообщение, если он его ещё не видел), а за ней
   * — очередь.
   */
  async resumeInterrupted(): Promise<void> {
    const chatIds = new Set([...this.pendingResumes.keys(), ...this.pendingJobs.keys()])
    for (const chatId of chatIds) {
      if (this.closing) {
        return
      }
      // Чат удалён или убран в архив: продолжать в нём нечего.
      if (!this.services.store.findChat(chatId)) {
        this.pendingResumes.delete(chatId)
        this.pendingJobs.delete(chatId)
        this.services.inFlight.delete(chatId)
        this.services.inFlight.setBackground(chatId, [])
        continue
      }
      await this.conversation(chatId).catch((error) =>
        console.error('Failed to resume an interrupted chat', error)
      )
    }
  }

  /**
   * Компьютер проснулся или сеть вернулась: ходы, которые ждут повтора, пробуют сразу, и сон не
   * засчитывается в отведённое на попытки время.
   */
  wake(): void {
    for (const [chatId, conversation] of this.loaded) {
      const recovery = conversation.recovery
      if (!recovery?.timer) {
        continue
      }
      clearTimeout(recovery.timer)
      recovery.timer = null
      recovery.attempts = 0
      recovery.spentMs = 0
      void this.attemptRecovery(chatId, conversation, recovery)
    }
  }

  /** Кнопка «Retry» под ходом, который не удалось продолжить после обрыва. */
  async retryTurn(chatId: string, itemId: string): Promise<void> {
    const conversation = await this.conversation(chatId)
    const failed = conversation.failedTurn
    if (
      !failed ||
      failed.itemId !== itemId ||
      conversation.turn ||
      conversation.unprompted ||
      conversation.disposed
    ) {
      return
    }
    conversation.failedTurn = null
    this.reopenTurn(chatId, conversation, failed.turn, failed)
  }

  async snapshot(chatId: string): Promise<ConversationSnapshot> {
    return (await this.conversation(chatId)).snapshot
  }

  /**
   * Чат открыли, а заполненности его контекста Atox не знает: например, последний ответ был
   * до того, как Atox начал её сохранять. Агента спрашивают один раз и без хода — кольцо
   * появляется, не дожидаясь следующего сообщения. Агент не умеет — кольца не будет до ответа.
   */
  restoreContext(chatId: string): void {
    const conversation = this.loaded.get(chatId)
    const agent = this.services.store.findChat(chatId)?.chat.agent
    if (
      !conversation ||
      !agent ||
      conversation.snapshot.usage ||
      !conversation.sessionId ||
      conversation.sessionAgent !== agent ||
      !findAgent(agent)?.reportsContext ||
      this.restoringContext.has(chatId)
    ) {
      return
    }
    this.restoringContext.add(chatId)
    this.context(chatId)
      .catch((error) => console.error('Failed to read the context of an opened chat', error))
      .finally(() => this.restoringContext.delete(chatId))
  }

  /**
   * `titleFrom` — текст, по которому назвать чат вместо самого сообщения: у задания помощнику
   * первая строка — служебная и у всех помощников одинаковая. `now` — сообщение встаёт первым
   * в очереди, а текущий ответ агента прерывается: агент берётся за него сразу (`atox send --now`).
   */
  async send(
    chatId: string,
    text: string,
    { images = [], files = [] }: MessageAttachments = {},
    { titleFrom = text, now = false }: { titleFrom?: string; now?: boolean } = {}
  ): Promise<void> {
    const message = text.trim()
    if (!message && images.length === 0 && files.length === 0) {
      return
    }
    const conversation = await this.conversation(chatId)
    const { agent } = this.findChat(chatId).chat
    const isFirst =
      conversation.turn === null &&
      conversation.queue.length === 0 &&
      !conversation.snapshot.items.some(({ kind }) => kind === 'user')
    const item: UserMessage = {
      kind: 'user',
      id: randomUUID(),
      text: message,
      ...(images.length > 0 && { images: [...images] }),
      ...(files.length > 0 && { files: [...files] }),
      agent,
      createdAt: Date.now()
    }
    if (
      isFirst &&
      message &&
      this.services.store.applyAutomaticTitle(chatId, titleFromMessage(titleFrom))
    ) {
      this.services.onProjectsChanged()
    }
    const queued: QueuedMessage = {
      item,
      text: withAttachedFiles(message, files),
      images,
      agent
    }
    if (conversation.backgroundStopped) {
      conversation.backgroundStopped = false
      this.trackBackgroundJobs(chatId, conversation)
    }
    if (now) {
      conversation.queue.unshift(queued)
    } else {
      conversation.queue.push(queued)
    }
    // Свободный агент возьмётся за сообщение сразу, и в очереди его не увидят. Восстановленная
    // очередь уходит первой: её сообщения отправили раньше.
    if (conversation.turn || conversation.queuePaused) {
      this.emitQueue(chatId, conversation)
    }
    conversation.queuePaused = false
    if (now && (conversation.turn || conversation.unprompted)) {
      // Прерванный ход заканчивается и сам берёт следующее сообщение — это.
      await this.interrupt(chatId, { explicit: false })
    }
    this.pump(chatId, conversation)
  }

  /**
   * Останавливает только текущий ответ агента. Очередь остаётся: в ней и сообщения
   * пользователя, и отчёты помощников (`atox report`), — агент получит их следом.
   */
  async interrupt(
    chatId: string,
    { explicit = true }: { explicit?: boolean } = {}
  ): Promise<void> {
    const conversation = await this.conversation(chatId)
    // Остановленный явно агент после перезапуска Atox свои фоновые задачи не продолжает. Ответ,
    // прерванный сообщением вне очереди (`explicit: false`), — не остановка.
    if (explicit) {
      conversation.backgroundStopped = true
      conversation.restartingJobs = null
      this.trackBackgroundJobs(chatId, conversation)
    }
    const { turn, session } = conversation
    if (!turn) {
      if (conversation.unprompted && session) {
        this.interruptUnprompted(chatId, conversation, session)
      }
      return
    }
    // Пока агент запускается, сессии ещё нет: сообщение просто не уйдёт ему.
    conversation.interruptedTurn = turn
    // Оборвавшийся ход ждёт сети или следующей попытки: агент ничего не делает, и ход
    // просто заканчивается.
    const recovery = conversation.recovery
    if (recovery?.turn === turn && (recovery.timer || recovery.probing)) {
      this.finishTurn(chatId, conversation)
      return
    }
    if (!session) {
      return
    }
    session.interrupt().catch((error) => {
      console.error('Failed to interrupt the agent', error)
      this.forceStop(chatId, conversation, turn)
    })
    conversation.interruptTimer ??= setTimeout(
      () => this.forceStop(chatId, conversation, turn),
      INTERRUPT_TIMEOUT_MS
    )
  }

  /**
   * Останавливает одну фоновую задачу агента; её строка пропадёт, когда агент подтвердит.
   * Claude Code молча принимает просьбу остановить задачу, которой у него нет, поэтому «стоп»
   * не верит одному ответу: агент не убрал задачу из списка — Atox спрашивает у процесса
   * его живые задачи, а если спросить нельзя или он не ответил, убирает задачу сам.
   */
  async stopTask(chatId: string, taskId: string): Promise<StopTaskResult> {
    const conversation = await this.conversation(chatId)
    if (!hasBackgroundTask(conversation, taskId)) {
      return 'stopped'
    }
    // Задачу остановил пользователь: после перезапуска Atox её не продолжают, даже если агент
    // не успеет подтвердить остановку.
    conversation.stoppedTasks.add(taskId)
    this.trackBackgroundJobs(chatId, conversation)
    const { session } = conversation
    if (!session?.stopTask) {
      this.endBackgroundTasks(chatId, conversation, 'lost', new Set([taskId]))
      return 'removed'
    }
    const current = () => conversation.session === session && hasBackgroundTask(conversation, taskId)
    // Отказ («No task found») или молчание агента — тоже ответ: подтверждения тогда не ждут.
    const accepted = await withTimeout(session.stopTask(taskId), STOP_TASK_TIMEOUT_MS).then(
      () => true,
      (error) => {
        console.error('Failed to stop the background task', error)
        return false
      }
    )
    if (await waitFor(() => !current(), accepted ? STOP_TASK_CONFIRM_MS : 0)) {
      return 'stopped'
    }
    // Агент не убрал задачу: свободный агент присылает весь список заново, и задачи, которой
    // у процесса нет, в нём не окажется.
    if (session.syncBackgroundTasks && isIdle(conversation)) {
      try {
        await withTimeout(session.syncBackgroundTasks(), STOP_TASK_TIMEOUT_MS)
        if (await waitFor(() => !current(), BACKGROUND_SYNC_REPLY_MS)) {
          return 'stopped'
        }
        // Процесс подтвердил, что задача идёт: она настоящая, и убирать её нельзя.
        return conversation.session === session ? 'running' : 'stopped'
      } catch (error) {
        console.error('Failed to read background tasks from the agent', error)
      }
    }
    if (current()) {
      this.endBackgroundTasks(chatId, conversation, 'lost', new Set([taskId]))
      return 'removed'
    }
    return 'stopped'
  }

  /** Убирает сообщение из очереди, пока агент его не взял: например, его отправили по ошибке. */
  async cancelQueued(chatId: string, itemId: string): Promise<void> {
    const conversation = await this.conversation(chatId)
    const queue = conversation.queue.filter(({ item }) => item.id !== itemId)
    if (queue.length === conversation.queue.length) {
      return
    }
    conversation.queue = queue
    if (queue.length === 0) {
      conversation.queuePaused = false
    }
    this.emitQueue(chatId, conversation)
  }

  /**
   * Отправляет сообщение из очереди сразу: оно встаёт первым, а текущий ответ агента
   * прерывается — следом агент возьмёт это сообщение.
   */
  async sendQueuedNow(chatId: string, itemId: string): Promise<void> {
    const conversation = await this.conversation(chatId)
    const index = conversation.queue.findIndex(({ item }) => item.id === itemId)
    if (index === -1) {
      return
    }
    const [message] = conversation.queue.splice(index, 1)
    conversation.queue.unshift(message)
    conversation.queuePaused = false
    this.emitQueue(chatId, conversation)
    if (conversation.turn) {
      await this.interrupt(chatId, { explicit: false })
    } else {
      this.pump(chatId, conversation)
    }
  }

  /**
   * Меняет текст сообщения, пока оно ждёт в очереди. Агент мог уже взять сообщение — тогда
   * правка не применяется: он получил прежний текст. Пустой текст без вложений не сохраняется:
   * чтобы убрать сообщение, есть `cancelQueued`.
   */
  async editQueued(chatId: string, itemId: string, text: string): Promise<void> {
    const conversation = await this.conversation(chatId)
    const message = conversation.queue.find(({ item }) => item.id === itemId)
    if (!message) {
      return
    }
    const edited = text.trim()
    const files = message.item.files ?? []
    if (edited === message.item.text || (!edited && message.images.length === 0 && files.length === 0)) {
      return
    }
    message.item = { ...message.item, text: edited }
    message.text = withAttachedFiles(edited, files)
    this.emitQueue(chatId, conversation)
  }

  /**
   * Ставит сообщения очереди в порядке `itemIds`. Сообщения, которых в списке нет (пришли,
   * пока пользователь перетаскивал), остаются после них в прежнем порядке; ушедшие агенту
   * пропускаются.
   */
  async reorderQueued(chatId: string, itemIds: readonly string[]): Promise<void> {
    const conversation = await this.conversation(chatId)
    const byId = new Map(conversation.queue.map((message) => [message.item.id, message]))
    const listed = new Set(itemIds)
    const queue = [
      ...[...listed].flatMap((id) => byId.get(id) ?? []),
      ...conversation.queue.filter(({ item }) => !listed.has(item.id))
    ]
    if (queue.every((message, index) => message === conversation.queue[index])) {
      return
    }
    conversation.queue = queue
    this.emitQueue(chatId, conversation)
  }

  /**
   * Агент не остановил ход сам: его сессия закрывается, ход заканчивается. Разговор не
   * теряется — следующее сообщение продолжит его в новой сессии.
   */
  private forceStop(chatId: string, conversation: Conversation, turn: QueuedMessage): void {
    this.clearInterruptTimer(conversation)
    if (conversation.turn !== turn || conversation.disposed) {
      return
    }
    // Сначала сессия забывается: её `closed` придёт уже не к этому чату.
    const session = this.detachSession(chatId, conversation)
    conversation.stale = false
    session?.close()
    this.finishTurn(chatId, conversation)
  }

  private clearInterruptTimer(conversation: Conversation): void {
    if (conversation.interruptTimer) {
      clearTimeout(conversation.interruptTimer)
      conversation.interruptTimer = null
    }
  }

  /**
   * Команда, которую Atox выполняет сам: `/usage` и `/context` показывают карточку в ленте,
   * `/clear` начинает разговор заново.
   */
  async runCommand(chatId: string, command: ChatCommand): Promise<void> {
    const conversation = await this.conversation(chatId)
    if (command === 'clear') {
      this.clear(chatId, conversation)
      return
    }
    const id = randomUUID()
    let item: TimelineItem
    try {
      item =
        command === 'usage'
          ? {
              kind: 'limits',
              id,
              limits: await this.readLimits(chatId, conversation)
            }
          : {
              kind: 'context',
              id,
              context: await this.readContext(chatId, conversation)
            }
    } catch (error) {
      const subject = command === 'usage' ? 'usage limits' : 'context usage'
      item = {
        kind: 'error',
        id,
        message: `Could not read ${subject}. ${errorMessage(error)}`
      }
    }
    if (conversation.disposed) {
      return
    }
    this.emit(chatId, conversation, { type: 'item', item })
    if (item.kind === 'context') {
      const { used, limit } = item.context
      this.emit(chatId, conversation, {
        type: 'usage',
        usage: { context: { used, limit } }
      })
    }
  }

  /**
   * Из чего состоит контекст чата — для окна у кольца контекста. В ленту ничего не пишется,
   * а кольцо получает свежую заполненность.
   */
  async context(chatId: string): Promise<ContextReport> {
    const conversation = await this.conversation(chatId)
    const context = await this.readContext(chatId, conversation)
    if (!conversation.disposed) {
      const { used, limit } = context
      this.emit(chatId, conversation, { type: 'usage', usage: { context: { used, limit } } })
    }
    return context
  }

  /** Ответ пользователя на разрешение, вопросы или форму от агента чата. */
  async answerRequest(chatId: string, itemId: string, answer: RequestAnswer): Promise<void> {
    const conversation = await this.conversation(chatId)
    conversation.session?.answer(itemId, answer)
  }

  /**
   * Вход в аккаунт агента чата — кнопка «Sign in» под ошибкой входа. То же, что `/login`:
   * страница входа открывается в браузере, а после входа сообщение можно отправить снова.
   */
  async signIn(chatId: string): Promise<void> {
    const conversation = await this.conversation(chatId)
    const agent = conversation.sessionAgent ?? this.findChat(chatId).chat.agent
    try {
      const session = await this.ensureSession(chatId, conversation, agent)
      if (!session.signIn) {
        throw new Error(`${findAgent(agent)?.name ?? agent} cannot sign in from the chat.`)
      }
      await session.signIn()
    } catch (error) {
      if (!conversation.disposed) {
        this.emit(chatId, conversation, {
          type: 'item',
          item: { kind: 'error', id: randomUUID(), message: errorMessage(error) }
        })
      }
    }
  }

  /**
   * Меняет агента, модель или эффорт чата; всё это вступает в силу со следующего сообщения,
   * а начатый ответ доводит до конца прежний агент. Агента можно сменить и посреди разговора:
   * новый получит переписку и продолжит её.
   */
  async configure(chatId: string, configuration: ChatConfiguration): Promise<void> {
    const conversation = await this.conversation(chatId)
    if (configuration.account) {
      const agent = configuration.agent ?? this.findChat(chatId).chat.agent
      if (!this.services.accounts.has(agent, configuration.account)) {
        throw new Error('The account was not found.')
      }
    }
    if (this.services.store.configureChat(chatId, configuration) && conversation.session) {
      conversation.stale = true
      this.restartIfIdle(conversation)
    }
  }

  /** Сводки всех разговоров, в которых пользователь уже что-то писал. */
  summaries(): ConversationSummary[] {
    return [...this.loaded.entries()].flatMap(([chatId, { snapshot }]) => {
      const summary = summarizeConversation(chatId, snapshot)
      return summary ? [summary] : []
    })
  }

  /**
   * Агент сейчас отвечает или работает сам — его ход можно прервать. В отличие от `isRunning`,
   * сообщения в очереди не считаются: их агент возьмёт, только когда освободится.
   */
  isWorking(chatId: string): boolean {
    const conversation = this.loaded.get(chatId)
    return Boolean(conversation && (conversation.turn !== null || conversation.unprompted))
  }

  /** Сколько сообщений ждёт в очереди чата. */
  queuedCount(chatId: string): number {
    return this.loaded.get(chatId)?.queue.length ?? 0
  }

  isRunning(chatId: string): boolean {
    return this.runningChatIds().includes(chatId)
  }

  /** Сколько фоновых задач остановит выход и попросит перезапустить после следующего запуска. */
  backgroundJobCount(): number {
    let count = 0
    for (const conversation of this.loaded.values()) {
      count += this.restartableTasks(conversation).length
    }
    return count
  }

  /** Чаты, в которых агент работает или ждёт очереди: о них спрашивают перед выходом. */
  runningChatIds(): string[] {
    return [...this.loaded.entries()]
      .filter(([, conversation]) => isBusy(conversation))
      .map(([chatId]) => chatId)
  }

  /**
   * Чат убран с глаз (в архив): агент останавливается, лента дописывается на диск и уходит
   * из памяти. Когда чат откроют снова, разговор загрузится из файла.
   */
  async close(chatId: string): Promise<void> {
    // Чат убрали в архив посреди работы: это остановка, а не обрыв, — продолжать её незачем.
    this.forgetInFlight(chatId)
    const conversation = await this.conversations.get(chatId)?.catch(() => null)
    if (conversation && this.loaded.get(chatId) === conversation) {
      this.flushStream(chatId, conversation)
      this.dispose(chatId, conversation)
      this.persist(chatId, conversation, { immediately: true })
    }
    this.conversations.delete(chatId)
    this.loaded.delete(chatId)
    await this.services.transcripts.close(chatId)
  }

  /**
   * Ответвляет чат: новый чат под исходным получает копию ленты и копию разговора агента
   * (сессии Claude, треда Codex), так что агент помнит всё сказанное и дальше работает
   * независимо. Если агент не смог скопировать разговор, первое сообщение ответвления
   * получит переписку, как при смене агента: чат всё равно оказывается рабочим.
   *
   * `requestedBy` — ответвление сделал агент командой `atox fork` и сам напишет ему первое
   * сообщение: пояснение говорит агенту ответвления, от кого оно. `workerOf` — ответвление
   * становится помощником этого чата.
   */
  async fork(
    sourceChatId: string,
    {
      title,
      workerOf,
      requestedBy
    }: { title?: string; workerOf?: string; requestedBy?: ForkOrigin['requestedBy'] } = {}
  ): Promise<ChatLocation> {
    const source = await this.conversation(sourceChatId)
    const location = this.findChat(sourceChatId)
    // Лента снимается до копирования разговора: агент не знает меньше, чем показано.
    const forkedAt = Date.now()
    const midTurn = isMidTurn(source)
    const items = forkedItems(source.snapshot.items, forkedAt, midTurn)
    let sessionId: string | null = null
    if (source.sessionId && source.sessionAgent) {
      try {
        const launch = await this.launch(
          source.sessionAgent,
          chatDirectory(location),
          undefined,
          this.accountOf(location.chat, source.sessionAgent)
        )
        sessionId = await this.services.drivers[source.sessionAgent].fork(launch, source.sessionId)
      } catch (error) {
        console.error('Failed to fork the agent conversation, the history will be replayed', error)
      }
    }
    // Исходный чат могли удалить, пока агент копировал разговор.
    const forked = this.services.store.createForkChat(sourceChatId, { title, workerOf })
    // Помощник, ответвлённый не помощником, — уже ничей: отчитываться ему некому.
    const leftWorker = Boolean(workerParentId(location.chat)) && !workerParentId(forked.chat)
    const talked = sessionId !== null || items.some(({ kind }) => kind === 'user')
    // Не скопированный разговор агент получит пересказом — как при смене агента.
    const replayFrom =
      sessionId === null && items.some(({ kind }) => kind === 'user')
        ? (source.sessionAgent ?? forked.chat.agent)
        : undefined
    this.services.transcripts.save(forked.chat.id, {
      items,
      queue: [],
      sessionId,
      sessionAgent: source.sessionAgent,
      lastAgent: source.lastAgent,
      // Копия разговора агента занимает столько же контекста; пересказ истории — заранее неизвестно.
      ...(sessionId && source.snapshot.usage && { usage: source.snapshot.usage }),
      // Агент ответвления узнаёт о нём с первым сообщением; иначе оборванный ход он примет за
      // сбой и начнёт выяснять, почему работа встала.
      ...(talked && {
        forkedFrom: {
          title: location.chat.title,
          midTurn,
          ...(replayFrom && { replayFrom }),
          ...(requestedBy && { requestedBy }),
          ...(requestedBy && leftWorker && { leftWorker: true as const })
        }
      })
    })
    return forked
  }

  /** Чат удалён: агент останавливается, лента стирается. */
  async remove(chatId: string): Promise<void> {
    this.forgetInFlight(chatId)
    this.services.drafts?.delete(chatId)
    const conversation = await this.conversations.get(chatId)?.catch(() => null)
    this.conversations.delete(chatId)
    this.loaded.delete(chatId)
    if (conversation) {
      this.dispose(chatId, conversation)
      if (conversation.persistTimer) {
        clearTimeout(conversation.persistTimer)
      }
    }
    await this.services.transcripts.remove(chatId)
  }

  closeAll(): void {
    this.closing = true
    clearInterval(this.stuckTimer)
    // Работа, которую сейчас остановит выход, продолжится после следующего запуска.
    this.services.inFlight.freeze()
    for (const [chatId, conversation] of this.loaded) {
      this.flushStream(chatId, conversation)
      this.dispose(chatId, conversation)
      // Ответ прерван выходом: он кончается сейчас, а не когда лента сохранялась в последний раз
      // — во время долгой команды агент ничего не присылает, и сохранять было нечего.
      if (conversation.turn || conversation.unprompted) {
        this.settleLastTurn(chatId, conversation, true)
        this.persist(chatId, conversation, { immediately: true })
      }
    }
  }

  /** Записывает отложенные изменения лент и дожидается записи — перед выходом из приложения. */
  flush(): Promise<void> {
    for (const [chatId, conversation] of this.loaded) {
      this.flushStream(chatId, conversation)
      if (conversation.persistTimer) {
        this.persist(chatId, conversation, { immediately: true })
      }
    }
    return Promise.all([this.services.transcripts.flush(), this.services.inFlight.flush()]).then(
      () => undefined
    )
  }

  /**
   * Команды агента чата для подсказок после «/». Прежний ответ отдаётся сразу, а свежий
   * загружается в фоне; если агент не ответил ни разу — команды, которые видно с диска.
   */
  async commands(chatId: string): Promise<AgentCommand[]> {
    const location = this.services.store.findChat(chatId)
    if (!location) {
      return []
    }
    const { chat } = location
    await this.checkProgram(chat.agent)
    const directory = chatDirectory(location)
    const key = `${chat.agent}\0${directory}`
    const driver = this.services.drivers[chat.agent]
    const loaded = this.commandLists
      .get(key, () => this.launch(chat.agent, directory).then((launch) => driver.commands(launch)))
      .then((commands) => {
        this.knownCommands.set(key, commands)
        return commands
      })
    const failed = (error: unknown) => console.error(`Failed to list ${chat.agent} commands`, error)
    const known = this.knownCommands.get(key)
    if (known) {
      loaded.catch(failed)
      return known
    }
    return loaded.catch(async (error: unknown) => {
      failed(error)
      if (!driver.fallbackCommands) {
        return []
      }
      const env = await this.services.environment().catch(() => ({}))
      return driver.fallbackCommands({ cwd: directory, env }).catch(() => [])
    })
  }

  /**
   * Модели агента; `null` — агент не установлен или не ответил. Пока программа агента та же и
   * список не устарел, ответ берётся из памяти: спрашивать можно при каждом открытии меню.
   */
  async catalog(agent: AgentId): Promise<AgentCatalog | null> {
    await this.checkProgram(agent)
    // Неудачный запрос не запоминается: агента могли установить или войти в него позже.
    const catalog = this.catalogs.get(agent, () => this.loadCatalog(agent))
    void catalog.then(
      (loaded) => {
        if (loaded.incomplete) {
          this.catalogs.expireWithin(agent, INCOMPLETE_CATALOG_TTL_MS)
        }
      },
      () => undefined
    )
    return catalog.catch((error) => {
      console.error(`Failed to list ${agent} models`, error)
      return null
    })
  }

  /**
   * Плагины, скиллы или серверы MCP агента. Агента спрашивают в папке проекта, чтобы в ответ
   * попали и настройки проекта; без проекта — в домашней папке.
   */
  async integrations<Kind extends IntegrationKind>(
    agent: AgentId,
    kind: Kind,
    projectId: string | null
  ): Promise<IntegrationList<Kind>> {
    const executable = await this.services.agents.executable(agent)
    if (!executable) {
      return { status: 'not-installed' }
    }
    const projectPath = projectId ? this.services.store.findProject(projectId)?.path : undefined
    const cwd = projectPath && existsSync(projectPath) ? projectPath : homedir()
    const read: (typeof INTEGRATION_READERS)[Kind] = INTEGRATION_READERS[kind]
    try {
      const launch = { executable, cwd, env: await this.services.environment() }
      return { status: 'ok', items: await read(this.services.drivers[agent], launch) }
    } catch (error) {
      console.error(`Failed to list ${agent} ${kind}`, error)
      return { status: 'failed', message: errorMessage(error) }
    }
  }

  /** Без запущенной сессии лимиты и контекст читает отдельный процесс агента. */
  private async readLimits(chatId: string, conversation: Conversation) {
    if (conversation.session) {
      return conversation.session.limits()
    }
    const location = this.findChat(chatId)
    const { agent } = location.chat
    const launch = await this.launch(
      agent,
      chatDirectory(location),
      undefined,
      this.accountOf(location.chat, agent)
    )
    return this.services.drivers[agent].limits(launch)
  }

  private async readContext(chatId: string, conversation: Conversation) {
    if (conversation.session) {
      return conversation.session.context()
    }
    const location = this.findChat(chatId)
    const { chat } = location
    const launch = await this.launch(
      chat.agent,
      chatDirectory(location),
      undefined,
      this.accountOf(chat, chat.agent)
    )
    return this.services.drivers[chat.agent].context(launch, conversation.sessionId ?? undefined)
  }

  /** Останавливает агента и забывает разговор: следующее сообщение начнёт новый. */
  private clear(chatId: string, conversation: Conversation): void {
    conversation.queue = []
    conversation.queuePaused = false
    this.emitQueue(chatId, conversation)
    conversation.turn = null
    conversation.interruptedTurn = null
    this.clearInterruptTimer(conversation)
    this.dropRecovery(conversation)
    conversation.failedTurn = null
    // Разговор начинается заново: о фоновых задачах прежнего в ленте сказать уже негде.
    this.detachSession(chatId, conversation, null)?.close()
    conversation.sessionId = null
    conversation.sessionAgent = null
    conversation.lastAgent = null
    conversation.handoffFrom = null
    conversation.forkedFrom = null
    conversation.forkNoteTurn = null
    conversation.stale = false
    conversation.pendingDeltas.clear()
    conversation.pendingTokens = null
    this.emit(chatId, conversation, { type: 'reset' })
    this.updateRunning(chatId, conversation)
    this.trackInFlight(chatId, conversation)
    this.persist(chatId, conversation, { immediately: true })
  }

  private findChat(chatId: string) {
    const location = this.services.store.findChat(chatId)
    if (!location) {
      throw new Error('The chat was deleted.')
    }
    return location
  }

  private conversation(chatId: string): Promise<Conversation> {
    let conversation = this.conversations.get(chatId)
    if (!conversation) {
      if (!this.services.store.findChat(chatId)) {
        return Promise.reject(new Error(`Chat ${chatId} not found`))
      }
      // Чат, который продолжит прерванный ход, ждёт, пока остановятся агенты прошлого запуска.
      const ready =
        this.pendingResumes.has(chatId) || this.pendingJobs.has(chatId)
          ? this.leftoversStopped
          : undefined
      conversation = Promise.all([this.services.transcripts.load(chatId), ready])
        .then(([{ items, queue, sessionId, sessionAgent, lastAgent, usage, forkedFrom }]) => {
          const loaded: Conversation = {
            snapshot: {
              items,
              running: false,
              ...(usage && { usage }),
              ...(queue.length > 0 && { queued: queue.map(({ item }) => item) })
            },
            session: null,
            sessionAccount: undefined,
            sessionId,
            sessionAgent,
            lastAgent,
            // Ответвление, которому не скопировали разговор, ещё не получило пересказа.
            handoffFrom: (sessionId === null && forkedFrom?.replayFrom) || null,
            forkedFrom: forkedFrom ?? null,
            forkNoteTurn: null,
            disposed: false,
            stale: false,
            remoteControl: null,
            queue,
            queuePaused: queue.length > 0,
            turn: null,
            unprompted: false,
            workingSince: null,
            interruptedTurn: null,
            turnAnswered: false,
            turnDelivered: false,
            failedTurn: null,
            networkErrors: [],
            turnFailed: false,
            recovery: null,
            pendingDeltas: new Map(),
            pendingTokens: null,
            streamTimer: null,
            persistTimer: null,
            interruptTimer: null,
            backgroundStopped: false,
            stoppedTasks: new Set(),
            restartingJobs: null
          }
          this.loaded.set(chatId, loaded)
          let interrupted = this.pendingResumes.get(chatId)
          const jobs = this.pendingJobs.get(chatId)
          this.pendingResumes.delete(chatId)
          this.pendingJobs.delete(chatId)
          // Лента говорит, что эта работа уже кончилась: продолжать её — значит просить агента
          // повторить ответ, а чат был бы занят без дела.
          if (interrupted && isStaleInFlight(interrupted, items)) {
            interrupted = undefined
            this.services.inFlight.delete(chatId)
          }
          if (interrupted) {
            this.resumeAfterRestart(chatId, loaded, interrupted, jobs)
          } else if (jobs) {
            this.restartBackgroundJobs(chatId, loaded, jobs)
          }
          return loaded
        })
      this.conversations.set(chatId, conversation)
      conversation.catch(() => this.conversations.delete(chatId))
    }
    return conversation
  }

  /**
   * Отдаёт агенту следующее сообщение из очереди, если он свободен. Сообщение переходит из
   * очереди в ленту только теперь: всё, что агент написал до этого, остаётся над ним.
   */
  private pump(chatId: string, conversation: Conversation): void {
    const next =
      conversation.turn || conversation.queuePaused ? undefined : conversation.queue.shift()
    if (!next) {
      this.updateRunning(chatId, conversation)
      return
    }
    this.emitQueue(chatId, conversation)
    this.startTurn(chatId, conversation, next)
  }

  /** Ставит сообщение в ленту и отдаёт его агенту: агент свободен. */
  private startTurn(chatId: string, conversation: Conversation, next: QueuedMessage): void {
    // Сообщения могли уйти другому агенту, пока прежний ещё отвечал: строка о смене агента
    // встаёт прямо перед первым из них.
    if (conversation.lastAgent && conversation.lastAgent !== next.agent) {
      this.emit(chatId, conversation, {
        type: 'item',
        item: { kind: 'agent-switch', id: randomUUID(), agent: next.agent }
      })
    }
    conversation.lastAgent = next.agent
    conversation.turnAnswered = false
    conversation.turnDelivered = false
    conversation.failedTurn = null
    next.item = { ...next.item, createdAt: Date.now() }
    this.emit(chatId, conversation, { type: 'item', item: next.item })
    this.runTurn(chatId, conversation, next)
  }

  /**
   * Отправляет агенту сообщение, которое уже стоит в ленте. `text` — что отправить вместо
   * него: просьба продолжить оборвавшийся ход.
   */
  private runTurn(
    chatId: string,
    conversation: Conversation,
    next: QueuedMessage,
    { text, images = [] }: { text?: string; images?: readonly string[] } = {}
  ): void {
    conversation.turn = next
    // Агент работал сам: теперь эта работа — часть хода, и его конец заканчивает её.
    conversation.unprompted = false
    conversation.workingSince = Date.now()
    conversation.networkErrors = []
    conversation.turnFailed = false
    this.emit(chatId, conversation, { type: 'tokens', turnTokens: 0 })
    this.updateRunning(chatId, conversation)
    this.trackInFlight(chatId, conversation)
    this.ensureSession(chatId, conversation, next.agent)
      .then((session) => {
        // Пока агент запускался, разговор начали заново (`/clear`): сообщения больше нет, а
        // сессия запущена для прежнего разговора и не нужна.
        if (conversation.turn !== next) {
          if (conversation.session === session) {
            this.detachSession(chatId, conversation)
            session.close()
          }
          return
        }
        if (conversation.interruptedTurn === next) {
          this.finishTurn(chatId, conversation)
          return
        }
        if (text) {
          session.send(text, images)
        } else {
          session.send(this.messageForAgent(conversation, next), next.images)
        }
        conversation.turnDelivered = true
        this.trackInFlight(chatId, conversation)
      })
      .catch((error) => {
        // Ошибка запуска относится к сообщению, которого уже нет: показывать её незачем.
        if (conversation.disposed || conversation.turn !== next) {
          return
        }
        this.emit(chatId, conversation, {
          type: 'item',
          item: {
            kind: 'error',
            id: randomUUID(),
            message: errorMessage(error)
          }
        })
        this.finishTurn(chatId, conversation)
      })
  }

  /**
   * Текст сообщения для агента; первое после смены агента или потери прежнего разговора
   * несёт с собой переписку, первое в ответвлении — пояснение, что это ответвление.
   */
  private messageForAgent(conversation: Conversation, message: QueuedMessage): string {
    // Команду агента (`/compact`) узнают по началу сообщения: пояснение дождётся следующего.
    const origin = message.text.trimStart().startsWith('/') ? null : conversation.forkedFrom
    if (origin) {
      conversation.forkNoteTurn = message
    }
    const previousAgent = conversation.handoffFrom
    if (!previousAgent) {
      return origin ? withForkNote(origin, message.text) : message.text
    }
    conversation.handoffFrom = null
    const { items } = conversation.snapshot
    const index = items.findIndex(({ id }) => id === message.item.id)
    const history = index < 0 ? items : items.slice(0, index)
    const handoff = handoffMessage(previousAgent, message.agent, history, message.text)
    return origin ? `${forkNote(origin)}\n\n${handoff}` : handoff
  }

  private finishTurn(chatId: string, conversation: Conversation): void {
    const turn = conversation.turn
    if (!turn) {
      return
    }
    // Ход закончился потому, что его остановили, — а не сам.
    const stopped = conversation.interruptedTurn === turn
    // Агент ответил на сообщение с пояснением об ответвлении: больше оно не нужно.
    if (conversation.forkNoteTurn === turn) {
      conversation.forkNoteTurn = null
      if (conversation.turnAnswered) {
        conversation.forkedFrom = null
      }
    }
    conversation.turn = null
    conversation.interruptedTurn = null
    this.clearInterruptTimer(conversation)
    if (conversation.restartingJobs) {
      conversation.restartingJobs = null
      this.trackBackgroundJobs(chatId, conversation)
    }
    // Ход, который продолжали после обрыва, дошёл до конца — или его остановили.
    const recovery = conversation.recovery
    if (recovery) {
      conversation.recovery = null
      clearTimeout(recovery.timer ?? undefined)
      if (recovery.status === 'offline' || recovery.status === 'retrying') {
        this.showReconnect(chatId, conversation, recovery, stopped ? 'stopped' : 'recovered')
      }
    }
    const { items } = conversation.snapshot
    const index = items.findIndex(({ id }) => id === turn.item.id)
    const item = items[index]
    if (item?.kind === 'user') {
      this.settleTurn(chatId, conversation, items.slice(index + 1))
      this.emit(chatId, conversation, { type: 'item', item: finishedTurn(item, stopped) })
    }
    this.trackInFlight(chatId, conversation)
    this.persist(chatId, conversation, { immediately: true })
    this.restartIfIdle(conversation)
    this.pump(chatId, conversation)
  }

  /**
   * Агент что-то прислал, когда ни над каким сообщением не работает: он продолжил сам. Чат
   * становится занятым, пока агент не закончит.
   */
  private noteActivity(chatId: string, conversation: Conversation, session: AgentSession): void {
    if (
      !session.worksUnprompted ||
      conversation.session !== session ||
      conversation.turn ||
      conversation.unprompted
    ) {
      return
    }
    conversation.unprompted = true
    conversation.workingSince = Date.now()
    this.updateRunning(chatId, conversation)
    this.trackInFlight(chatId, conversation)
  }

  /**
   * «Стоп», пока агент работает сам. Агент может остановиться, не прислав конца хода, — работа
   * кончается вместе с просьбой; не принял просьбу — сессия закрывается.
   */
  private interruptUnprompted(
    chatId: string,
    conversation: Conversation,
    session: AgentSession
  ): void {
    session.interrupt().then(
      () => this.finishUnprompted(chatId, conversation, { stopped: true }),
      (error) => {
        console.error('Failed to interrupt the agent', error)
        if (conversation.session === session) {
          this.detachSession(chatId, conversation)
          session.close()
          this.finishUnprompted(chatId, conversation, { stopped: true })
        }
      }
    )
  }

  /**
   * Агент закончил работу, начатую без сообщения. Она относится к последнему сообщению в
   * ленте: его ответ теперь кончается здесь, и время работы над ним считается до этого места.
   */
  private finishUnprompted(
    chatId: string,
    conversation: Conversation,
    { stopped = false }: { stopped?: boolean } = {}
  ): void {
    if (!conversation.unprompted) {
      return
    }
    conversation.unprompted = false
    this.settleLastTurn(chatId, conversation, stopped)
    this.trackInFlight(chatId, conversation)
    this.persist(chatId, conversation, { immediately: true })
    this.updateRunning(chatId, conversation)
    this.restartIfIdle(conversation)
    this.pump(chatId, conversation)
  }

  /** Ответ на последнее сообщение ленты кончается сейчас: его время работы считается до этого места. */
  private settleLastTurn(chatId: string, conversation: Conversation, stopped: boolean): void {
    const { items } = conversation.snapshot
    const index = items.findLastIndex(({ kind }) => kind === 'user')
    const item = items[index]
    if (item?.kind === 'user') {
      this.settleTurn(chatId, conversation, items.slice(index + 1))
      this.emit(chatId, conversation, { type: 'item', item: finishedTurn(item, stopped) })
    }
  }

  /**
   * Ход закончился — штатно, остановкой или падением агента, — а о части инструментов,
   * картинок или сжатия агент так и не сообщил, чем они кончились: они уже не закончатся.
   */
  private settleTurn(
    chatId: string,
    conversation: Conversation,
    answer: readonly TimelineItem[]
  ): void {
    for (const item of answer) {
      const settled = settleItem(item)
      if (settled !== item) {
        this.emit(chatId, conversation, { type: 'item', item: settled })
      }
    }
  }

  /**
   * Запущенные процессы агента помнят прежний аккаунт: вход прошёл в отдельном процессе.
   * Свободные сессии закрываются сразу, занятые — как только закончат ответ; следующее
   * сообщение продолжит разговор в новой сессии уже под новым аккаунтом.
   */
  private restartSessions(agent: AgentId, scope?: AccountScope): void {
    for (const conversation of this.loaded.values()) {
      if (
        conversation.session &&
        conversation.sessionAgent === agent &&
        (!scope || conversation.sessionAccount === scope.account)
      ) {
        conversation.stale = true
        this.restartIfIdle(conversation)
      }
    }
  }

  /**
   * Расширение Chrome нашлось под другим аккаунтом Claude: сессии, которые получали браузер
   * по-старому, перезапускаются — свободные сразу, занятые после ответа.
   */
  chromeRouteChanged(): void {
    const chrome = this.services.chrome
    if (!chrome) {
      return
    }
    for (const conversation of this.loaded.values()) {
      if (
        conversation.session &&
        conversation.sessionAgent === 'claude' &&
        conversation.sessionChrome !== undefined &&
        conversation.sessionChrome !== chrome.routeKey(conversation.sessionAccount)
      ) {
        conversation.stale = true
        this.restartIfIdle(conversation)
      }
    }
  }

  /**
   * Закрывает сессию со старыми настройками, если агент сейчас ничего не делает. Фоновые
   * задачи живут в процессе агента и закончились бы вместе с ним: пока они идут, сессия
   * остаётся прежней, а перезапустится, когда они кончатся или придёт следующее сообщение.
   */
  private restartIfIdle(conversation: Conversation): void {
    if (
      conversation.stale &&
      !conversation.turn &&
      !conversation.unprompted &&
      !conversation.snapshot.backgroundTasks?.length
    ) {
      const agent = conversation.sessionAgent
      const chatId = this.chatIdOf(conversation)
      const session = chatId ? this.detachSession(chatId, conversation) : conversation.session
      conversation.session = null
      session?.close()
      conversation.stale = false
      // С Remote Control сессия нужна сразу, а не со следующим сообщением из Atox: телефон
      // пишет в неё уже сейчас.
      if (conversation.remoteControl && agent && chatId) {
        this.ensureSession(chatId, conversation, agent).catch((error) =>
          console.error('Failed to restart the agent for Remote Control', error)
        )
      }
    }
  }

  /**
   * Сессия больше не сессия чата: её закрывают или меняют на новую. Фоновые задачи жили в её
   * процессе и кончаются вместе с ним — новый процесс о них не знает, и остановить их было бы
   * нечем. `reason` — строка в ленте о каждой задаче; `null` — без неё.
   */
  private detachSession(
    chatId: string,
    conversation: Conversation,
    reason: BackgroundEndReason | null = 'session-ended'
  ): AgentSession | null {
    const { session } = conversation
    conversation.session = null
    this.endBackgroundTasks(chatId, conversation, reason)
    return session
  }

  /**
   * Убирает фоновые задачи из списка без подтверждения агента — все или `taskIds`. Каждая
   * получает строку в ленте, если есть `reason`: иначе задача пропала бы молча.
   */
  private endBackgroundTasks(
    chatId: string,
    conversation: Conversation,
    reason: BackgroundEndReason | null,
    taskIds?: ReadonlySet<string>
  ): void {
    const tasks = conversation.snapshot.backgroundTasks ?? []
    const ended = taskIds ? tasks.filter(({ id }) => taskIds.has(id)) : tasks
    if (ended.length === 0) {
      return
    }
    if (reason) {
      for (const { description } of ended) {
        this.emit(chatId, conversation, {
          type: 'item',
          item: { kind: 'background-ended', id: randomUUID(), description, reason }
        })
      }
    }
    this.emit(chatId, conversation, {
      type: 'background',
      tasks: tasks.filter((task) => !ended.includes(task))
    })
  }

  /**
   * Пока у чата есть фоновые задачи, Atox время от времени сверяет их с процессом агента:
   * сообщение о конце задачи может потеряться, а список, оставшийся без процесса, — застыть.
   */
  private trackBackground(chatId: string, conversation: Conversation): void {
    if (!conversation.snapshot.backgroundTasks?.length || conversation.disposed) {
      this.stopBackgroundTracking(chatId)
      return
    }
    if (!this.backgroundTimers.has(chatId)) {
      const timer = setInterval(
        () => this.reconcileBackground(chatId, conversation),
        BACKGROUND_RECONCILE_MS
      )
      timer.unref?.()
      this.backgroundTimers.set(chatId, timer)
    }
  }

  private stopBackgroundTracking(chatId: string): void {
    clearInterval(this.backgroundTimers.get(chatId))
    this.backgroundTimers.delete(chatId)
  }

  /**
   * Задачи без процесса агента убираются сразу. Свободный агент присылает весь список заново:
   * задачи, которых у процесса уже нет, из него пропадут. Занятого не трогают — его список и
   * так обновится, когда он закончит.
   */
  private reconcileBackground(chatId: string, conversation: Conversation): void {
    if (this.loaded.get(chatId) !== conversation) {
      this.stopBackgroundTracking(chatId)
      return
    }
    const { session } = conversation
    if (!session) {
      this.endBackgroundTasks(chatId, conversation, 'session-ended')
      return
    }
    if (session.syncBackgroundTasks && isIdle(conversation)) {
      withTimeout(session.syncBackgroundTasks(), STOP_TASK_TIMEOUT_MS).catch((error) =>
        console.error('Failed to read background tasks from the agent', error)
      )
    }
  }

  private chatIdOf(conversation: Conversation): string | null {
    for (const [chatId, loaded] of this.loaded) {
      if (loaded === conversation) {
        return chatId
      }
    }
    return null
  }

  /** Сессия с агентом, которому ушло сообщение; сессию прежнего агента закрывает. */
  private async ensureSession(
    chatId: string,
    conversation: Conversation,
    agent: AgentId
  ): Promise<AgentSession> {
    // Сессию со старыми настройками сменяет новая, когда агенту есть что отправить; агента,
    // который работает сам, она не прерывает.
    if (
      conversation.session &&
      conversation.sessionAgent === agent &&
      (!conversation.stale || conversation.unprompted)
    ) {
      return conversation.session
    }
    // Сессия с другим агентом или со старыми настройками свободна: сообщения отдаются по
    // одному, и прежнее уже отвечено. Её фоновые задачи кончаются вместе с ней.
    this.detachSession(chatId, conversation)?.close()
    conversation.stale = false
    const directory = chatDirectory(this.findChat(chatId))
    // Разговор шёл с другим агентом: его сессию новый продолжить не может — начинает свою
    // и получает прежнюю переписку с первым сообщением.
    if (conversation.sessionAgent && conversation.sessionAgent !== agent) {
      conversation.handoffFrom = conversation.sessionAgent
      conversation.sessionId = null
    }
    conversation.sessionAgent = agent
    // Аккаунт сессии не меняется, пока она жива: чат, у которого его сменили, получит новую.
    const account = this.accountOf(this.findChat(chatId).chat, agent)
    conversation.sessionAccount = account
    const launch = await this.launch(agent, directory, chatId, account)
    const chrome = agent === 'claude' ? this.services.chrome?.route(account) : undefined
    conversation.sessionChrome = chrome?.key
    // Чат удалили или приложение закрывается, пока агент запускался: запускать его уже незачем.
    if (conversation.disposed || this.closing) {
      throw new Error('The chat was closed.')
    }
    // Модель и эффорт берутся последние: их могли сменить, пока агент запускался.
    const { chat } = this.findChat(chatId)
    const sameAgent = chat.agent === agent
    const driver = this.services.drivers[agent]
    // Разговор, который сессия должна продолжить. Если агент его потерял, Codex сообщает
    // другой, только что начатый, а Claude заканчивает работу, так и не начав разговор.
    const resumedId = conversation.sessionId
    let started = false
    /** Сессия не смогла продолжить разговор, и её сменила новая: её события больше не нужны. */
    let abandoned = false
    /**
     * Ошибки сессии, пока неясно, продолжила ли она разговор. Если не продолжила, сообщение
     * уйдёт новой сессии с перепиской, и ошибка прежней — например, «разговор не найден» —
     * пользователю ни к чему.
     */
    let heldErrors: TimelineItem[] = []
    const releaseErrors = () => {
      const errors = heldErrors
      heldErrors = []
      for (const item of errors) {
        this.emit(chatId, conversation, { type: 'item', item })
      }
    }
    const resumeFailed = () => {
      // Остановленное сообщение ничего не говорит о разговоре: его проверит следующее.
      const turn = conversation.turn
      if (resumedId === null || started || !turn || conversation.interruptedTurn === turn) {
        return false
      }
      abandoned = true
      heldErrors = []
      this.restartWithHistory(chatId, conversation)
      return true
    }
    const session: AgentSession = driver.start(
      {
        ...launch,
        openLink: (url) => this.services.openLink(url),
        onAccountChanged: () => this.accountSignedIn(agent, { account }),
        ...(chrome && {
          chrome,
          onChromeResult: (outcome: ChromeOutcome) =>
            this.services.chrome?.noteResult(account, chrome.key, outcome)
        }),
        ...(resumedId && { sessionId: resumedId }),
        selection: {
          ...(sameAgent && chat.model && { model: chat.model }),
          ...(sameAgent && chat.effort && { effort: chat.effort }),
          ...(sameAgent && chat.serviceTier && { serviceTier: chat.serviceTier })
        }
      },
      {
        item: (item) => {
          if (abandoned) {
            return
          }
          if (item.kind === 'error' && resumedId !== null && !started) {
            heldErrors.push(item)
            return
          }
          if (
            item.kind === 'error' &&
            conversation.session === session &&
            this.holdNetworkError(conversation, item)
          ) {
            return
          }
          // Процесс агента без дела завершился или потерял связь: следующее сообщение
          // запустит сессию заново, с тем же разговором, — сырая ошибка тут ни к чему.
          if (
            item.kind === 'error' &&
            !conversation.turn &&
            !conversation.unprompted &&
            isTransientError(item.message)
          ) {
            return
          }
          if (WORK_KINDS.has(item.kind)) {
            this.noteAnswer(chatId, conversation, session)
          }
          // Вывод команды Atox (вход в аккаунт, Remote Control) приходит и вне хода, но это не
          // работа агента: конца хода после него не будет, и чат остался бы занятым навсегда.
          if (isAgentWork(item)) {
            this.noteActivity(chatId, conversation, session)
          }
          this.emit(chatId, conversation, { type: 'item', item })
        },
        delta: (itemId, field, delta) => {
          if (!abandoned) {
            this.noteAnswer(chatId, conversation, session)
            this.noteActivity(chatId, conversation, session)
            this.emit(chatId, conversation, {
              type: 'delta',
              itemId,
              field,
              delta
            })
          }
        },
        turnFinished: () => {
          if (conversation.session === session && !resumeFailed()) {
            releaseErrors()
            if (conversation.turn) {
              if (!this.recoverTurn(chatId, conversation, { crashed: false })) {
                this.finishTurn(chatId, conversation)
              }
            } else {
              this.finishUnprompted(chatId, conversation)
            }
            this.reportPlanLimits(limitsKey(agent, account), session)
          }
        },
        spent: (counts) => this.services.onTokensSpent(agent, counts),
        usage: (usage) => this.emit(chatId, conversation, { type: 'usage', usage }),
        tokens: (turnTokens) => this.emit(chatId, conversation, { type: 'tokens', turnTokens }),
        backgroundTasks: (tasks) => {
          if (conversation.session === session) {
            this.emit(chatId, conversation, { type: 'background', tasks })
            // Перезапуск ждал, пока кончатся фоновые задачи.
            this.restartIfIdle(conversation)
          }
        },
        sessionStarted: (sessionId) => {
          // Сессия, которую уже сменил другой агент, свой разговор не навязывает.
          if (conversation.session !== session) {
            return
          }
          if (resumedId !== null && sessionId !== resumedId && resumeFailed()) {
            return
          }
          started = true
          releaseErrors()
          if (conversation.sessionId !== sessionId) {
            conversation.sessionId = sessionId
            this.persist(chatId, conversation, { immediately: true })
          }
        },
        closed: () => {
          if (conversation.session === session && !resumeFailed()) {
            releaseErrors()
            // Фоновые задачи живут в процессе агента и закончились вместе с ним.
            this.detachSession(chatId, conversation)
            // Процесс агента завершился посреди хода, хотя его никто не останавливал.
            if (!this.recoverTurn(chatId, conversation, { crashed: true })) {
              this.finishTurn(chatId, conversation)
            }
            this.finishUnprompted(chatId, conversation)
          }
        },
        remoteMessage: (text) => {
          // Пустое сообщение в ленте было бы пустым пузырём.
          if (abandoned || conversation.session !== session || !text.trim()) {
            return
          }
          // Сообщение с телефона: агент уже работает над ним, в ленте оно встаёт как обычное.
          const item: UserMessage = {
            kind: 'user',
            id: randomUUID(),
            text,
            agent,
            createdAt: Date.now()
          }
          this.emit(chatId, conversation, { type: 'item', item })
          this.noteActivity(chatId, conversation, session)
          this.persist(chatId, conversation)
        },
        remoteControlChanged: (url) => {
          if (conversation.session === session) {
            conversation.remoteControl = url
          }
        }
      }
    )
    conversation.session = session
    if (conversation.remoteControl) {
      if (session.restoreRemoteControl) {
        void session.restoreRemoteControl(conversation.remoteControl)
      } else {
        conversation.remoteControl = null
      }
    }
    return session
  }

  /**
   * Агент отвечает на текущее сообщение: значит, оно до него дошло. Если ход продолжали после
   * обрыва, попытка удалась — строка о переподключении говорит об этом сразу, а следующий обрыв
   * начнёт отсчёт попыток заново.
   */
  private noteAnswer(chatId: string, conversation: Conversation, session: AgentSession): void {
    const { turn } = conversation
    if (!turn || conversation.session !== session) {
      return
    }
    if (!conversation.turnAnswered) {
      conversation.turnAnswered = true
      this.trackInFlight(chatId, conversation)
    }
    // Просьба перезапустить фоновые задачи дошла: дальше записывается то, что агент запустит.
    if (conversation.restartingJobs) {
      conversation.restartingJobs = null
      this.trackBackgroundJobs(chatId, conversation)
    }
    const recovery = conversation.recovery
    if (recovery?.turn === turn && !recovery.timer && !recovery.probing) {
      conversation.recovery = null
      this.showReconnect(chatId, conversation, recovery, 'recovered')
    }
  }

  /**
   * Ошибка сессии посреди хода. Обрыв сети или падение процесса придерживается: если ход
   * удастся продолжить, пользователю она ни к чему. Остальные ошибки видны сразу, и после
   * них ход не повторяется — повтор их не исправит.
   */
  private holdNetworkError(
    conversation: Conversation,
    item: Extract<TimelineItem, { kind: 'error' }>
  ): boolean {
    const { turn } = conversation
    if (!turn || conversation.interruptedTurn === turn) {
      return false
    }
    if (!isTransientError(item.message)) {
      conversation.turnFailed = true
      return false
    }
    conversation.networkErrors.push(item)
    return true
  }

  /**
   * Ход оборвался: закончился сетевой ошибкой или процесс агента завершился посреди него.
   * Если его можно продолжить, через паузу сессия перезапускается — с тем же разговором —
   * и агента просят продолжить; ход при этом не кончается. `false` — продолжать нечего или
   * попытки кончились: придержанные ошибки показываются, и ход заканчивают как обычно.
   */
  private recoverTurn(
    chatId: string,
    conversation: Conversation,
    { crashed }: { crashed: boolean }
  ): boolean {
    const { turn } = conversation
    const networkErrors = conversation.networkErrors
    conversation.networkErrors = []
    // Ход закончился штатно — в том числе продолжённый после обрыва: продолжать нечего.
    if (!turn || !(crashed || networkErrors.length > 0 || conversation.turnFailed)) {
      return false
    }
    const current = conversation.recovery?.turn === turn ? conversation.recovery : null
    // Выход из Atox или остановка: ход не оборвался, а закончился — его покажет `finishTurn`.
    if (conversation.disposed || this.closing || conversation.interruptedTurn === turn) {
      return false
    }
    // Ошибка, которую повтор не исправит (её уже видно), или время на попытки кончилось.
    const exhausted = (current?.spentMs ?? 0) >= RECOVERY_BUDGET_MS
    if (conversation.turnFailed || exhausted) {
      if (current) {
        if (exhausted) {
          conversation.failedTurn = {
            turn,
            cause: current.cause,
            delivered: conversation.turnDelivered,
            answered: conversation.turnAnswered,
            itemId: current.itemId
          }
        }
        this.showReconnect(chatId, conversation, current, 'failed', { retryable: exhausted })
      }
      for (const item of networkErrors) {
        this.emit(chatId, conversation, { type: 'item', item })
      }
      return false
    }
    const recovery = current ?? newRecovery(turn, 'connection')
    conversation.recovery = recovery
    // Что оборвалось вместе с ходом — команды, сжатие, — уже не закончится.
    const { items } = conversation.snapshot
    const index = items.findIndex(({ id }) => id === turn.item.id)
    if (index >= 0) {
      this.settleTurn(chatId, conversation, items.slice(index + 1))
    }
    const delay = recoveryDelay(recovery.attempts)
    recovery.attempts++
    recovery.spentMs += delay
    this.showReconnect(chatId, conversation, recovery, 'retrying')
    recovery.timer = setTimeout(() => void this.attemptRecovery(chatId, conversation, recovery), delay)
    return true
  }

  /**
   * Следующая попытка продолжить ход — как только есть сеть. Без сети попытки не тратятся:
   * ход ждёт её сколько угодно.
   */
  private async attemptRecovery(
    chatId: string,
    conversation: Conversation,
    recovery: Recovery
  ): Promise<void> {
    recovery.timer = null
    const { turn } = recovery
    const current = () =>
      conversation.recovery === recovery &&
      conversation.turn === turn &&
      !conversation.disposed &&
      !this.closing
    if (!current() || recovery.probing) {
      return
    }
    recovery.probing = true
    const online = await this.services.isOnline().catch(() => true)
    recovery.probing = false
    if (!current()) {
      return
    }
    if (!online) {
      if (recovery.status !== 'offline') {
        this.showReconnect(chatId, conversation, recovery, 'offline')
      }
      recovery.timer = setTimeout(
        () => void this.attemptRecovery(chatId, conversation, recovery),
        NETWORK_CHECK_INTERVAL_MS
      )
      return
    }
    this.showReconnect(chatId, conversation, recovery, 'retrying')
    this.runTurn(chatId, conversation, turn, this.recoveryMessage(conversation, recovery))
  }

  /**
   * Что отправить агенту, продолжая ход. Агент уже отвечал — сообщение у него в разговоре:
   * просим продолжить. Не успел — отправляем само сообщение; если оно уже уходило ему перед
   * перезапуском Atox, — с пояснением, чтобы агент не взялся за него дважды.
   */
  private recoveryMessage(
    conversation: Conversation,
    recovery: Recovery
  ): { text?: string; images?: readonly string[] } {
    const message = this.turnRecoveryMessage(conversation, recovery)
    const jobs = recovery.cause === 'restart' ? conversation.restartingJobs : null
    if (!jobs) {
      return message
    }
    // Просьба перезапустить фоновые задачи уходит в том же сообщении, что и продолжение хода.
    if (message.text !== undefined) {
      return { ...message, text: withBackgroundRestart(message.text, jobs) }
    }
    // Команду агента (`/compact`) пояснение сломало бы: просьба уйдёт следом отдельным ходом.
    if (recovery.turn.text.trimStart().startsWith('/')) {
      return message
    }
    return { text: withBackgroundRestart(recovery.turn.text, jobs), images: recovery.turn.images }
  }

  private turnRecoveryMessage(
    conversation: Conversation,
    recovery: Recovery
  ): { text?: string; images?: readonly string[] } {
    const restarted = recovery.cause === 'restart'
    // Без сохранённого разговора агент ничего не помнит: продолжать ему нечего.
    const remembers = conversation.sessionId !== null || conversation.handoffFrom !== null
    if (conversation.turnAnswered && remembers) {
      return { text: restarted ? RESTART_CONTINUE_PROMPT : CONTINUE_PROMPT }
    }
    // Команду агента (`/compact`) пояснение сломало бы: она уходит как есть.
    const command = recovery.turn.text.trimStart().startsWith('/')
    if (restarted && conversation.turnDelivered && conversation.sessionId !== null && !command) {
      return { text: restartResendPrompt(recovery.turn.text), images: recovery.turn.images }
    }
    return {}
  }

  /**
   * Снова начинает ход, который оборвался раньше: после перезапуска Atox или по кнопке «Retry».
   * Сообщение остаётся на своём месте в ленте, а агент получает просьбу продолжить.
   */
  private reopenTurn(
    chatId: string,
    conversation: Conversation,
    turn: QueuedMessage,
    {
      cause,
      delivered,
      answered,
      itemId
    }: { cause: ReconnectCause; delivered: boolean; answered: boolean; itemId?: string }
  ): void {
    const { finishedAt: _finished, stopped: _stopped, stoppedAtFork: _fork, ...open } = turn.item
    const reopened: QueuedMessage = { ...turn, item: open }
    conversation.queuePaused = false
    conversation.lastAgent = reopened.agent
    conversation.turn = reopened
    conversation.unprompted = false
    conversation.workingSince = Date.now()
    conversation.turnAnswered = answered
    conversation.turnDelivered = delivered
    conversation.networkErrors = []
    conversation.turnFailed = false
    this.emit(chatId, conversation, { type: 'item', item: open })
    const recovery = newRecovery(reopened, cause, itemId)
    conversation.recovery = recovery
    this.showReconnect(chatId, conversation, recovery, 'retrying')
    this.emitQueue(chatId, conversation)
    this.updateRunning(chatId, conversation)
    this.trackInFlight(chatId, conversation)
    this.persist(chatId, conversation, { immediately: true })
    void this.attemptRecovery(chatId, conversation, recovery)
  }

  /**
   * Чат работал, когда Atox закрылся: ход открывается снова и продолжается сам, а очередь
   * уходит агенту следом.
   */
  private resumeAfterRestart(
    chatId: string,
    conversation: Conversation,
    entry: InFlightTurn,
    jobs?: SavedBackgroundJob[]
  ): void {
    const { items } = conversation.snapshot
    let turn: QueuedMessage
    let { delivered, answered } = entry
    if (entry.turn) {
      const id = entry.turn.item.id
      // Сообщение могло остаться в сохранённой очереди: ход взял его, а лента не успела записаться.
      conversation.queue = conversation.queue.filter(({ item }) => item.id !== id)
      const shown = items.findLast((item) => item.id === id)
      turn = shown?.kind === 'user' ? { ...entry.turn, item: shown } : entry.turn
    } else {
      // Агент работал сам: работа относится к последнему сообщению, и её просят продолжить.
      const last = items.findLast((item) => item.kind === 'user')
      if (last?.kind !== 'user') {
        this.services.inFlight.delete(chatId)
        if (jobs) {
          this.restartBackgroundJobs(chatId, conversation, jobs)
        }
        return
      }
      turn = { item: last, text: last.text, images: [], agent: last.agent }
      delivered = true
      answered = true
    }
    if (jobs && turn.text.trimStart().startsWith('/')) {
      // Команду агента с просьбой не склеить: просьба уйдёт отдельным ходом сразу после неё.
      this.reopenTurn(chatId, conversation, turn, { cause: 'restart', delivered, answered })
      this.queueBackgroundRestart(chatId, conversation, jobs)
      return
    }
    conversation.restartingJobs = jobs ?? null
    this.reopenTurn(chatId, conversation, turn, { cause: 'restart', delivered, answered })
    if (jobs) {
      this.emit(chatId, conversation, { type: 'item', item: backgroundRestartItem(jobs) })
    }
  }

  /** Просьба перезапустить фоновые задачи — первой в очереди: агент занят продолжением хода. */
  private queueBackgroundRestart(
    chatId: string,
    conversation: Conversation,
    jobs: SavedBackgroundJob[]
  ): void {
    const agent = this.services.store.findChat(chatId)?.chat.agent
    if (agent) {
      const text = backgroundRestartMessage(jobs)
      conversation.queue.unshift({
        item: {
          kind: 'user',
          id: randomUUID(),
          text,
          agent,
          createdAt: Date.now(),
          automatic: 'background-restart'
        },
        text,
        images: [],
        agent
      })
      this.emitQueue(chatId, conversation)
    }
    this.services.inFlight.setBackground(chatId, [])
  }

  /** Записывает, посреди работы ли чат, — чтобы продолжить её после перезапуска Atox. */
  private trackInFlight(chatId: string, conversation: Conversation): void {
    if (this.closing || conversation.disposed || this.loaded.get(chatId) !== conversation) {
      return
    }
    const { turn } = conversation
    const since = conversation.workingSince ?? Date.now()
    if (turn) {
      this.services.inFlight.set(chatId, {
        turn,
        delivered: conversation.turnDelivered,
        answered: conversation.turnAnswered,
        since
      })
    } else if (conversation.unprompted) {
      this.services.inFlight.set(chatId, { delivered: true, answered: true, since })
    } else {
      conversation.workingSince = null
      this.services.inFlight.delete(chatId)
    }
  }

  private forgetInFlight(chatId: string): void {
    this.pendingResumes.delete(chatId)
    this.pendingJobs.delete(chatId)
    if (!this.closing) {
      this.services.inFlight.delete(chatId)
      this.services.inFlight.setBackground(chatId, [])
    }
  }

  /** Фоновые задачи чата, которые стоит перезапустить, если Atox сейчас закроется. */
  private restartableTasks(conversation: Conversation): BackgroundTask[] {
    if (conversation.backgroundStopped || conversation.disposed) {
      return []
    }
    return (conversation.snapshot.backgroundTasks ?? []).filter(
      ({ id }) => !conversation.stoppedTasks.has(id)
    )
  }

  /**
   * Записывает фоновые задачи чата: если Atox закроется или упадёт, после запуска агент получит
   * просьбу запустить нужные из них снова.
   */
  private trackBackgroundJobs(chatId: string, conversation: Conversation): void {
    if (this.closing || conversation.disposed || this.loaded.get(chatId) !== conversation) {
      return
    }
    // Задачи прошлого запуска ещё ждут, пока агент о них узнает: их запись не трогают.
    if (this.pendingJobs.has(chatId) || conversation.restartingJobs) {
      return
    }
    const location = this.services.store.findChat(chatId)
    if (!location) {
      return
    }
    const cwd = chatDirectory(location)
    const now = Date.now()
    this.services.inFlight.setBackground(
      chatId,
      this.restartableTasks(conversation).map(({ id, kind, description, command, startedAt }) => ({
        id,
        kind,
        description,
        ...(command && { command }),
        cwd,
        startedAt: startedAt ?? now
      }))
    )
  }

  /**
   * Atox перезапустился, пока у агента шли фоновые задачи, а сам агент ничего не делал: он
   * получает одно сообщение от Atox — запустить нужные задачи снова — и решает сам.
   */
  private restartBackgroundJobs(
    chatId: string,
    conversation: Conversation,
    jobs: SavedBackgroundJob[]
  ): void {
    const agent = this.services.store.findChat(chatId)?.chat.agent
    // Задачи шли у другого агента: тот, что в чате сейчас, о них ничего не знает.
    if (!agent || (conversation.sessionAgent && conversation.sessionAgent !== agent)) {
      this.services.inFlight.setBackground(chatId, [])
      return
    }
    const text = backgroundRestartMessage(jobs)
    const message: QueuedMessage = {
      item: {
        kind: 'user',
        id: randomUUID(),
        text,
        agent,
        createdAt: Date.now(),
        automatic: 'background-restart'
      },
      text,
      images: [],
      agent
    }
    this.startTurn(chatId, conversation, message)
    this.emit(chatId, conversation, {
      type: 'item',
      item: backgroundRestartItem(jobs)
    })
    // Просьба теперь — сообщение хода: если Atox перезапустится снова, ход продолжится с ней.
    this.services.inFlight.setBackground(chatId, [])
  }

  /** Строка о переподключении в ленте — одна на ход, обновляется на месте. */
  private showReconnect(
    chatId: string,
    conversation: Conversation,
    recovery: Recovery,
    status: ReconnectStatus,
    { retryable = false }: { retryable?: boolean } = {}
  ): void {
    recovery.status = status
    this.emit(chatId, conversation, {
      type: 'item',
      item: {
        kind: 'reconnect',
        id: recovery.itemId,
        status,
        attempt: recovery.attempts,
        attempts: RECOVERY_ATTEMPTS,
        ...(recovery.cause === 'restart' && { cause: recovery.cause }),
        ...(retryable && { retryable })
      }
    })
  }

  /** Ход начали заново или чат закрыли: продолжать оборвавшийся ход больше не нужно. */
  private dropRecovery(conversation: Conversation): void {
    clearTimeout(conversation.recovery?.timer ?? undefined)
    conversation.recovery = null
    conversation.networkErrors = []
    conversation.turnFailed = false
  }

  /**
   * Агент не смог продолжить сохранённый разговор — например, его файлы удалили. Чат от этого
   * не ломается: сообщение уходит новой сессии вместе с прежней перепиской.
   */
  private restartWithHistory(chatId: string, conversation: Conversation): void {
    this.detachSession(chatId, conversation)?.close()
    conversation.stale = false
    conversation.sessionId = null
    conversation.handoffFrom = conversation.sessionAgent
    this.persist(chatId, conversation, { immediately: true })
    // Сообщение уже в ленте: его отправляют заново, не возвращая в очередь.
    const turn = conversation.turn
    if (turn) {
      this.runTurn(chatId, conversation, turn)
    }
  }

  /** Аккаунт, под которым чат работает с агентом; `undefined` — основной. */
  private accountOf(chat: Chat, agent: AgentId): string | undefined {
    const { account } = chat
    return account && chat.agent === agent && this.services.accounts.has(agent, account)
      ? account
      : undefined
  }

  /**
   * Как запустить агента. `account` — дополнительный аккаунт, под которым он работает;
   * без него — основной, как в терминале.
   */
  private launch(
    agent: AgentId,
    cwd: string,
    chatId?: string,
    account?: string
  ): Promise<AgentLaunch> {
    return withTimeout(
      this.prepareLaunch(agent, cwd, chatId, account),
      LAUNCH_TIMEOUT_MS,
      'Atox could not start the agent in time. Send the message again.'
    )
  }

  private async prepareLaunch(
    agent: AgentId,
    cwd: string,
    chatId?: string,
    account?: string
  ): Promise<AgentLaunch> {
    if (!existsSync(cwd)) {
      throw new Error(`The project folder was not found: ${cwd}`)
    }
    const executable = await this.services.agents.executable(agent)
    if (!executable) {
      const name = findAgent(agent)?.name ?? agent
      throw new Error(
        `${name} is not installed. Install the ${name} CLI, sign in, and send the message again.`
      )
    }
    const env = await this.services.environment(chatId)
    return {
      executable,
      cwd,
      env: { ...env, ...(await this.services.accounts.environmentFor(agent, account, env)) }
    }
  }

  /** Лимиты подписки аккаунта агента без сессии чата — отдельным процессом агента. */
  async planLimits(agent: AgentId, account?: string): Promise<PlanLimit[]> {
    return this.services.drivers[agent].limits(await this.launch(agent, homedir(), undefined, account))
  }

  /**
   * Агент вошёл в другой аккаунт: модели и команды зависят от аккаунта — до входа Claude Code
   * отдаёт урезанный список, и его нельзя держать в памяти после входа.
   */
  accountSignedIn(agent: AgentId, scope?: AccountScope): void {
    this.forgetLists()
    // Вход меняет только свой аккаунт: сессии под другими аккаунтами работают как работали.
    this.restartSessions(agent, scope)
    this.services.onAgentListsStale(agent)
    this.services.onAccountChanged(agent)
  }

  /**
   * Программу агента установили или обновили: новая версия знает другие модели и команды и умеет
   * отдавать лимиты. Запущенные сессии не трогаем — они доработают на прежней версии, а новая
   * достанется новым чатам и тем, где сменят модель.
   */
  programChanged(agent: AgentId): void {
    // Отпечаток запомнится заново вместе со списками, которые сейчас спросит окно.
    this.listedPrograms.delete(agent)
    this.forgetLists()
    this.services.onAgentListsStale(agent)
    this.services.onAccountChanged(agent)
  }

  /** Окно вернулось в фокус: программу любого агента могли заменить в терминале. */
  async checkPrograms(): Promise<void> {
    await Promise.all([...this.listedPrograms.keys()].map((agent) => this.checkProgram(agent)))
  }

  /** Сверяет программу агента с той, у которой спрашивали списки; другая — списки забываются. */
  private async checkProgram(agent: AgentId): Promise<void> {
    const program = await this.services.agents.fingerprint(agent)
    if (program === null) {
      return
    }
    const before = this.listedPrograms.get(agent)
    this.listedPrograms.set(agent, program)
    if (before !== undefined && before !== program) {
      this.programChanged(agent)
      this.listedPrograms.set(agent, program)
      this.services.onProgramReplaced(agent)
    }
  }

  private forgetLists(): void {
    this.catalogs.clear()
    this.commandLists.clear()
    this.knownCommands.clear()
  }

  /**
   * Дополнительный аккаунт удаляют: чаты под ним возвращаются к основному, а их сессии
   * закрываются — следующее сообщение продолжит разговор уже под основным аккаунтом.
   */
  detachAccount(accountId: string): void {
    const chatIds = this.services.store.clearAccount(accountId)
    for (const chatId of chatIds) {
      const conversation = this.loaded.get(chatId)
      if (!conversation?.session) {
        continue
      }
      // Ход под убранным аккаунтом остановлен, а не оборвался: продолжать его под другим
      // аккаунтом нельзя — он тратил бы чужие лимиты.
      if (conversation.turn) {
        conversation.interruptedTurn = conversation.turn
      }
      conversation.session.close()
      // Сессия, которой агент сейчас не пользуется, забывается сразу: сообщение, пришедшее
      // до её выхода, не должно уйти в закрытую. Занятая завершит ход сама, как при остановке.
      if (!isBusy(conversation)) {
        this.detachSession(chatId, conversation)
      }
    }
    if (chatIds.length > 0) {
      this.services.onProjectsChanged()
    }
  }

  /** Каждый ответ расходует лимиты: работающая сессия сразу сообщает, сколько осталось. */
  private reportPlanLimits(key: string, session: AgentSession): void {
    session
      .limits()
      .then((limits) => this.services.onPlanLimits(key, limits))
      .catch((error) => console.error(`Failed to read ${key} plan limits`, error))
  }

  private async loadCatalog(agent: AgentId): Promise<AgentCatalog> {
    return this.services.drivers[agent].catalog(await this.launch(agent, homedir()))
  }

  /** Останавливает агента чата и больше не даёт запустить его снова. */
  private dispose(chatId: string, conversation: Conversation): void {
    conversation.disposed = true
    if (conversation.streamTimer) {
      clearTimeout(conversation.streamTimer)
      conversation.streamTimer = null
    }
    this.clearInterruptTimer(conversation)
    this.dropRecovery(conversation)
    this.stopBackgroundTracking(chatId)
    this.detachSession(chatId, conversation, null)?.close()
  }

  /**
   * Текст ответа и счётчик токенов копятся и уходят окну пачкой; остальные события сначала
   * отправляют накопленное, чтобы окно получало всё в том же порядке.
   */
  private emit(chatId: string, conversation: Conversation, payload: EventPayload): void {
    if (payload.type === 'delta') {
      const key = `${payload.itemId}\0${payload.field}`
      const pending = conversation.pendingDeltas.get(key)
      if (pending) {
        pending.delta += payload.delta
      } else {
        conversation.pendingDeltas.set(key, { ...payload })
      }
      this.scheduleStreamFlush(chatId, conversation)
      return
    }
    if (payload.type === 'tokens') {
      conversation.pendingTokens = payload.turnTokens
      this.scheduleStreamFlush(chatId, conversation)
      return
    }
    this.flushStream(chatId, conversation)
    this.dispatch(chatId, conversation, payload)
  }

  private scheduleStreamFlush(chatId: string, conversation: Conversation): void {
    conversation.streamTimer ??= setTimeout(
      () => this.flushStream(chatId, conversation),
      STREAM_FLUSH_MS
    )
  }

  private flushStream(chatId: string, conversation: Conversation): void {
    if (conversation.streamTimer) {
      clearTimeout(conversation.streamTimer)
      conversation.streamTimer = null
    }
    const deltas = [...conversation.pendingDeltas.values()]
    conversation.pendingDeltas.clear()
    for (const { itemId, field, delta } of deltas) {
      this.dispatch(chatId, conversation, {
        type: 'delta',
        itemId,
        field,
        delta
      })
    }
    if (conversation.pendingTokens !== null) {
      const turnTokens = conversation.pendingTokens
      conversation.pendingTokens = null
      this.dispatch(chatId, conversation, { type: 'tokens', turnTokens })
    }
  }

  /** Применяет событие к ленте чата и отправляет его окну. */
  private dispatch(chatId: string, conversation: Conversation, payload: EventPayload): void {
    const event = { chatId, seq: ++this.lastSeq, ...payload } as ConversationEvent
    conversation.snapshot = applyConversationEvent(conversation.snapshot, event)
    this.services.onEvent(event)
    if (event.type === 'background' || event.type === 'reset') {
      this.trackBackground(chatId, conversation)
      this.trackBackgroundJobs(chatId, conversation)
    }
    if (event.type === 'item' || event.type === 'reset') {
      this.updateWaiting(chatId, conversation)
    }
    // Сохраняются лента и заполненность контекста; состояние работы агент сообщит заново.
    if (
      event.type === 'item' ||
      event.type === 'delta' ||
      event.type === 'reset' ||
      event.type === 'usage'
    ) {
      this.persist(chatId, conversation)
    }
  }

  /** Сообщает, когда агент начинает или перестаёт ждать ответа пользователя. */
  private updateWaiting(chatId: string, conversation: Conversation): void {
    const waitingFor = pendingRequest(conversation.snapshot.items)
    if ((conversation.snapshot.waitingFor ?? null) !== waitingFor) {
      this.dispatch(chatId, conversation, { type: 'waiting', waitingFor })
    }
  }

  /** Сообщает окну, какие сообщения ждут очереди. */
  private emitQueue(chatId: string, conversation: Conversation): void {
    if (conversation.queue.length === 0 && !conversation.snapshot.queued) {
      return
    }
    this.emit(chatId, conversation, {
      type: 'queue',
      queued: conversation.queue.map(({ item }) => item)
    })
    // Очередь сохраняется вместе с лентой и сразу: даже жёсткое завершение Atox не должно
    // терять сообщения.
    this.persist(chatId, conversation, { immediately: true })
  }

  private updateRunning(chatId: string, conversation: Conversation): void {
    const running = isBusy(conversation)
    if (conversation.snapshot.running !== running) {
      this.emit(chatId, conversation, { type: 'running', running })
    }
  }

  /** Сохраняет ленту и разговор на стороне агента — сразу или через `PERSIST_DELAY_MS`. */
  private persist(
    chatId: string,
    conversation: Conversation,
    { immediately = false }: { immediately?: boolean } = {}
  ): void {
    if (conversation.persistTimer) {
      if (!immediately) {
        return
      }
      clearTimeout(conversation.persistTimer)
    }
    const save = () => {
      conversation.persistTimer = null
      // Чат могли удалить или закрыть, пока ждали записи.
      if (this.loaded.get(chatId) === conversation) {
        this.services.transcripts.save(chatId, {
          items: conversation.snapshot.items,
          queue: conversation.queue,
          sessionId: conversation.sessionId,
          sessionAgent: conversation.sessionAgent,
          lastAgent: conversation.lastAgent,
          ...(conversation.snapshot.usage && { usage: conversation.snapshot.usage }),
          ...(conversation.forkedFrom && { forkedFrom: conversation.forkedFrom })
        })
      }
    }
    if (immediately) {
      save()
    } else {
      conversation.persistTimer = setTimeout(save, PERSIST_DELAY_MS)
    }
  }
}

function newRecovery(turn: QueuedMessage, cause: ReconnectCause, itemId?: string): Recovery {
  return {
    turn,
    cause,
    attempts: 0,
    spentMs: 0,
    itemId: itemId ?? randomUUID(),
    status: 'retrying',
    timer: null,
    probing: false
  }
}

/** Папка, в которой работает агент чата: worktree задачи или папка проекта. */
function chatDirectory({ project, chat }: { project: Project; chat: Chat }): string {
  return chat.worktree ?? project.path
}

/** Агент работает или ждёт очереди; восстановленная очередь, пока ждёт пользователя, — нет. */
/**
 * Элементы, по которым видно, что агент работает. Ошибка или сжатие приходят и без работы,
 * и после них агент может не прислать конец хода: чат остался бы занятым навсегда.
 */
const WORK_KINDS: ReadonlySet<TimelineItem['kind']> = new Set(['assistant', 'reasoning', 'tool'])

/** Сколько ждать ответа агента на просьбу остановить задачу или прислать список задач. */
const STOP_TASK_TIMEOUT_MS = 5_000
/** Сколько ждать, пока агент уберёт остановленную задачу из списка. */
const STOP_TASK_CONFIRM_MS = 4_000
/** Сколько ждать списка задач, который агент присылает после повторного `initialize`. */
const BACKGROUND_SYNC_REPLY_MS = 1_500
/** Как часто сверять фоновые задачи с процессом агента, пока они идут. */
const BACKGROUND_RECONCILE_MS = 60_000

/** Чьи сессии перезапустить после входа: только под этим аккаунтом; `undefined` — основной. */
interface AccountScope {
  account: string | undefined
}

/** Строка в ленте: Atox попросил агента запустить фоновые задачи снова. */
function backgroundRestartItem(jobs: readonly SavedBackgroundJob[]): TimelineItem {
  return {
    kind: 'background-restart',
    id: randomUUID(),
    tasks: jobs.map(({ description }) => description)
  }
}

function hasBackgroundTask(conversation: Conversation, taskId: string): boolean {
  return conversation.snapshot.backgroundTasks?.some(({ id }) => id === taskId) ?? false
}

/** Агент ничего не делает и не ждёт ответа пользователя. */
function isIdle(conversation: Conversation): boolean {
  return !conversation.turn && !conversation.unprompted && !conversation.snapshot.waitingFor
}

/** Ждёт, пока `done` станет правдой, но не дольше `timeoutMs`; возвращает, дождался ли. */
async function waitFor(done: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() >= deadline) {
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return true
}

/**
 * Сообщение, ответ на которое закончился сейчас. Метка остановки — только у ответа, который
 * остановили: агент мог продолжить сам после прежней остановки и закончить уже штатно.
 */
function finishedTurn(
  item: Extract<TimelineItem, { kind: 'user' }>,
  stopped: boolean
): Extract<TimelineItem, { kind: 'user' }> {
  const { stopped: _previous, stoppedAtFork: _fork, ...rest } = item
  return { ...rest, finishedAt: Date.now(), ...(stopped && { stopped: true }) }
}

/**
 * Агент исходного чата посреди хода: отвечает на сообщение, работает сам или ещё не
 * дождался конца инструмента.
 */
function isMidTurn(conversation: Conversation): boolean {
  if (conversation.turn !== null || conversation.unprompted) {
    return true
  }
  const { items } = conversation.snapshot
  const answer = items.slice(items.findLastIndex(({ kind }) => kind === 'user') + 1)
  return answer.some((item) => 'status' in item && item.status === 'running')
}

/**
 * Лента ответвления: всё, что не закончилось к ответвлению, закрывается, а оборванный ход —
 * последний ответ — помечается остановленным ответвлением. В копии его никто не продолжит:
 * ни Atox сам, ни агент без просьбы пользователя.
 */
function forkedItems(
  items: readonly TimelineItem[],
  forkedAt: number,
  midTurn: boolean
): TimelineItem[] {
  const settled = items.map((item) => settleItem(item, forkedAt))
  const last = settled.findLastIndex(({ kind }) => kind === 'user')
  const turn = settled[last]
  if (midTurn && turn?.kind === 'user') {
    settled[last] = { ...turn, finishedAt: forkedAt, stopped: true, stoppedAtFork: true }
  }
  return settled
}

function isBusy(conversation: Conversation): boolean {
  return (
    conversation.turn !== null ||
    conversation.unprompted ||
    (conversation.queue.length > 0 && !conversation.queuePaused)
  )
}

/** Пути приложенных файлов агент получает в конце сообщения и открывает их сам. */
function withAttachedFiles(text: string, files: readonly string[]): string {
  if (files.length === 0) {
    return text
  }
  const list = files.map((path) => `- ${path}`).join('\n')
  return [text, `Attached files:\n${list}`].filter(Boolean).join('\n\n')
}
