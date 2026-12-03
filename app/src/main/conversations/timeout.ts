/**
 * Сколько ждать ответа на служебный вопрос к агенту: список моделей, команд, плагинов,
 * скиллов, серверов MCP, лимиты и контекст. Обычно агент отвечает за секунды; дольше —
 * он завис, например на сервере MCP, который не отвечает. Срок — с запасом над тем, сколько
 * Atox сам ждёт запуска серверов MCP (`MCP_STARTUP_TIMEOUT_MS`).
 */
export const SERVICE_TIMEOUT_MS = 30_000

/**
 * Результат `work`, но не дольше `ms`: потом — ошибка. Остановить зависшую работу (закрыть
 * процесс агента) должен вызывающий.
 */
export function withTimeout<T>(
  work: Promise<T>,
  ms: number = SERVICE_TIMEOUT_MS,
  message = 'The agent did not respond in time.'
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Сколько ждать, пока Atox готовит запуск агента: ищет его программу, читает окружение
 * оболочки (сама она ждёт не дольше 10 с, а с перечитыванием — 20 с), готовит папку аккаунта
 * и токен GitHub. Дольше — что-то зависло: сообщение получает ошибку, а не крутится вечно.
 */
export const LAUNCH_TIMEOUT_MS = 60_000
