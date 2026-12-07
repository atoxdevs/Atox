import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { Clipboard, ExternalLink, Eye, FolderOpen } from 'lucide-react'
import { formatFileSize, type AttachmentInfo } from '../../../shared/attachmentFiles'
import { imageUrl } from '../../../shared/imageProtocol'
import { AttachmentViewer } from '../components/AttachmentViewer'
import { ImageViewer } from '../components/ImageViewer'
import { ipcErrorMessage } from './ipcError'
import { showMenu, type MenuItem } from './menu'

const { atox } = window

/** Последние известные сведения о файлах: тот же файл в ленте и в поле ввода не проверяется дважды. */
const known = new Map<string, AttachmentInfo>()
const listeners = new Set<() => void>()

/** Перепроверяет файл и сообщает всем плиткам с ним. */
export async function refreshAttachmentInfo(path: string): Promise<AttachmentInfo> {
  const info = await atox.attachments.info(path).catch(() => null)
  known.set(path, info)
  listeners.forEach((listener) => listener())
  return info
}

/**
 * Сведения о приложенном файле для плитки: `undefined` — ещё проверяется, `null` — файла нет.
 * Файл перепроверяется, когда окно снова становится активным: его могли удалить снаружи.
 */
export function useAttachmentInfo(path: string): AttachmentInfo | undefined {
  const [, rerender] = useState(0)
  useEffect(() => {
    const listener = () => rerender((count) => count + 1)
    listeners.add(listener)
    if (!known.has(path)) {
      void refreshAttachmentInfo(path)
    }
    const onFocus = () => void refreshAttachmentInfo(path)
    window.addEventListener('focus', onFocus)
    return () => {
      listeners.delete(listener)
      window.removeEventListener('focus', onFocus)
    }
  }, [path])
  return known.get(path)
}

/** Подсказка плитки: полный путь и размер или что файла больше нет. */
export function attachmentTooltip(path: string, info: AttachmentInfo | undefined): string {
  if (info === null) {
    return `${path}\nFile not found`
  }
  return info ? `${path}\n${formatFileSize(info.size)}` : path
}

type Shown =
  | { kind: 'image'; path: string }
  | { kind: 'file'; path: string; info: AttachmentInfo; error?: string }

type AttachmentAction = 'open' | 'open-default' | 'reveal' | 'copy-path'

/**
 * Открытие приложенных файлов по клику: картинка — в просмотре картинок, текст и PDF —
 * во встроенном просмотре, остальное — программой по умолчанию. Пропавший файл показывает
 * «File not found», а не молчит.
 */
export function useAttachmentOpener(): {
  open(path: string): void
  contextMenu(path: string): (event: MouseEvent) => void
  viewer: ReactNode
} {
  const [shown, setShown] = useState<Shown | null>(null)

  const openDefault = useCallback(async (path: string, info: AttachmentInfo) => {
    try {
      await atox.files.open(path)
    } catch (error) {
      setShown({ kind: 'file', path, info, error: ipcErrorMessage(error) })
    }
  }, [])

  const open = useCallback(
    (path: string) => {
      void refreshAttachmentInfo(path).then((info) => {
        if (info?.kind === 'image') {
          setShown({ kind: 'image', path })
        } else if (info?.kind === 'other') {
          void openDefault(path, info)
        } else {
          setShown({ kind: 'file', path, info })
        }
      })
    },
    [openDefault]
  )

  const reveal = useCallback(async (path: string) => {
    try {
      await atox.attachments.reveal(path)
    } catch {
      setShown({ kind: 'file', path, info: await refreshAttachmentInfo(path) })
    }
  }, [])

  const contextMenu = useCallback(
    (path: string) => (event: MouseEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const items: MenuItem<AttachmentAction>[] = [
        { action: 'open', label: 'Open', icon: <Eye /> },
        { action: 'open-default', label: 'Open with Default App', icon: <ExternalLink /> },
        { action: 'reveal', label: 'Show in Finder', icon: <FolderOpen /> },
        { type: 'separator' },
        { action: 'copy-path', label: 'Copy Path', icon: <Clipboard /> }
      ]
      void showMenu(items, event).then(async (action) => {
        switch (action) {
          case 'open':
            open(path)
            break
          case 'open-default':
            void openDefault(path, await refreshAttachmentInfo(path))
            break
          case 'reveal':
            void reveal(path)
            break
          case 'copy-path':
            void navigator.clipboard.writeText(path)
            break
        }
      })
    },
    [open, openDefault, reveal]
  )

  const close = useCallback(() => setShown(null), [])
  const viewer =
    shown?.kind === 'image' ? (
      <ImageViewer image={{ src: imageUrl(shown.path), path: shown.path }} onClose={close} />
    ) : shown?.kind === 'file' ? (
      <AttachmentViewer
        path={shown.path}
        info={shown.info}
        error={shown.error}
        onOpenDefault={() => void openDefault(shown.path, shown.info)}
        onReveal={() => void reveal(shown.path)}
        onClose={close}
      />
    ) : null
  return { open, contextMenu, viewer }
}

