import { useLayoutEffect, useState, type RefObject } from 'react'
import { TERMINAL_WIDTH } from '../../../shared/settings'

/** Уже этого чату тесно: панель рядом с ним не встаёт. Совпадает с `--terminal-chat-min-width`. */
export const SIDE_PANEL_CHAT_MIN_WIDTH = 480

/** Ширина рабочей области, с которой панель стоит рядом с чатом, а не выезжает поверх него. */
export const SIDE_PANEL_DOCK_MIN_WIDTH = SIDE_PANEL_CHAT_MIN_WIDTH + TERMINAL_WIDTH.min

/**
 * Где стоят панели справа от чатов: `docked` — рядом с чатом, `overlay` — поверх него, когда
 * обоим не хватает ширины. Смотрит на ширину рабочей области, а не окна: её ужимает и сайдбар.
 */
export type SidePanelLayout = 'docked' | 'overlay'

export function useSidePanelLayout(ref: RefObject<HTMLElement | null>): SidePanelLayout {
  const [layout, setLayout] = useState<SidePanelLayout>('docked')

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) {
      return
    }
    const update = (width: number) =>
      setLayout(width < SIDE_PANEL_DOCK_MIN_WIDTH ? 'overlay' : 'docked')
    // Первый замер — до отрисовки: в узком окне панель не мелькает сжатой рядом с чатом.
    update(element.getBoundingClientRect().width)
    const observer = new ResizeObserver(([entry]) => {
      if (entry) {
        update(entry.contentRect.width)
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])

  return layout
}
