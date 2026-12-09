/**
 * Процесс распознавания речи (Electron `utilityProcess`). Нативный движок `transcribe-cpp`
 * работает здесь, а не в главном процессе: если он упадёт, Atox продолжит работать, а диктовка
 * сообщит об ошибке.
 *
 * Whisper не умеет потоковое распознавание, поэтому текст «в реальном времени» собирается так:
 * Silero VAD делит звук на фразы по паузам; текущую фразу быстрая модель перераспознаёт каждые
 * ~0.3 с — это черновик, который человек видит, пока говорит; законченную фразу точная модель
 * распознаёт ещё раз, и её текст заменяет черновик.
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import type { Session, TranscribeModel, VadSession } from 'transcribe-cpp'
import { VOICE_SAMPLE_RATE, type VoiceLanguage } from '../../shared/voice'
import type { WorkerReply, WorkerRequest } from './protocol'

type Engine = typeof import('transcribe-cpp')

/** Доля кадра, начиная с которой Silero считает его речью. */
const SPEECH_THRESHOLD = 0.5
/** Пауза, после которой фраза считается законченной и уходит точной модели. */
const PAUSE_MS = 700
/** Звук перед первой речью, который остаётся во фразе: без него теряется начало слова. */
const PREROLL_SAMPLES = 0.3 * VOICE_SAMPLE_RATE
/** Whisper слышит 30 с за раз: фраза длиннее закрывается сама, на ближайшем кадре. */
const MAX_PHRASE_SAMPLES = 25 * VOICE_SAMPLE_RATE
/** Сколько нового звука нужно, чтобы снова перераспознать черновик. */
const PREVIEW_STEP_SAMPLES = 0.3 * VOICE_SAMPLE_RATE
/** Фраза, в которой речи меньше этого, — щелчок или вздох: Whisper выдумал бы по ней текст. */
const MIN_SPEECH_SAMPLES = 0.25 * VOICE_SAMPLE_RATE
/**
 * Точная модель переписывает фразу за секунду-две; дольше — движок завис. Тогда остаётся
 * черновик, а процесс после итога завершается: следующая запись начнётся в новом.
 */
const ACCURATE_TIMEOUT_MS = 20_000
/** Сколько ждать, пока итог уйдёт в главный процесс, прежде чем завершить зависший. */
const EXIT_DELAY_MS = 500

/**
 * Что Whisper пишет на тишине и шуме: титры из роликов, на которых он учился. Такая «фраза»
 * целиком выбрасывается.
 */
const HALLUCINATIONS = [
  'продолжение следует',
  'субтитры сделал dimatorzok',
  'субтитры создавал dimatorzok',
  'редактор субтитров а.семкин корректор а.егорова',
  'спасибо за просмотр',
  'thank you for watching',
  'thanks for watching',
  'you'
]

const resolveFromHere = createRequire(__filename)
const port = process.parentPort

let engine: Promise<Engine> | null = null
/** Движок не ответил вовремя: процесс завершится, как только запись получит итог. */
let stalled = false
const loaded = new Map<string, Promise<TranscribeModel>>()

/**
 * Нативная библиотека движка лежит рядом с приложением, а не внутри asar: загрузить её
 * из архива нельзя. Путь указывается движку явно через `TRANSCRIBE_LIBRARY`.
 */
function loadEngine(): Promise<Engine> {
  engine ??= (async () => {
    if (!process.env['TRANSCRIBE_LIBRARY']) {
      const library = findLibrary()
      if (library) {
        process.env['TRANSCRIBE_LIBRARY'] = library
      }
    }
    return import('transcribe-cpp')
  })()
  return engine
}

function findLibrary(): string | null {
  const packages: Record<string, { name: string; library: string }[]> = {
    darwin: [
      { name: `darwin-${process.arch}-metal`, library: 'libtranscribe.dylib' },
      { name: `darwin-${process.arch}-cpu`, library: 'libtranscribe.dylib' }
    ],
    win32: [{ name: `win32-${process.arch}-cpu-vulkan`, library: 'transcribe.dll' }],
    linux: [{ name: `linux-${process.arch}-cpu-vulkan`, library: 'libtranscribe.so' }]
  }
  for (const { name, library } of packages[process.platform] ?? []) {
    try {
      const directory = dirname(resolveFromHere.resolve(`@transcribe-cpp/${name}/package.json`))
      const unpacked = directory.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
      const path = join(unpacked, library)
      if (existsSync(path)) {
        return path
      }
    } catch {
      // Пакета для этой платформы нет: пробуется следующий.
    }
  }
  return null
}

function loadModel(path: string): Promise<TranscribeModel> {
  let model = loaded.get(path)
  if (!model) {
    model = loadEngine().then(({ TranscribeModel }) => TranscribeModel.load(path))
    loaded.set(path, model)
    // Не загрузилась — следующая попытка начнёт заново, а не получит ту же ошибку.
    model.catch(() => loaded.delete(path))
  }
  return model
}

/** Одна модель не распознаёт два звука сразу: вызовы к ней идут по очереди. */
class Recognizer {
  private queue: Promise<unknown> = Promise.resolve()
  private session: Session | null = null

