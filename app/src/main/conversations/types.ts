import type { AccountIdentity } from '../../shared/accounts'
import type { AgentId } from '../../shared/agents'
import type { TokenCounts } from '../../shared/tokenSpend'
import type {
  AgentCatalog,
  AgentCommand,
  BackgroundTask,
  ContextReport,
  ConversationUsage,
  ModelSelection,
  PlanLimit,
  RequestAnswer,
  StreamedField,
  TimelineItem
} from '../../shared/conversation'
import type { McpServerInfo, PluginInfo, SkillInfo } from '../../shared/integrations'
import type { ChromeCatalog } from '../chrome/probe'

/** Как запустить программу агента. */
export interface AgentLaunch {
  /** Путь к программе агента. */
  executable: string
  /** Окружение процесса агента. */
  env: Record<string, string>
  /** Папка, в которой работает агент. */
  cwd: string
}

export interface SessionOptions extends AgentLaunch {
  /** Разговор на стороне агента, который нужно продолжить; нет — начать новый. */
  sessionId?: string
  /** Модель и эффорт; нет — по умолчанию у агента. */
  selection?: Partial<ModelSelection>
  /** Открывает ссылку в браузере: например, вход в аккаунт по команде `/login`. */
  openLink(url: string): void
  /** Агент только что вошёл в аккаунт: лимиты подписки нужно перечитать. */
  onAccountChanged(): void
  /** Как сессия Claude получает Claude in Chrome; нет — как сам Claude Code с `--chrome`. */
  chrome?: ChromeRoute
  /**
   * Инструмент Claude in Chrome закончил работу. Atox по ответу узнаёт, отвечает ли расширение,
   * и возвращает подсказку агенту — что сказать пользователю, если браузер не работает.
   */
  onChromeResult?(outcome: ChromeOutcome): string | undefined
}

/**
 * Чем кончился вызов инструмента Claude in Chrome. `answered` — расширение ответило (пусть и
 * ошибкой о странице); `disconnected` — Claude Code его не нашёл; `unanswered` — вызов дошёл до
 * расширения, а ответа за отведённое время нет. `acting` — вызов что-то делает в браузере, а не
 * только спрашивает о вкладках; `opensTab` — открывает вкладку или группу вкладок.
 */
export type ChromeOutcome = {
  kind: 'answered' | 'disconnected' | 'unanswered'
  tool: string
  acting: boolean
  opensTab: boolean
}

/**
 * Путь сессии Claude к расширению Chrome. Claude Code находит расширение через мост claude.ai,
 * и видно оно только аккаунту, в который вошло. `native` — сессия работает под этим аккаунтом
 * и включает браузер сама (`--chrome`). `relay` — аккаунт сессии другой: инструменты браузера
 * даёт Atox, передавая вызовы процессу Claude Code под аккаунтом расширения.
 */
export type ChromeRoute =
  | { kind: 'native'; key: string }
  | {
      kind: 'relay'
      key: string
      /** Передаёт вызов инструмента (`tools/call`) серверу браузера под аккаунтом расширения. */
      call(params: { name: string; arguments?: Record<string, unknown> }): Promise<unknown>
      /** Инструменты сервера браузера. */
      catalog(): Promise<ChromeCatalog>
    }

/** Что сессия сообщает о работе агента. */
export interface SessionEvents {
  /** Новый элемент ленты или его новая версия с тем же `id`. */
  item(item: TimelineItem): void
  /** Продолжение текста элемента, который агент ещё пишет. */
  delta(itemId: string, field: StreamedField, delta: string): void
  /** Агент закончил отвечать на сообщение — успешно, с ошибкой или по остановке. */
  turnFinished(): void
  /** Сколько токенов агент написал с начала ответа на текущее сообщение. */
  tokens(turnTokens: number): void
  /** Токены, которые агент только что потратил: учитываются в итогах по дням. */
  spent(counts: TokenCounts): void
  /** Агент сообщил, насколько заполнен контекст и сколько осталось лимитов подписки. */
  usage(usage: ConversationUsage): void
  /** Фоновые задачи агента изменились: здесь — все, что работают сейчас. */
  backgroundTasks(tasks: BackgroundTask[]): void
  /** Агент сообщил идентификатор разговора, по которому его можно продолжить. */
  sessionStarted(sessionId: string): void
  /** Процесс агента завершился: сессией больше пользоваться нельзя. */
  closed(): void
  /** Сообщение пришло не из Atox, а через Remote Control (с телефона): агент уже взялся за него. */
  remoteMessage(text: string): void
  /**
   * Remote Control включили или выключили — командой или потому, что связь оборвалась.
   * `url` — ссылка на чат в приложении Claude, `null` — выключен.
   */
  remoteControlChanged(url: string | null): void
}

