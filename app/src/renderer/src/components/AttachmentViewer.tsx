import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ExternalLink, FileX, FolderOpen, X } from 'lucide-react'
import { attachmentUrl, formatFileSize, type AttachmentInfo } from '../../../shared/attachmentFiles'
import type { ProjectFileContent } from '../../../shared/projectFiles'
import { fileName } from '../lib/attachments'
import { ipcErrorMessage } from '../lib/ipcError'
import { getOpenMenu } from '../lib/menu'
import { CodeView } from './CodeView'

interface AttachmentViewerProps {
  path: string
  /** `null` — файла больше нет. */
  info: AttachmentInfo
  /** Файл не открылся программой по умолчанию. */
  error?: string
  onOpenDefault(): void
  onReveal(): void
  onClose(): void
}

type TextState =
  | { kind: 'loading' }
  | { kind: 'loaded'; content: ProjectFileContent }
  | { kind: 'failed'; message: string }

/**
 * Приложенный файл поверх окна: текст и код — с подсветкой, PDF — просмотрщиком Chromium.
 * Escape или клик по фону закрывают его; сверху — открыть программой по умолчанию и показать
 * в Finder.
 */
export function AttachmentViewer({
  path,
  info,
  error,
  onOpenDefault,
  onReveal,
  onClose
}: AttachmentViewerProps) {
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Перехват на этапе погружения: Escape закрывает просмотр, а не останавливает агента.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !getOpenMenu()) {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const missing = info === null
  return createPortal(
    <div className="attachment-viewer" role="dialog" aria-label={fileName(path)} onClick={onClose}>
      <div className="attachment-viewer__panel" onClick={(event) => event.stopPropagation()}>
        <header className="attachment-viewer__header">
          <div className="attachment-viewer__title" title={path}>
            <span className="attachment-viewer__name">{fileName(path)}</span>
            <span className="attachment-viewer__meta">
              {missing ? 'File not found' : formatFileSize(info.size)}
              {' · '}
              {path}
            </span>
          </div>
          {!missing && (
            <>
              <button
                type="button"
                className="attachment-viewer__action"
                aria-label="Open with default app"
                title="Open with default app"
                onClick={onOpenDefault}
              >
                <ExternalLink className="icon" />
              </button>
              <button
                type="button"
                className="attachment-viewer__action"
                aria-label="Show in Finder"
                title="Show in Finder"
                onClick={onReveal}
              >
                <FolderOpen className="icon" />
              </button>
            </>
          )}
          <button
            type="button"
            className="attachment-viewer__action"
            aria-label="Close"
            title="Close (Esc)"
            onClick={onClose}
          >
            <X className="icon" />
          </button>
        </header>
        <div className="attachment-viewer__body">
          {missing ? (
            <MissingFile path={path} />
          ) : error ? (
            <p className="attachment-viewer__message" role="alert">
              Couldn’t open the file. {error}
            </p>
          ) : info.kind === 'pdf' ? (
            <iframe className="attachment-viewer__pdf" src={attachmentUrl(path)} title={fileName(path)} />
          ) : (
            <TextAttachment path={path} onOpenDefault={onOpenDefault} />
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}

function MissingFile({ path }: { path: string }) {
  return (
    <div className="attachment-viewer__missing" role="alert">
      <FileX className="attachment-viewer__missing-icon" aria-hidden />
      <p className="attachment-viewer__missing-title">File not found</p>
      <p className="attachment-viewer__message">
        It was moved or deleted after it was attached:
        <br />
        <code>{path}</code>
      </p>
    </div>
  )
}

function TextAttachment({ path, onOpenDefault }: { path: string; onOpenDefault(): void }) {
  const [state, setState] = useState<TextState>({ kind: 'loading' })
  useEffect(() => {
    let disposed = false
    window.atox.attachments
      .read(path)
      .then((content) => !disposed && setState({ kind: 'loaded', content }))
      .catch(
        (error: unknown) =>
          !disposed && setState({ kind: 'failed', message: ipcErrorMessage(error) })
      )
    return () => {
      disposed = true
    }
  }, [path])

  if (state.kind === 'loading') {
    return <p className="attachment-viewer__message">Loading…</p>
  }
  if (state.kind === 'failed') {
    return (
      <p className="attachment-viewer__message" role="alert">
        Couldn’t open the file. {state.message}
      </p>
    )
  }
  const { content } = state
  switch (content.kind) {
    case 'text':
      return <CodeView path={path} content={content.content} />
    case 'missing':
      return <MissingFile path={path} />
    case 'binary':
    case 'too-large':
      return (
        <div className="attachment-viewer__missing">
          <p className="attachment-viewer__message">
            {content.kind === 'binary'
              ? 'This file can’t be shown here.'
              : `This file is too large to show here (${formatFileSize(content.size)}).`}
          </p>
          <button type="button" className="attachment-viewer__button" onClick={onOpenDefault}>
            Open with default app
          </button>
        </div>
      )
  }
}
