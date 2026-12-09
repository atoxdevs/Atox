import { VOICE_SAMPLE_RATE } from '../../../shared/voice'
// Отдельным файлом, а не `data:`-ссылкой: маленькие файлы Vite встраивает в код, а политика
// безопасности окна (`script-src 'self'`) такой скрипт не загрузит.
import workletUrl from './voiceCaptureWorklet.js?url&no-inline'

/** Кусок звука, который уходит распознаванию: 100 мс. */
const CHUNK_SAMPLES = VOICE_SAMPLE_RATE / 10

export interface VoiceCapture {
  /** Выключает микрофон: индикатор записи в системе гаснет. */
  stop(): void
}

/** Микрофон недоступен: понятная человеку причина. */
export class MicrophoneError extends Error {}

/**
 * Пишет звук микрофона по умолчанию и отдаёт его кусками 16 кГц моно с громкостью 0…1.
 * Эхо, шум и громкость выравнивает браузер — так же, как в звонках.
 */
export async function captureMicrophone(
  onChunk: (pcm: Float32Array, level: number) => void
): Promise<VoiceCapture> {
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    })
  } catch (error) {
    throw new MicrophoneError(microphoneMessage(error))
  }
  // Контекст сразу на 16 кГц: Chromium сам пересчитает звук микрофона. Если система не даст
  // такую частоту, worklet понизит её сам.
  const context = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE })
  try {
    await context.audioWorklet.addModule(workletUrl)
    const source = context.createMediaStreamSource(stream)
    const capture = new AudioWorkletNode(context, 'atox-voice-capture', {
      numberOfOutputs: 0,
      processorOptions: { targetRate: VOICE_SAMPLE_RATE, chunkSamples: CHUNK_SAMPLES }
    })
    capture.port.onmessage = ({ data }: MessageEvent<{ pcm: Float32Array; level: number }>) =>
      onChunk(data.pcm, data.level)
    source.connect(capture)
    if (context.state === 'suspended') {
      await context.resume()
    }
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop())
    void context.close()
    throw error
  }
  return {
    stop() {
      stream.getTracks().forEach((track) => track.stop())
      void context.close()
    }
  }
}

function microphoneMessage(error: unknown): string {
  const name = error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Atox can’t use the microphone. Allow it in System Settings → Privacy & Security → Microphone.'
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No microphone found. Connect one and try again.'
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'The microphone is busy or unavailable. Close other apps that use it and try again.'
  }
  return `Could not turn on the microphone: ${error instanceof Error ? error.message : String(error)}`
}
