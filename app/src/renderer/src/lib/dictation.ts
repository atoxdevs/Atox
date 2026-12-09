import { useSyncExternalStore } from 'react'
import { VOICE_MAX_RECORDING_MS, type VoiceSetup } from '../../../shared/voice'
import { draftSelection, draftText, placeDraftCaret, updateDraft } from './composerDrafts'
import { ipcErrorMessage } from './ipcError'
import { captureMicrophone, type VoiceCapture } from './voiceCapture'

const { atox } = window

/**
 * Короче этого клавишу или кнопку не держат, а нажимают: запись продолжается без удержания
 * и заканчивается следующим нажатием.
 */
const TAP_MS = 300
/** Итог после отпускания приходит за секунду-две; дольше — с распознаванием что-то не так. */
const FINAL_TIMEOUT_MS = 60_000

export type DictationPhase = 'idle' | 'starting' | 'recording' | 'finishing'

export interface DictationState {
  /** Чат, в поле которого идёт диктовка. */
  chatId: string | null
  phase: DictationPhase
  /** Нажали, а не держат: запись идёт, пока не нажмут ещё раз. */
  latched: boolean
  /** Громкость голоса 0…1 — для индикатора. */
  level: number
}

const IDLE: DictationState = { chatId: null, phase: 'idle', latched: false, level: 0 }

interface Session {
  id: string
  chatId: string
  pressedAt: number
  /** Текст поля до и после места, куда идёт диктовка. */
  before: string
  after: string
  capture: VoiceCapture | null
  /** Главный процесс принял запись: ей можно слать звук и `stop`. */
  started: boolean
  stopRequested: boolean
  ended: boolean
  caret: number
  /** В поле что-то писали: после записи курсор встаёт за надиктованным. */
  wrote: boolean
  maxTimer: ReturnType<typeof setTimeout> | null
  finalTimer: ReturnType<typeof setTimeout> | null
  done: Promise<void>
  resolveDone(): void
}

let state: DictationState = IDLE
let session: Session | null = null
const listeners = new Set<() => void>()
let subscribed = false

function setState(next: Partial<DictationState>): void {
  state = { ...state, ...next }
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useDictation(): DictationState {
  return useSyncExternalStore(subscribe, () => state)
}

/** Идёт ли диктовка в поле этого чата. */
export function dictatingInto(chatId: string): boolean {
  return session?.chatId === chatId && !session.ended
}

/**
 * Клавишу или кнопку нажали. Удержание — запись, пока держат; короткое нажатие — запись до
 * следующего нажатия. Моделей ещё нет — начинается их загрузка.
 */
export function pressDictation(chatId: string, vocabulary: readonly string[]): void {
  if (session && !session.ended) {
    if (state.latched) {
      void stopDictation()
    }
    return
  }
  listenToVoice()
  let resolveDone = (): void => undefined
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })
  const text = draftText(chatId)
  const [start, end] = draftSelection(chatId) ?? [text.length, text.length]
  const current: Session = {
    id: crypto.randomUUID(),
    chatId,
    pressedAt: performance.now(),
    before: text.slice(0, Math.min(start, end)),
    after: text.slice(Math.max(start, end)),
    capture: null,
    started: false,
    stopRequested: false,
    ended: false,
    caret: Math.min(start, end),
    wrote: false,
    maxTimer: null,
    finalTimer: null,
    done,
    resolveDone
  }
  session = current
  setState({ chatId, phase: 'starting', latched: false, level: 0 })
  void begin(current, vocabulary)
}

/** Клавишу или кнопку отпустили. */
export function releaseDictation(): void {
  const current = session
  if (!current || current.ended || state.latched) {
    return
  }
  if (performance.now() - current.pressedAt < TAP_MS) {
    setState({ latched: true })
    return
  }
  void stopDictation()
}

/** Закончить запись и дождаться точного текста — например, перед отправкой сообщения. */
export function stopDictation(): Promise<void> {
  const current = session
  if (!current || current.ended) {
    return Promise.resolve()
  }
  if (state.phase === 'finishing') {
    return current.done
  }
  current.capture?.stop()
  current.capture = null
  clearTimer(current, 'maxTimer')
  setState({ phase: 'finishing', level: 0 })
  if (current.started) {
    atox.voice.stop(current.id)
    current.finalTimer = setTimeout(() => end(current), FINAL_TIMEOUT_MS)
  } else {
    current.stopRequested = true
  }
  return current.done
}

