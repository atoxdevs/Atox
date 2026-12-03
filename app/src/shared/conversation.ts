import type { AgentId } from './agents'

/** Режим обслуживания модели, который включается отдельно от эффорта, например быстрый (Fast). */
export interface ServiceTier {
  /** Идентификатор, который передаётся агенту. */
  id: string
  name: string
  description: string
}

/** Модель агента так, как её отдаёт сам агент: список зависит от его версии и подписки. */
export interface AgentModel {
  /** Идентификатор, который передаётся агенту. */
  id: string
  name: string
  /** Уровни эффорта, которые поддерживает модель; пустой список — выбора нет. */
  efforts: string[]
  /** Эффорт, с которым модель работает, если его не выбрали. */
  defaultEffort?: string
  /** Что делает каждый уровень эффорта, по словам агента; уровня без описания здесь нет. */
  effortDescriptions?: Record<string, string>
  /** Режимы обслуживания, которые поддерживает модель; нет — переключать нечего. */
  serviceTiers?: ServiceTier[]
  /** Прежняя или закреплённая версия модели: в меню она убрана в подменю. */
  secondary?: boolean
}

/** Команда, которую можно набрать после «/» в поле ввода. */
export interface AgentCommand {
  name: string
  description: string
  /** Подсказка к аргументам, например `<low|medium|high>`. */
  argumentHint?: string
}

/**
 * Сколько помнить модели и команды агента. Спрашивать агента при каждом открытии меню долго —
 * это новый процесс, а помнить вечно нельзя: новые скиллы, команды и модели должны появляться
 * без перезапуска Atox.
 */
export const AGENT_LISTS_TTL_MS = 5 * 60_000

/** Модели установленного агента. */
export interface AgentCatalog {
  agent: AgentId
  models: AgentModel[]
  /** Модель, которую агент берёт по умолчанию. */
  defaultModel: string
  /**
   * Список урезан: агент отдал его, не зная аккаунта (идёт вход или сменился аккаунт), — без
   * номеров версий и прежних моделей. Такой список помнится недолго: его спрашивают снова.
   */
  incomplete?: boolean
}

/**
 * Сколько помнить урезанный список моделей. В аккаунт могли войти вне Atox, и полный список
 * должен появиться скоро; но у работающих по ключу API список урезан всегда, и спрашивать
 * агента при каждом открытии меню нельзя — это каждый раз новый процесс.
 */
export const INCOMPLETE_CATALOG_TTL_MS = 30_000

/**
 * Заполненность контекста разговора, как в `/context`. Лимиты подписки сюда не входят: они
 * общие для всех чатов агента, и их показывает индикатор в сайдбаре.
 */
export interface ConversationUsage {
  /** Сколько токенов занимает разговор и сколько вмещает модель. */
  context: { used: number; limit: number }
}

/** Окно лимита подписки агента: сколько из него израсходовано и когда оно начнётся заново. */
export interface PlanLimit {
  /** Например «Current session» (5 часов), «Current week (all models)» или «Weekly limit». */
  label: string
  /** Короткое название для индикатора в сайдбаре: «5h», «Week». */
  shortLabel: string
  /** Модель, на которую отдельно считается окно; нет — окно общее для всех моделей. */
  model?: string
  /** Израсходовано, 0–100. */
  percent: number
  /** Когда окно сбросится, мс с начала эпохи; нет — агент не сообщил. */
  resetsAt?: number
}

/** Из чего сейчас состоит контекст разговора. */
export interface ContextReport {
  used: number
  limit: number
  /** Занятые части контекста, крупные сверху; пустые не входят. */
  categories: { name: string; tokens: number }[]
}

/**
 * Команды, которые Atox выполняет сам, а не пересылает агенту: агент отвечал бы на них
 * простынёй текста для терминала или не выполнил бы вовсе.
 */
export const CHAT_COMMANDS = ['usage', 'context', 'clear'] as const

/** Действие, которое лента предлагает под ошибкой хода. */
export type ErrorAction = 'sign-in'

