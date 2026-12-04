import type { Query } from '@anthropic-ai/claude-agent-sdk'
import { withTimeout } from './timeout'

const SERVER = 'claude-in-chrome'

interface ChromeBrowser {
  deviceId: string
  name: string
  osPlatform?: string
  onThisComputer?: boolean
  inUse?: boolean
}

// The local SDK query uses this control request internally but has no public MCP call method.
interface ChromeControls {
  request?(request: {
    subtype: 'mcp_call'
    tool: string
    arguments: Record<string, string>
    result_not_for_model: true
  }): Promise<{ response?: { isError?: boolean; content?: { type: string; text?: string }[] } }>
}

async function assertChromeAvailable(session: Query): Promise<void> {
  const servers = await withTimeout(session.mcpServerStatus())
  const server = servers.find(({ name }) => name === SERVER)
  // Match the built-in server installed by --chrome. A project can reuse its name.
  if (
    server?.scope !== 'dynamic' ||
    server.config?.type !== 'stdio' ||
    server.config.args?.length !== 1 ||
    server.config.args[0] !== '--claude-in-chrome-mcp' ||
    server.status === 'disabled'
  ) {
    throw new Error('Claude in Chrome is unavailable in this chat.')
  }
}

export async function listChromeBrowsers(
  session: Query,
  signal: AbortSignal
): Promise<ChromeBrowser[]> {
  const text = await callChrome(session, signal, 'list_connected_browsers', {})
  const browsers: unknown = JSON.parse(text)
  if (!Array.isArray(browsers)) {
    throw new Error('Claude Code returned an invalid browser list.')
  }
  return browsers.filter(
    (browser): browser is ChromeBrowser =>
      typeof browser?.deviceId === 'string' &&
      browser.deviceId.length > 0 &&
      typeof browser.name === 'string'
  )
}

export async function selectChromeBrowser(
  session: Query,
  deviceId: string,
  signal: AbortSignal
): Promise<void> {
  await callChrome(session, signal, 'select_browser', { deviceId })
}

async function callChrome(
  session: Query,
  signal: AbortSignal,
  tool: 'list_connected_browsers' | 'select_browser',
  args: Record<string, string>
): Promise<string> {
  const controls = session as Query & ChromeControls
  if (typeof controls.request !== 'function') {
    throw new Error('This version of Claude Code does not support browser selection in Atox.')
  }
  await assertChromeAvailable(session)
  signal.throwIfAborted()
  const { response } = await withTimeout(
    controls.request({
      subtype: 'mcp_call',
      tool: `mcp__${SERVER}__${tool}`,
      arguments: args,
      result_not_for_model: true
    })
  )
  const text = response?.content?.find((part) => part.type === 'text')?.text
  if (response?.isError || !text) {
    throw new Error(
      tool === 'list_connected_browsers'
        ? 'Claude Code could not list its connected browsers. Try `/chrome reconnect`.'
        : 'Claude Code could not select that browser. Run `/chrome` to refresh the list.'
    )
  }
  return text
}

export async function reconnectChrome(session: Query, signal: AbortSignal): Promise<void> {
  await assertChromeAvailable(session)
  signal.throwIfAborted()
  await withTimeout(session.reconnectMcpServer(SERVER))
}
