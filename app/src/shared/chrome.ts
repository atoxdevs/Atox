/**
 * Состояние Claude in Chrome. Расширение Chrome подключается к Claude Code через облачный мост
 * claude.ai и видно только сессиям того аккаунта claude.ai, в который вошло само расширение.
 */
export interface ChromeStatus {
  /**
   * `checking` — Atox сейчас ищет расширение; `connected` — расширение ответило;
   * `disconnected` — ни один аккаунт Claude его не видит; `unavailable` — Claude Code не установлен.
   */
  state: 'checking' | 'connected' | 'disconnected' | 'unavailable'
  /**
   * Аккаунт Claude в Atox, через который браузер получают чаты остальных аккаунтов (последний
   * известный). `null` — расширение ещё ни разу не находили.
   */
  accountId: string | null
  /** Аккаунты Claude в Atox, которым расширение видно при последней проверке. */
  connectedAccounts: string[]
  /** Когда проверка закончилась последний раз, мс; `null` — ещё не проверяли. */
  checkedAt: number | null
}
