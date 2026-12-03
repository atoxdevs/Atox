import { app, net } from 'electron'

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
  const override = app.isPackaged ? undefined : process.env[DEV_PROBE_VARIABLE]
  const urls = override ? [override] : PROBE_URLS
  probing ??= Promise.any(
    urls.map((url) =>
      net.fetch(url, {
        method: 'HEAD',
        cache: 'no-store',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
    )
  )
    .then(
      () => true,
      () => false
    )
    .finally(() => {
      probing = null
    })
  return probing
}
