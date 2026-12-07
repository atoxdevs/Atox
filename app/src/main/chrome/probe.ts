import { homedir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { AgentLaunch } from '../conversations/types'
import { isChromeDisconnected, unansweredTool } from './outcome'

/** Аргумент, с которым программа Claude Code работает как сервер Claude in Chrome. */
const SERVER_ARGUMENT = '--claude-in-chrome-mcp'

/**
 * Сколько ждать ответа о браузерах. Не найдя расширение, Claude Code ждёт его ещё десять
 * секунд: столько он даёт браузеру переподключиться к мосту claude.ai.
 */
const PROBE_TIMEOUT_MS = 30_000

/** Инструменты сервера Claude in Chrome — для чатов, которым браузер даёт Atox. */
export interface ChromeCatalog {
  tools: Tool[]
}

/**
 * Сколько ждать, пока само расширение ответит на вопрос о вкладках. Список браузеров даёт мост
 * claude.ai, а этот вопрос доходит до расширения в Chrome: обычно ответ приходит за секунду.
 */
const ANSWER_TIMEOUT_MS = 20_000

export interface ChromeProbe {
  /** Мост claude.ai видит расширение этого аккаунта. */
  connected: boolean
  /** Само расширение ответило на вопрос о вкладках; нет — оно на связи, но не отвечает. */
  responding?: boolean
  /** Инструменты сервера; нет — сервер не ответил на их список. */
  catalog?: ChromeCatalog
}

/**
 * Запускает сервер Claude in Chrome — отдельный процесс Claude Code под аккаунтом из `launch`.
 * `env` добавляется к окружению аккаунта.
 */
export async function startChromeServer(
  launch: AgentLaunch,
  env: Record<string, string> = {}
): Promise<Client> {
  const client = new Client({ name: 'atox', version: '1.0.0' })
  await client.connect(
    new StdioClientTransport({
      command: launch.executable,
      args: [SERVER_ARGUMENT],
      cwd: homedir(),
      env: { ...launch.env, ...env },
      stderr: 'ignore'
    })
  )
  return client
}

/**
 * Видит ли аккаунт Claude Code из `launch` расширение Chrome. Claude Code подключается к нему
 * через мост claude.ai, а там расширение видно только аккаунту, в который оно вошло. Atox
 * спрашивает сервер Claude in Chrome о подключённых браузерах — без модели и без токенов.
 */
export async function probeChrome(launch: AgentLaunch): Promise<ChromeProbe> {
  let client: Client
  try {
    client = await startChromeServer(launch)
  } catch {
    return { connected: false }
  }
  try {
    const listed = await client.listTools(undefined, { timeout: PROBE_TIMEOUT_MS }).catch(() => null)
    const catalog = listed && listed.tools.length > 0 ? { tools: listed.tools } : undefined
    const result = await client
      .callTool({ name: 'list_connected_browsers', arguments: {} }, undefined, {
        timeout: PROBE_TIMEOUT_MS
      })
      .catch(() => null)
    const connected = hasBrowsers(result)
    // Вопрос о вкладках без createIfEmpty ничего в Chrome не открывает.
    const responding =
      connected &&
      (await client
        .callTool({ name: 'tabs_context_mcp', arguments: { createIfEmpty: false } }, undefined, {
          timeout: ANSWER_TIMEOUT_MS
        })
        .then((answer) => {
          const text = resultText(answer)
          return text !== undefined && !isChromeDisconnected(text) && !unansweredTool(text)
        })
        .catch(() => false))
    return { connected, responding, ...(catalog && { catalog }) }
  } finally {
    await client.close().catch(() => undefined)
  }
}

/** Ответ `list_connected_browsers` — список браузеров в JSON; без расширения там текст ошибки. */
function hasBrowsers(result: unknown): boolean {
  const text = resultText(result)
  if (!text) {
    return false
  }
  try {
    const browsers: unknown = JSON.parse(text)
    return Array.isArray(browsers) && browsers.length > 0
  } catch {
    return false
  }
}

/** Первый текст в ответе инструмента. */
export function resultText(result: unknown): string | undefined {
  const content = (result as { content?: { type?: string; text?: string }[] } | null)?.content
  return content?.find((part) => part.type === 'text')?.text
}
