import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { promisify } from 'node:util'
import {
  forkSession,
  query,
  type CanUseTool,
  type EffortLevel,
  type ElicitationRequest,
  type ElicitationResult,
  type AccountInfo,
  type Options,
  type PermissionResult,
  type SDKControlGetUsageResponse,
  type Query,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKResultMessage,
  type SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk'
import {
  limitOutput,
  type BackgroundTask,
  type BackgroundTaskKind,
  type ApprovalField,
  type InputField,
  type RequestAnswer,
  type AgentCommand,
  type ContextReport,
  type PlanLimit,
  type TimelineItem,
  type ToolKind
} from '../../shared/conversation'
import type { AccountIdentity } from '../../shared/accounts'
import { AsyncQueue } from './asyncQueue'
import { isAuthError } from './authErrors'
import { toCatalog } from './claudeCatalog'
import { listChromeBrowsers, reconnectChrome, selectChromeBrowser } from './claudeChrome'
import { readClaudeCommandFiles } from './claudeCommandFiles'
import { readClaudeMcpServers, readClaudePlugins, readClaudeSkills } from './claudeIntegrations'
import { namesAnotherAccount, remoteMessageText } from './claudeRemoteControl'
import { displayPath, errorMessage } from './display'
import { elicitationContent, elicitationFields } from './elicitation'
import { withTimeout } from './timeout'
import { UserRequests } from './userRequests'
import type {
  AccountSignIn,
  AgentDriver,
  AgentLaunch,
  AgentSession,
  SessionEvents,
  SessionOptions
} from './types'

type ToolItem = Extract<TimelineItem, { kind: 'tool' }>

type CompactionItem = Extract<TimelineItem, { kind: 'compaction' }>

type ApprovalRequest = Parameters<CanUseTool>[2]

/** Что Claude узнаёт, когда пользователь отклонил вызов. */
const DENIED_MESSAGE =
  'The user declined this tool call. Do not retry it; ask the user how to proceed.'

/** Что Claude узнаёт, когда пользователь не стал отвечать на вопросы. */
const DISMISSED_MESSAGE = 'The user dismissed the questions without answering.'

/** Инструмент, которым Claude задаёт пользователю вопросы с вариантами ответа. */
const ASK_USER_QUESTION_TOOL = 'AskUserQuestion'

/** Инструмент, которым Claude просит одобрить план. */
const EXIT_PLAN_MODE_TOOL = 'ExitPlanMode'

/** Ответы на несколько вариантов Claude Code ждёт одной строкой через запятую. */
const MULTIPLE_ANSWERS_SEPARATOR = ', '

type StreamedKind = 'assistant' | 'reasoning'

/** Уровни эффорта, которые принимает Claude Code. */
const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * Сколько символов текста в среднем приходится на токен: так оценивается ответ, пока модель
 * его пишет, — точное число Claude присылает только в конце каждого сообщения.
 */
const CHARS_PER_TOKEN = 4

/** Модель, которой Claude Code подписывает ответы своих встроенных команд, а не модели. */
const COMMAND_OUTPUT_MODEL = '<synthetic>'

/** Служебные команды Claude Code для его собственной инфраструктуры — не для людей. */
const INTERNAL_COMMAND_PREFIX = '__'

/**
 * Команды, которые Claude Code отдаёт в список, но через SDK они только отвечают, что не
 * работают: «wizard has been removed», «not available in the Agent SDK», «isn't available here».
 */
const UNAVAILABLE_COMMANDS: ReadonlySet<string> = new Set(['agents', 'fast', 'focus', 'chrome'])

/**
 * Встроенные субагенты Claude работают невидимо для пользователя. В Atox помощники запускаются
 * командой `atox` — тогда каждый из них виден в сайдбаре отдельным чатом.
 */
const HIDDEN_AGENT_TOOLS = ['Agent', 'Workflow']

/**
 * Что Claude дописывается к системному промпту в Atox. Помощники — через `atox`. И отчёт по ходу
 * работы: вызовы инструментов в ленте не видны, а без текста между ними кажется, что агент молчит.
 */
const ATOX_SYSTEM_PROMPT =
  'You run inside Atox, where every agent is a chat the user can see in the sidebar. ' +
  'To hand work to other agents or run them in parallel, use the atox skill ' +
  '(`atox start`, then `atox send` to talk to them); ' +
  'built-in subagents are not available here.\n\n' +
  'Atox does not show your tool calls in the chat, only your text. While you work, keep the ' +
  'user posted: before each step, write one or two short plain sentences about what you are ' +
  'doing or what you just found. Never run a long chain of tool calls in silence.'

/**
 * Команды Claude Code, которые работают только в терминале: Agent SDK их не отдаёт, а сообщение
 * `/login`, `/chrome` или `/remote-control` модель восприняла бы как обычный текст. Atox выполняет их сам.
 */
const ATOX_COMMANDS: readonly AgentCommand[] = [
  {
    name: 'remote-control',
    description: 'Continue this chat from the Claude app on your phone',
    argumentHint: '[off]'
  },
  { name: 'login', description: 'Sign in to your Claude account in the browser' },
  {
    name: 'chrome',
    description: 'Choose a connected browser for this Claude chat',
    argumentHint: '[reconnect]'
  }
]

/**
 * Методы Claude Code, которых нет в типах Agent SDK, но которыми пользуется сам терминал
 * для `/remote-control` и `/login`.
 */
interface AccountControls {
  enableRemoteControl?(enabled: boolean, name?: string): Promise<{ session_url?: string } | undefined>
  claudeAuthenticate?(loginWithClaudeAi: boolean): Promise<{ automaticUrl?: string; manualUrl?: string }>
  claudeOAuthWaitForCompletion?(): Promise<unknown>
}

/**
 * Сколько придерживать ответ на сообщение с телефона, пока не придёт само сообщение: Claude Code
 * присылает его текст повтором, иногда уже после ответа. Не пришло — ответ показывается без него.
 */
const REMOTE_MESSAGE_WAIT_MS = 3_000

/** Сообщения Atox, о которых Claude Code ещё может прислать повтор, — не больше стольких. */
const MAX_SENT_MESSAGES = 200

/** Ход по сообщению из очереди Claude Code: `started` — взялся, дальше — чем кончился. */
interface CommandLifecycle {
  type: 'command_lifecycle'
  command_uuid: string
  state: string
}

/** Состояние связи Remote Control: `failed` — оборвалась и сама не восстановится. */
interface BridgeState {
  type: 'system'
  subtype: 'bridge_state'
  state: string
  detail?: string
}

function isCommandLifecycle(message: unknown): message is CommandLifecycle {
  return (message as { type?: unknown }).type === 'command_lifecycle'
}

function isBridgeState(message: unknown): message is BridgeState {
  const { type, subtype } = message as { type?: unknown; subtype?: unknown }
  return type === 'system' && subtype === 'bridge_state'
}

/** Сколько ждать, пока человек пройдёт вход в браузере; потом процесс входа закрывается. */
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000

type LocalCommand =
  | { name: 'remote-control'; off: boolean }
  | { name: 'login' }
  | { name: 'chrome'; reconnect: boolean }

/** Распознаёт сообщение, которое целиком является командой Atox. */
function parseLocalCommand(text: string): LocalCommand | null {
  const [name, ...rest] = text.trim().split(/\s+/)
  if (name === '/remote-control' || name === '/rc') {
    return { name: 'remote-control', off: rest[0]?.toLowerCase() === 'off' }
  }
  if (name === '/chrome' && (rest.length === 0 || (rest.length === 1 && rest[0] === 'reconnect'))) {
    return { name: 'chrome', reconnect: rest.length === 1 }
  }
  return name === '/login' && rest.length === 0 ? { name: 'login' } : null
}

function launchOptions(launch: AgentLaunch): Options {
  const { env, cwd } = launch
  return {
    cwd,
    env,
    pathToClaudeCodeExecutable: launch.executable,
    // Те же настройки, CLAUDE.md, навыки и хуки, что у Claude Code в терминале.
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: ATOX_SYSTEM_PROMPT },
    disallowedTools: HIDDEN_AGENT_TOOLS
  }
}

