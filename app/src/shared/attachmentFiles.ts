/**
 * Файлы, приложенные к сообщениям: их открывают из ленты, очереди и поля ввода. Путь всегда
 * абсолютный — файл может лежать где угодно на диске, а не только в папке проекта.
 */

/** Что можно сделать с приложенным файлом по клику. */
export type AttachmentKind =
  /** Текст или код — показывается во встроенном просмотре. */
  | 'text'
  /** PDF — показывается встроенным просмотрщиком Chromium. */
  | 'pdf'
  /** Картинка — открывается в просмотре картинок. */
  | 'image'
  /** Остальное (двоичное или огромное) — открывается программой по умолчанию. */
  | 'other'

/** Сведения о приложенном файле; `null` — файла больше нет (его удалили или переместили). */
export type AttachmentInfo = { kind: AttachmentKind; size: number } | null

/** Схема, по которой окно показывает приложенный PDF во встроенном просмотрщике. */
export const ATTACHMENT_PROTOCOL = 'atox-file'

/** Стандартной схеме нужен хост; путь к файлу лежит в параметре, чтобы его не нормализовали. */
const ATTACHMENT_HOST = 'local'
const PATH_PARAMETER = 'path'

/** Адрес приложенного PDF для `<iframe src>`. */
export function attachmentUrl(path: string): string {
  const query = new URLSearchParams({ [PATH_PARAMETER]: path })
  return `${ATTACHMENT_PROTOCOL}://${ATTACHMENT_HOST}/?${query}`
}

/** Путь к файлу из адреса; `null` — адрес не наш. */
export function attachmentPathOfUrl(url: string): string | null {
  if (!URL.canParse(url)) {
    return null
  }
  const parsed = new URL(url)
  return parsed.protocol === `${ATTACHMENT_PROTOCOL}:` && parsed.host === ATTACHMENT_HOST
    ? parsed.searchParams.get(PATH_PARAMETER)
    : null
}

/** Размер файла для подсказки: «12 KB», «3.4 MB». */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toLocaleString('en-US', { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`
}
