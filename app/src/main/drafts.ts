import { access, utimes } from 'node:fs/promises'
import { sep } from 'node:path'
import { isEmptyDraft, isSavedDraft, type DraftChanges, type SavedDraft } from '../shared/drafts'
import { JsonFileWriter, readVersionedJson } from './jsonFile'
import { pastedImagesDirectory } from './pastedImages'

const DRAFTS_VERSION = 1

/** Как часто обновлять время у вставленных картинок черновиков, пока Atox открыт. */
const PASTED_IMAGE_TOUCH_INTERVAL_MS = 60 * 60 * 1000

interface DraftsFile {
  version: typeof DRAFTS_VERSION
  chats: Record<string, SavedDraft>
}

/**
 * Неотправленные сообщения чатов — маленький отдельный файл. Окно присылает изменения вскоре
 * после набора и сразу при закрытии, файл пишется атомарно: набранное переживает обновление,
 * сбой и выход Atox.
 */
export class DraftStore {
  private readonly chats = new Map<string, SavedDraft>()
  private readonly writer: JsonFileWriter
  /** Когда вставленной картинке в последний раз обновляли время: см. `keepPastedImages`. */
  private readonly touchedImages = new Map<string, number>()

  private constructor(
    filePath: string,
    /** Есть ли такой чат — в списке или в архиве: черновики удалённых не хранятся. */
    private readonly chatExists: (chatId: string) => boolean
  ) {
    this.writer = new JsonFileWriter(filePath)
  }

  static async load(
    filePath: string,
    chatExists: (chatId: string) => boolean
  ): Promise<DraftStore> {
    const store = new DraftStore(filePath, chatExists)
    const data = await readVersionedJson<DraftsFile>(filePath, DRAFTS_VERSION).catch((error) => {
      console.error('Failed to read the drafts', error)
      return undefined
    })
    let pruned = false
    for (const [chatId, draft] of Object.entries(data?.chats ?? {})) {
      if (isSavedDraft(draft) && !isEmptyDraft(draft) && chatExists(chatId)) {
        store.chats.set(chatId, draft)
      } else {
        pruned = true
      }
    }
    if (pruned) {
      store.save()
    }
    return store
  }

  /**
   * Черновики для окна. Вложения, чьих файлов больше нет, убираются: показывать и отправлять
   * их нечего.
   */
  async list(): Promise<Record<string, SavedDraft>> {
    const result: Record<string, SavedDraft> = {}
    let changed = false
    await Promise.all(
      [...this.chats].map(async ([chatId, draft]) => {
        const present = await Promise.all(draft.attachments.map(({ path }) => fileExists(path)))
        const attachments = draft.attachments.filter((_attachment, index) => present[index])
        const current = this.chats.get(chatId)
        if (attachments.length !== draft.attachments.length && current === draft) {
          changed = true
          const updated = { ...draft, attachments }
          if (isEmptyDraft(updated)) {
            this.chats.delete(chatId)
            return
          }
          this.chats.set(chatId, updated)
        }
        const kept = this.chats.get(chatId)
        if (kept) {
          result[chatId] = kept
          this.keepPastedImages(kept)
        }
      })
    )
    if (changed) {
      this.save()
    }
    return result
  }

  apply(changes: DraftChanges): void {
    let changed = false
    for (const [chatId, draft] of Object.entries(changes)) {
      if (draft === null || !isSavedDraft(draft) || isEmptyDraft(draft)) {
        changed = this.chats.delete(chatId) || changed
      } else if (this.chatExists(chatId)) {
        this.chats.set(chatId, draft)
        this.keepPastedImages(draft)
        changed = true
      }
    }
    if (changed) {
      this.save()
    }
  }

  /** Чат удалён: его черновик больше не нужен. */
  delete(chatId: string): void {
    if (this.chats.delete(chatId)) {
      this.save()
    }
  }

  flush(): Promise<void> {
    return this.writer.flush()
  }

  /**
   * Вставленные картинки лежат во временном каталоге, а macOS удаляет из него файлы, которых
   * давно не касались. Пока на картинку ссылается черновик, её время обновляется — при запуске
   * и при изменении черновика, не чаще раза в час.
   */
  private keepPastedImages(draft: SavedDraft): void {
    const directory = pastedImagesDirectory() + sep
    const now = Date.now()
    for (const { kind, path } of draft.attachments) {
      if (kind !== 'image' || !path.startsWith(directory)) {
        continue
      }
      if (now - (this.touchedImages.get(path) ?? 0) < PASTED_IMAGE_TOUCH_INTERVAL_MS) {
        continue
      }
      this.touchedImages.set(path, now)
      const time = new Date(now)
      void utimes(path, time, time).catch(() => {})
    }
  }

  private save(): void {
    const data: DraftsFile = { version: DRAFTS_VERSION, chats: Object.fromEntries(this.chats) }
    this.writer.write(data)
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}
