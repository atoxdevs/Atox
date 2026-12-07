import type { ChromeOutcome } from '../conversations/types'

/**
 * Префикс инструментов Claude in Chrome в Claude Code: сервер называется `claude-in-chrome`,
 * и у сессии с `--chrome`, и у сервера, который даёт Atox.
 */
export const CHROME_TOOL_PREFIX = 'mcp__claude-in-chrome__'

/** Инструменты, которые только спрашивают о браузерах и вкладках, ничего в Chrome не делая. */
const ASKING_TOOLS: ReadonlySet<string> = new Set([
  'tabs_context_mcp',
  'list_connected_browsers',
  'select_browser',
  'switch_browser'
])

/** Ответ инструмента браузера, когда Claude Code не нашёл расширение. */
export function isChromeDisconnected(text: string | undefined): boolean {
  return text?.includes('Browser extension is not connected') ?? false
}

/**
 * Инструмент браузера, на который расширение не ответило за отведённое время: `undefined` —
 * ответ не об этом. Так Claude Code сообщает, что вызов дошёл до расширения, а ответа нет.
 */
export function unansweredTool(text: string | undefined): string | undefined {
  return text ? /The "([\w-]+)" tool did not respond in time/.exec(text)?.[1] : undefined
}

/** Чем кончился вызов инструмента браузера; `undefined` — это не инструмент браузера. */
export function chromeOutcome(
  toolName: string,
  input: unknown,
  text: string | undefined
): ChromeOutcome | undefined {
  if (!toolName.startsWith(CHROME_TOOL_PREFIX)) {
    return undefined
  }
  const tool = toolName.slice(CHROME_TOOL_PREFIX.length)
  const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const opensTab =
    tool === 'tabs_create_mcp' ||
    (tool === 'tabs_context_mcp' && args['createIfEmpty'] === true) ||
    (tool === 'navigate' && args['tabId'] === undefined)
  return {
    kind: isChromeDisconnected(text)
      ? 'disconnected'
      : unansweredTool(text) !== undefined
        ? 'unanswered'
        : 'answered',
    tool,
    acting: opensTab || !ASKING_TOOLS.has(tool),
    opensTab
  }
}