/** Разговор с запущенным агентом. Сообщения отправляются по одному: следующее — после `turnFinished`. */
export interface AgentSession {
  /**
   * Агент может продолжить работу сам, без сообщения: например, когда закончилась его фоновая
   * задача. Такая работа тоже кончается `turnFinished`.
   */
  readonly worksUnprompted: boolean
  /** `images` — пути к картинкам, приложенным к сообщению. */
  send(text: string, images: readonly string[]): void
  /**
   * Включает Remote Control, который был включён в прежней сессии этого чата, по ссылке
   * `previousUrl`. Пишет в ленту, только если он не включился или ссылка стала другой.
   */
  restoreRemoteControl?(previousUrl: string): Promise<void>
  /**
   * Просит агента остановить текущую работу; закончит он её событием `turnFinished`.
   * Отклоняется, если агент не принял просьбу: тогда остановить его может только `close`.
   */
  interrupt(): Promise<void>
  /**
   * Останавливает одну фоновую задачу — `id` из `BackgroundTask`; о том, что она кончилась,
   * агент сообщает обновлением списка задач. Нет метода — агент так не умеет, и его задачи
   * не помечаются как `stoppable`.
   */
  stopTask?(taskId: string): Promise<void>
  /**
   * Просит агента прислать заново весь список фоновых задач (событием `backgroundTasks`):
   * так видно, что задач, оставшихся в списке, у процесса уже нет. Нет метода — агент так
   * не умеет. Вызывать, только когда агент свободен.
   */
  syncBackgroundTasks?(): Promise<void>
  /**
   * С какого времени агент ничего не делает, мс с начала эпохи: закончил последний ход, ничего
   * не прислал после него и не ждёт ни сообщения, ни ответа пользователя. `null` — работает.
   * Нет метода — агент этого не сообщает. По нему закрывается ход, конец которого потерялся.
   */
  idleSince?(): number | null
  /** Ответ пользователя на запрос агента — элемент ленты `approval` или `question` с этим `id`. */
  answer(itemId: string, answer: RequestAnswer): void
  /**
   * Вход в аккаунт агента из чата — кнопка под ошибкой входа. Есть не у всех агентов;
   * завершается, когда открыта страница входа, а итог дописывается в ленту.
   */
  signIn?(): Promise<void>
  /** Лимиты подписки; пустой список — агент работает не по подписке. */
  limits(): Promise<PlanLimit[]>
  /** Из чего сейчас состоит контекст разговора. */
  context(): Promise<ContextReport>
  close(): void
}

/** Вход в аккаунт в браузере: идёт, пока человек не закончит его или не отменит. */
export interface AccountSignIn {
  /** Страница входа: её нужно открыть в браузере. */
  url: string
  /** Завершается, когда вход пройден; отклоняется, если он не удался, истёк или был отменён. */
  done: Promise<void>
  /** Отменяет вход и закрывает процесс агента, который его ждёт. */
  cancel(): void
}

/** Подключение к агенту через его служебный протокол. */
export interface AgentDriver {
  readonly agent: AgentId
  /** Модели, доступные агенту на этом компьютере. */
  catalog(launch: AgentLaunch): Promise<AgentCatalog>
  /** Команды, которые агент выполняет из сообщения вида `/команда`, — в папке проекта. */
  commands(launch: AgentLaunch): Promise<AgentCommand[]>
  /**
   * Команды, которые видно без самого агента — например, файлы скиллов на диске. Нужны, когда
   * агент не ответил на `commands`: так «/скилл» всё равно подсказывается.
   */
  fallbackCommands?(location: Pick<AgentLaunch, 'cwd' | 'env'>): Promise<AgentCommand[]>
  /** Плагины, которые агент загружает в папке проекта. */
  plugins(launch: AgentLaunch): Promise<PluginInfo[]>
  /** Скиллы пользователя, проекта и плагинов — без встроенных в самого агента. */
  skills(launch: AgentLaunch): Promise<SkillInfo[]>
  /** Серверы MCP и их состояние после попытки подключиться. */
  mcpServers(launch: AgentLaunch): Promise<McpServerInfo[]>
  /** Аккаунт, под которым агент работает с этим окружением; `null` — агент не вошёл. */
  account(launch: AgentLaunch): Promise<AccountIdentity | null>
  /** Начинает вход в аккаунт; страницу входа открывает вызывающий. */
  signIn(launch: AgentLaunch): Promise<AccountSignIn>
  /** Выходит из аккаунта: сохранённый вход удаляется. */
  signOut(launch: AgentLaunch): Promise<void>
  start(options: SessionOptions, events: SessionEvents): AgentSession
  /** Лимиты подписки, когда в чате ещё нет запущенной сессии. */
  limits(launch: AgentLaunch): Promise<PlanLimit[]>
  /** Контекст разговора `sessionId` (нет — нового), когда его сессия не запущена. */
  context(launch: AgentLaunch, sessionId?: string): Promise<ContextReport>
  /**
   * Копия разговора `sessionId` со всей его историей: дальше она идёт сама по себе и не
   * меняет исходный разговор. Возвращает идентификатор копии.
   */
  fork(launch: AgentLaunch, sessionId: string): Promise<string>
}