export type ChatCommand = (typeof CHAT_COMMANDS)[number]

export function isChatCommand(value: unknown): value is ChatCommand {
  return CHAT_COMMANDS.some((command) => command === value)
}

/** Модель, эффорт и режим обслуживания, выбранные для чата. */
export interface ModelSelection {
  model: string
  effort?: string
  /** Режим обслуживания модели (`ServiceTier.id`); нет — обычный. */
  serviceTier?: string
}

/** Что можно поменять в чате; `null` — вернуть значение по умолчанию. Агента — в любой момент. */
export interface ChatConfiguration {
  agent?: AgentId
  model?: string | null
  effort?: string | null
  serviceTier?: string | null
  /** Дополнительный аккаунт агента; `null` — основной. */
  account?: string | null
}

/** Чем занят инструмент — по этому выбираются значок и сводка «Ran 2 commands». */
export type ToolKind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'agent' | 'other'

export type ToolStatus = 'running' | 'done' | 'failed'

/** Ответ пользователя на запрос разрешения; `cancelled` — агента остановили раньше. */
export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'cancelled'

/** Ответ на вопросы агента; `cancelled` — агента остановили раньше. */
export type QuestionStatus = 'pending' | 'answered' | 'declined' | 'cancelled'

/** Значение поля, которое заполнил пользователь. */
export type InputValue = string | number | boolean | string[]

export interface InputOption {
  /** Что получит агент. */
  value: string
  label: string
  description?: string
}

/** Вопрос агента или поле формы MCP-сервера. */
export interface InputField {
  id: string
  label: string
  /** Сам вопрос или пояснение к полю. */
  description?: string
  type: 'choice' | 'text' | 'number' | 'boolean'
  /** Варианты ответа для `choice`. */
  options?: InputOption[]
  /** Можно выбрать несколько вариантов. */
  multiple?: boolean
  /** Кроме вариантов можно написать свой ответ. */
  allowOther?: boolean
  /** Ответ не показывать на экране: пароль, токен. */
  secret?: boolean
  /** Только целые числа для `number`. */
  integer?: boolean
  required: boolean
  defaultValue?: InputValue
}

/** Ответ пользователя на запрос агента: разрешение, отказ или заполненные поля. */
export type RequestAnswer =
  { accepted: false } | { accepted: true; values?: Record<string, InputValue> }

/** Поле вызова, о котором агент спрашивает разрешения: имя параметра и его значение. */
export interface ApprovalField {
  name: string
  value: string
}

