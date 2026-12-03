import { app, BrowserWindow } from 'electron'
import type { ConversationManager } from './conversations/manager'
import { confirm, describeWorkingAgents } from './dialogs'
import { handleQuit } from './quitSequence'
import type { TerminalManager } from './terminals'

interface Flushable {
  flush(): Promise<void>
}

export interface QuitHandling {
  /** Пользователь отказался выходить в окне подтверждения. */
  onQuitCancelled(listener: () => void): void
}

interface QuitHandlingOptions {
  conversations: ConversationManager
  terminals: TerminalManager
  /** Хранилища, чьи записи на диск нужно дождаться перед выходом. */
  stores: Flushable[]
}

/**
 * Выход из приложения: подтверждение, если в чатах работают агенты, их остановка вместе
 * с оболочками терминалов и ожидание записи данных на диск.
 */
export function setupQuitHandling({
  conversations,
  terminals,
  stores
}: QuitHandlingOptions): QuitHandling {
  const cancelListeners = new Set<() => void>()

  const { confirmQuit: quitNow } = handleQuit(app, {
    working: () => conversations.runningChatIds().length,
    confirm: confirmQuit,
    cancelled: () => cancelListeners.forEach((listener) => listener()),
    tearDown: () => {
      conversations.closeAll()
      terminals.killAll()
    },
    flush: () => Promise.all(stores.map((store) => store.flush())).then(() => undefined)
  })

  // Ctrl+C в терминале, из которого запущен Atox, и остановка процесса — явная команда выйти, без вопросов.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, quitNow)
  }

  return { onQuitCancelled: (listener) => cancelListeners.add(listener) }
}

function confirmQuit(working: number): Promise<boolean> {
  const location = working === 1 ? 'in a chat' : `in ${working} chats`
  return confirm(BrowserWindow.getFocusedWindow(), {
    message: 'Quit Atox?',
    detail: `${describeWorkingAgents(working, location, 'Quitting')} The work resumes on its own when you open Atox again.`,
    confirmLabel: 'Quit'
  })
}