export const claudeDriver: AgentDriver = {
  agent: 'claude',

  catalog(launch) {
    return withIdleSession(launch, async (session) =>
      withDefaultEffort(toCatalog(await session.supportedModels()))
    )
  },

  commands(launch) {
    return withIdleSession(launch, async (session) => [
      ...(await session.supportedCommands())
        .filter(
          ({ name }) => !name.startsWith(INTERNAL_COMMAND_PREFIX) && !UNAVAILABLE_COMMANDS.has(name)
        )
        .map(({ name, description, argumentHint }): AgentCommand => ({
          name,
          description,
          ...(argumentHint && { argumentHint })
        })),
      ...ATOX_COMMANDS
    ])
  },

  async fallbackCommands(location) {
    return [...(await readClaudeCommandFiles(location)), ...ATOX_COMMANDS]
  },

  plugins(launch) {
    return withIdleSession(launch, readClaudePlugins)
  },

  skills(launch) {
    return withIdleSession(launch, readClaudeSkills)
  },

  mcpServers(launch) {
    return withIdleSession(launch, readClaudeMcpServers)
  },

  account(launch) {
    return withIdleSession(launch, async (session) => toIdentity(await session.accountInfo()))
  },

  signIn: startSignIn,

  signOut,

  start(options, events) {
    return new ClaudeSession(options, events)
  },

  limits(launch) {
    return withIdleSession(launch, readLimits)
  },

  context(launch, sessionId) {
    return withIdleSession(launch, readContext, sessionId)
  },

  async fork({ cwd }, sessionId) {
    return (await forkSession(sessionId, { dir: cwd })).sessionId
  }
}

type RateLimits = NonNullable<SDKControlGetUsageResponse['rate_limits']>

type RateLimitWindow = { utilization: number | null; resets_at: string | null }

/** Название окна лимита: полное — как в `/usage` Claude Code, короткое — для индикатора. */
interface LimitName {
  label: string
  shortLabel: string
  /** Окно считается отдельно для этой модели. */
  model?: string
}

/** Окно лимита подписки на 5 часов — «Current session» в `/usage` Claude Code. */
const SESSION_LIMIT: LimitName = { label: 'Current session', shortLabel: '5h' }

/** Окна лимитов в том порядке и с теми названиями, что у `/usage` в Claude Code. */
const LIMIT_WINDOWS: readonly (LimitName & { key: keyof RateLimits })[] = [
  { key: 'five_hour', ...SESSION_LIMIT },
  { key: 'seven_day', label: 'Current week (all models)', shortLabel: 'Week' },
  { key: 'seven_day_opus', label: 'Current week (Opus)', shortLabel: 'Opus week', model: 'Opus' },
  {
    key: 'seven_day_sonnet',
    label: 'Current week (Sonnet)',
    shortLabel: 'Sonnet week',
    model: 'Sonnet'
  }
]

/**
 * Пятичасовое окно, о котором Claude Code сообщил во время ответа (`rate_limit_event`):
 * доля 0–1 и сброс в секундах — как в заголовках ответов API.
 */
interface StreamedSessionLimit {
  utilization: number
  resetsAt?: number
}

/**
 * Лимиты подписки из тех же данных, что показывает `/usage` в Claude Code. Метод в SDK помечен
 * экспериментальным; разбор локальной истории (`behaviors`) не нужен и пропускается.
 * Пятичасового окна у подписки может не быть: тогда Anthropic не сообщает его ни здесь, ни
 * в заголовках ответов, и Claude Code его тоже не показывает. `streamed` — то же окно из
 * событий текущего разговора.
 */
async function readLimits(
  session: Query,
  streamed?: StreamedSessionLimit | null
): Promise<PlanLimit[]> {
  const usage = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
    skipBehaviors: true
  })
  const limits = usage.rate_limits_available ? usage.rate_limits : null
  if (!limits) {
    return []
  }
  const windows: [LimitName, RateLimitWindow | null | undefined][] = [
    ...LIMIT_WINDOWS.map(({ key, ...name }): [LimitName, RateLimitWindow | null | undefined] => [
      name,
      limits[key] as RateLimitWindow | null | undefined
    ]),
    ...(limits.model_scoped ?? []).map((window): [LimitName, RateLimitWindow] => [
      {
        label: `Current week (${window.display_name})`,
        shortLabel: `${window.display_name} week`,
        model: window.display_name
      },
      window
    ])
  ]
  return windows.flatMap(([name, window]): PlanLimit[] => {
    if (name === SESSION_LIMIT) {
      const session = sessionLimit(window, streamed)
      return session ? [session] : []
    }
    return window ? planLimit(name, window) : []
  })
}

/** Пятичасовое окно: из `/usage`, иначе из событий разговора; `null` — его сейчас нет. */
function sessionLimit(
  window: RateLimitWindow | null | undefined,
  streamed: StreamedSessionLimit | null | undefined
): PlanLimit | null {
  const [reported] = window ? planLimit(SESSION_LIMIT, window) : []
  if (reported) {
    return reported
  }
  if (streamed && (streamed.resetsAt === undefined || streamed.resetsAt * 1000 > Date.now())) {
    return {
      ...SESSION_LIMIT,
      percent: streamed.utilization * 100,
      ...(streamed.resetsAt !== undefined && { resetsAt: streamed.resetsAt * 1000 })
    }
  }
  return null
}

/** Окно лимита из ответа `/usage`; окно без процента Anthropic сейчас не сообщает. */
function planLimit(name: LimitName, window: RateLimitWindow): PlanLimit[] {
  if (window.utilization === null) {
    return []
  }
  const resetsAt = window.resets_at ? Date.parse(window.resets_at) : Number.NaN
  return [
    {
      ...name,
      percent: window.utilization,
      ...(Number.isFinite(resetsAt) && { resetsAt })
    }
  ]
}

/**
 * Пятичасовое окно из события о лимитах. Окна по отдельности Claude Code присылает в
 * `unifiedWindows` — поле есть в событиях, но не в типах SDK, поэтому читается осторожно.
 */
function streamedSessionLimit(info: SDKRateLimitInfo): StreamedSessionLimit | null {
  const unified = (info as { unifiedWindows?: unknown }).unifiedWindows
  const window =
    typeof unified === 'object' && unified !== null
      ? (unified as Record<string, unknown>)['five_hour']
      : undefined
  if (typeof window === 'object' && window !== null) {
    const { utilization, resetsAt } = window as Record<string, unknown>
    if (typeof utilization === 'number') {
      return { utilization, ...(typeof resetsAt === 'number' && { resetsAt }) }
    }
  }
  if (info.rateLimitType === 'five_hour' && typeof info.utilization === 'number') {
    return {
      utilization: info.utilization,
      ...(info.resetsAt !== undefined && { resetsAt: info.resetsAt })
    }
  }
  return null
}

