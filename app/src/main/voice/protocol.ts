import type { VoiceLanguage } from '../../shared/voice'

/** Пути моделей, с которыми идёт запись; без точной модели фразы дописывает быстрая. */
export interface DictationModels {
  preview: string
  final: string | null
  vad: string
}

/** Сообщения главного процесса процессу распознавания. */
export type WorkerRequest =
  /** Есть ли видеокарта: без неё точная модель слишком медленная и не качается. */
  | { type: 'probe' }
  /** Загрузить модели заранее, пока человек ещё не начал говорить. */
  | { type: 'warm'; paths: string[] }
  | {
      type: 'start'
      sessionId: string
      models: DictationModels
      language: VoiceLanguage
      vocabulary: string[]
    }
  | { type: 'audio'; sessionId: string; pcm: Float32Array }
  /** Человек закончил говорить: дождаться точного текста и прислать итог. */
  | { type: 'stop'; sessionId: string }
  /** Запись отменили: текст не нужен. */
  | { type: 'cancel'; sessionId: string }

/** Ответы процесса распознавания. */
export type WorkerReply =
  | { type: 'probe'; gpu: boolean; error?: string }
  | { type: 'transcript'; sessionId: string; text: string; final: boolean }
  | { type: 'error'; sessionId: string; message: string }
