import { useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import { ChevronLeft, ChevronRight, Pencil, Plus, Trash2 } from 'lucide-react'
import type { Space } from '../../../shared/models'
import { findProjectColor } from '../../../shared/projectColors'
import {
  SPACE_STATUS_PRIORITY,
  useSpaceActivity,
  type SpaceActivity
} from '../hooks/ChatActivityContext'
import { useProjectsContext } from '../hooks/ProjectsContext'
import type { ChatActivityStatus } from '../lib/chatActivity'
import { colorSubmenu, parseColorAction } from '../lib/colorMenu'
import { showMenu, type MenuItem } from '../lib/menu'
import { StatusDot } from './ChatStatus'
import { InlineRename } from './InlineRename'

/** Сколько пространств доступно по ⌃1…⌃9. */
const NUMBERED_SPACES = 9

/** Как состояние звучит в подсказке пространства: «2 working, 1 unread». */
const COUNT_LABELS: Record<(typeof SPACE_STATUS_PRIORITY)[number], string> = {
  waiting: 'waiting',
  working: 'working',
  background: 'in background',
  unread: 'unread'
}

/**
 * Что из скрытого за краем строки вкладок стоит показать у края: фон внимания не требует,
 * поэтому за краем о нём не сообщаем.
 */
const EDGE_STATUSES: readonly ChatActivityStatus[] = ['waiting', 'unread', 'working']

/** Вкладки пространств, которые не видны целиком: за левым и за правым краем строки. */
interface Offscreen {
  before: readonly string[]
  after: readonly string[]
}

const NO_OFFSCREEN: Offscreen = { before: [], after: [] }

/** «Space 2 · 1 waiting, 2 working» — или просто имя, если в пространстве всё спокойно. */
function describeSpace(name: string, activity: SpaceActivity | undefined): string {
  if (!activity || activity.status === 'idle') {
    return name
  }
  const parts = SPACE_STATUS_PRIORITY.filter((key) => activity.counts[key] > 0).map(
    (key) => `${activity.counts[key]} ${COUNT_LABELS[key]}`
  )
  return `${name} · ${parts.join(', ')}`
}

/**
 * Пространства вкладками в одну строку: клик переключает, правый клик открывает действия
 * над пространством, «+» создаёт новое и сразу предлагает назвать его прямо во вкладке.
 *
 * У вкладок других пространств — сводное состояние их чатов теми же кружками, что у чатов:
 * так видно, что в другом пространстве агент ждёт ответа или закончил. Если такие вкладки
 * ушли за край строки, кружок самого важного из них стоит у этого края.
 */
export function SpacePicker() {
  const {
    projects,
    spaces,
    activeSpaceId,
    selectSpace,
    createSpace,
    renameSpace,
    setSpaceColor,
    removeSpace
  } = useProjectsContext()
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const activity = useSpaceActivity(projects)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const [offscreen, setOffscreen] = useState<Offscreen>(NO_OFFSCREEN)

  // Какие вкладки за краями строки: пересчитывается при прокрутке, изменении ширины сайдбара
  // и когда вкладки меняют ширину (появился или пропал кружок состояния).
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) {
      return
    }
    const measure = () => {
      const box = scroller.getBoundingClientRect()
      const before: string[] = []
      const after: string[] = []
      scroller.querySelectorAll<HTMLElement>('[data-space-id]').forEach((tab) => {
        const rect = tab.getBoundingClientRect()
        const spaceId = tab.dataset.spaceId as string
        if (rect.left < box.left - 1) {
          before.push(spaceId)
        } else if (rect.right > box.right + 1) {
          after.push(spaceId)
        }
      })
      setOffscreen((current) =>
        sameIds(current.before, before) && sameIds(current.after, after)
          ? current
          : { before, after }
      )
    }
    measure()
    scroller.addEventListener('scroll', measure, { passive: true })
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => {
      scroller.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [spaces, renamingId, activity, activeSpaceId])

  /** Самое важное из пространств за краем; открытое не в счёт — его чаты и так на экране. */
  const edgeSpace = (spaceIds: readonly string[]) => {
    const others = spaceIds.filter((id) => id !== activeSpaceId)
    for (const status of EDGE_STATUSES) {
      const spaceId = others.find((id) => activity.get(id)?.status === status)
      if (spaceId) {
        return { spaceId, status }
      }
    }
    return null
  }

  const renderEdge = (side: 'before' | 'after') => {
    const edge = edgeSpace(offscreen[side])
    if (!edge) {
      return null
    }
    const space = spaces.find(({ id }) => id === edge.spaceId)
    const label = describeSpace(space?.name ?? 'Space', activity.get(edge.spaceId))
    return (
      <button
        type="button"
        className="space-edge"
        data-side={side}
        aria-label={label}
        title={label}
        onClick={() =>
          scrollerRef.current
            ?.querySelector(`[data-space-id="${CSS.escape(edge.spaceId)}"]`)
            ?.scrollIntoView({
              inline: 'nearest',
              block: 'nearest',
              behavior: 'smooth'
            })
        }
      >
        {side === 'before' ? <ChevronLeft className="icon" /> : <ChevronRight className="icon" />}
        <StatusDot status={edge.status} />
      </button>
    )
  }

  const openMenu = async (space: Space, event: MouseEvent) => {
    event.preventDefault()
    const items: MenuItem<string>[] = [
      { action: 'rename', label: 'Rename Space', icon: <Pencil /> },
      colorSubmenu(space.color),
      ...(spaces.length > 1
        ? [
            {
              action: 'remove',
              label: 'Delete Space',
              icon: <Trash2 />,
              destructive: true
            } as const
          ]
        : [])
    ]
    const action = await showMenu(items, event)
    const color = parseColorAction(action)
    if (color !== undefined) {
      void setSpaceColor(space.id, color)
    } else if (action === 'rename') {
      setRenamingId(space.id)
    } else if (action === 'remove') {
      void removeSpace(space.id)
    }
  }

  const addSpace = async () => setRenamingId(await createSpace())

  return (
    <div className="space-picker">
      {renderEdge('before')}
      <div ref={scrollerRef} className="space-tabs" role="tablist" aria-label="Spaces">
        {spaces.map((space, index) => {
          const color = findProjectColor(space.color)
          // Цвет задаётся сразу для обеих тем, а нужный выбирает CSS по текущей теме.
          const colorStyle = color
            ? ({
                '--space-color': `light-dark(${color.light}, ${color.dark})`
              } as CSSProperties)
            : undefined
          if (space.id === renamingId) {
            return (
              <div
                key={space.id}
                className="space-tab space-tab--renaming"
                style={colorStyle}
                data-space-id={space.id}
              >
                <InlineRename
                  value={space.name}
                  label="Space name"
                  onSubmit={(name) => {
                    setRenamingId(null)
                    void renameSpace(space.id, name)
                  }}
                  onCancel={() => setRenamingId(null)}
                />
              </div>
            )
          }
          const active = space.id === activeSpaceId
          // У открытого пространства чаты и так на экране — кружок нужен только у остальных.
          const status = active ? 'idle' : (activity.get(space.id)?.status ?? 'idle')
          const description = describeSpace(space.name, active ? undefined : activity.get(space.id))
          return (
            <button
              key={space.id}
              type="button"
              role="tab"
              className="space-tab"
              style={colorStyle}
              data-space-id={space.id}
              aria-selected={active}
              aria-label={description}
              title={index < NUMBERED_SPACES ? `${description} (Ctrl+${index + 1})` : description}
              onClick={() => selectSpace(space.id)}
              onDoubleClick={() => setRenamingId(space.id)}
              onContextMenu={(event) => void openMenu(space, event)}
            >
              <span className="space-tab__dot" aria-hidden />
              <span
                className="space-tab__name"
                data-working={status === 'working' || undefined}
              >
                {space.name}
              </span>
              {/* Работающее пространство отмечает пульсирующее название, без кружка. */}
              {status !== 'idle' && status !== 'working' && <StatusDot status={status} />}
            </button>
          )
        })}
        <button
          type="button"
          className="space-tab space-tab--add"
          aria-label="New Space"
          title="New Space"
          onClick={() => void addSpace()}
        >
          <Plus className="icon" />
        </button>
      </div>
      {renderEdge('after')}
    </div>
  )
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}
