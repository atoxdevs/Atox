import { useEffect, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'
import { LoaderCircle, Mic } from 'lucide-react'
import { voiceHoldKeyLabel, type VoiceHoldKey } from '../../../shared/voice'
import { useSettings } from '../hooks/SettingsContext'
import {
  cancelDictation,
  pressDictation,
  releaseDictation,
  stopDictation,
  useDictation,
  useVoiceSetup
} from '../lib/dictation'

const { atox } = window

/** Клавиши-модификаторы: нажатые вместе с клавишей диктовки, они не отменяют её. */
const MODIFIER_KEYS = new Set(['Alt', 'Meta', 'Control', 'Shift', 'AltGraph', 'CapsLock', 'Fn'])
/** Модели греются при наведении на кнопку не чаще этого: загрузка не бесплатна. */
const WARM_INTERVAL_MS = 60_000
let warmedAt = 0

function warm(): void {
  const now = Date.now()
  if (now - warmedAt > WARM_INTERVAL_MS) {
    warmedAt = now
    void atox.voice.warm().catch(() => undefined)
  }
}

interface VoiceButtonProps {
  chatId: string
  /** Слова, которые распознавание должно знать: имя проекта. */
  vocabulary: readonly string[]
}

/**
 * Кнопка диктовки в поле ввода: держать — говорить, нажать — говорить до следующего нажатия.
 * Пока модели качаются, показывает прогресс.
 */
export function VoiceButton({ chatId, vocabulary }: VoiceButtonProps) {
  const dictation = useDictation()
  const setup = useVoiceSetup()
  const { voiceHoldKey } = useSettings()
  const active = dictation.chatId === chatId && dictation.phase !== 'idle'
  const downloading = setup?.state === 'downloading'
  const progress =
    setup?.state === 'downloading' && setup.size > 0
      ? Math.floor((setup.received / setup.size) * 100)
      : null

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || downloading) {
      return
    }
    // Фокус остаётся в поле ввода: туда и идёт текст.
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    pressDictation(chatId, vocabulary)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if ((event.key === 'Enter' || event.key === ' ') && !event.repeat && !downloading) {
      event.preventDefault()
      if (active) {
        void stopDictation()
      } else {
        // С клавиатуры держать кнопку неудобно: нажатие включает запись до следующего.
        pressDictation(chatId, vocabulary)
        releaseDictation()
      }
    }
  }

  const holdHint = voiceHoldKey === 'off' ? '' : ` or hold ${voiceHoldKeyLabel(voiceHoldKey)}`
  const title = downloading
    ? `Downloading speech models… ${progress ?? 0}%`
    : !active
      ? `Dictate: hold to talk${holdHint}`
      : dictation.phase === 'finishing'
        ? 'Finishing…'
        : dictation.latched
          ? 'Click to finish · Esc to cancel'
          : 'Release to finish · Esc to cancel'

  const style = { '--voice-level': active ? Math.min(1, dictation.level * 8) : 0 } as CSSProperties

  return (
    <button
      type="button"
      className="composer__voice"
      data-phase={active ? dictation.phase : downloading ? 'downloading' : 'idle'}
      aria-label={title}
      aria-pressed={active}
      title={title}
      style={style}
      onPointerDown={onPointerDown}
      onPointerUp={() => releaseDictation()}
      onPointerCancel={() => releaseDictation()}
      onPointerEnter={() => setup?.state === 'ready' && warm()}
      onKeyDown={onKeyDown}
    >
      {downloading ? (
        <span className="composer__voice-progress">{progress ?? 0}%</span>
      ) : active && dictation.phase === 'finishing' ? (
        <LoaderCircle className="icon activity__spinner" />
      ) : (
        <Mic className="icon" />
      )}
    </button>
  )
}

/**
 * Клавиша удержания для чата в фокусе: держать — говорить. Клавишу нажали вместе с другой —
 * это было сочетание, а не диктовка: запись отменяется. Esc отменяет запись в любом случае.
 */
export function useVoiceHoldKey(
  chatId: string,
  vocabulary: readonly string[],
  enabled: boolean,
  holdKey: VoiceHoldKey
): void {
  const words = useRef(vocabulary)
  words.current = vocabulary
  const dictation = useDictation()
  const dictatingHere = dictation.chatId === chatId && dictation.phase !== 'idle'

  useEffect(() => {
    if (!enabled || holdKey === 'off') {
      return
    }
    let holding = false
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.code === holdKey) {
        if (!event.repeat && !event.isComposing) {
          holding = true
          pressDictation(chatId, words.current)
        }
        return
      }
      if (holding && !MODIFIER_KEYS.has(event.key) && event.key !== 'Escape') {
        holding = false
        cancelDictation()
      }
    }
    const onKeyUp = (event: globalThis.KeyboardEvent) => {
      if (event.code === holdKey && holding) {
        holding = false
        releaseDictation()
      }
    }
    // Окно потеряло фокус посреди удержания: отпускания клавиши оно уже не увидит.
    const onBlur = () => {
      if (holding) {
        holding = false
        releaseDictation()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [chatId, enabled, holdKey])

  // Esc во время записи отменяет её, а не останавливает агента и не закрывает подсказки.
  useEffect(() => {
    if (!dictatingHere) {
      return
    }
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        cancelDictation()
      }
    }
    window.addEventListener('keydown', onEscape, true)
    return () => window.removeEventListener('keydown', onEscape, true)
  }, [dictatingHere])
}