/** Контекст по частям — без отчёта `/context` в виде таблиц для терминала. */
async function readContext(session: Query): Promise<ContextReport> {
  const context = await session.getContextUsage({ detail: 'summary' })
  return {
    used: context.totalTokens,
    limit: context.maxTokens,
    categories: context.categories
      .filter(({ kind, tokens }) => kind === 'used' && tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .map(({ name, tokens }) => ({ name, tokens }))
  }
}

/** Название тарифа для интерфейса: `max` — «Max». */
function planName(subscriptionType: string): string {
  return subscriptionType.charAt(0).toUpperCase() + subscriptionType.slice(1)
}

/** Источник входа, которым Claude Code сообщает, что входа нет. */
const NO_CREDENTIALS = 'none'

/** Аккаунт из ответа Claude Code; без почты, токена и ключа вход не выполнен. */
function toIdentity(info: AccountInfo): AccountIdentity | null {
  const hasCredentials = [info.tokenSource, info.apiKeySource].some(
    (source) => source !== undefined && source !== NO_CREDENTIALS
  )
  if (!info.email && !hasCredentials) {
    return null
  }
  return {
    ...(info.email && { email: info.email }),
    ...(info.subscriptionType && { plan: planName(info.subscriptionType) })
  }
}

/**
 * Начинает вход в аккаунт Claude: страница входа открывается в браузере, а когда человек
 * её пройдёт, `done` завершается.
 *
 * Браузер после «Authorize» возвращается на локальный адрес, который слушает сам процесс
 * Claude Code, начавший вход. Поэтому вход идёт в отдельном процессе: процесс чата закрывается
 * при смене модели или агента, и страница в браузере тогда падает — слушать больше некому.
 */
async function startSignIn(launch: AgentLaunch): Promise<AccountSignIn> {
  const input = new AsyncQueue<SDKUserMessage>()
  const login = query({ prompt: input, options: launchOptions(launch) })
  const close = (): void => {
    input.end()
    login.close()
  }
  try {
    const controls = login as unknown as AccountControls
    if (!controls.claudeAuthenticate || !controls.claudeOAuthWaitForCompletion) {
      throw new Error('This version of Claude Code cannot sign in from here.')
    }
    const { automaticUrl, manualUrl } = await withTimeout(controls.claudeAuthenticate(true))
    const url = automaticUrl ?? manualUrl
    if (!url) {
      throw new Error('Claude Code did not give a sign-in link.')
    }
    let cancel = (): void => undefined
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new Error('Sign-in was cancelled.'))
    })
    // Вход может занять минуты: он идёт, пока человек не закончит или не отменит его.
    const done = Promise.race([
      withTimeout(controls.claudeOAuthWaitForCompletion(), SIGN_IN_TIMEOUT_MS),
      cancelled
    ])
      .then(() => undefined)
      .finally(close)
    return {
      url,
      done,
      cancel: () => {
        cancel()
        close()
      }
    }
  } catch (error) {
    close()
    throw error
  }
}

const execFileAsync = promisify(execFile)

/** Выход из аккаунта делает сам Claude Code: он знает, где хранит вход — в связке ключей или в файле. */
async function signOut(launch: AgentLaunch): Promise<void> {
  await execFileAsync(launch.executable, ['auth', 'logout'], {
    cwd: launch.cwd,
    env: launch.env,
    timeout: SIGN_OUT_TIMEOUT_MS,
    windowsHide: true
  })
}

/** Сколько ждать, пока Claude Code удалит вход. */
const SIGN_OUT_TIMEOUT_MS = 30_000

/**
 * Спрашивает что-то у Claude Code без разговора: сессия без сообщений к модели не обращается,
 * а списки моделей и команд отдаёт сразу. Зависший Claude Code закрывается по таймауту.
 */
async function withIdleSession<T>(
  launch: AgentLaunch,
  read: (session: Query) => Promise<T>,
  sessionId?: string
): Promise<T> {
  const input = new AsyncQueue<SDKUserMessage>()
  const session = query({
    prompt: input,
    options: { ...launchOptions(launch), ...(sessionId && { resume: sessionId }) }
  })
  try {
    return await withTimeout(read(session))
  } finally {
    input.end()
    session.close()
  }
}

/** Сколько последних вызовов `Bash` и `Monitor` помнить, пока не известно, какой из них ушёл в фон. */
const BACKGROUND_CALLS_LIMIT = 50

/**
 * Команда вызова, который может уйти в фон: `Bash` (с `run_in_background` или отправленный в фон
 * позже) и `Monitor`. По ней агент запустит задачу заново после перезапуска Atox.
 */
function backgroundCommand(name: string, input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) {
    return undefined
  }
  const { command, ws } = input as { command?: unknown; ws?: { url?: unknown } }
  if ((name === 'Bash' || name === 'Monitor') && typeof command === 'string' && command.trim()) {
    return command
  }
  if (name === 'Monitor' && typeof ws?.url === 'string') {
    return `WebSocket ${ws.url}`
  }
  return undefined
}

/** Вид фоновой задачи по `task_type` Claude Code: `local_bash`, `local_agent`, `local_workflow`, мониторы. */
function backgroundTaskKind(taskType: string): BackgroundTaskKind {
  if (taskType === 'local_bash') {
    return 'shell'
  }
  if (taskType.endsWith('_agent')) {
    return 'agent'
  }
  if (taskType === 'local_workflow') {
    return 'workflow'
  }
  return taskType.includes('monitor') ? 'monitor' : 'other'
}

function isEffortLevel(value: string | undefined): value is EffortLevel {
  return EFFORT_LEVELS.some((level) => level === value)
}

/**
 * Эффорт, с которым Atox запускает Claude, если в чате его не выбрали: у всех моделей один.
 * Claude Code сам выбрал бы разный и нигде бы его не показал; так в меню видно, какой он.
 */
const DEFAULT_EFFORT: EffortLevel = 'high'

/** Отмечает эффорт по умолчанию у моделей, которые его поддерживают. */
function withDefaultEffort<Catalog extends { models: { efforts: string[] }[] }>(
  catalog: Catalog
): Catalog {
  return {
    ...catalog,
    models: catalog.models.map((model) =>
      model.efforts.includes(DEFAULT_EFFORT) ? { ...model, defaultEffort: DEFAULT_EFFORT } : model
    )
  }
}

