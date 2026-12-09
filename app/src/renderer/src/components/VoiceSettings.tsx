import { useState } from 'react'
import { VOICE_HOLD_KEYS, VOICE_LANGUAGES, type VoiceSetup } from '../../../shared/voice'
import { useSettings } from '../hooks/SettingsContext'
import { useVoiceSetup } from '../lib/dictation'
import { ipcErrorMessage } from '../lib/ipcError'

const { atox } = window

function formatSize(bytes: number): string {
  const gigabytes = bytes / 1024 ** 3
  return gigabytes >= 1
    ? `${gigabytes.toFixed(2)} GB`
    : `${Math.round(bytes / 1024 ** 2)} MB`
}

function describeSetup(setup: VoiceSetup | null): string {
  if (!setup) {
    return 'Checking…'
  }
  switch (setup.state) {
    case 'ready':
      return `Downloaded · ${formatSize(setup.size)} · works offline`
    case 'missing':
      return `Not downloaded · ${formatSize(setup.size)}`
    case 'downloading':
      return `Downloading · ${formatSize(setup.received)} of ${formatSize(setup.size)}`
    case 'failed':
      return setup.message
  }
}

/** Раздел настроек «Voice»: модели распознавания, язык и клавиша диктовки. */
export function VoiceSettings() {
  const { voiceLanguage, voiceHoldKey } = useSettings()
  const setup = useVoiceSetup()
  const [error, setError] = useState<string | null>(null)

  const run = (action: () => Promise<void>) => {
    setError(null)
    action().catch((reason: unknown) => setError(ipcErrorMessage(reason)))
  }

  return (
    <div className="settings__group">
      <div className="settings__card">
        <div className="settings__row">
          <span className="settings__label">
            <span>Speech recognition</span>
            <span className="settings__description">{describeSetup(setup)}</span>
          </span>
          {setup?.state === 'downloading' ? (
            <button
              type="button"
              className="settings__button"
              onClick={() => run(() => atox.voice.cancelDownload())}
            >
              Cancel
            </button>
          ) : setup?.state === 'ready' ? (
            <button
              type="button"
              className="settings__button"
              onClick={() => run(() => atox.voice.removeModels())}
            >
              Remove
            </button>
          ) : (
            <button
              type="button"
              className="settings__button"
              disabled={!setup}
              onClick={() => run(() => atox.voice.download())}
            >
              {setup?.state === 'failed' ? 'Try again' : 'Download'}
            </button>
          )}
        </div>
        <div className="settings__row">
          <span className="settings__label">
            <span>Language</span>
          </span>
          <div className="segmented" role="radiogroup" aria-label="Language">
            {VOICE_LANGUAGES.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={voiceLanguage === id}
                className="segmented__item"
                onClick={() => void atox.settings.update({ voiceLanguage: id })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="settings__row">
          <span className="settings__label">
            <span>Hold to talk</span>
          </span>
          <div className="segmented" role="radiogroup" aria-label="Hold to talk">
            {VOICE_HOLD_KEYS.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={voiceHoldKey === id}
                className="segmented__item"
                onClick={() => void atox.settings.update({ voiceHoldKey: id })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      {error && (
        <p className="settings__note" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
