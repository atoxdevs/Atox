import { app, BrowserWindow } from 'electron'
import type { ConversationManager } from './conversations/manager'
import { confirm, describeWorkingAgents } from './dialogs'
import { describeBackgroundJobs, handleQuit, type QuitWork } from './quitSequence'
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
    working: () => ({
      chats: conversations.runningChatIds().length,
      backgroundJobs: conversations.backgroundJobCount()
    }),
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

function confirmQuit({ chats, backgroundJobs }: QuitWork): Promise<boolean> {
  const location = chats === 1 ? 'in a chat' : `in ${chats} chats`
  const detail = [
    chats > 0 && describeWorkingAgents(chats, location, 'Quitting'),
    describeBackgroundJobs(backgroundJobs),
    chats > 0 && 'The work resumes on its own when you open Atox again.'
  ]
    .filter(Boolean)
    .join(' ')
  return confirm(BrowserWindow.getFocusedWindow(), {
    message: 'Quit Atox?',
    detail,
    confirmLabel: 'Quit'
  })
}