class ClaudeSession implements AgentSession {
  readonly worksUnprompted = true
  private readonly input = new AsyncQueue<SDKUserMessage>()
  private readonly session: Query
  /** Вызовы инструментов по `tool_use_id`: их результат приходит отдельным сообщением. */
  private readonly tools = new Map<string, ToolItem>()
  /** Команды недавних вызовов `Bash` и `Monitor` по `tool_use_id`: какой из них ушёл в фон, скажет `task_started`. */
  private readonly backgroundCalls = new Map<string, string>()
  /** Команда и время запуска фоновых задач по `task_id`. */
  private readonly taskDetails = new Map<string, { command?: string; startedAt: number }>()
  /** Последний список фоновых задач: его присылают заново, когда о задаче стало известно больше. */
  private backgroundTasks: Omit<BackgroundTask, 'command' | 'startedAt'>[] = []
  /** Разрешения, вопросы и формы, на которые пользователь ещё не ответил. */
  private readonly requests: UserRequests
  /**
   * Блоки текста и рассуждений, которые уже появились в ленте, пока модель их печатала, —
   * по сообщениям модели, в порядке появления. Готовое сообщение Claude Code присылает по
   * одному блоку, и их номера не совпадают с номерами в потоке: блок находится по виду и порядку.
   */
  private readonly streamed = new Map<string, { id: string; kind: StreamedKind }[]>()
  /** Сообщение модели, части которого сейчас приходят потоком. */
  private streamingMessageId: string | null = null
  /** Пятичасовой лимит из последнего события о лимитах в этом разговоре. */
  private sessionLimit: StreamedSessionLimit | null = null
  /** Пользователь остановил ответ: ошибка прерванного хода — не ошибка. */
  private interrupted = false
  /** Запрос к API в этом ходе не прошёл вход: ошибка хода получит кнопку входа. */
  private authFailed = false
  /**
   * Последнее сжатие разговора в этом ответе: его элемент ленты обновляется по ходу, а итог
   * с числом токенов может прийти уже после статуса об успехе.
   */
  private compaction: CompactionItem | null = null
  /** Токены ответа на текущее сообщение: законченные сообщения модели и то, что пишется сейчас. */
  private readonly turnTokens = { finished: 0, message: 0, estimate: 0, reported: 0 }

  constructor(
    private readonly options: SessionOptions,
    private readonly events: SessionEvents
  ) {
    const { sessionId, selection } = options
    this.requests = new UserRequests(events)
    this.session = query({
      prompt: this.input,
      options: {
        ...launchOptions(options),
        ...(sessionId && { resume: sessionId }),
        ...(selection?.model && { model: selection.model }),
        // Эффорт не выбран — тот, что показан в меню как «по умолчанию».
        effort: isEffortLevel(selection?.effort) ? selection.effort : DEFAULT_EFFORT,
        // Режим «полный доступ», как у агента в терминале с пропуском разрешений.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        // Даже в режиме полного доступа инструмент может требовать подтверждения: например,
        // запись в боевую базу через MCP. Без этого обработчика Claude Code отклоняет такой
        // вызов сам, не спросив пользователя.
        canUseTool: (toolName, input, request) => this.canUseTool(toolName, input, request),
        // Без этого обработчика Claude Code отклоняет формы и ссылки MCP-серверов сам.
        onElicitation: (request, { signal }) => this.elicit(request, signal),
        // В панели у каждой фоновой задачи есть своя кнопка «стоп» (`stopTask`), поэтому «Стоп»
        // чата обрывает только ход и задачи не трогает. Без кнопки флаг включать нельзя:
        // зависшую задачу было бы нечем остановить.
        perTaskStopAffordance: true,
        extraArgs: {
          // Claude in Chrome: через SDK Claude Code поднимает его только с этим флагом. Нет
          // расширения или вход не через claude.ai — инструменты браузера просто не появятся.
          chrome: null,
          // Сообщения, пришедшие не от Atox (с телефона через Remote Control), Claude Code
          // возвращает повтором: так они видны в ленте. Свои повторы Atox узнаёт по `uuid`.
          'replay-user-messages': null
        }
      }
    })
    void this.consume()
  }

  send(text: string, images: readonly string[]): void {
    const command = images.length === 0 ? parseLocalCommand(text) : null
    if (command) {
      void this.runLocalCommand(command)
      return
    }
    this.interrupted = false
    this.turnMessage = null
    Object.assign(this.turnTokens, { finished: 0, message: 0, estimate: 0, reported: 0 })
    if (images.length === 0) {
      this.pushMessage(text)
      return
    }
    void userContent(text, images)
      .then((content) => this.pushMessage(content))
      .catch((error) => {
        this.reportError(`Could not attach the image. ${errorMessage(error)}`)
        this.events.turnFinished()
      })
  }

