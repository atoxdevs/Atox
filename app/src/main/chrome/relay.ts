import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { CallToolRequest } from '@modelcontextprotocol/sdk/types.js'
import type { AgentLaunch } from '../conversations/types'
import { isChromeDisconnected } from './outcome'
import { resultText, startChromeServer } from './probe'

/** Сервер браузера без вызовов столько времени останавливается: процесс Claude Code не бесплатен. */
const IDLE_TIMEOUT_MS = 15 * 60_000

/**
 * Сколько ждать ответа инструмента браузера. Свой предел на вызов ставит сам Claude Code, а
 * этот лишь не даёт обрывать долгие действия раньше него: по умолчанию клиент MCP ждёт минуту.
 */
const TOOL_CALL_TIMEOUT_MS = 30 * 60_000

/**
 * Пауза перед повтором вызова, когда мост не нашёл расширение: оно переподключается к мосту
 * claude.ai, и в эти секунды Claude Code его не видит.
 */
const RECONNECT_RETRY_MS = 2_000

/**
 * Инструменты, которые создают и закрывают группу вкладок. Отдельный сервер Claude in Chrome
 * держит одну группу на всех, и два таких вызова сразу создают две группы, а вкладки одной
 * теряются: они идут по очереди.
 */
const TAB_GROUP_TOOLS: ReadonlySet<string> = new Set([
  'tabs_context_mcp',
  'tabs_create_mcp',
  'tabs_close_mcp'
])

/**
 * Atox запускает чаты с полным доступом: Claude Code в этом режиме сам передаёт своему серверу
 * Chrome эту переменную, и браузер не спрашивает разрешения на каждый сайт.
 */
const PERMISSION_MODE = { CLAUDE_CHROME_PERMISSION_MODE: 'skip_all_permission_checks' }

/**
 * Сервер Claude in Chrome под аккаунтом Chrome — один на все чаты, которые получают браузер
 * через Atox. Отдельные серверы на каждый чат всё равно делят одну группу вкладок (сессии у
 * такого сервера нет), а сотня чатов держала бы сотню процессов Claude Code. Процесс
 * запускается при первом вызове и останавливается, когда браузер долго не нужен.
 */
export class ChromeRelayHub {
  private client: Promise<Client> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private calls = 0
  /** Очередь вызовов, меняющих группу вкладок. */
  private tabGroupQueue: Promise<unknown> = Promise.resolve()
  private closed = false

  constructor(private readonly launch: () => Promise<AgentLaunch>) {}

  /** Передаёт вызов инструмента серверу браузера и возвращает его ответ. */
  call(params: CallToolRequest['params']): Promise<unknown> {
    if (!TAB_GROUP_TOOLS.has(params.name)) {
      return this.forward(params)
    }
    const result = this.tabGroupQueue.then(() => this.forward(params))
    this.tabGroupQueue = result.catch(() => undefined)
    return result
  }

  close(): void {
    this.closed = true
    this.stopServer()
  }

  private async forward(params: CallToolRequest['params']): Promise<unknown> {
    this.calls++
    this.clearIdle()
    try {
      const call = async () =>
        (await this.server()).callTool(params, undefined, { timeout: TOOL_CALL_TIMEOUT_MS })
      const result = await call()
      if (!isChromeDisconnected(resultText(result))) {
        return result
      }
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_RETRY_MS))
      return await call()
    } finally {
      this.calls--
      this.scheduleIdle()
    }
  }

  private server(): Promise<Client> {
    if (this.closed) {
      return Promise.reject(new Error('Atox is closing.'))
    }
    if (this.client) {
      return this.client
    }
    const started = this.launch().then((launch) => startChromeServer(launch, PERMISSION_MODE))
    this.client = started
    started.then(
      (client) => {
        client.onclose = () => {
          // Следующий вызов инструмента запустит процесс заново.
          if (this.client === started) {
            this.client = null
          }
        }
        if (this.closed || this.client !== started) {
          void client.close()
        }
      },
      () => {
        if (this.client === started) {
          this.client = null
        }
      }
    )
    return started
  }

  private scheduleIdle(): void {
    if (this.calls === 0 && this.client && !this.idleTimer) {
      this.idleTimer = setTimeout(() => this.stopServer(), IDLE_TIMEOUT_MS)
    }
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private stopServer(): void {
    this.clearIdle()
    const client = this.client
    this.client = null
    void client?.then((started) => started.close()).catch(() => undefined)
  }
}
