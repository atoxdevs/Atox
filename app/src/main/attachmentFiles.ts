import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { net, protocol, shell } from 'electron'
import { imageTypeOfPath } from '../shared/attachments'
import {
  ATTACHMENT_PROTOCOL,
  attachmentPathOfUrl,
  type AttachmentInfo
} from '../shared/attachmentFiles'
import { PROJECT_FILE_VIEW_LIMIT_BYTES, type ProjectFileContent } from '../shared/projectFiles'
import { isBinary, readHead, readViewableFile } from './projectFiles'

const NOT_FOUND = 404

/** PDF показывается встроенным просмотрщиком Chromium по своей схеме: `secure` и `stream` ему нужны. */
export const ATTACHMENT_SCHEME: Electron.CustomScheme = {
  scheme: ATTACHMENT_PROTOCOL,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
}

function isPdf(path: string): boolean {
  return extname(path).toLowerCase() === '.pdf'
}

/** Настоящий путь к существующему файлу; `null` — его нет или это не файл. */
async function existingFile(path: string): Promise<{ path: string; size: number } | null> {
  if (!isAbsolute(path)) {
    return null
  }
  const real = await realpath(path).catch(() => null)
  const info = real ? await stat(real).catch(() => null) : null
  return real && info?.isFile() ? { path: real, size: info.size } : null
}

/** Есть ли файл, сколько весит и чем его открыть. */
export async function attachmentInfo(path: string): Promise<AttachmentInfo> {
  const file = await existingFile(path)
  if (!file) {
    return null
  }
  if (imageTypeOfPath(file.path)) {
    return { kind: 'image', size: file.size }
  }
  if (isPdf(file.path)) {
    return { kind: 'pdf', size: file.size }
  }
  if (file.size > PROJECT_FILE_VIEW_LIMIT_BYTES) {
    return { kind: 'other', size: file.size }
  }
  const head = await readHead(file.path).catch(() => null)
  return { kind: head && !isBinary(head) ? 'text' : 'other', size: file.size }
}

/** Текст приложенного файла для встроенного просмотра. */
export async function readAttachment(path: string): Promise<ProjectFileContent> {
  const file = await existingFile(path)
  return file ? readViewableFile(file.path) : { kind: 'missing' }
}

/** Показывает файл в Finder; файла нет — ошибка, чтобы окно сказало об этом. */
export async function revealAttachment(path: string): Promise<void> {
  const file = await existingFile(path)
  if (!file) {
    throw new Error(`File not found: ${path}`)
  }
  shell.showItemInFolder(file.path)
}

/**
 * Отдаёт окну приложенные PDF по `atox-file://`. Только PDF: другие файлы окно читает
 * через `attachments.read`, а по этой схеме их не прочитать.
 */
export function handleAttachmentProtocol(): void {
  protocol.handle(ATTACHMENT_PROTOCOL, async (request) => {
    const path = attachmentPathOfUrl(request.url)
    const file = path && isPdf(path) ? await existingFile(path) : null
    if (!file || !isPdf(file.path)) {
      return new Response(null, { status: NOT_FOUND })
    }
    // net.fetch по file:// отдаёт файл потоком — большой PDF не читается в память целиком.
    const response = await net.fetch(pathToFileURL(file.path).toString())
    return new Response(response.body, {
      status: response.status,
      headers: { 'Content-Type': 'application/pdf' }
    })
  })
}
