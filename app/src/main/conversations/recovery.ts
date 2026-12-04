/** Пауза перед первой попыткой продолжить оборвавшийся ход; дальше она удваивается. */
const FIRST_RETRY_DELAY_MS = 2_000

/** Дольше этого между попытками не ждут: сервер может вернуться в любую минуту. */
const MAX_RETRY_DELAY_MS = 60_000

/**
 * Сколько всего ждать между попытками, пока сеть есть, а ход всё равно не продолжается
 * (сервер перегружен, процесс агента падает). Время без сети сюда не входит: его ждут сколько
 * угодно — ход продолжится, как только сеть вернётся.
 */
export const RECOVERY_BUDGET_MS = 10 * 60_000

/** Пауза перед попыткой `attempt` (с нуля): 2 с, 4 с, 8 с… но не больше минуты. */
export function recoveryDelay(attempt: number): number {
  return Math.min(FIRST_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS)
}

/** Сколько попыток укладывается в `RECOVERY_BUDGET_MS`: столько их показывают в ленте. */
export const RECOVERY_ATTEMPTS = (() => {
  let attempts = 0
  for (let spent = 0; spent < RECOVERY_BUDGET_MS; attempts++) {
    spent += recoveryDelay(attempts)
  }
  return attempts
})()

/** Как часто проверять, вернулась ли сеть, пока её нет. */
export const NETWORK_CHECK_INTERVAL_MS = 3_000

/**
 * Что получает агент, когда ход продолжается после обрыва, если он уже начал отвечать:
 * исходное сообщение у него в разговоре, и второй раз его отправлять нельзя.
 */
export const CONTINUE_PROMPT =
  'The connection dropped in the middle of your previous reply, so it was cut off. ' +
  'Continue from where you stopped. Do not redo steps that already finished.'

/** То же после перезапуска Atox: агента остановили вместе с приложением. */
export const RESTART_CONTINUE_PROMPT =
  'Atox was restarted in the middle of your previous reply, so it was cut off. ' +
  'Continue from where you stopped. Do not redo steps that already finished.'

/**
 * Сообщение ушло агенту, но Atox перезапустился раньше, чем агент начал отвечать: дошло оно
 * или нет, неизвестно. Агент получает его ещё раз с пояснением и сам видит, было ли оно выше.
 */
export function restartResendPrompt(message: string): string {
  return (
    'Atox was restarted right after sending you the message below, before you replied. ' +
    'If the same message is already in this conversation, it is that one: work on it once, ' +
    'do not treat this as a second request.\n\n' +
    message
  )
}

/** Фоновая задача, которую остановил перезапуск Atox, — как её видит агент в просьбе перезапустить. */
export interface StoppedBackgroundJob {
  kind: string
  description: string
  command?: string
  cwd: string
  startedAt: number
}

/** Чем задача была запущена, если не командой в фоне: так агент запустит её тем же. */
const JOB_TOOLS: Record<string, string> = { monitor: 'Monitor', agent: 'subagent', workflow: 'workflow' }

function formatStartTime(startedAt: number, now: number): string {
  const date = new Date(startedAt)
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (new Date(now).toDateString() === date.toDateString()) {
    return time
  }
  return `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${time}`
}

/**
 * Просьба к агенту после перезапуска Atox: его фоновые задачи остановлены, и запустить нужные
 * из них снова может только он — он знает, зачем они шли и что с ними делать дальше.
 */
export function backgroundRestartPrompt(
  jobs: readonly StoppedBackgroundJob[],
  now = Date.now()
): string {
  const directories = new Set(jobs.map(({ cwd }) => cwd))
  const shared = directories.size === 1 ? [...directories][0] : undefined
  const lines = jobs.map(({ kind, description, command, cwd, startedAt }) => {
    const details = [`started ${formatStartTime(startedAt, now)}`]
    const tool = JOB_TOOLS[kind]
    if (tool) {
      details.unshift(tool)
    }
    if (!shared) {
      details.push(`in ${cwd}`)
    }
    const title = description.trim() || 'Background task'
    const script = command?.trim()
    if (script?.includes('\n')) {
      return `• ${title} (${details.join(', ')}):\n\`\`\`\n${script}\n\`\`\``
    }
    return `• ${title}${script ? ` — \`${script}\`` : ''} (${details.join(', ')})`
  })
  return (
    'Atox restarted and your background jobs were stopped' +
    (shared ? ` (working directory ${shared})` : '') +
    ':\n' +
    lines.join('\n') +
    '\n\nRestart the ones that are still needed (with run_in_background, as before): a job that ' +
    'was cut off before it finished usually still is. First check whether any already produced ' +
    'their results (output files, CI status), then continue what you were doing. If none is ' +
    'still needed, just say so briefly.'
  )
}

/** То же сообщением от Atox, когда агент ничего не делал: оно уходит отдельным ходом. */
export function backgroundRestartMessage(
  jobs: readonly StoppedBackgroundJob[],
  now = Date.now()
): string {
  return `[Atox] ${backgroundRestartPrompt(jobs, now)}`
}

/**
 * Просьба перезапустить фоновые задачи вместе с тем, что агент получает, продолжая оборванный
 * ход: одно сообщение, а не два подряд.
 */
export function withBackgroundRestart(
  text: string,
  jobs: readonly StoppedBackgroundJob[],
  now = Date.now()
): string {
  return `${backgroundRestartMessage(jobs, now)}\n\n${text}`
}

/** Обрыв связи, перегруженный сервер или упавший процесс агента: повтор может помочь. */
const TRANSIENT_ERROR =
  /network|connection|socket|ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|timed out|timeout|fetch failed|stream disconnected|error sending request|overloaded|server error|service unavailable|bad gateway|gateway timeout|\b50[0234]\b|\b529\b|process exited|exited with code|terminated|SIGKILL|SIGTERM/i

/**
 * Явные признаки обрыва сети: с ними ошибка временная, даже если в тексте попалось
 * «not found» или «invalid» — например, «getaddrinfo ENOTFOUND: host not found».
 */
const NETWORK_FAILURE =
  /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EPIPE|socket hang up|fetch failed|network (?:error|is unreachable|request failed)|connection (?:error|reset|refused|closed|lost|timed out)|stream disconnected|error sending request|overloaded|service unavailable|bad gateway|gateway timeout|\b50[234]\b|\b529\b/i

/**
 * Ошибки, которые повтор не исправит: нет входа, кончились лимиты или деньги. Они побеждают
 * всегда — «rate limit» тоже бывает с кодом 5xx в тексте.
 */
const PERMANENT_ERROR =
  /log ?in|sign(?:ed)? ?in|\bauth(?:entication|ori[sz]ation|_error)?\b|oauth|api.?key|unauthori[sz]ed|forbidden|\b40[13]\b|\b429\b|quota|usage limit|rate.?limit|billing|credit balance|payment|subscription|insufficient/i

/**
 * Признаки неверного запроса. Сами по себе тоже не лечатся повтором, но слишком общие: если в
 * том же тексте явный обрыв сети, решает он.
 */
const INVALID_REQUEST = /not found|invalid|\b40[04]\b/i

/** Ошибка хода, после которой его стоит продолжить самим, а не показывать пользователю. */
export function isTransientError(message: string): boolean {
  if (!TRANSIENT_ERROR.test(message) || PERMANENT_ERROR.test(message)) {
    return false
  }
  return !INVALID_REQUEST.test(message) || NETWORK_FAILURE.test(message)
}