  /** Сообщение от Atox: его повтор потом узнаётся по `uuid` и в ленту второй раз не идёт. */
  private pushMessage(content: SDKUserMessage['message']['content']): void {
    const uuid = randomUUID()
    this.turnMessage = { uuid, waiting: false }
    this.sentMessages.add(uuid)
    if (this.sentMessages.size > MAX_SENT_MESSAGES) {
      const [oldest] = this.sentMessages
      if (oldest) {
        this.sentMessages.delete(oldest)
      }
    }
    this.input.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid
    })
  }

  /** Ссылка на этот разговор в приложении Claude, пока включён Remote Control. */
  private remoteUrl: string | null = null
  /** Просьба включить Remote Control, на которую Claude Code ещё не ответил. */
  private enablingRemoteControl: Promise<string> | null = null
  /** Идентификатор разговора Claude Code: по нему находится его запись. */
  private sessionId: string | null = null
  /** `uuid` сообщений, которые отправил Atox. */
  private readonly sentMessages = new Set<string>()
  /**
   * Сообщение, ответа на которое ждёт ход Atox. `waiting` — Claude Code поставил его в очередь
   * и ещё не взял: сейчас идёт чужой ход, например начатый им самим после перезапуска
   * (уведомление о фоновых задачах прежней сессии). Его конец — не конец хода Atox.
   */
  private turnMessage: { uuid: string; waiting: boolean } | null = null
  /** Сообщение с телефона, текст которого уже показан: ответ на него придерживать незачем. */
  private shownRemoteMessage: string | null = null
  /**
   * Claude Code взялся за сообщение не от Atox, а его текст ещё не пришёл: ответ на него
   * придерживается, чтобы в ленте встать под сообщением, а не над ним.
   */
  private remoteTurn: {
    uuid: string
    held: SDKMessage[]
    timer: ReturnType<typeof setTimeout>
  } | null = null

  private showCommandOutput(text: string, id: string = randomUUID()): void {
    this.events.item({ kind: 'assistant', id, text, commandOutput: true })
  }

  private chromeCommand: AbortController | undefined

  private async runLocalCommand(command: LocalCommand): Promise<void> {
    if (command.name === 'chrome') {
      const controller = new AbortController()
      this.chromeCommand?.abort()
      this.chromeCommand = controller
      try {
        await this.chooseChromeBrowser(command.reconnect, controller.signal)
      } catch (error) {
        if (!controller.signal.aborted) {
          this.showCommandOutput(errorMessage(error))
        }
      } finally {
        if (this.chromeCommand === controller) {
          this.chromeCommand = undefined
          if (!controller.signal.aborted) this.events.turnFinished()
        }
      }
      return
    }
    try {
      if (command.name === 'remote-control') {
        await this.toggleRemoteControl(command.off)
      } else {
        await this.signIn()
      }
    } catch (error) {
      this.reportError(errorMessage(error))
    } finally {
      this.events.turnFinished()
    }
  }

  private async chooseChromeBrowser(reconnect: boolean, signal: AbortSignal): Promise<void> {
    if (reconnect) {
      await reconnectChrome(this.session, signal)
      if (signal.aborted) return
    }
    const browsers = await listChromeBrowsers(this.session, signal)
    if (signal.aborted) return
    if (browsers.length === 0) {
      this.showCommandOutput('Claude Code found no connected browsers. Try `/chrome reconnect`.')
      return
    }
    const fieldId = 'browser'
    const answer = await this.requests.ask(
      {
        kind: 'question',
        title: 'Choose a browser for this chat',
        fields: [
          {
            id: fieldId,
            label: 'Browser',
            type: 'choice',
            required: true,
            options: browsers.map((browser) => ({
              value: browser.deviceId,
              label: browser.name,
              description: [
                typeof browser.osPlatform === 'string' ? browser.osPlatform : undefined,
                browser.onThisComputer === true ? 'This computer' : undefined,
                browser.inUse === true ? 'In use' : undefined
              ]
                .filter(Boolean)
                .join(' · ')
            }))
          }
        ]
      },
      signal
    )
    if (signal.aborted || !answer?.accepted) return
    const selected = browsers.find(({ deviceId }) => deviceId === answer.values?.[fieldId])
    if (!selected) return
    await selectChromeBrowser(this.session, selected.deviceId, signal)
    if (!signal.aborted) this.showCommandOutput('Browser selected.')
  }

  /**
   * `/remote-control` или его восстановление в новой сессии чата (`previousUrl` — ссылка, по
   * которой он работал в прежней). Восстановление по той же ссылке ничего не пишет в ленту:
   * для телефона чат не менялся, а сессии перезапускаются часто — после смены модели или
   * «Стопа», который агент не принял.
   */
  private async toggleRemoteControl(off: boolean, previousUrl?: string): Promise<void> {
    const controls = this.session as unknown as AccountControls
    if (!controls.enableRemoteControl) {
      throw new Error('This version of Claude Code has no Remote Control.')
    }
    if (off) {
      await controls.enableRemoteControl(false)
      this.remoteUrl = null
      this.events.remoteControlChanged(null)
      this.showCommandOutput('Remote Control is off.')
      return
    }
    // Восстановление и `/remote-control` в только что запущенной сессии включают его вместе:
    // Claude Code получает одну просьбу, оба ждут её ответа.
    const enable = controls.enableRemoteControl.bind(controls)
    const url =
      this.remoteUrl ??
      (await (this.enablingRemoteControl ??= this.enableRemoteControl(enable).finally(() => {
        this.enablingRemoteControl = null
      })))
    if (previousUrl === url) {
      return
    }
    const foreign = this.sessionId
      ? await namesAnotherAccount(this.options.env, this.sessionId).catch(() => null)
      : null
    this.showCommandOutput(
      `Remote Control is ${previousUrl ? 'back on with a new link' : 'on'}. Open this chat in ` +
        `the Claude app on your phone or at [${url}](${url}).` +
        (foreign
          ? ' Earlier messages stay on this computer: this chat was also used with another ' +
            'Claude account, and Claude Code does not share them. New messages sync both ways.'
          : '') +
        ` Run \`/remote-control off\` to turn it off.`
    )
  }

  private async enableRemoteControl(
    enable: NonNullable<AccountControls['enableRemoteControl']>
  ): Promise<string> {
    const response = await withTimeout(enable(true))
    if (!response?.session_url) {
      throw new Error('Remote Control did not start. It needs a Claude subscription.')
    }
    this.remoteUrl = response.session_url
    this.events.remoteControlChanged(this.remoteUrl)
    return this.remoteUrl
  }

  /** Сессию перезапустили, а в чате был включён Remote Control: он включается снова. */
  async restoreRemoteControl(previousUrl: string): Promise<void> {
    try {
      await this.toggleRemoteControl(false, previousUrl)
    } catch (error) {
      this.events.remoteControlChanged(null)
      this.reportError(`Remote Control did not turn back on. ${errorMessage(error)}`)
    }
  }

  /**
   * Вход в аккаунт Claude из чата (`/login` или кнопка под ошибкой входа): страница открывается
   * в браузере, итог дописывается в ту же запись.
   */
  async signIn(): Promise<void> {
    const { url, done } = await startSignIn(this.options)
    const id = randomUUID()
    this.options.openLink(url)
    this.showCommandOutput(
      `Finish signing in to Claude in your browser. ` +
        `If it did not open, use [this link](${url}).`,
      id
    )
    // Вход может занять минуты: чат уже свободен, а запись обновится, когда всё закончится.
    void done
      .then(() => {
        this.options.onAccountChanged()
        this.showCommandOutput('Signed in to Claude.', id)
      })
      .catch((error) => this.showCommandOutput(`Sign-in failed. ${errorMessage(error)}`, id))
  }

  async interrupt(): Promise<void> {
    if (this.chromeCommand) {
      this.chromeCommand.abort()
      this.chromeCommand = undefined
      // Менеджер завершит ход после того, как выставит таймер прерывания.
      queueMicrotask(() => this.events.turnFinished())
      return
    }
    this.interrupted = true
    this.requests.cancelAll()
    await this.session.interrupt()
  }

  async stopTask(taskId: string): Promise<void> {
    await this.session.stopTask(taskId)
  }

  /**
   * Повторный `initialize`: в ответ Claude Code сразу присылает `background_tasks_changed` со
   * всеми живыми задачами процесса, даже пустой. Пока агент ждёт ответа пользователя, запрос
   * не повторяется: Claude Code прислал бы те же разрешения заново.
   */
  async syncBackgroundTasks(): Promise<void> {
    if (this.requests.hasPending()) {
      return
    }
    await this.session.reinitialize()
  }

  answer(itemId: string, answer: RequestAnswer): void {
    this.requests.answer(itemId, answer)
  }

  limits(): Promise<PlanLimit[]> {
    return withTimeout(readLimits(this.session, this.sessionLimit))
  }

  context(): Promise<ContextReport> {
    return withTimeout(readContext(this.session))
  }

  close(): void {
    this.chromeCommand?.abort()
    this.requests.cancelAll()
    this.input.end()
    this.session.close()
  }

  /** Вызов, о котором Claude Code спрашивает пользователя: вопросы, план или разрешение. */
  private async canUseTool(
    toolName: string,
    input: Record<string, unknown>,
    { signal, title, displayName, description }: ApprovalRequest
  ): Promise<PermissionResult> {
    if (toolName === ASK_USER_QUESTION_TOOL) {
      return this.askQuestions(input, signal)
    }
    const answer = await this.requests.ask(
      {
        kind: 'approval',
        title:
          title ??
          (toolName === EXIT_PLAN_MODE_TOOL
            ? 'Approve the plan and let Claude start working?'
            : `Allow Claude to use ${displayName ?? toolLabel(toolName)}?`),
        ...(description && { description }),
        fields: approvalFields(input)
      },
      signal
    )
    return answer?.accepted
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: DENIED_MESSAGE }
  }

  /** Вопросы `AskUserQuestion`: ответы уходят Claude в поле `answers`, по тексту вопроса. */
  private async askQuestions(
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<PermissionResult> {
    const fields = questionFields(input)
    const answer = await this.requests.ask(
      { kind: 'question', title: 'Claude has a question', fields },
      signal
    )
    if (!answer?.accepted) {
      return { behavior: 'deny', message: DISMISSED_MESSAGE }
    }
    const answers = Object.fromEntries(
      fields.flatMap(({ id }) => {
        const value = answer.values?.[id]
        const text = Array.isArray(value) ? value.join(MULTIPLE_ANSWERS_SEPARATOR) : value
        return text === undefined || text === '' ? [] : [[id, String(text)]]
      })
    )
    return { behavior: 'allow', updatedInput: { ...input, answers } }
  }

  /** Форма или ссылка от MCP-сервера. */
  private async elicit(
    request: ElicitationRequest,
    signal: AbortSignal
  ): Promise<ElicitationResult> {
    const fields = request.mode === 'url' ? [] : elicitationFields(request.requestedSchema)
    const source = `From the ${request.serverName} MCP server`
    // Сервер просит только подтверждения — это разрешение, а не форма.
    const answer = await this.requests.ask(
      request.mode !== 'url' && fields.length === 0
        ? {
            kind: 'approval',
            title: request.title ?? request.message,
            description: request.description ?? (request.title ? request.message : source),
            fields: []
          }
        : {
            kind: 'question',
            title: request.message,
            description: source,
            ...(request.mode === 'url' && request.url && { url: request.url }),
            fields
          },
      signal
    )
    if (!answer) {
      return { action: 'cancel' }
    }
    if (!answer.accepted) {
      return { action: 'decline' }
    }
    return request.mode === 'url'
      ? { action: 'accept' }
      : { action: 'accept', content: elicitationContent(answer.values) }
  }

  private async consume(): Promise<void> {
    try {
      for await (const message of this.session) {
        this.receive(message)
      }
    } catch (error) {
      this.reportError(errorMessage(error))
    } finally {
      this.chromeCommand?.abort()
      this.requests.cancelAll()
      this.events.closed()
    }
  }

  /**
   * Сообщения Claude Code до разбора: повторы сообщений, ход по сообщению с телефона и
   * состояние связи Remote Control. Остальное — в `handle`.
   */
  private receive(message: SDKMessage): void {
    // Этих сообщений нет в типах SDK: их присылает Claude Code новее, чем SDK.
    const raw: unknown = message
    if (isCommandLifecycle(raw)) {
      const { command_uuid: uuid, state } = raw
      if (this.turnMessage?.uuid === uuid) {
        this.turnMessage.waiting = state === 'queued'
        // Сообщение сняли с очереди, так и не начав: ответа на него не будет.
        if (state === 'cancelled') {
          this.turnMessage = null
          this.events.turnFinished()
        }
      }
      if (
        state === 'started' &&
        !this.sentMessages.has(uuid) &&
        this.shownRemoteMessage !== uuid &&
        !this.remoteTurn
      ) {
        this.remoteTurn = {
          uuid,
          held: [],
          timer: setTimeout(() => this.releaseRemoteTurn(), REMOTE_MESSAGE_WAIT_MS)
        }
      } else if (state !== 'queued' && state !== 'started') {
        this.sentMessages.delete(uuid)
        if (this.remoteTurn?.uuid === uuid) {
          this.releaseRemoteTurn()
        }
      }
      return
    }
    if (message.type === 'user' && 'isReplay' in message && message.isReplay) {
      if (!this.sentMessages.has(message.uuid)) {
        const text = remoteMessageText(message.message.content)
        this.shownRemoteMessage = message.uuid
        if (text) {
          this.events.remoteMessage(text)
        }
      }
      if (this.remoteTurn?.uuid === message.uuid) {
        this.releaseRemoteTurn()
      }
      return
    }
    if (isBridgeState(raw)) {
      if (raw.state === 'failed' && this.remoteUrl) {
        this.remoteUrl = null
        this.events.remoteControlChanged(null)
        this.showCommandOutput(
          `Remote Control stopped${raw.detail ? `: ${raw.detail}` : ''}. ` +
            'Run `/remote-control` to turn it on again.'
        )
      }
      return
    }
    if (this.remoteTurn) {
      this.remoteTurn.held.push(message)
      return
    }
    this.handle(message)
  }

  /**
   * Закончился ли этим `result` ход Atox. Claude Code новее называет сообщения, которые ход
   * обработал; старее — нет, и тогда ход не закончился, только пока сообщение Atox в очереди.
   * После «Стопа» ход заканчивается любым `result`, как раньше: ждать сообщение незачем.
   */
  private endsTurn(result: SDKResultMessage): boolean {
    const own = this.turnMessage
    if (!own || this.interrupted) {
      return true
    }
    const named =
      result.user_message_uuids ?? (result.user_message_uuid ? [result.user_message_uuid] : null)
    return named && named.length > 0 ? named.includes(own.uuid) : !own.waiting
  }

  /** Текст сообщения с телефона пришёл или ждать его больше нечего: придержанное идёт дальше. */
  private releaseRemoteTurn(): void {
    const turn = this.remoteTurn
    if (!turn) {
      return
    }
    clearTimeout(turn.timer)
    this.remoteTurn = null
    for (const message of turn.held) {
      this.receive(message)
    }
  }

  private handle(message: SDKMessage): void {
    // Работа субагентов видна по вызову инструмента Task, их внутренние шаги в ленту не идут.
    if ('parent_tool_use_id' in message && message.parent_tool_use_id) {
      return
    }
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') {
          this.sessionId = message.session_id
          this.events.sessionStarted(message.session_id)
          void this.reportUsage()
        } else if (message.subtype === 'local_command_output') {
          this.events.item({
            kind: 'assistant',
            id: message.uuid,
            text: message.content,
            commandOutput: true
          })
        } else if (message.subtype === 'background_tasks_changed') {
          // Служебные задачи (наблюдатели за обновлениями) работой агента не считаются.
          this.backgroundTasks = message.tasks
            .filter(({ ambient }) => !ambient)
            .map(({ task_id, task_type, description }) => ({
              id: task_id,
              kind: backgroundTaskKind(task_type),
              description,
              stoppable: true
            }))
          this.reportBackgroundTasks()
        } else if (message.subtype === 'task_started') {
          this.noteTaskStarted(message.task_id, message.tool_use_id)
        } else if (message.subtype === 'status') {
          this.handleCompactionStatus(message)
        } else if (message.subtype === 'compact_boundary') {
          const { trigger, pre_tokens, post_tokens } = message.compact_metadata
          this.updateCompaction({
            status: 'done',
            trigger,
            tokensBefore: pre_tokens,
            ...(post_tokens !== undefined && { tokensAfter: post_tokens })
          })
          void this.reportUsage()
        }
        break
      case 'rate_limit_event':
        this.sessionLimit = streamedSessionLimit(message.rate_limit_info) ?? this.sessionLimit
        break
      case 'stream_event':
        this.handleStreamEvent(message.event)
        break
      case 'assistant':
        // Запрос к API не удался: текст ошибки придёт с концом хода (`result` с `is_error`)
        // и покажется ошибкой, а не репликой агента. Обрезанный по длине ответ — настоящий.
        if (message.error && message.error !== 'max_output_tokens') {
          // Текст ошибки входа бывает любым, а признак у сообщения точный: по нему под ошибкой
          // хода появится кнопка входа.
          if (message.error === 'authentication_failed') {
            this.authFailed = true
          }
          break
        }
        this.handleAssistantMessage(
          message.message.id,
          message.message.content,
          message.message.model === COMMAND_OUTPUT_MODEL
        )
        break
      case 'user':
        this.handleToolResults(message.message.content)
        break
      case 'result':
        if (message.subtype !== 'success' && !this.interrupted) {
          this.reportError(message.errors.join('\n') || 'Claude stopped with an error.')
        } else if (message.subtype === 'success' && message.is_error) {
          this.reportError(message.result || 'Claude stopped with an error.')
        }
        this.authFailed = false
        this.streamingMessageId = null
        this.streamed.clear()
        // Ответ закончился посреди сжатия (например, его остановили) — сжатие не состоялось.
        if (this.compaction?.status === 'running') {
          this.updateCompaction({ status: 'failed' })
        }
        this.compaction = null
        this.events.spent({
          input: message.usage.input_tokens,
          output: message.usage.output_tokens,
          cached:
            (message.usage.cache_read_input_tokens ?? 0) +
            (message.usage.cache_creation_input_tokens ?? 0)
        })
        // Закончился чужой ход: сообщение Atox он не обрабатывал, его ход ещё впереди.
        if (!this.endsTurn(message)) {
          break
        }
        this.turnMessage = null
        this.events.turnFinished()
        void this.reportUsage()
        break
    }
  }

  /**
   * Claude Code сообщает о сжатии статусом `compacting`, а итог — границей сжатия
   * (`compact_boundary`) или статусом с `compact_result`.
   */
  private handleCompactionStatus(message: Extract<SDKMessage, { subtype: 'status' }>): void {
    if (message.status === 'compacting') {
      // Новое сжатие — новый элемент; повтор статуса о том же сжатии ничего не меняет.
      if (this.compaction?.status !== 'running') {
        this.compaction = null
        this.updateCompaction({ status: 'running' })
      }
      return
    }
    if (message.compact_result === 'failed') {
      this.updateCompaction({
        status: 'failed',
        ...(message.compact_error && { error: message.compact_error })
      })
    } else if (message.compact_result === 'success' && this.compaction?.status === 'running') {
      this.updateCompaction({ status: 'done' })
      void this.reportUsage()
    }
  }

  /** Создаёт элемент ленты о сжатии или обновляет тот, что уже показан. */
  private updateCompaction(update: Omit<CompactionItem, 'kind' | 'id'>): void {
    const item: CompactionItem = {
      ...(this.compaction ?? { kind: 'compaction', id: randomUUID() }),
      ...update
    }
    this.compaction = item
    this.events.item(item)
  }

  private handleStreamEvent(event: Extract<SDKMessage, { type: 'stream_event' }>['event']): void {
    switch (event.type) {
      case 'message_start':
        this.streamingMessageId = event.message.id
        this.turnTokens.message = 0
        this.turnTokens.estimate = 0
        break
      case 'message_delta':
        this.turnTokens.message = event.usage.output_tokens
        this.reportTokens()
        break
      case 'message_stop': {
        const { message, estimate } = this.turnTokens
        this.turnTokens.finished += Math.max(message, estimate)
        this.turnTokens.message = 0
        this.turnTokens.estimate = 0
        break
      }
      case 'content_block_delta': {
        if (!this.streamingMessageId) {
          return
        }
        const messageId = this.streamingMessageId
        const id = blockId(messageId, event.index)
        this.estimateTokens(event.delta)
        if (event.delta.type === 'text_delta') {
          this.stream(messageId, id, 'assistant', event.delta.text)
        } else if (event.delta.type === 'thinking_delta') {
          this.stream(messageId, id, 'reasoning', event.delta.thinking)
        }
        break
      }
    }
  }

  private estimateTokens(
    delta: Extract<
      Extract<SDKMessage, { type: 'stream_event' }>['event'],
      { type: 'content_block_delta' }
    >['delta']
  ): void {
    const text =
      delta.type === 'text_delta'
        ? delta.text
        : delta.type === 'thinking_delta'
          ? delta.thinking
          : delta.type === 'input_json_delta'
            ? delta.partial_json
            : ''
    if (text) {
      this.turnTokens.estimate += text.length / CHARS_PER_TOKEN
      this.reportTokens()
    }
  }

  private reportTokens(): void {
    const { finished, message, estimate, reported } = this.turnTokens
    const total = Math.round(finished + Math.max(message, estimate))
    // Окно получает новое число, только когда оно изменилось, а не на каждый кусочек текста.
    if (total !== reported) {
      this.turnTokens.reported = total
      this.events.tokens(total)
    }
  }

  /** Часть текста, пока модель его печатает; первая часть создаёт элемент ленты. */
  private stream(messageId: string, id: string, kind: StreamedKind, delta: string): void {
    if (!delta) {
      return
    }
    const blocks = this.streamed.get(messageId) ?? []
    if (blocks.some((block) => block.id === id)) {
      this.events.delta(id, 'text', delta)
    } else {
      blocks.push({ id, kind })
      this.streamed.set(messageId, blocks)
      this.events.item({ kind, id, text: delta })
    }
  }

  /**
   * Элемент ленты для готового блока: тот, что уже появился в потоке, или новый, если
   * поток этот блок не показывал.
   */
  private takeStreamedId(messageId: string, kind: StreamedKind, fallback: string): string {
    const blocks = this.streamed.get(messageId)
    const index = blocks?.findIndex((block) => block.kind === kind) ?? -1
    if (!blocks || index < 0) {
      return fallback
    }
    const [block] = blocks.splice(index, 1)
    return block!.id
  }

  private handleAssistantMessage(
    messageId: string,
    content: Extract<SDKMessage, { type: 'assistant' }>['message']['content'],
    commandOutput: boolean
  ): void {
    for (const block of content) {
      // Без потока (например, у продолженной сессии) номер блока в сообщении неизвестен.
      const fallback = `${messageId}:${randomUUID()}`
      switch (block.type) {
        case 'text':
          if (block.text) {
            const id = this.takeStreamedId(messageId, 'assistant', fallback)
            this.events.item({
              kind: 'assistant',
              id,
              text: block.text,
              ...(commandOutput && { commandOutput })
            })
          }
          break
        case 'thinking':
          if (block.thinking) {
            const id = this.takeStreamedId(messageId, 'reasoning', fallback)
            this.events.item({ kind: 'reasoning', id, text: block.thinking })
          }
          break
        case 'tool_use':
        case 'server_tool_use':
        case 'mcp_tool_use': {
          const item: ToolItem = {
            kind: 'tool',
            id: block.id,
            name: block.name,
            ...describeTool(block.name, block.input, this.options.cwd),
            status: 'running'
          }
          this.tools.set(block.id, item)
          this.noteBackgroundCall(block.id, block.name, block.input)
          this.events.item(item)
          break
        }
      }
    }
  }

  /** Запоминает команду вызова, который может уйти в фон. */
  private noteBackgroundCall(toolUseId: string, name: string, input: unknown): void {
    const command = backgroundCommand(name, input)
    if (!command) {
      return
    }
    this.backgroundCalls.set(toolUseId, command)
    if (this.backgroundCalls.size > BACKGROUND_CALLS_LIMIT) {
      const oldest = this.backgroundCalls.keys().next().value
      if (oldest !== undefined) {
        this.backgroundCalls.delete(oldest)
      }
    }
  }

  /**
   * Задача запущена: её команда — у вызова, который её начал. Список задач мог прийти раньше
   * `task_started` — тогда его присылают заново, уже с командой.
   */
  private noteTaskStarted(taskId: string, toolUseId: string | undefined): void {
    const command = toolUseId ? this.backgroundCalls.get(toolUseId) : undefined
    if (toolUseId) {
      this.backgroundCalls.delete(toolUseId)
    }
    const startedAt = this.taskDetails.get(taskId)?.startedAt ?? Date.now()
    this.taskDetails.set(taskId, { ...(command && { command }), startedAt })
    if (command && this.backgroundTasks.some(({ id }) => id === taskId)) {
      this.reportBackgroundTasks()
    }
  }

  /** Список фоновых задач с их командами и временем запуска. */
  private reportBackgroundTasks(): void {
    const now = Date.now()
    const live = new Set(this.backgroundTasks.map(({ id }) => id))
    for (const taskId of this.taskDetails.keys()) {
      // Задачи, о которых пока знает только `task_started`, тоже помнятся: список придёт следом.
      if (!live.has(taskId) && now - this.taskDetails.get(taskId)!.startedAt > 60_000) {
        this.taskDetails.delete(taskId)
      }
    }
    this.events.backgroundTasks(
      this.backgroundTasks.map((task) => {
        let details = this.taskDetails.get(task.id)
        if (!details) {
          details = { startedAt: now }
          this.taskDetails.set(task.id, details)
        }
        return { ...task, ...details }
      })
    )
  }

  private handleToolResults(
    content: Extract<SDKMessage, { type: 'user' }>['message']['content']
  ): void {
    if (typeof content === 'string') {
      return
    }
    for (const block of content) {
      if (block.type !== 'tool_result') {
        continue
      }
      const item = this.tools.get(block.tool_use_id)
      if (item) {
        this.tools.delete(block.tool_use_id)
        this.events.item({
          ...item,
          status: block.is_error ? 'failed' : 'done',
          output: limitOutput(toolResultText(block.content))
        })
      }
    }
  }

  /** Заполненность контекста — то же, что показывает `/context`. */
  private async reportUsage(): Promise<void> {
    const context = await this.session.getContextUsage().catch(() => null)
    if (context) {
      this.events.usage({ context: { used: context.totalTokens, limit: context.maxTokens } })
    }
  }

  /** Ошибка входа получает кнопку «Sign in»: пользователь войдёт заново прямо из чата. */
  private reportError(message: string): void {
    const signIn = this.authFailed || isAuthError(message)
    this.events.item({
      kind: 'error',
      id: randomUUID(),
      message,
      ...(signIn && { action: 'sign-in' as const })
    })
  }
}

