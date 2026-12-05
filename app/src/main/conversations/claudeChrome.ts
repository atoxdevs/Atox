import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult
} from '@modelcontextprotocol/sdk/types.js'
import type { ChromeRoute } from './types'

/**
 * Имя, под которым Claude Code узнаёт Claude in Chrome: инструменты `mcp__claude-in-chrome__*`,
 * свои инструкции для браузера и правила для этих инструментов. Так же его отдаёт чатам
 * приложение Claude.
 */
const SERVER_NAME = 'claude-in-chrome'

/** Подсказка всем сессиям: что делать, если браузер не ответил, — вместо догадок. */
const CHROME_HINT =
  'If a Claude in Chrome browser tool says the extension is not connected, call it once ' +
  'more (the extension reconnects within seconds); if it still fails, tell the user in one ' +
  'line to open Chrome with the Claude extension signed in and press Reconnect in Atox ' +
  'Settings → Chrome.'

/** Подсказка сессии, браузер которой работает через Atox. */
const RELAY_HINT =
  'In this chat the Claude in Chrome tab group is shared with other Atox chats: open your ' +
  'own tab with tabs_create_mcp and work only in tabs you opened.'

export interface ChromeLaunch {
  extraArgs: Record<string, null>
  mcpServers?: Record<string, McpServerConfig>
  /** Что добавить к системному промпту сессии. */
  prompt: string
  /** Сессия закрылась: её сервер браузера больше не нужен. */
  close(): Promise<void>
}

/**
 * Как сессии включить Claude in Chrome. Claude Code видит браузер через облако, только если
 * расширение Claude вошло в тот же claude.ai-аккаунт, что и он сам. Под этим аккаунтом
 * Claude Code поднимает браузер сам — с флагом `--chrome`. Под другим чат получает свой сервер
 * `claude-in-chrome` внутри Atox, а тот передаёт вызовы общему процессу Claude Code под
 * аккаунтом Chrome — как в приложении Claude, где Chrome работает под аккаунтом приложения.
 */
export function chromeLaunch(route: ChromeRoute | undefined): ChromeLaunch {
  if (route?.kind !== 'relay') {
    return { extraArgs: { chrome: null }, prompt: CHROME_HINT, close: async () => undefined }
  }
  const server = new McpServer(
    { name: SERVER_NAME, version: '1.0.0' },
    { capabilities: { tools: {} } }
  )
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await route.catalog()).tools
  }))
  server.server.setRequestHandler(
    CallToolRequestSchema,
    async (request): Promise<CallToolResult> => {
      try {
        return (await route.call(request.params)) as CallToolResult
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text:
                'Browser extension is not connected: Atox could not reach the Claude in ' +
                `Chrome server (${error instanceof Error ? error.message : String(error)}).`
            }
          ],
          isError: true
        }
      }
    }
  )
  return {
    extraArgs: {},
    mcpServers: { [SERVER_NAME]: { type: 'sdk', name: SERVER_NAME, instance: server } },
    prompt: `${RELAY_HINT} ${CHROME_HINT}`,
    close: () => server.close().catch(() => undefined)
  }
}

/** Ответ инструмента браузера, когда Claude Code не нашёл расширение. */
export function isChromeDisconnected(text: string): boolean {
  return text.startsWith('Browser extension is not connected')
}
