import { ipcMain } from 'electron'
import { IpcChannel } from '../../shared/api'
import type { VoiceService } from './service'

/** Обработчики голосового ввода: окно записывает звук, главный процесс отдаёт его распознаванию. */
export function registerVoiceIpc(voice: VoiceService): void {
  ipcMain.handle(IpcChannel.VoiceSetup, () => voice.setup())
  ipcMain.handle(IpcChannel.VoiceDownload, () => voice.download())
  ipcMain.handle(IpcChannel.VoiceCancelDownload, () => voice.cancelDownload())
  ipcMain.handle(IpcChannel.VoiceRemoveModels, () => voice.removeModels())
  ipcMain.handle(IpcChannel.VoiceMicrophoneAccess, () => voice.microphoneAccess())
  ipcMain.handle(IpcChannel.VoiceWarm, () => voice.warm())
  ipcMain.handle(IpcChannel.VoiceStart, (event, sessionId: unknown, vocabulary: unknown) => {
    if (typeof sessionId !== 'string') {
      throw new Error('Invalid recording')
    }
    const words = Array.isArray(vocabulary)
      ? vocabulary.filter((word): word is string => typeof word === 'string')
      : []
    return voice.start(event.sender, sessionId, words)
  })
  ipcMain.on(IpcChannel.VoiceAudio, (_event, sessionId: unknown, pcm: unknown) => {
    if (typeof sessionId === 'string' && pcm instanceof Float32Array) {
      voice.audio(sessionId, pcm)
    }
  })
  ipcMain.on(IpcChannel.VoiceStop, (_event, sessionId: unknown) => {
    if (typeof sessionId === 'string') {
      voice.stop(sessionId)
    }
  })
  ipcMain.on(IpcChannel.VoiceCancel, (_event, sessionId: unknown) => {
    if (typeof sessionId === 'string') {
      voice.cancel(sessionId)
    }
  })
}
