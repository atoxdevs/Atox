/** Голосовой ввод: модели распознавания речи, их загрузка и диктовка в поле ввода. */
import { IS_MAC } from './platform'

/** Зачем нужна модель: быстрый черновик, точный текст фразы, поиск речи в звуке. */
export type VoiceModelRole = 'preview' | 'final' | 'vad'

/** Файл модели на Hugging Face: ревизия закреплена, содержимое проверяется по sha256. */
export interface VoiceModelFile {
  role: VoiceModelRole
  name: string
  filename: string
  url: string
  size: number
  sha256: string
}

const huggingFace = (repository: string, revision: string, filename: string): string =>
  `https://huggingface.co/${repository}/resolve/${revision}/${filename}`

/**
 * Модели из каталога handy-computer (тот же, что у T3 Code и Handy). Whisper понимает почти все
 * языки сам, без выбора. Small за ~0.3 с распознаёт звук, пока человек говорит; Large v3 Turbo
 * за ~1 с переписывает законченную фразу точнее. Silero находит речь: Whisper на тишине
 * выдумывает фразы.
 */
export const VOICE_MODELS: readonly VoiceModelFile[] = [
  {
    role: 'preview',
    name: 'Whisper Small',
    filename: 'whisper-small-Q8_0.gguf',
    url: huggingFace(
      'handy-computer/whisper-small-gguf',
      'c0214bd34be9296695486f838e0142f900803159',
      'whisper-small-Q8_0.gguf'
    ),
    size: 269_751_136,
    sha256: '9b9c8811bbcc82a7766f0fb0925614bdacb0923b2cc630daeac17108b655b860'
  },
  {
    role: 'final',
    name: 'Whisper Large v3 Turbo',
    filename: 'whisper-large-v3-turbo-Q8_0.gguf',
    url: huggingFace(
      'handy-computer/whisper-large-v3-turbo-gguf',
      '18ada752005f5fddef499256f9a458d0b37a203a',
      'whisper-large-v3-turbo-Q8_0.gguf'
    ),
    size: 886_381_728,
    sha256: '257aa7ec9121c22c167d5e2c49e3e76b4ba0e6e27ebc13074eba0a80f8190220'
  },
  {
    role: 'vad',
    name: 'Silero VAD',
    filename: 'silero-vad-v6.2-F32.gguf',
    url: huggingFace(
      'handy-computer/silero-vad-v6.2-gguf',
      '97bbd75179f535e4708bccdf61e9278b8b60dfc7',
      'silero-vad-v6.2-F32.gguf'
    ),
    size: 1_241_056,
    sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6'
  }
]

/** Частота звука, который принимает распознавание: 16 кГц, моно, float32. */
export const VOICE_SAMPLE_RATE = 16_000

/** Дольше одной записи диктовать нельзя: звук держится в памяти целиком. */
export const VOICE_MAX_RECORDING_MS = 10 * 60_000

/** Состояние моделей на диске. */
export type VoiceSetup =
  | { state: 'missing'; size: number }
  | { state: 'downloading'; received: number; size: number }
  | { state: 'ready'; size: number }
  | { state: 'failed'; message: string; size: number }

/** На каком языке говорят: `auto` — Whisper определяет сам. */
export type VoiceLanguage = 'auto' | 'en' | 'ru'

export const VOICE_LANGUAGES: ReadonlyArray<{ id: VoiceLanguage; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'en', label: 'English' },
  { id: 'ru', label: 'Russian' }
]

export function isVoiceLanguage(value: unknown): value is VoiceLanguage {
  return VOICE_LANGUAGES.some(({ id }) => id === value)
}

/**
 * Клавиша, которую держат, чтобы говорить. Только правые модификаторы: одни они ничего не
 * печатают и не заняты сочетаниями приложения. `off` — диктовка только кнопкой.
 */
export type VoiceHoldKey = 'AltRight' | 'MetaRight' | 'ControlRight' | 'off'

/**
 * Правый ⌥ на Mac; на Windows и Linux правый Alt в части раскладок — AltGr и печатает символы,
 * поэтому там правый Ctrl.
 */
export const DEFAULT_VOICE_HOLD_KEY: VoiceHoldKey = IS_MAC ? 'AltRight' : 'ControlRight'

export function isVoiceHoldKey(value: unknown): value is VoiceHoldKey {
  return value === 'AltRight' || value === 'MetaRight' || value === 'ControlRight' || value === 'off'
}

/**
 * Клавиши, из которых выбирают в настройках. Правая ⌘ есть только на Mac: на Windows и Linux
 * это клавиша Windows/Super, она открывает меню системы.
 */
export const VOICE_HOLD_KEYS: ReadonlyArray<{ id: VoiceHoldKey; label: string }> = IS_MAC
  ? [
      { id: 'AltRight', label: 'Right ⌥ Option' },
      { id: 'MetaRight', label: 'Right ⌘ Command' },
      { id: 'ControlRight', label: 'Right ⌃ Control' },
      { id: 'off', label: 'Off' }
    ]
  : [
      { id: 'ControlRight', label: 'Right Ctrl' },
      { id: 'AltRight', label: 'Right Alt' },
      { id: 'off', label: 'Off' }
    ]

export function voiceHoldKeyLabel(key: VoiceHoldKey): string {
  return VOICE_HOLD_KEYS.find(({ id }) => id === key)?.label ?? key
}

/** Что пришло от распознавания: весь текст записи на сейчас; `final` — запись закончена. */
export interface VoiceTranscript {
  sessionId: string
  text: string
  final: boolean
}

/** Запись оборвалась: процесс распознавания упал или модель не загрузилась. */
export interface VoiceFailure {
  sessionId: string
  message: string
}