export type TimelineItem =
  | {
      kind: 'user'
      id: string
      text: string
      /** Картинки, приложенные к сообщению, — пути к файлам. */
      images?: string[]
      /** Другие приложенные файлы и папки — их агент открывает сам по путям. */
      files?: string[]
      /** Агент, которому ушло сообщение: чат могли переключить, пока он отвечал. */
      agent: AgentId
      /**
       * Когда агент взялся за сообщение. Сообщение из очереди получает время, когда она до него
       * дошла: по нему считается, сколько агент работает над ответом.
       */
      createdAt: number
      /** Когда агент закончил отвечать на это сообщение; нет — ещё работает или ждёт очереди. */
      finishedAt?: number
      /**
       * Ответ остановили — кнопкой «Стоп» или отправив другое сообщение вне очереди: он оборван,
       * и всё, что агент успел написать, остаётся в ленте развёрнутым, а не сворачивается.
       */
      stopped?: boolean
      /**
       * Ответ оборван ответвлением чата: это копия, сделанная посреди хода, и в ней агент его
       * не продолжал — работу продолжает исходный чат.
       */
      stoppedAtFork?: boolean
      /**
       * Сообщение отправил сам Atox, а не пользователь: `background-restart` — просьба
       * перезапустить фоновые задачи, которые остановил перезапуск Atox. В ленте вместо текста
       * — строка о перезапуске задач.
       */
      automatic?: 'background-restart'
    }
  | {
      kind: 'assistant'
      id: string
      text: string
      /** Ответ встроенной команды агента (`/usage`, `/context`): переносы строк в нём значимы. */
      commandOutput?: boolean
    }
  | { kind: 'reasoning'; id: string; text: string }
  | {
      kind: 'tool'
      id: string
      tool: ToolKind
      /** Имя инструмента у агента, например `Bash` или `commandExecution`. */
      name: string
      /** Главное о вызове: команда, путь к файлу, запрос. */
      title: string
      output?: string
      status: ToolStatus
    }
  | {
      /** Агент ждёт, пока пользователь разрешит или отклонит вызов инструмента. */
      kind: 'approval'
      id: string
      /** Вопрос, например «Allow Claude to use sql write (granite-prod)?». */
      title: string
      /** Пояснение агента: что получит инструмент или почему он спрашивает. */
      description?: string
      /** Что агент передаёт инструменту. */
      fields: ApprovalField[]
      status: ApprovalStatus
    }
  | {
      /** Агент или MCP-сервер ждёт ответа на вопросы или заполненную форму. */
      kind: 'question'
      id: string
      title: string
      description?: string
      /** Ссылку нужно открыть в браузере, например чтобы войти в сервис. */
      url?: string
      fields: InputField[]
      status: QuestionStatus
      /** Что ответил пользователь — видно и после ответа. */
      answers?: Record<string, InputValue>
    }
  | {
      /** Лимиты подписки по команде `/usage`; пустой список — Claude работает не по подписке. */
      kind: 'limits'
      id: string
      limits: PlanLimit[]
    }
  | { kind: 'context'; id: string; context: ContextReport }
  | {
      /** Агент сжимает разговор в сводку, чтобы освободить контекст. */
      kind: 'compaction'
      id: string
      status: CompactionStatus
      /** `auto` — контекст кончился и агент сжал разговор сам, `manual` — по `/compact`. */
      trigger?: 'manual' | 'auto'
      /** Сколько токенов занимал разговор до сжатия и после. */
      tokensBefore?: number
      tokensAfter?: number
      /** Почему сжать не удалось. */
      error?: string
    }
  | {
      kind: 'error'
      id: string
      message: string
      /** Что предложить рядом с ошибкой: `sign-in` — вход истёк или его нет, кнопка «Sign in». */
      action?: ErrorAction
    }
  /**
   * Ход оборвался — пропала сеть или упал процесс агента, — и Atox продолжает его сам:
   * ждёт сеть, перезапускает сессию и просит агента продолжить. Одна строка на ход,
   * обновляется на месте.
   */
  | {
      kind: 'reconnect'
      id: string
      status: ReconnectStatus
      /** Какая по счёту попытка продолжить ход. */
      attempt: number
      /** Сколько попыток всего. */
      attempts: number
      /**
       * Почему ход оборвался: `restart` — Atox закрыли или он упал посреди хода, и после запуска
       * чат продолжает работу сам; нет — пропала сеть или упал процесс агента.
       */
      cause?: ReconnectCause
      /** Попытки кончились, и ход можно продолжить кнопкой «Retry». */
      retryable?: boolean
    }
  /** Сообщения в чате начал получать другой агент — строка перед первым из них. */
  | { kind: 'agent-switch'; id: string; agent: AgentId }
  /**
   * Фоновая задача пропала из списка без подтверждения агента: её процесс закончился или
   * агент о ней больше не знает. Строка в ленте объясняет, куда она делась.
   */
  | {
      kind: 'background-ended'
      id: string
      /** Описание задачи, как в панели фоновых задач. */
      description: string
      reason: BackgroundEndReason
    }
  /**
   * Atox перезапустился, пока у агента шли фоновые задачи, и попросил агента запустить нужные
   * из них снова. `tasks` — описания задач, как в панели фоновых задач.
   */
  | { kind: 'background-restart'; id: string; tasks: string[] }
  | {
      /** Картинка, которую нарисовал агент. */
      kind: 'image'
      id: string
      status: ToolStatus
      /** Файл картинки; нет — она ещё рисуется или не получилась. */
      path?: string
      /** Почему картинка не получилась. */
      error?: string
    }

