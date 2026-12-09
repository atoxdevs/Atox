import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { VOICE_MODELS, type VoiceModelFile, type VoiceModelRole, type VoiceSetup } from '../../shared/voice'
import { httpRequest } from '../httpRequest'

/** Сколько раз подряд докачивать файл после обрыва, прежде чем сдаться. */
const MAX_ATTEMPTS = 8
/** Пауза перед повтором растёт с каждой попыткой: сеть могла пропасть на минуту. */
const RETRY_DELAY_MS = 1_500
/** Прогресс отправляется в окно не чаще этого: иначе тысячи сообщений в секунду. */
const PROGRESS_INTERVAL_MS = 200

/** Модели, которые нужны на этом компьютере: без видеокарты Turbo слишком медленный. */
export function requiredModels(gpu: boolean): VoiceModelFile[] {
  return VOICE_MODELS.filter(({ role }) => gpu || role !== 'final')
}

export function totalSize(models: readonly VoiceModelFile[]): number {
  return models.reduce((sum, { size }) => sum + size, 0)
}

/**
 * Модели распознавания в данных Atox. Файл качается в `.part` рядом, после обрыва — с того
 * места, где оборвался, и только после проверки sha256 получает своё имя: недокачанная или
 * испорченная модель никогда не загружается.
 */
export class VoiceModelStore {
  private download: Promise<void> | null = null
  private controller: AbortController | null = null

  constructor(private readonly directory: string) {}

  pathOf(model: VoiceModelFile): string {
    return join(this.directory, model.filename)
  }

  /** Пути готовых моделей по назначению; модели нет на диске — `null`. */
  async installed(models: readonly VoiceModelFile[]): Promise<Partial<Record<VoiceModelRole, string>> | null> {
    const paths: Partial<Record<VoiceModelRole, string>> = {}
    for (const model of models) {
      const size = await fileSize(this.pathOf(model))
      if (size !== model.size) {
        return null
      }
      paths[model.role] = this.pathOf(model)
    }
    return paths
  }

  get downloading(): boolean {
    return this.download !== null
  }

  /**
   * Качает недостающие модели. Второй вызов, пока идёт первый, ждёт его же. `onProgress`
   * получает сумму по всем файлам.
   */
  ensure(models: readonly VoiceModelFile[], onProgress: (setup: VoiceSetup) => void): Promise<void> {
    this.download ??= this.fetchAll(models, onProgress).finally(() => {
      this.download = null
      this.controller = null
    })
    return this.download
  }

  cancel(): void {
    this.controller?.abort(new DownloadCancelled())
  }

  /** Удаляет все модели, в том числе недокачанные. */
  async remove(): Promise<void> {
    this.cancel()
    await this.download?.catch(() => undefined)
    await rm(this.directory, { recursive: true, force: true })
  }

  private async fetchAll(
    models: readonly VoiceModelFile[],
    onProgress: (setup: VoiceSetup) => void
  ): Promise<void> {
    await mkdir(this.directory, { recursive: true })
    const controller = new AbortController()
    this.controller = controller
    const size = totalSize(models)
    const received = new Map<string, number>()
    let reportedAt = 0
    const report = (force = false): void => {
      const now = Date.now()
      if (force || now - reportedAt >= PROGRESS_INTERVAL_MS) {
        reportedAt = now
        const done = [...received.values()].reduce((sum, value) => sum + value, 0)
        onProgress({ state: 'downloading', received: done, size })
      }
    }
    for (const model of models) {
      received.set(model.filename, (await fileSize(this.pathOf(model))) === model.size ? model.size : 0)
    }
    report(true)
    for (const model of models) {
      if (received.get(model.filename) === model.size) {
        continue
      }
      await this.fetchModel(model, controller.signal, (bytes) => {
        received.set(model.filename, bytes)
        report()
      })
    }
    report(true)
  }

  private async fetchModel(
    model: VoiceModelFile,
    signal: AbortSignal,
    onBytes: (bytes: number) => void
  ): Promise<void> {
    const part = `${this.pathOf(model)}.part`
    for (let attempt = 1; ; attempt++) {
      try {
        await this.fetchRange(model, part, signal, onBytes)
        break
      } catch (error) {
        if (signal.aborted || attempt >= MAX_ATTEMPTS || error instanceof CorruptDownload) {
          throw signal.aborted ? signal.reason : error
        }
        await delay(RETRY_DELAY_MS * attempt, signal)
      }
    }
    if ((await sha256(part)) !== model.sha256) {
      await rm(part, { force: true })
      throw new CorruptDownload(`${model.name} was damaged while downloading. Try again.`)
    }
    await rename(part, this.pathOf(model))
  }

  /** Докачивает `.part` с того места, где он кончается. */
  private async fetchRange(
    model: VoiceModelFile,
    part: string,
    signal: AbortSignal,
    onBytes: (bytes: number) => void
  ): Promise<void> {
    let offset = await fileSize(part)
    if (offset > model.size) {
      await rm(part, { force: true })
      offset = 0
    }
    if (offset === model.size) {
      return
    }
    onBytes(offset)
    const response = await httpRequest(model.url, {
      signal,
      cache: 'no-store',
      headers: offset > 0 ? { Range: `bytes=${offset}-` } : {}
    })
    // Сервер не умеет продолжать с середины — файл качается заново.
    const resumed = response.status === 206
    if (!response.ok || !response.body) {
      throw new Error(`Could not download ${model.name}: HTTP ${response.status}`)
    }
    if (!resumed) {
      offset = 0
    }
    let bytes = offset
    const body = Readable.fromWeb(response.body as WebReadableStream<Uint8Array>)
    body.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      onBytes(bytes)
    })
    await pipeline(body, createWriteStream(part, { flags: resumed ? 'a' : 'w' }), { signal })
    if (bytes !== model.size) {
      throw new Error(`The download of ${model.name} was cut off`)
    }
  }
}

/** Загрузку отменил человек: это не ошибка, о которой нужно сообщать. */
export class DownloadCancelled extends Error {
  constructor() {
    super('The download was cancelled')
    this.name = 'DownloadCancelled'
  }
}

/** Скачанный файл не совпал с ожидаемым: повторять с того же места бессмысленно. */
class CorruptDownload extends Error {}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer)
  }
  return hash.digest('hex')
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true }
    )
  })
}