  constructor(private readonly model: TranscribeModel) {}

  run(pcm: Float32Array, language: VoiceLanguage, vocabulary: readonly string[]): Promise<string> {
    const result = this.queue.then(async () => {
      this.session ??= this.model.createSession()
      const transcript = await this.session.run(pcm, {
        ...(language !== 'auto' && { language }),
        vocabulary,
        family: { kind: 'whisper', conditionOnPrevTokens: false, temperature: 0 }
      })
      return clean(transcript.text)
    })
    this.queue = result.catch(() => undefined)
    return result
  }
}

const recognizers = new Map<TranscribeModel, Recognizer>()
function recognizer(model: TranscribeModel): Recognizer {
  let found = recognizers.get(model)
  if (!found) {
    found = new Recognizer(model)
    recognizers.set(model, found)
  }
  return found
}

function clean(text: string): string {
  const withoutTags = text.replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim()
  const bare = withoutTags.toLowerCase().replace(/[.,!?…\s]+$/u, '').replace(/^[\s.,]+/u, '')
  return HALLUCINATIONS.includes(bare) ? '' : withoutTags
}

interface Phrase {
  text: string
  final: boolean
}

/** Одна запись: от нажатия до отпускания клавиши. */
class Dictation {
  private readonly phrases: Phrase[] = []
  private preview = ''
  private chunks: Float32Array[] = []
  private samples = 0
  private speechSamples = 0
  private silenceMs = 0
  private phraseId = 0
  private previewedAt = 0
  private previewing = false
  private finished = false
  private released = false
  /** Звук обрабатывается строго по порядку: VAD помнит предыдущие кадры. */
  private work: Promise<void> = Promise.resolve()
  /** Точные версии фраз появляются в том же порядке, что и фразы. */
  private finals: Promise<void> = Promise.resolve()
  private readonly frameMs: number

  constructor(
    readonly sessionId: string,
    private readonly vad: VadSession,
    frameSamples: number,
    private readonly fast: Recognizer,
    private readonly accurate: Recognizer,
    private readonly language: VoiceLanguage,
    private readonly vocabulary: readonly string[]
  ) {
    this.frameMs = (frameSamples / VOICE_SAMPLE_RATE) * 1000
  }

  feed(pcm: Float32Array): void {
    this.work = this.work.then(() => this.process(pcm)).catch((error) => this.fail(error))
  }

  /** Человек отпустил клавишу: последняя фраза распознаётся точно, затем приходит итог. */
  async stop(): Promise<void> {
    await this.work
    if (this.finished) {
      this.release()
      return
    }
    this.finished = true
    this.closePhrase()
    this.release()
    await this.finals
    this.preview = ''
    this.emit(true)
    if (stalled) {
      // Не `exit`: деструкторы движка посреди зависшего вызова роняют процесс с отчётом о сбое.
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), EXIT_DELAY_MS)
    }
  }

  cancel(): void {
    this.finished = true
    this.release()
  }

  /** Нативная сессия VAD освобождается, когда звук записи обработан до конца. */
  private release(): void {
    if (this.released) {
      return
    }
    this.released = true
    void this.work.then(() => this.vad.dispose()).catch(() => undefined)
  }

  private async process(pcm: Float32Array): Promise<void> {
    if (this.finished) {
      return
    }
    this.chunks.push(pcm)
    this.samples += pcm.length
    const { probs } = await this.vad.streamFeed(pcm)
    for (const probability of probs) {
      if (probability >= SPEECH_THRESHOLD) {
        this.speechSamples += (this.frameMs / 1000) * VOICE_SAMPLE_RATE
        this.silenceMs = 0
      } else if (this.speechSamples > 0) {
        this.silenceMs += this.frameMs
      }
    }
    if (this.speechSamples === 0) {
      this.keepPreroll()
      return
    }
    if (this.silenceMs >= PAUSE_MS || this.samples >= MAX_PHRASE_SAMPLES) {
      this.closePhrase()
      return
    }
    this.schedulePreview()
  }

  /** До первой речи держится только короткий хвост звука. */
  private keepPreroll(): void {
    if (this.samples <= PREROLL_SAMPLES * 2) {
      return
    }
    const audio = this.audio().subarray(this.samples - PREROLL_SAMPLES)
    this.chunks = [audio]
    this.samples = audio.length
  }

  private audio(): Float32Array {
    if (this.chunks.length === 1) {
      return this.chunks[0]!
    }
    const audio = new Float32Array(this.samples)
    let offset = 0
    for (const chunk of this.chunks) {
      audio.set(chunk, offset)
      offset += chunk.length
    }
    this.chunks = [audio]
    return audio
  }

  private schedulePreview(): void {
    if (this.previewing || this.finished || this.samples - this.previewedAt < PREVIEW_STEP_SAMPLES) {
      return
    }
    this.previewing = true
    this.previewedAt = this.samples
    const phraseId = this.phraseId
    this.fast
      .run(this.audio(), this.language, this.vocabulary)
      .then((text) => {
        if (phraseId === this.phraseId && !this.finished) {
          this.preview = text
          this.emit(false)
        }
      })
      .catch((error) => this.fail(error))
      .finally(() => {
        this.previewing = false
        if (phraseId === this.phraseId) {
          this.schedulePreview()
        }
      })
  }

  /** Фраза закончилась: черновик остаётся на экране, пока точная модель не перепишет его. */
  private closePhrase(): void {
    const audio = this.audio()
    const hadSpeech = this.speechSamples >= MIN_SPEECH_SAMPLES
    this.chunks = []
    this.samples = 0
    this.speechSamples = 0
    this.silenceMs = 0
    this.previewedAt = 0
    this.phraseId++
    const preview = this.preview
    this.preview = ''
    if (!hadSpeech) {
      this.emit(false)
      return
    }
    const phrase: Phrase = { text: preview, final: false }
    this.phrases.push(phrase)
    this.emit(false)
    this.finals = this.finals.then(async () => {
      // Движок уже завис: его очередь стоит, и каждая следующая фраза ждала бы столько же.
      if (!stalled) {
        try {
          const text = await withTimeout(
            this.accurate.run(audio, this.language, this.vocabulary),
            ACCURATE_TIMEOUT_MS
          )
          if (text === null) {
            stalled = true
            console.error('Voice: the accurate pass did not finish in time')
          } else {
            phrase.text = text
          }
        } catch (error) {
          // Точная модель не справилась: остаётся черновик, это лучше пустоты.
          console.error('Voice: the accurate pass failed', error)
        }
      }
      phrase.final = true
      // После `stop` итог придёт одним сообщением, когда готовы все фразы.
      if (!this.finished) {
        this.emit(false)
      }
    })
  }

  private emit(final: boolean): void {
    const text = [...this.phrases.map(({ text }) => text), this.preview]
      .filter((part) => part.length > 0)
      .join(' ')
    send({ type: 'transcript', sessionId: this.sessionId, text, final })
  }

  private fail(error: unknown): void {
    if (this.finished) {
      return
    }
    this.finished = true
    send({ type: 'error', sessionId: this.sessionId, message: messageOf(error) })
  }
}