export type CompactionStatus = 'running' | 'done' | 'failed'

export type TimelineItemKind = TimelineItem['kind']

/** Сообщение пользователя — в ленте или в очереди к агенту. */
/**
 * `offline` — сети нет, ждём её; `retrying` — пробуем продолжить; `recovered` — продолжили;
 * `failed` — попытки кончились; `stopped` — ход остановили, пока ждали повтора.
 */
export type ReconnectStatus = 'offline' | 'retrying' | 'recovered' | 'failed' | 'stopped'

/** `restart` — ход оборвал перезапуск Atox; `connection` — сеть или упавший процесс агента. */
export type ReconnectCause = 'connection' | 'restart'

export type UserMessage = Extract<TimelineItem, { kind: 'user' }>

/** Чего агент ждёт от пользователя: разрешения на вызов или ответа на вопросы. */
export type UserRequestKind = 'approval' | 'question'

/** Запрос агента, на который пользователь ещё не ответил; `null` — агент ничего не ждёт. */
export function pendingRequest(items: readonly TimelineItem[]): UserRequestKind | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!
    if ((item.kind === 'approval' || item.kind === 'question') && item.status === 'pending') {
      return item.kind
    }
  }
  return null
}

/** Поля элемента, которые агент присылает частями, пока пишет ответ. */
export type StreamedField = 'text' | 'output'

/** Всё, что окно знает о разговоре в чате. */
/** Вид фоновой задачи агента. */
export type BackgroundTaskKind = 'shell' | 'agent' | 'monitor' | 'workflow' | 'other'

/**
 * Работа, которую агент оставил идти в фоне: команда, помощник, слежение за событием. Его ход
 * может закончиться раньше неё — тогда агент вернётся к разговору, когда она завершится.
 */
/**
 * Почему фоновая задача пропала без подтверждения агента: `session-ended` — процесс агента,
 * в котором она шла, закрылся или его сменил новый; `lost` — агент больше о ней не знает
 * (её остановили, а агент не подтвердил, или она кончилась, а сообщение потерялось).
 */
export type BackgroundEndReason = 'session-ended' | 'lost'

/**
 * Чем кончилась просьба остановить фоновую задачу: `stopped` — агент её остановил;
 * `removed` — агент её уже не выполнял или не ответил, и Atox убрал её из списка сам;
 * `running` — агент подтвердил, что задача всё ещё идёт.
 */
export type StopTaskResult = 'stopped' | 'removed' | 'running'

export interface BackgroundTask {
  id: string
  kind: BackgroundTaskKind
  description: string
  /** Агент умеет остановить именно эту задачу; нет — кнопки «стоп» у неё не будет. */
  stoppable?: boolean
  /** Команда задачи (`Bash` в фоне, `Monitor`), если агент её сообщил. */
  command?: string
  /** Когда задача запущена, мс с начала эпохи. */
  startedAt?: number
}

export interface ConversationSnapshot {
  items: TimelineItem[]
  /** Агент сейчас работает над сообщением. */
  running: boolean
  /** Фоновые задачи агента, которые идут сейчас; нет — ни одной. В файл ленты не попадают. */
  backgroundTasks?: BackgroundTask[]
  /**
   * Сообщения, которые ждут, пока агент закончит текущий ответ. В ленту они попадают, когда
   * агент за них берётся: иначе остаток прежнего ответа оказался бы под новым сообщением.
   */
  queued?: UserMessage[]
  /** Агент ждёт ответа пользователя на разрешение или вопросы. */
  waitingFor?: UserRequestKind
  /** Контекст и лимиты по последнему ответу агента; нет — агент ещё не отвечал в этом запуске. */
  usage?: ConversationUsage
  /** Сколько токенов агент написал, отвечая на текущее сообщение. */
  turnTokens?: number
  /**
   * Номер последнего события, которое вошло в снимок; нет — событий ещё не было. События
   * с номером не больше этого окну применять не нужно: снимок их уже содержит.
   */
  seq?: number
}

