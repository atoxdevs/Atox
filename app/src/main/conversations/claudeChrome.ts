import type {
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
  McpServerConfig
} from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult
} from '@modelcontextprotocol/sdk/types.js'
import { CHROME_TOOL_PREFIX, chromeOutcome } from '../chrome/outcome'
import type { ChromeOutcome, ChromeRoute } from './types'

/**
 * Имя, под которым Claude Code узнаёт Claude in Chrome: инструменты `mcp__claude-in-chrome__*`,
 * свои инструкции для браузера и правила для этих инструментов. Так же его отдаёт чатам
 * приложение Claude.
 */
const SERVER_NAME = 'claude-in-chrome'

/** Подсказка всем сессиям: что делать, если браузер не ответил, — вместо догадок. */
const CHROME_HINT =
  'If a Claude in Chrome browser tool fails, Atox adds a note starting with "Atox:" to the ' +
  'result that says what is wrong and what to tell the user: follow it. Without such a note, ' +
  'if the tool says the extension is not connected, call it once more (the extension ' +
  'reconnects within seconds); if it still fails, tell the user in one line to open Chrome ' +
  'with the Claude extension signed in and press Reconnect in Atox Settings → Chrome. ' +
  'When closing tabs, close the ones you opened with tabs_create_mcp before the first tab of ' +
  'the group (the one tabs_context_mcp opened): the extension drops the group when its first ' +
  'tab closes while others remain, and those tabs can then no longer be closed.'

/** Подсказка сессии, браузер которой работает через Atox. */
const RELAY_HINT =
  'In this chat the Claude in Chrome tab group is shared with other Atox chats: open your ' +
  'own tab with tabs_create_mcp and work only in tabs you opened.'

export interface ChromeLaunch {
  extraArgs: Record<string, null>
  mcpServers?: Record<string, McpServerConfig>
  /** Хуки, которыми Atox узнаёт, отвечает ли браузер, и подсказывает агенту, что делать. */
  hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>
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
export function chromeLaunch(
  route: ChromeRoute | undefined,
  onResult?: (outcome: ChromeOutcome) => string | undefined
): ChromeLaunch {
  const hooks = chromeHooks(onResult)
  if (route?.kind !== 'relay') {
    return {
      extraArgs: { chrome: null },
      hooks,
      prompt: CHROME_HINT,
      close: async () => undefined
    }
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
    hooks,
    prompt: `${RELAY_HINT} ${CHROME_HINT}`,
    close: () => server.close().catch(() => undefined)
  }
}

/**
 * Хуки после инструментов браузера: Atox узнаёт из ответа, работает ли расширение, и, если нет,
 * добавляет к ответу точную подсказку агенту. Своё сообщение Claude Code о том, что расширение
 * не ответило, не знает ни аккаунтов Atox, ни того, что помогает в этом случае.
 */
function chromeHooks(
  onResult: ((outcome: ChromeOutcome) => string | undefined) | undefined
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  if (!onResult) {
    return {}
  }
  const hook = async (input: HookInput): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== 'PostToolUse' && input.hook_event_name !== 'PostToolUseFailure') {
      return {}
    }
    const text =
      input.hook_event_name === 'PostToolUse' ? responseText(input.tool_response) : input.error
    const outcome = chromeOutcome(input.tool_name, input.tool_input, text)
    const hint = outcome && onResult(outcome)
    return hint
      ? { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: hint } }
      : {}
  }
  const matchers = [{ matcher: `${CHROME_TOOL_PREFIX}.*`, hooks: [hook] }]
  return { PostToolUse: matchers, PostToolUseFailure: matchers }
}

/** Текст ответа инструмента MCP: строка, список частей или объект с `content`. */
function responseText(response: unknown): string | undefined {
  if (typeof response === 'string') {
    return response
  }
  if (Array.isArray(response)) {
    for (const part of response) {
      const text = responseText(part)
      if (text !== undefined) {
        return text
      }
    }
    return undefined
  }
  if (typeof response === 'object' && response !== null) {
    const { text, content } = response as { text?: unknown; content?: unknown }
    return typeof text === 'string' ? text : responseText(content)
  }
  return undefined
}
