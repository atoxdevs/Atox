import { app, net } from 'electron'
import { httpRequest } from './httpRequest'

/**
 * Куда стучаться, чтобы узнать, есть ли интернет. `net.isOnline()` видит только сетевой
 * интерфейс: если интернет пропал за роутером, он по-прежнему говорит «есть». Любой ответ
 * любого из адресов значит, что сеть есть; адресов несколько, чтобы сбой одного сервиса не
 * выглядел как пропавшая сеть.
 */
const PROBE_URLS = [
  'https://api.anthropic.com/',
  'https://api.openai.com/',
  'https://www.apple.com/library/test/success.html'
]

/** Сколько ждать ответа: дольше — сети, по сути, нет. */
const PROBE_TIMEOUT_MS = 5_000

/** Только в разработке: адрес вместо настоящих, чтобы проверить, как Atox ждёт сеть. */
const DEV_PROBE_VARIABLE = 'ATOX_DEV_NETWORK_PROBE_URL'

let probing: Promise<boolean> | null = null

/** Есть ли сейчас интернет. Одновременные вопросы получают ответ одной проверки. */
export function hasNetwork(): Promise<boolean> {
  if (!net.isOnline()) {
    return Promise.resolve(false)
  }
  if (probing) {
    return probing
  }
  const override = app.isPackaged ? undefined : process.env[DEV_PROBE_VARIABLE]
  const urls = override ? [override] : PROBE_URLS
  // `httpRequest`, а не `net.fetch`: промис `net.fetch` на странный код ответа не завершается
  // никогда, и проверка сети висела бы вечно — а с ней и все ходы, которые ждут сети.
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // Срок на всю проверку, а не только на запросы: ответ «сети нет» приходит в любом случае.
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error('The network check timed out'))
      resolve(false)
    }, PROBE_TIMEOUT_MS)
  })
  const answer = Promise.any(
    urls.map((url) =>
      httpRequest(url, { method: 'HEAD', cache: 'no-store', signal: controller.signal })
    )
  ).then(
    () => true,
    () => false
  )
  probing = Promise.race([answer, deadline]).finally(() => {
    clearTimeout(timer)
    controller.abort()
    probing = null
  })
  return probing
}