export type ConversationEvent = ConversationEventBody & {
  /** Порядковый номер события в main-процессе: растёт с каждым событием любого чата. */
  seq: number
}

type ConversationEventBody =
  /** Новый элемент ленты или новая версия существующего (с тем же `id`). */
  | { chatId: string; type: 'item'; item: TimelineItem }
  /** Продолжение текста элемента, который агент ещё пишет. */
  | {
      chatId: string
      type: 'delta'
      itemId: string
      field: StreamedField
      delta: string
    }
  | { chatId: string; type: 'running'; running: boolean }
  /** Очередь сообщений к агенту изменилась: новое сообщение или агент взялся за следующее. */
  | { chatId: string; type: 'queue'; queued: UserMessage[] }
  /** Агент начал или перестал ждать ответа пользователя; `null` — больше не ждёт. */
  | { chatId: string; type: 'waiting'; waitingFor: UserRequestKind | null }
  | { chatId: string; type: 'usage'; usage: ConversationUsage }
  | { chatId: string; type: 'tokens'; turnTokens: number }
  /** Фоновые задачи агента изменились; `tasks` — все, что идут сейчас. */
  | { chatId: string; type: 'background'; tasks: BackgroundTask[] }
  /** Разговор начался заново (`/clear`): лента пуста, агент не помнит прошлого. */
  | { chatId: string; type: 'reset' }

/** Чем агент занят прямо сейчас — по последнему элементу текущего ответа. */
export type ConversationStep =
  | { kind: 'tool'; tool: ToolKind; title: string }
  | { kind: 'thinking' }
  | { kind: 'writing' }
  | { kind: 'compacting' }
  | { kind: 'request'; request: UserRequestKind; title: string }

/** Разговор чата одной строкой — для обзора всех агентов. */
export interface ConversationSummary {
  chatId: string
  running: boolean
  waitingFor?: UserRequestKind
  /** Что агент делает сейчас; нет — агент не работает или ещё ничего не начал. */
  step?: ConversationStep
  /** Начало последнего ответа агента на сообщение пользователя, мс с начала эпохи. */
  startedAt: number
  /** Когда агент закончил последний ответ; нет — ещё работает. */
  finishedAt?: number
  /** Первая строка последнего ответа агента или ошибки, которой он закончился. */
  reply?: string
  /** Сколько токенов агент написал в текущем ответе. */
  turnTokens?: number
}

/** Длина строки ответа в обзоре: дальше её всё равно обрежет ширина строки. */
const SUMMARY_REPLY_LENGTH = 200

/** Сводка разговора; `null` — пользователь в нём ещё ничего не писал. */
export function summarizeConversation(
  chatId: string,
  snapshot: ConversationSnapshot
): ConversationSummary | null {
  const { items } = snapshot
  const lastUserIndex = items.findLastIndex(({ kind }) => kind === 'user')
  const lastUser = items[lastUserIndex]
  if (lastUser?.kind !== 'user') {
    return null
  }
  const answer = items.slice(lastUserIndex + 1)
  // Ответ закончился ошибкой — она и есть итог; иначе итог — последний текст агента.
  const ending = answer.findLast((item) => item.kind === 'assistant' || item.kind === 'error')
  const reply = ending?.kind === 'error' ? ending.message : ending?.text
  const replyLine = reply
    ?.split('\n')
    .find((line) => line.trim())
    ?.trim()
    .slice(0, SUMMARY_REPLY_LENGTH)
  const step = snapshot.running ? currentStep(answer) : undefined
  return {
    chatId,
    running: snapshot.running,
    ...(snapshot.waitingFor && { waitingFor: snapshot.waitingFor }),
    ...(step && { step }),
    startedAt: lastUser.createdAt,
    ...(lastUser.finishedAt !== undefined && {
      finishedAt: lastUser.finishedAt
    }),
    ...(replyLine && { reply: replyLine }),
    ...(snapshot.running && snapshot.turnTokens && { turnTokens: snapshot.turnTokens })
  }
}

