import { X } from 'lucide-react'

interface SidePanelCloseProps {
  /** Нет — панель стоит рядом с чатом, и её закрывают кнопкой в шапке чата. */
  onClose?: () => void
}

/** Крестик в шапке панели, выехавшей поверх чата в узком окне. */
export function SidePanelClose({ onClose }: SidePanelCloseProps) {
  if (!onClose) {
    return null
  }
  return (
    <button
      type="button"
      className="icon-button side-panel__close"
      aria-label="Close panel"
      title="Close"
      onClick={onClose}
    >
      <X className="icon" />
    </button>
  )
}