let dictation: Dictation | null = null

async function start(request: Extract<WorkerRequest, { type: 'start' }>): Promise<void> {
  dictation?.cancel()
  dictation = null
  const { models } = request
  const [preview, final, vadModel] = await Promise.all([
    loadModel(models.preview),
    models.final ? loadModel(models.final) : null,
    loadModel(models.vad)
  ])
  // Запись отменили, пока загружались модели.
  if (cancelled.delete(request.sessionId)) {
    return
  }
  const fast = recognizer(preview)
  const next = new Dictation(
    request.sessionId,
    vadModel.createVadSession(),
    vadModel.vadInfo.frameSamples,
    fast,
    final ? recognizer(final) : fast,
    request.language,
    request.vocabulary
  )
  // Пока модели загружались, звук уже шёл: он ждал в очереди и теперь обработается.
  for (const pcm of pending.get(request.sessionId) ?? []) {
    next.feed(pcm)
  }
  pending.delete(request.sessionId)
  dictation = next
  if (stopped.delete(request.sessionId)) {
    await next.stop()
  }
}

/** Звук записи, которая ещё загружает модели. */
const pending = new Map<string, Float32Array[]>()
/** Записи, которые закончились раньше, чем загрузились модели. */
const stopped = new Set<string>()
const cancelled = new Set<string>()

/** Результат обещания или `null`, если оно не успело. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function send(reply: WorkerReply): void {
  port.postMessage(reply)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

port.on('message', ({ data }: { data: WorkerRequest }) => {
  switch (data.type) {
    case 'probe':
      void loadEngine()
        .then((engineModule) => engineModule.getAvailableBackendsAsync())
        .then((backends) =>
          send({
            type: 'probe',
            gpu: backends.some(({ deviceType }) => deviceType === 'gpu' || deviceType === 'igpu')
          })
        )
        .catch((error) => send({ type: 'probe', gpu: false, error: messageOf(error) }))
      return
    case 'warm':
      void Promise.all(data.paths.map(loadModel)).catch((error) =>
        console.error('Voice: could not load a model', error)
      )
      return
    case 'start':
      pending.set(data.sessionId, [])
      void start(data).catch((error) => {
        pending.delete(data.sessionId)
        stopped.delete(data.sessionId)
        if (!cancelled.delete(data.sessionId)) {
          send({ type: 'error', sessionId: data.sessionId, message: messageOf(error) })
        }
      })
      return
    case 'audio':
      if (dictation?.sessionId === data.sessionId) {
        dictation.feed(data.pcm)
      } else {
        pending.get(data.sessionId)?.push(data.pcm)
      }
      return
    case 'stop':
      if (dictation?.sessionId === data.sessionId) {
        void dictation.stop()
      } else if (pending.has(data.sessionId)) {
        stopped.add(data.sessionId)
      }
      return
    case 'cancel':
      if (dictation?.sessionId === data.sessionId) {
        dictation.cancel()
        dictation = null
      } else if (pending.has(data.sessionId)) {
        cancelled.add(data.sessionId)
        pending.delete(data.sessionId)
      }
      return
  }
})

