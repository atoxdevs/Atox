/** Вложение черновика: картинку агент видит сам, файл открывает по пути. */
export interface SavedDraftAttachment {
  kind: 'image' | 'file'
  path: string
}

/**
 * Неотправленное сообщение в поле ввода чата, сохранённое на диск: переживает перезапуск
 * Atox — обновление, сбой, выход.
 */
export interface SavedDraft {
  text: string
  attachments: SavedDraftAttachment[]
  /** Выделение в поле: начало и конец; курсор — когда они совпадают. */
  selection?: [number, number]
}

/** Изменения черновиков по чатам; `null` — черновика больше нет. */
export type DraftChanges = Record<string, SavedDraft | null>

export function isSavedDraft(value: unknown): value is SavedDraft {
  const draft = value as Partial<SavedDraft> | null
  return (
    typeof draft === 'object' &&
    draft !== null &&
    typeof draft.text === 'string' &&
    Array.isArray(draft.attachments) &&
    draft.attachments.every(
      (attachment: Partial<SavedDraftAttachment> | null) =>
        typeof attachment === 'object' &&
        attachment !== null &&
        (attachment.kind === 'image' || attachment.kind === 'file') &&
        typeof attachment.path === 'string'
    ) &&
    (draft.selection === undefined ||
      (Array.isArray(draft.selection) &&
        draft.selection.length === 2 &&
        draft.selection.every((offset) => Number.isInteger(offset) && offset >= 0)))
  )
}

export function isEmptyDraft(draft: SavedDraft): boolean {
  return draft.text.length === 0 && draft.attachments.length === 0
}
