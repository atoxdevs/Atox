import type { ChatActivityStatus } from '../lib/chatActivity'
import { HoverHint, useHoverHint } from './HoverHint'

const STATUS_LABELS: Record<ChatActivityStatus, string> = {
  idle: 'Idle',
  working: 'Working',
  waiting: 'Waiting for you',
  background: 'Working in the background',
  unread: 'Finished'
}

interface ChatStatusProps {
  status: ChatActivityStatus
  /** Сколько фоновых задач идёт у агента — для подписи состояния `background`. */
  backgroundTasks?: number
}

/**
 * Кружок состояния чата в колонке иконок: нейтральный, пульсирует во время работы, полое кольцо —
 * ход закончился, но идут фоновые задачи, оранжевый — агент ждёт ответа, голубой — закончил.
 */
export function ChatStatus({ status, backgroundTasks = 0 }: ChatStatusProps) {
  const hint = useHoverHint()
  const label =
    status === 'background' && backgroundTasks > 0
      ? `${STATUS_LABELS.background} · ${backgroundTasks === 1 ? '1 task' : `${backgroundTasks} tasks`}`
      : STATUS_LABELS[status]
  // Подпись при наведении — только у фона: полое кольцо без неё легко принять за что-то другое.
  const hinted = status === 'background'
  return (
    <span
      className="chat-status"
      role="img"
      aria-label={label}
      onMouseEnter={hinted ? (event) => hint.show(event.currentTarget) : undefined}
      onMouseLeave={hinted ? hint.hide : undefined}
    >
      <span className="chat-status__dot" data-status={status} />
      {hinted && hint.anchor && (
        <HoverHint anchor={hint.anchor} placement="above">
          {label}
        </HoverHint>
      )}
    </span>
  )
}

/** Тот же кружок без подписи — для мест, где подпись несёт сама кнопка (вкладки пространств). */
export function StatusDot({ status }: { status: ChatActivityStatus }) {
  return (
    <span className="chat-status" aria-hidden>
      <span className="chat-status__dot" data-status={status} />
    </span>
  )
}
