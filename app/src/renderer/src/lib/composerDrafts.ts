import { useCallback, useSyncExternalStore } from 'react'
import type { DraftChanges, SavedDraft } from '../../../shared/drafts'
import { imageUrl } from '../../../shared/imageProtocol'
import type { Attachment } from './attachments'

const { atox } = window

/**
 * Через сколько после последнего изменения черновики уходят на диск. Закрытие окна и выход
 * Atox сохраняют их сразу, так что теряется самое большее набранное за это время при сбое.
 */
const SAVE_DELAY_MS = 300

/** Файл, который ещё готовится (картинка из буфера сохраняется на диск): без него не отправить. */
export interface PendingAttachment {
  id: number
  name: string
}

/** Всё, что набрано в поле ввода чата и ещё не отправлено. */
export interface ComposerDraft {
  text: string
  attachments: readonly Attachment[]
  pending: readonly PendingAttachment[]
  /** Что не получилось в последний раз (отправка, вложение): видно над полем, пока не закроют. */
  error: string | null
  /**
   * Меняется, когда курсор нужно поставить заново: черновик восстановлен с диска (курсор встаёт,
   * где был до перезапуска) или в него надиктовали текст (курсор — сразу после него).
   */
  restored?: number
}

const EMPTY_DRAFT: ComposerDraft = { text: '', attachments: [], pending: [], error: null }

/**
 * Черновики живут вне компонентов: чат, который давно не открывали, выгружается, а набранный
 * текст и вложения остаются. Вложение, которое догрузилось уже после выгрузки, тоже не теряется.
 */
const drafts = new Map<string, ComposerDraft>()
const listeners = new Map<string, Set<() => void>>()
/** Где в поле стоял курсор: не перерисовывает поле, но сохраняется с черновиком. */
const selections = new Map<string, [number, number]>()
/** Чаты, чьи черновики изменились и ещё не ушли на диск. */
const unsaved = new Set<string>()
let saveTimer: ReturnType<typeof setTimeout> | null = null
let nextRestore = 0

let nextPendingId = 0

export function newPendingId(): number {
  return ++nextPendingId
}

function isEmpty(draft: ComposerDraft): boolean {
  return (
    !draft.text &&
    draft.attachments.length === 0 &&
    draft.pending.length === 0 &&
    draft.error === null
  )
}

function getDraft(chatId: string): ComposerDraft {
  return drafts.get(chatId) ?? EMPTY_DRAFT
}

/** Текст черновика чата сейчас — для тех, кто пишет в него не из поля ввода. */
export function draftText(chatId: string): string {
  return getDraft(chatId).text
}

/** Меняет черновик чата; пустой черновик не хранится. */
export function updateDraft(
  chatId: string,
  change: (draft: ComposerDraft) => Partial<ComposerDraft>
): void {
  const current = getDraft(chatId)
  const next = { ...current, ...change(current) }
  if (isEmpty(next)) {
    drafts.delete(chatId)
  } else {
    drafts.set(chatId, next)
  }
  // Ошибка и готовящиеся вложения на диск не попадают: после перезапуска они ничего не значат.
  if (next.text !== current.text || next.attachments !== current.attachments) {
    scheduleSave(chatId)
  }
  listeners.get(chatId)?.forEach((listener) => listener())
}

/** Запоминает курсор в поле ввода чата — чтобы вернуть его после перезапуска. */
export function setDraftSelection(chatId: string, start: number, end: number): void {
  const current = selections.get(chatId)
  if (current?.[0] === start && current[1] === end) {
    return
  }
  selections.set(chatId, [start, end])
  if (drafts.get(chatId)?.text) {
    scheduleSave(chatId)
  }
}

/** Ставит курсор поля ввода чата в `position`: поле подхватит его, как после восстановления. */
export function placeDraftCaret(chatId: string, position: number): void {
  selections.set(chatId, [position, position])
  const current = drafts.get(chatId)
  if (current) {
    drafts.set(chatId, { ...current, restored: ++nextRestore })
    listeners.get(chatId)?.forEach((listener) => listener())
  }
}

/** Где стоял курсор в поле ввода чата; `undefined` — неизвестно. */
export function draftSelection(chatId: string): readonly [number, number] | undefined {
  return selections.get(chatId)
}

function scheduleSave(chatId: string): void {
  unsaved.add(chatId)
  saveTimer ??= setTimeout(saveDrafts, SAVE_DELAY_MS)
}

/** Отправляет изменённые черновики на запись. */
function saveDrafts(): void {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (unsaved.size === 0) {
    return
  }
  const changes: DraftChanges = {}
  for (const chatId of unsaved) {
    changes[chatId] = toSaved(chatId)
  }
  unsaved.clear()
  atox.drafts.save(changes)
}

function toSaved(chatId: string): SavedDraft | null {
  const draft = drafts.get(chatId)
  if (!draft || (!draft.text && draft.attachments.length === 0)) {
    return null
  }
  const selection = selections.get(chatId)
  return {
    text: draft.text,
    attachments: draft.attachments.map(({ kind, path }) => ({ kind, path })),
    ...(selection && { selection: [...selection] })
  }
}

/**
 * Возвращает в поля ввода черновики, сохранённые до перезапуска, и сохраняет набранное сразу,
 * когда окно закрывается или перезагружается. Вызывается один раз при запуске окна.
 */
export function restoreSavedDrafts(): void {
  window.addEventListener('beforeunload', saveDrafts)
  window.addEventListener('pagehide', saveDrafts)
  void atox.drafts.list().then(
    (saved) => {
      for (const [chatId, draft] of Object.entries(saved)) {
        // В чат уже успели что-то набрать: набранное сейчас важнее сохранённого.
        const current = drafts.get(chatId)
        if (current && (current.text || current.attachments.length > 0)) {
          continue
        }
        if (draft.selection) {
          selections.set(chatId, draft.selection)
        }
        const restored = ++nextRestore
        const attachments: Attachment[] = draft.attachments.map(({ kind, path }) =>
          kind === 'image' ? { kind, path, preview: imageUrl(path) } : { kind, path }
        )
        drafts.set(chatId, { ...(current ?? EMPTY_DRAFT), text: draft.text, attachments, restored })
        listeners.get(chatId)?.forEach((listener) => listener())
      }
    },
    (error: unknown) => console.error('Failed to restore the drafts', error)
  )
}

function subscribe(chatId: string, listener: () => void): () => void {
  let chatListeners = listeners.get(chatId)
  if (!chatListeners) {
    chatListeners = new Set()
    listeners.set(chatId, chatListeners)
  }
  chatListeners.add(listener)
  return () => {
    chatListeners.delete(listener)
    if (chatListeners.size === 0) {
      listeners.delete(chatId)
    }
  }
}

export function useComposerDraft(chatId: string): ComposerDraft {
  const subscribeToChat = useCallback(
    (listener: () => void) => subscribe(chatId, listener),
    [chatId]
  )
  return useSyncExternalStore(subscribeToChat, () => getDraft(chatId))
}
