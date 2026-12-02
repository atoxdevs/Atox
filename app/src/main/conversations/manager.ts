import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { findAgent, type AgentId } from '../../shared/agents'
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
  type ChatCommand,
  type ChatConfiguration,
  type ConversationEvent,
  type ConversationSnapshot,
  type ConversationSummary,
  type ContextReport,
  type PlanLimit,
  type ReconnectStatus,
  type RequestAnswer,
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
import {
  CONTINUE_PROMPT,
  NETWORK_CHECK_INTERVAL_MS,
  RECOVERY_DELAYS_MS,
  isTransientError
} from './recovery'
import { settleItem, type QueuedMessage, type TranscriptStore } from './transcripts'
import type { AgentDriver, AgentLaunch, AgentSession } from './types'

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

/** Ход, который оборвался — пропала сеть или упал агент, — и который Atox продолжает сам. */
interface Recovery {
  turn: QueuedMessage
  /** Сколько попыток продолжить ход уже начато. */
  attempts: number
  /** Строка о переподключении в ленте и что в ней сейчас. */
  itemId: string
  status: ReconnectStatus
  /** Пауза перед следующей попыткой или проверка, вернулась ли сеть. */
  timer: ReturnType<typeof setTimeout> | null
}

interface Conversation {
  snapshot: ConversationSnapshot
  session: AgentSession | null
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
   */
  remoteControl: boolean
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
  /** Сообщение, которое остановили, пока агент ещё запускался: отправлять его не нужно. */
  interruptedTurn: QueuedMessage | null
  /**
   * Агент уже начал отвечать на текущее сообщение: оно дошло, и оборвавшийся ход продолжают
   * просьбой продолжить, а не этим сообщением ещё раз.
   */
  turnAnswered: boolean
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
}

export interface ConversationServices {
  store: ProjectStore
  agents: AgentDetector
  drivers: Record<AgentId, AgentDriver>
  /** Дополнительные аккаунты агентов: чат может работать под одним из них. */
  accounts: Pick<AccountService, 'has' | 'environmentFor'>
  transcripts: TranscriptStore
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
  isOnline(): boolean
  /** Списки моделей и команд агента устарели: окну нужно спросить их заново. */
  onAgentListsStale(agent: AgentId): void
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
  /** Приложение закрывается: агенты больше не запускаются. */
  private closing = false
  /**
   * Номер последнего события. Счётчик общий для всех чатов, а не свой у каждого: разговор,
   * закрытый и загруженный заново, не начнёт нумерацию сначала.
   */
  private lastSeq = 0
  /** Чаты, заполненность контекста которых сейчас читается для кольца. */
  private readonly restoringContext = new Set<string>()

