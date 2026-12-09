import { join } from 'node:path'
import { systemPreferences, utilityProcess, type UtilityProcess, type WebContents } from 'electron'
import {
  type VoiceFailure,
  type VoiceLanguage,
  type VoiceSetup,
  type VoiceTranscript
} from '../../shared/voice'
import { IpcChannel } from '../../shared/api'
import { DownloadCancelled, requiredModels, totalSize, VoiceModelStore } from './models'
import type { DictationModels, WorkerReply, WorkerRequest } from './protocol'

/** Модели занимают больше гигабайта памяти: без записей они выгружаются через это время. */
const IDLE_UNLOAD_MS = 10 * 60_000
/** Процесс распознавания запускается за доли секунды; дольше — с ним что-то не так. */
const PROBE_TIMEOUT_MS = 30_000

/**
 * Слова, которые Whisper без подсказки пишет по-русски («пул реквест», «откаунт»): в речи
 * разработчика они звучат часто.
 */
const DEVELOPER_TERMS = [
  'pull request',
  'commit',
  'branch',
  'merge',
  'rebase',
  'deploy',
  'release',
  'issue',
  'review',
  'usage',
  'account',
  'Claude',
  'Codex',
  'GitHub',
  'Atox'
]

export interface VoiceServiceEvents {
  setup(setup: VoiceSetup): void
}

interface EngineProbe {
  gpu: boolean
  error?: string
}

interface ActiveDictation {
  sessionId: string
  sender: WebContents
}

/**
 * Голосовой ввод в главном процессе: модели на диске, разрешение на микрофон и процесс
 * распознавания. Записывает звук окно, а распознаёт отдельный процесс; одна запись за раз.
 */
export class VoiceService {
  private readonly store: VoiceModelStore
  private worker: UtilityProcess | null = null
  private engine: Promise<EngineProbe> | null = null
  private probeWaiters: Array<(probe: EngineProbe) => void> = []
  private setupState: VoiceSetup | null = null
  private active: ActiveDictation | null = null
  private idleTimer: NodeJS.Timeout | null = null

  constructor(
    directory: string,
    private readonly events: VoiceServiceEvents,
    private readonly language: () => VoiceLanguage
  ) {
    this.store = new VoiceModelStore(directory)
  }

  /** Что с моделями сейчас. */
  async setup(): Promise<VoiceSetup> {
    if (this.store.downloading && this.setupState) {
      return this.setupState
    }
    const engine = await this.probe()
    const models = requiredModels(engine.gpu)
    const size = totalSize(models)
    if (engine.error) {
      return this.publish({
        state: 'failed',
        message: `The speech engine does not start on this computer: ${engine.error}`,
        size
      })
    }
    const installed = await this.store.installed(models)
    if (installed) {
      return this.publish({ state: 'ready', size })
    }
    if (this.setupState?.state === 'failed') {
      return this.setupState
    }
    return this.publish({ state: 'missing', size })
  }

  /** Качает модели; прогресс приходит событиями `setup`. */
  async download(): Promise<void> {
    const engine = await this.probe()
    if (engine.error) {
      throw new Error(`The speech engine does not start on this computer: ${engine.error}`)
    }
    const models = requiredModels(engine.gpu)
    const size = totalSize(models)
    try {
      await this.store.ensure(models, (state) => this.publish(state))
      this.publish({ state: 'ready', size })
    } catch (error) {
      if (error instanceof DownloadCancelled) {
        this.setupState = null
        await this.setup()
        return
      }
      this.publish({ state: 'failed', message: messageOf(error), size })
      throw error
    }
  }

  cancelDownload(): void {
    this.store.cancel()
  }

  async removeModels(): Promise<void> {
    this.stopWorker()
    await this.store.remove()
    this.setupState = null
    await this.setup()
  }

  /**
   * Разрешение на микрофон. На macOS система спрашивает человека один раз; отказ меняется
   * только в системных настройках.
   */
  async microphoneAccess(): Promise<boolean> {
    if (process.platform !== 'darwin') {
      return true
    }
    const status = systemPreferences.getMediaAccessStatus('microphone')
    if (status === 'granted') {
      return true
    }
    if (status === 'not-determined') {
      return systemPreferences.askForMediaAccess('microphone')
    }
    return false
  }

  /** Модели готовы — загрузить их, пока человек тянется к клавише. */
  async warm(): Promise<void> {
    const paths = await this.modelPaths()
    if (paths) {
      this.post({ type: 'warm', paths: Object.values(paths).filter((path) => path !== null) })
      this.touch()
    }
  }

  async start(sender: WebContents, sessionId: string, vocabulary: readonly string[]): Promise<void> {
    const models = await this.modelPaths()
    if (!models) {
      throw new Error('Download the speech models first.')
    }
    if (this.active) {
      // Одна запись за раз: начатая в другом окне обрывает прежнюю, и то окно об этом узнаёт.
      const previous = this.active.sessionId
      this.post({ type: 'cancel', sessionId: previous })
      this.fail(previous, 'dictation started in another window.')
    }
    this.active = { sessionId, sender }
    this.post({
      type: 'start',
      sessionId,
      models,
      language: this.language(),
      vocabulary: [...new Set([...DEVELOPER_TERMS, ...vocabulary.filter((word) => word.trim())])]
    })
    this.touch()
  }