function blockId(messageId: string, index: number): string {
  return `${messageId}:${index}`
}

type ToolResultContent = Extract<
  Exclude<Extract<SDKMessage, { type: 'user' }>['message']['content'], string>[number],
  { type: 'tool_result' }
>['content']

function toolResultText(content: ToolResultContent): string {
  if (typeof content === 'string') {
    return content
  }
  return (content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
}

function stringField(input: unknown, key: string): string | undefined {
  if (typeof input === 'object' && input !== null) {
    const value = (input as Record<string, unknown>)[key]
    return typeof value === 'string' && value ? value : undefined
  }
  return undefined
}

/** Что показать в ленте о вызове инструмента Claude Code. */
function describeTool(
  name: string,
  input: unknown,
  cwd: string
): { tool: ToolKind; title: string } {
  const path = (key: string) => {
    const value = stringField(input, key)
    return value ? displayPath(value, cwd) : name
  }
  switch (name) {
    case 'Bash':
      return { tool: 'command', title: stringField(input, 'command') ?? name }
    case 'Read':
      return { tool: 'read', title: path('file_path') }
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
      return { tool: 'edit', title: path('file_path') }
    case 'NotebookEdit':
      return { tool: 'edit', title: path('notebook_path') }
    case 'Grep':
    case 'Glob':
      return { tool: 'search', title: stringField(input, 'pattern') ?? name }
    case 'WebFetch':
      return { tool: 'web', title: stringField(input, 'url') ?? name }
    case 'WebSearch':
      return { tool: 'web', title: stringField(input, 'query') ?? name }
    case 'Task':
    case 'Agent':
      return {
        tool: 'agent',
        title: stringField(input, 'description') ?? name
      }
    default:
      return { tool: 'other', title: describeMcpTool(name) }
  }
}

/** Инструменты MCP называются `mcp__сервер__инструмент`. */
function parseMcpTool(name: string): { server: string; tool: string } | null {
  const [prefix, server, ...tool] = name.split('__')
  return prefix === 'mcp' && server && tool.length > 0 ? { server, tool: tool.join('__') } : null
}

/** Вызов MCP в ленте — «сервер · инструмент». */
function describeMcpTool(name: string): string {
  const mcp = parseMcpTool(name)
  return mcp ? `${mcp.server} · ${mcp.tool}` : name
}

/** Инструмент в вопросе о разрешении: «sql write (granite-prod)». */
function toolLabel(name: string): string {
  const mcp = parseMcpTool(name)
  return mcp ? `${mcp.tool.replaceAll('_', ' ')} (${mcp.server})` : name
}

/** Вопросы `AskUserQuestion` как поля карточки; ответ Claude ждёт по тексту вопроса. */
function questionFields(input: Record<string, unknown>): InputField[] {
  const questions = Array.isArray(input['questions']) ? input['questions'] : []
  return questions.flatMap((question: unknown): InputField[] => {
    const text = stringField(question, 'question')
    if (!text) {
      return []
    }
    const record = question as Record<string, unknown>
    const options = Array.isArray(record['options']) ? record['options'] : []
    return [
      {
        id: text,
        label: stringField(question, 'header') ?? text,
        description: text,
        type: 'choice',
        options: options.flatMap((option: unknown) => {
          const label = stringField(option, 'label')
          const description = stringField(option, 'description')
          return label ? [{ value: label, label, ...(description && { description }) }] : []
        }),
        multiple: record['multiSelect'] === true,
        allowOther: true,
        required: true
      }
    ]
  })
}

/** Параметры вызова для карточки разрешения: строки как есть, остальное — JSON. */
function approvalFields(input: Record<string, unknown>): ApprovalField[] {
  return Object.entries(input).flatMap(([name, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    return text === undefined ? [] : [{ name, value: text }]
  })
}

/** Форматы картинок, которые Claude принимает прямо в сообщении. */
const IMAGE_MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
} as const

/** Больше этого картинку в сообщение не вложить: после base64 она превысит лимит API в 5 МБ. */
const MAX_INLINE_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4)

type UserContent = Exclude<Extract<SDKUserMessage['message'], { role: 'user' }>['content'], string>

/**
 * Текст и картинки сообщения. Картинку, которую нельзя вложить (большая или в другом
 * формате), Claude получает путём к файлу и откроет её сам.
 */
async function userContent(text: string, images: readonly string[]): Promise<UserContent> {
  const blocks: UserContent = []
  const notAttached: string[] = []
  for (const path of images) {
    const mediaType =
      IMAGE_MEDIA_TYPES[extname(path).toLowerCase() as keyof typeof IMAGE_MEDIA_TYPES]
    const data = mediaType ? await readFile(path) : null
    if (mediaType && data && data.length <= MAX_INLINE_IMAGE_BYTES) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: data.toString('base64') }
      })
    } else {
      notAttached.push(path)
    }
  }
  const fullText = [text, ...notAttached.map((path) => `[Image: ${path}]`)]
    .filter(Boolean)
    .join('\n')
  if (fullText) {
    blocks.push({ type: 'text', text: fullText })
  }
  return blocks
}