/** Отменить запись: поле возвращается к тексту до диктовки. */
export function cancelDictation(): void {
  const current = session
  if (!current || current.ended) {
    return
  }
  current.capture?.stop()
  current.capture = null
  if (current.started) {
    atox.voice.cancel(current.id)
  }
  write(current, '')
  end(current)
}

async function begin(current: Session, vocabulary: readonly string[]): Promise<void> {
  try {
    const setup = await atox.voice.setup()
    if (setup.state !== 'ready') {
      end(current)
      if (setup.state === 'failed') {
        showError(current.chatId, setup.message)
      } else if (setup.state === 'missing') {
        void atox.voice.download().catch(() => undefined)
      }
      return
    }
    if (!(await atox.voice.microphoneAccess())) {
      throw new Error(
        'Atox can’t use the microphone. Allow it in System Settings → Privacy & Security → Microphone.'
      )
    }
    if (current.ended) {
      return
    }
    await atox.voice.start(current.id, [...vocabulary])
    current.started = true
    if (current.ended) {
      atox.voice.cancel(current.id)
      return
    }
    const capture = await captureMicrophone((pcm, level) => {
      if (session === current && !current.ended && current.capture) {
        atox.voice.audio(current.id, pcm)
        setState({ level })
      }
    })
    if (current.ended || current.stopRequested) {
      capture.stop()
      if (current.stopRequested && !current.ended) {
        current.stopRequested = false
        atox.voice.stop(current.id)
        current.finalTimer = setTimeout(() => end(current), FINAL_TIMEOUT_MS)
      }
      return
    }
    current.capture = capture
    current.maxTimer = setTimeout(() => void stopDictation(), VOICE_MAX_RECORDING_MS)
    setState({ phase: 'recording' })
  } catch (error) {
    if (current.started) {
      atox.voice.cancel(current.id)
    }
    current.capture?.stop()
    showError(current.chatId, ipcErrorMessage(error))
    end(current)
  }
}

/** Ответы распознавания приходят всем окнам один раз за жизнь страницы. */
function listenToVoice(): void {
  if (subscribed) {
    return
  }
  subscribed = true
  atox.voice.onTranscript(({ sessionId, text, final }) => {
    const current = session
    if (!current || current.id !== sessionId || current.ended) {
      return
    }
    write(current, text)
    if (final) {
      end(current)
    }
  })
  atox.voice.onFailure(({ sessionId, message }) => {
    const current = session
    if (!current || current.id !== sessionId || current.ended) {
      return
    }
    current.capture?.stop()
    current.capture = null
    showError(current.chatId, `Dictation stopped: ${message}`)
    end(current)
  })
}

/** Пишет текст диктовки на место курсора, отделяя пробелами от соседнего текста. */
function write(current: Session, text: string): void {
  const { before, after } = current
  const spaceBefore = text && before && !/\s$/.test(before) ? ' ' : ''
  const spaceAfter = text && after && !/^\s/.test(after) ? ' ' : ''
  const inserted = `${spaceBefore}${text}${spaceAfter}`
  current.caret = before.length + spaceBefore.length + text.length
  current.wrote = true
  updateDraft(current.chatId, () => ({ text: before + inserted + after }))
}

function end(current: Session): void {
  if (current.ended) {
    return
  }
  current.ended = true
  current.capture?.stop()
  current.capture = null
  clearTimer(current, 'maxTimer')
  clearTimer(current, 'finalTimer')
  if (current.wrote) {
    placeDraftCaret(current.chatId, current.caret)
  }
  if (session === current) {
    session = null
    setState(IDLE)
  }
  current.resolveDone()
}

function clearTimer(current: Session, timer: 'maxTimer' | 'finalTimer'): void {
  const handle = current[timer]
  if (handle) {
    clearTimeout(handle)
    current[timer] = null
  }
}

function showError(chatId: string, message: string): void {
  updateDraft(chatId, () => ({ error: message }))
}

/** Состояние моделей распознавания: обновляется, пока они качаются. */
let setupState: VoiceSetup | null = null
const setupListeners = new Set<() => void>()
let setupSubscribed = false

function subscribeSetup(listener: () => void): () => void {
  setupListeners.add(listener)
  if (!setupSubscribed) {
    setupSubscribed = true
    const publish = (setup: VoiceSetup): void => {
      setupState = setup
      setupListeners.forEach((each) => each())
    }
    atox.voice.onSetupChanged(publish)
    void atox.voice
      .setup()
      .then(publish)
      .catch(() => undefined)
  }
  return () => setupListeners.delete(listener)
}

export function useVoiceSetup(): VoiceSetup | null {
  return useSyncExternalStore(subscribeSetup, () => setupState)
}