  audio(sessionId: string, pcm: Float32Array): void {
    if (this.active?.sessionId === sessionId) {
      this.post({ type: 'audio', sessionId, pcm })
    }
  }

  stop(sessionId: string): void {
    if (this.active?.sessionId === sessionId) {
      this.post({ type: 'stop', sessionId })
    }
  }

  cancel(sessionId: string): void {
    if (this.active?.sessionId === sessionId) {
      this.post({ type: 'cancel', sessionId })
      this.active = null
      this.touch()
    }
  }

  dispose(): void {
    this.store.cancel()
    this.stopWorker()
  }

  private async modelPaths(): Promise<DictationModels | null> {
    const engine = await this.probe()
    if (engine.error) {
      return null
    }
    const installed = await this.store.installed(requiredModels(engine.gpu))
    if (!installed?.preview || !installed.vad) {
      return null
    }
    return { preview: installed.preview, final: installed.final ?? null, vad: installed.vad }
  }

  /**
   * Запускается ли движок и есть ли видеокарта: спрашивается у процесса распознавания. Удачный
   * ответ запоминается; сбой — нет, следующая попытка спросит снова.
   */
  private probe(): Promise<EngineProbe> {
    if (!this.engine) {
      const engine = new Promise<EngineProbe>((resolve) => {
        const timer = setTimeout(
          () => finish({ gpu: false, error: 'it did not answer in time' }),
          PROBE_TIMEOUT_MS
        )
        const finish = (probe: EngineProbe): void => {
          clearTimeout(timer)
          if (probe.error && this.engine === engine) {
            this.engine = null
          }
          resolve(probe)
        }
        this.probeWaiters.push(finish)
        this.post({ type: 'probe' })
      })
      this.engine = engine
    }
    return this.engine
  }

  private publish(setup: VoiceSetup): VoiceSetup {
    this.setupState = setup
    this.events.setup(setup)
    return setup
  }

  private post(request: WorkerRequest): void {
    this.ensureWorker().postMessage(request)
  }

  private ensureWorker(): UtilityProcess {
    if (this.worker) {
      return this.worker
    }
    const worker = utilityProcess.fork(join(__dirname, 'voiceWorker.js'), [], {
      serviceName: 'Atox Voice',
      stdio: 'pipe'
    })
    worker.stdout?.on('data', (chunk: Buffer) => console.log(`[voice] ${chunk.toString().trimEnd()}`))
    worker.stderr?.on('data', (chunk: Buffer) => console.error(`[voice] ${chunk.toString().trimEnd()}`))
    worker.on('message', (reply: WorkerReply) => this.receive(reply))
    worker.on('exit', (code) => {
      if (this.worker !== worker) {
        return
      }
      this.worker = null
      for (const waiter of this.probeWaiters.splice(0)) {
        waiter({ gpu: false, error: crashMessage(code) })
      }
      // Выгрузка по простою — не сбой; упавший посреди записи процесс — сбой.
      if (this.active) {
        this.fail(this.active.sessionId, crashMessage(code))
      }
    })
    this.worker = worker
    return worker
  }

  private receive(reply: WorkerReply): void {
    switch (reply.type) {
      case 'probe':
        if (reply.error) {
          console.error('Voice: the speech engine did not start', reply.error)
        }
        for (const waiter of this.probeWaiters.splice(0)) {
          waiter({ gpu: reply.gpu, ...(reply.error && { error: reply.error }) })
        }
        return
      case 'transcript': {
        const { active } = this
        if (active?.sessionId !== reply.sessionId) {
          return
        }
        if (reply.final) {
          this.active = null
          this.touch()
        }
        const transcript: VoiceTranscript = {
          sessionId: reply.sessionId,
          text: reply.text,
          final: reply.final
        }
        sendTo(active.sender, IpcChannel.VoiceTranscript, transcript)
        return
      }
      case 'error':
        this.fail(reply.sessionId, reply.message)
        return
    }
  }

  private fail(sessionId: string, message: string): void {
    const { active } = this
    if (active?.sessionId !== sessionId) {
      return
    }
    this.active = null
    this.touch()
    const failure: VoiceFailure = { sessionId, message }
    sendTo(active.sender, IpcChannel.VoiceFailure, failure)
  }

  /** Отсчёт простоя: без записей процесс с моделями завершается и освобождает память. */
  private touch(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
    }
    this.idleTimer = setTimeout(() => {
      if (!this.active) {
        this.stopWorker()
      }
    }, IDLE_UNLOAD_MS)
    this.idleTimer.unref()
  }

  private stopWorker(): void {
    const { worker } = this
    this.worker = null
    worker?.kill()
    // Модели удалили посреди записи: окно не ждёт итога от остановленного процесса.
    if (this.active) {
      this.fail(this.active.sessionId, 'the speech models were removed.')
    }
    for (const waiter of this.probeWaiters.splice(0)) {
      waiter({ gpu: false, error: 'the speech engine was stopped' })
    }
  }
}

function sendTo(sender: WebContents, channel: string, payload: unknown): void {
  if (!sender.isDestroyed()) {
    sender.send(channel, payload)
  }
}

function crashMessage(code: number): string {
  const base = `The speech engine stopped unexpectedly (code ${code}).`
  return process.platform === 'win32'
    ? `${base} Install the latest Microsoft Visual C++ Redistributable (x64) and try again.`
    : base
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