function currentStep(answer: readonly TimelineItem[]): ConversationStep | undefined {
  const last = answer.at(-1)
  switch (last?.kind) {
    case 'tool':
      return { kind: 'tool', tool: last.tool, title: last.title }
    case 'reasoning':
      return { kind: 'thinking' }
    case 'assistant':
      return { kind: 'writing' }
    case 'compaction':
      return last.status === 'running' ? { kind: 'compacting' } : undefined
    case 'approval':
    case 'question':
      return last.status === 'pending'
        ? { kind: 'request', request: last.kind, title: last.title }
        : undefined
    default:
      return undefined
  }
}

export const EMPTY_CONVERSATION: ConversationSnapshot = {
  items: [],
  running: false
}

/**
 * Сколько вывода команды хранить: длинная сборка или лог печатают мегабайты, а в ленте
 * важен конец — там ошибка или итог.
 */
export const TOOL_OUTPUT_LIMIT = 64 * 1024

/** Применяет событие к разговору, не изменяя исходный снимок. */
export function applyConversationEvent(
  snapshot: ConversationSnapshot,
  event: ConversationEvent
): ConversationSnapshot {
  return { ...applyEventBody(snapshot, event), seq: event.seq }
}

function applyEventBody(
  snapshot: ConversationSnapshot,
  event: ConversationEvent
): ConversationSnapshot {
  switch (event.type) {
    case 'running':
      return snapshot.running === event.running ? snapshot : { ...snapshot, running: event.running }
    case 'queue': {
      const { queued: _previous, ...rest } = snapshot
      return event.queued.length > 0 ? { ...rest, queued: event.queued } : rest
    }
    case 'waiting': {
      const { waitingFor: _previous, ...rest } = snapshot
      return event.waitingFor ? { ...rest, waitingFor: event.waitingFor } : rest
    }
    case 'usage':
      return { ...snapshot, usage: event.usage }
    case 'tokens':
      return { ...snapshot, turnTokens: event.turnTokens }
    case 'background': {
      const { backgroundTasks: _previous, ...rest } = snapshot
      return event.tasks.length > 0 ? { ...rest, backgroundTasks: event.tasks } : rest
    }
    case 'reset':
      return { items: [], running: snapshot.running }
    case 'item': {
      // Обновляются почти всегда последние элементы ленты: ищем с конца.
      const index = snapshot.items.findLastIndex(({ id }) => id === event.item.id)
      const items =
        index < 0 ? [...snapshot.items, event.item] : snapshot.items.with(index, event.item)
      return { ...snapshot, items }
    }
    case 'delta': {
      const index = snapshot.items.findLastIndex(({ id }) => id === event.itemId)
      const item = snapshot.items[index]
      if (!item) {
        return snapshot
      }
      const updated = appendToField(item, event.field, event.delta)
      return updated === item
        ? snapshot
        : {
            ...snapshot,
            items: snapshot.items.with(index, updated)
          }
    }
  }
}

function appendToField(item: TimelineItem, field: StreamedField, delta: string): TimelineItem {
  if (field === 'text' && (item.kind === 'assistant' || item.kind === 'reasoning')) {
    return { ...item, text: item.text + delta }
  }
  if (field === 'output' && item.kind === 'tool') {
    return { ...item, output: limitOutput((item.output ?? '') + delta) }
  }
  return item
}

/** Оставляет конец вывода, если он длиннее лимита. */
export function limitOutput(output: string): string {
  return output.length > TOOL_OUTPUT_LIMIT ? output.slice(-TOOL_OUTPUT_LIMIT) : output
}

/** Длина названия чата, которое берётся из первого сообщения. */
const TITLE_LENGTH = 60

/** Название чата из первого сообщения: его первая непустая строка. */
export function titleFromMessage(text: string): string {
  const line =
    text
      .split('\n')
      .find((part) => part.trim())
      ?.trim() ?? ''
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1).trimEnd()}…` : line
}
