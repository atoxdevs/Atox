/**
 * Проверка, как Atox понимает ответы инструментов Claude in Chrome: какой ответ значит, что
 * расширение не найдено, какой — что оно на связи, но не открыло вкладку. По этому Atox
 * подсказывает агенту, что сказать пользователю. Запуск: `npm run check:chrome`.
 */
import assert from 'node:assert/strict'
import {
  chromeOutcome,
  isChromeDisconnected,
  unansweredTool
} from '../src/main/chrome/outcome.ts'

const TIMEOUT =
  'The "tabs_context_mcp" tool did not respond in time. If Chrome is on another computer, that ' +
  'computer may be closed or asleep.'
const DISCONNECTED =
  'Browser extension is not connected. Please ensure the Claude browser extension is installed ' +
  'and running (https://claude.ai/chrome), and that you are logged into claude.ai with the same ' +
  'account as Claude Code.'
const RELAY_DISCONNECTED =
  'Browser extension is not connected: Atox could not reach the Claude in Chrome server (spawn ENOENT).'

assert.equal(unansweredTool(TIMEOUT), 'tabs_context_mcp')
assert.equal(unansweredTool(`Error: ${TIMEOUT}`), 'tabs_context_mcp')
assert.equal(unansweredTool(DISCONNECTED), undefined)
assert.equal(unansweredTool(undefined), undefined)
assert.equal(isChromeDisconnected(DISCONNECTED), true)
assert.equal(isChromeDisconnected(RELAY_DISCONNECTED), true)
assert.equal(isChromeDisconnected(TIMEOUT), false)
assert.equal(isChromeDisconnected('Example Domain'), false)

// Не инструмент браузера — Atox его не разбирает.
assert.equal(chromeOutcome('Bash', {}, TIMEOUT), undefined)
assert.equal(chromeOutcome('mcp__other__navigate', {}, DISCONNECTED), undefined)

const tool = (name: string) => `mcp__claude-in-chrome__${name}`

// Открыть группу вкладок не удалось за отведённое время: расширение зависло.
assert.deepEqual(chromeOutcome(tool('tabs_context_mcp'), { createIfEmpty: true }, TIMEOUT), {
  kind: 'unanswered',
  tool: 'tabs_context_mcp',
  acting: true,
  opensTab: true
})
// Вопрос о вкладках ничего не открывает и ничего не делает.
assert.deepEqual(chromeOutcome(tool('tabs_context_mcp'), {}, 'No MCP tab groups found.'), {
  kind: 'answered',
  tool: 'tabs_context_mcp',
  acting: false,
  opensTab: false
})
assert.deepEqual(chromeOutcome(tool('tabs_create_mcp'), {}, DISCONNECTED), {
  kind: 'disconnected',
  tool: 'tabs_create_mcp',
  acting: true,
  opensTab: true
})
// navigate без вкладки сам открывает группу вкладок, с вкладкой — нет.
assert.equal(chromeOutcome(tool('navigate'), { url: 'example.com' }, 'ok')?.opensTab, true)
assert.equal(chromeOutcome(tool('navigate'), { url: 'example.com', tabId: 1 }, 'ok')?.opensTab, false)
// Долго грузящаяся страница — не зависшее расширение.
const slowPage = chromeOutcome(
  tool('get_page_text'),
  { tabId: 1 },
  'The "get_page_text" tool did not respond in time.'
)
assert.equal(slowPage?.kind, 'unanswered')
assert.equal(slowPage?.opensTab, false)
// Список браузеров даёт мост claude.ai, а не само расширение.
assert.equal(chromeOutcome(tool('list_connected_browsers'), {}, '[]')?.acting, false)

console.log('Claude in Chrome checks passed.')