  constructor(private readonly services: ConversationServices) {}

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
      await this.interrupt(chatId)
    }
    this.pump(chatId, conversation)
  }

  /**
   * Останавливает только текущий ответ агента. Очередь остаётся: в ней и сообщения
   * пользователя, и отчёты помощников (`atox report`), — агент получит их следом.
   */
  async interrupt(chatId: string): Promise<void> {
    const conversation = await this.conversation(chatId)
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
    if (conversation.recovery?.turn === turn && conversation.recovery.timer) {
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

  /** Останавливает одну фоновую задачу агента; её строка пропадёт, когда агент подтвердит. */
  async stopTask(chatId: string, taskId: string): Promise<void> {
    const { session } = await this.conversation(chatId)
    if (!session?.stopTask) {
      throw new Error('The agent cannot stop this task.')
    }
    await session.stopTask(taskId)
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
      await this.interrupt(chatId)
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
    const { session } = conversation
    // Сначала сессия забывается: её `closed` придёт уже не к этому чату.
    conversation.session = null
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
    const conversation = await this.conversations.get(chatId)?.catch(() => null)
    if (conversation && this.loaded.get(chatId) === conversation) {
      this.flushStream(chatId, conversation)
      this.dispose(conversation)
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
   */
  async fork(sourceChatId: string): Promise<ChatLocation> {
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
    const forked = this.services.store.createForkChat(sourceChatId)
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
        forkedFrom: { title: location.chat.title, midTurn, ...(replayFrom && { replayFrom }) }
      })
    })
    return forked
  }

  /** Чат удалён: агент останавливается, лента стирается. */
  async remove(chatId: string): Promise<void> {
    const conversation = await this.conversations.get(chatId)?.catch(() => null)
    this.conversations.delete(chatId)
    this.loaded.delete(chatId)
    if (conversation) {
      this.dispose(conversation)
      if (conversation.persistTimer) {
        clearTimeout(conversation.persistTimer)
      }
    }
    await this.services.transcripts.remove(chatId)
  }

  closeAll(): void {
    this.closing = true
    for (const [chatId, conversation] of this.loaded) {
      this.flushStream(chatId, conversation)
      this.dispose(conversation)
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
    return this.services.transcripts.flush()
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

  /** Модели агента; `null` — агент не установлен или не ответил. */
  async catalog(agent: AgentId): Promise<AgentCatalog | null> {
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
    conversation.session?.close()
    conversation.session = null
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
      conversation = this.services.transcripts
        .load(chatId)
        .then(({ items, queue, sessionId, sessionAgent, lastAgent, usage, forkedFrom }) => {
          const loaded: Conversation = {
            snapshot: {
              items,
              running: false,
              ...(usage && { usage }),
              ...(queue.length > 0 && { queued: queue.map(({ item }) => item) })
            },
            session: null,
            sessionId,
            sessionAgent,
            lastAgent,
            // Ответвление, которому не скопировали разговор, ещё не получило пересказа.
            handoffFrom: (sessionId === null && forkedFrom?.replayFrom) || null,
            forkedFrom: forkedFrom ?? null,
            forkNoteTurn: null,
            disposed: false,
            stale: false,
            remoteControl: false,
            queue,
            queuePaused: queue.length > 0,
            turn: null,
            unprompted: false,
            interruptedTurn: null,
            turnAnswered: false,
            networkErrors: [],
            turnFailed: false,
            recovery: null,
            pendingDeltas: new Map(),
            pendingTokens: null,
            streamTimer: null,
            persistTimer: null,
            interruptTimer: null
          }
          this.loaded.set(chatId, loaded)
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
    text?: string
  ): void {
    conversation.turn = next
    conversation.networkErrors = []
    conversation.turnFailed = false
    this.emit(chatId, conversation, { type: 'tokens', turnTokens: 0 })
    this.updateRunning(chatId, conversation)
    this.ensureSession(chatId, conversation, next.agent)
      .then((session) => {
        // Пока агент запускался, разговор начали заново (`/clear`): сообщения больше нет, а
        // сессия запущена для прежнего разговора и не нужна.
        if (conversation.turn !== next) {
          if (conversation.session === session) {
            conversation.session = null
            session.close()
          }
          return
        }
        if (conversation.interruptedTurn === next) {
          this.finishTurn(chatId, conversation)
          return
        }
        if (text) {
          session.send(text, [])
        } else {
          session.send(this.messageForAgent(conversation, next), next.images)
        }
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
    this.updateRunning(chatId, conversation)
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
          conversation.session = null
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
  private restartSessions(agent: AgentId): void {
    for (const conversation of this.loaded.values()) {
      if (conversation.session && conversation.sessionAgent === agent) {
        conversation.stale = true
        this.restartIfIdle(conversation)
      }
    }
  }

  /** Закрывает сессию со старыми настройками, если агент сейчас ничего не делает. */
  private restartIfIdle(conversation: Conversation): void {
    if (conversation.stale && !conversation.turn) {
      const agent = conversation.sessionAgent
      conversation.session?.close()
      conversation.session = null
      conversation.stale = false
      // С Remote Control сессия нужна сразу, а не со следующим сообщением из Atox: телефон
      // пишет в неё уже сейчас.
      const chatId = this.chatIdOf(conversation)
      if (conversation.remoteControl && agent && chatId) {
        this.ensureSession(chatId, conversation, agent).catch((error) =>
          console.error('Failed to restart the agent for Remote Control', error)
        )
      }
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
    if (conversation.session && conversation.sessionAgent === agent) {
      return conversation.session
    }
    // Сессия с другим агентом свободна: сообщения отдаются по одному, и прежнее уже отвечено.
    conversation.session?.close()
    conversation.session = null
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
    const launch = await this.launch(agent, directory, chatId, account)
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
        onAccountChanged: () => this.accountSignedIn(agent),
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
            this.noteAnswer(conversation, session)
            this.noteActivity(chatId, conversation, session)
          }
          this.emit(chatId, conversation, { type: 'item', item })
        },
        delta: (itemId, field, delta) => {
          if (!abandoned) {
            this.noteAnswer(conversation, session)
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
            conversation.session = null
            // Фоновые задачи живут в процессе агента и закончились вместе с ним.
            this.emit(chatId, conversation, { type: 'background', tasks: [] })
            // Процесс агента завершился посреди хода, хотя его никто не останавливал.
            if (!this.recoverTurn(chatId, conversation, { crashed: true })) {
              this.finishTurn(chatId, conversation)
            }
            this.finishUnprompted(chatId, conversation)
          }
        },
        remoteMessage: (text) => {
          if (abandoned || conversation.session !== session) {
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
        remoteControlChanged: (on) => {
          if (conversation.session === session) {
            conversation.remoteControl = on
          }
        }
      }
    )
    conversation.session = session
    if (conversation.remoteControl) {
      if (session.restoreRemoteControl) {
        void session.restoreRemoteControl()
      } else {
        conversation.remoteControl = false
      }
    }
    return session
  }

  /** Агент отвечает на текущее сообщение: значит, оно до него дошло. */
  private noteAnswer(conversation: Conversation, session: AgentSession): void {
    if (conversation.turn && conversation.session === session) {
      conversation.turnAnswered = true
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
    const recoverable =
      !conversation.disposed &&
      !this.closing &&
      conversation.interruptedTurn !== turn &&
      !conversation.turnFailed
    if (!recoverable || (current?.attempts ?? 0) >= RECOVERY_DELAYS_MS.length) {
      if (current) {
        this.showReconnect(chatId, conversation, current, 'failed')
      }
      for (const item of networkErrors) {
        this.emit(chatId, conversation, { type: 'item', item })
      }
      return false
    }
    const recovery = current ?? {
      turn,
      attempts: 0,
      itemId: randomUUID(),
      status: 'retrying',
      timer: null
    }
    conversation.recovery = recovery
    // Что оборвалось вместе с ходом — команды, сжатие, — уже не закончится.
    const { items } = conversation.snapshot
    const index = items.findIndex(({ id }) => id === turn.item.id)
    if (index >= 0) {
      this.settleTurn(chatId, conversation, items.slice(index + 1))
    }
    const delay = RECOVERY_DELAYS_MS[recovery.attempts]!
    recovery.attempts++
    this.showReconnect(chatId, conversation, recovery, 'retrying')
    recovery.timer = setTimeout(() => this.retryTurn(chatId, conversation, recovery), delay)
    return true
  }

  /** Следующая попытка продолжить ход — как только есть сеть. */
  private retryTurn(chatId: string, conversation: Conversation, recovery: Recovery): void {
    recovery.timer = null
    const { turn } = recovery
    if (
      conversation.recovery !== recovery ||
      conversation.turn !== turn ||
      conversation.disposed ||
      this.closing
    ) {
      return
    }
    if (!this.services.isOnline()) {
      this.showReconnect(chatId, conversation, recovery, 'offline')
      recovery.timer = setTimeout(
        () => this.retryTurn(chatId, conversation, recovery),
        NETWORK_CHECK_INTERVAL_MS
      )
      return
    }
    this.showReconnect(chatId, conversation, recovery, 'retrying')
    // Агент уже отвечал — сообщение у него в разговоре: просим продолжить. Не успел —
    // отправляем само сообщение.
    const text = conversation.turnAnswered ? CONTINUE_PROMPT : undefined
    this.runTurn(chatId, conversation, turn, text)
  }

  /** Строка о переподключении в ленте — одна на ход, обновляется на месте. */
  private showReconnect(
    chatId: string,
    conversation: Conversation,
    recovery: Recovery,
    status: ReconnectStatus
  ): void {
    recovery.status = status
    this.emit(chatId, conversation, {
      type: 'item',
      item: {
        kind: 'reconnect',
        id: recovery.itemId,
        status,
        attempt: recovery.attempts,
        attempts: RECOVERY_DELAYS_MS.length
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
    conversation.session?.close()
    conversation.session = null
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
  private async launch(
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
  accountSignedIn(agent: AgentId): void {
    this.catalogs.clear()
    this.commandLists.clear()
    this.knownCommands.clear()
    this.restartSessions(agent)
    this.services.onAgentListsStale(agent)
    this.services.onAccountChanged(agent)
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
        conversation.session = null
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
  private dispose(conversation: Conversation): void {
    conversation.disposed = true
    if (conversation.streamTimer) {
      clearTimeout(conversation.streamTimer)
      conversation.streamTimer = null
    }
    this.clearInterruptTimer(conversation)
    this.dropRecovery(conversation)
    conversation.session?.close()
    conversation.session = null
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
    // Очередь сохраняется вместе с лентой: выход из Atox не должен терять сообщения.
    this.persist(chatId, conversation)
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
