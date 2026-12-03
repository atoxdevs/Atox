import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Folder,
  FolderMinus,
  FolderOpen,
  GitPullRequest,
  Layers,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Shapes,
  SquarePen
} from 'lucide-react'
import { topLevelChats, workerChats } from '../../../shared/chats'
import type { Chat, Project, Space } from '../../../shared/models'
import { IS_MAC, IS_WINDOWS } from '../../../shared/platform'
import { findProjectColor } from '../../../shared/projectColors'
import { useChatActivityTracker } from '../hooks/ChatActivityContext'
import { useProjectActions } from '../hooks/ProjectsContext'
import type { ChatActivityStatus } from '../lib/chatActivity'
import { NO_CHAT_IDS } from '../lib/chatLayout'
import { colorSubmenu, parseColorAction } from '../lib/colorMenu'
import { showMenu } from '../lib/menu'
import { projectIconComponent } from '../lib/projectIcons'
import { ChatItem } from './ChatItem'
import { ChatStatus } from './ChatStatus'
import { IconPicker } from './IconPicker'
import { InlineRename } from './InlineRename'
import { SortableList, useSortableItem } from './SortableList'

/** Папка открывается в файловом менеджере системы: на macOS это Finder. */
const REVEAL_LABEL = IS_MAC
  ? 'Open in Finder'
  : IS_WINDOWS
    ? 'Show in Explorer'
    : 'Open in File Manager'

/** Пункт «Move to Space»: `space:<id>`. */
const SPACE_ACTION_PREFIX = 'space:'

/** Один и тот же пустой список помощников: карточке чата без них не из-за чего перерисовываться. */
const NO_WORKERS: Chat[] = []

interface ProjectItemProps {
  project: Project
  /** Текущая ветка git в папке проекта; `null` — папка не репозиторий. */
  branch: string | null
  /** Открывает коммиты, PR и issue проекта. */
  onOpenRepository(projectId: string): void
  /** Пространства — для пункта «Move to Space». */
  spaces: readonly Space[]
  /** Чат в фокусе, если он из этого проекта; иначе `null`. */
  activeChatId: string | null
  /** Чаты на экране, если они из этого проекта; иначе пусто. */
  visibleChatIds: readonly string[]
  /** Закреплённый проект можно сдвинуть выше или ниже среди закреплённых. */
  canMoveUp?: boolean
  canMoveDown?: boolean
  /** Последний закреплённый проект: под ним черта, отделяющая остальные. */
  pinEnd?: boolean
}

/**
 * Проект в сайдбаре. Всё, что зависит от выбора чата, приходит уже отфильтрованным по проекту:
 * выбор чата в другом проекте эту карточку не перерисовывает.
 */
export const ProjectItem = memo(function ProjectItem({
  project,
  branch,
  onOpenRepository,
  spaces,
  activeChatId,
  visibleChatIds,
  canMoveUp = false,
  canMoveDown = false,
  pinEnd = false
}: ProjectItemProps) {
  const {
    createChat,
    renameProject,
    setProjectColor,
    setProjectIcon,
    moveProjectToSpace,
    revealProject,
    removeProject,
    moveChat,
    pinProject,
    moveProjectBy
  } = useProjectActions()
  // При запуске проекты свёрнуты, кроме проекта открытого чата (его раскрывает эффект ниже):
  // список остаётся коротким, а раскрытие не запоминается.
  const [expanded, setExpanded] = useState(false)
  const chatIds = useMemo(() => project.chats.map(({ id }) => id), [project.chats])
  const [renaming, setRenaming] = useState(false)
  // Строка проекта, под которой открыт выбор значка; `null` — выбор закрыт.
  const [iconPickerAnchor, setIconPickerAnchor] = useState<Element | null>(null)
  // Проект тянут за его строку, а переносится он вместе со своими чатами.
  const { itemProps, handleProps } = useSortableItem(project.id, renaming)
  // Свой значок проекта заменяет папку; без него папка открыта, когда видны чаты.
  const CustomIcon = projectIconComponent(project.icon)
  const ProjectGlyph = CustomIcon ?? (expanded ? FolderOpen : Folder)
  const glyphClass = `icon project-icon${CustomIcon ? '' : ' project-icon--folder'}`
  const chatsId = useId()


  // Чат, открытый с клавиатуры или из уведомления, должен быть виден в сайдбаре.
  useEffect(() => {
    if (activeChatId) {
      setExpanded(true)
    }
  }, [activeChatId])

  const chatGroups = useMemo(
    () =>
      topLevelChats(project.chats).map((chat) => ({
        chat,
        workers: workerChats(project.chats, chat.id)
      })),
    [project.chats]
  )
  const topLevel = useMemo(() => chatGroups.map(({ chat }) => chat), [chatGroups])
  // Закреплённые чаты идут первыми: их число — граница, где под ними черта.
  const pinnedChats = useMemo(() => topLevel.filter(({ pinned }) => pinned).length, [topLevel])
  const workersByChatId = useMemo(
    () => new Map(chatGroups.map(({ chat, workers }) => [chat.id, workers])),
    [chatGroups]
  )

  // Из контекстного меню чат создаётся сразу с агентом по умолчанию: второе меню подряд неудобно.
  const createProjectChat = () => {
    setExpanded(true)
    void createChat(project.id)
  }

  const pickAgentForProjectChat = () => {
    setExpanded(true)
    void createChat(project.id)
  }

  const otherSpaces = spaces.filter(({ id }) => id !== project.spaceId)

  const openContextMenu = async (event: MouseEvent) => {
    event.preventDefault()
    const row = event.currentTarget
    const action = await showMenu(
      [
        { action: 'create-chat', label: 'New chat', icon: <SquarePen /> },
        ...(branch
          ? [
              {
                action: 'repository',
                label: 'Pull requests and Issues',
                icon: <GitPullRequest />
              }
            ]
          : []),
        { type: 'separator' },
        ...(project.pinned
          ? [
              { action: 'unpin', label: 'Unpin', icon: <PinOff /> },
              ...(canMoveUp ? [{ action: 'move-up', label: 'Move Up', icon: <ArrowUp /> }] : []),
              ...(canMoveDown ? [{ action: 'move-down', label: 'Move Down', icon: <ArrowDown /> }] : [])
            ]
          : [{ action: 'pin', label: 'Pin', icon: <Pin /> }]),
        { action: 'rename', label: 'Rename', icon: <Pencil /> },
        colorSubmenu(project.color),
        { action: 'icon', label: 'Icon…', icon: <Shapes /> },
        ...(otherSpaces.length > 0
          ? [
              {
                type: 'submenu' as const,
                label: 'Move to Space',
                icon: <Layers />,
                items: otherSpaces.map((space) => ({
                  action: `${SPACE_ACTION_PREFIX}${space.id}`,
                  label: space.name
                }))
              }
            ]
          : []),
        { action: 'reveal', label: REVEAL_LABEL, icon: <Folder /> },
        { action: 'copy-path', label: 'Copy path', icon: <Copy /> },
        { type: 'separator' },
        { action: 'remove', label: 'Remove from list', icon: <FolderMinus /> }
      ],
      event
    )
    const color = parseColorAction(action)
    if (color !== undefined) {
      void setProjectColor(project.id, color)
      return
    }
    if (action?.startsWith(SPACE_ACTION_PREFIX)) {
      void moveProjectToSpace(project.id, action.slice(SPACE_ACTION_PREFIX.length))
      return
    }
    switch (action) {
      case 'create-chat':
        createProjectChat()
        break
      case 'repository':
        onOpenRepository(project.id)
        break
      case 'pin':
      case 'unpin':
        void pinProject(project.id, action === 'pin')
        break
      case 'move-up':
      case 'move-down':
        void moveProjectBy(project.id, action === 'move-up' ? -1 : 1)
        break
      case 'rename':
        setRenaming(true)
        break
      case 'icon':
        setIconPickerAnchor(row)
        break
      case 'reveal':
        void revealProject(project.id)
        break
      case 'copy-path':
        void navigator.clipboard.writeText(project.path)
        break
      case 'remove':
        void removeProject(project.id)
        break
    }
  }

  const color = findProjectColor(project.color)
  // Цвет задаётся сразу для обеих тем, а нужный выбирает CSS по текущей теме.
  const projectColor = color && `light-dark(${color.light}, ${color.dark})`
  const colorStyle = projectColor
    ? ({ '--project-color': projectColor } as CSSProperties)
    : undefined

  return (
    <li className="project-item" data-pin-end={pinEnd} {...itemProps}>
      <div
        className="row row--project"
        data-colored={Boolean(color)}
        style={colorStyle}
        title={project.path}
        onContextMenu={openContextMenu}
        {...handleProps}
      >
        {renaming ? (
          <div className="row__main">
            <ProjectGlyph className={glyphClass} />
            <InlineRename
              value={project.name}
              label="Project name"
              onSubmit={(name) => {
                setRenaming(false)
                void renameProject(project.id, name)
              }}
              onCancel={() => setRenaming(false)}
            />
          </div>
        ) : (
          <button
            type="button"
            className="row__main"
            aria-expanded={expanded}
            aria-controls={chatsId}
            onClick={() => setExpanded((value) => !value)}
          >
            <ProjectGlyph className={glyphClass} />
            {project.pinned ? (
              <span className="pinned-title">
                <Pin className="pin-mark" aria-label="Pinned" />
                <span className="row__label">{project.name}</span>
              </span>
            ) : (
              <span className="row__label">{project.name}</span>
            )}
            {/* Свёрнутый проект показывает состояние своих чатов; раскрытый — его видно у чатов. */}
            {!expanded && <ProjectActivityStatus chatIds={chatIds} />}
          </button>
        )}
        <button
          type="button"
          className="row__action"
          aria-label="New chat"
          onClick={pickAgentForProjectChat}
        >
          <Plus className="icon" />
        </button>
      </div>
      {iconPickerAnchor && (
        <IconPicker
          anchor={iconPickerAnchor}
          selected={project.icon}
          color={projectColor}
          onPick={(icon) => void setProjectIcon(project.id, icon)}
          onClose={() => setIconPickerAnchor(null)}
        />
      )}

      {/* Свёрнутые чаты остаются в DOM, чтобы список плавно раскрывался и сворачивался. */}
      <div id={chatsId} className="project-chats" data-expanded={expanded} inert={!expanded}>
        <div className="project-chats__content">
          {project.chats.length > 0 && (
            <SortableList items={topLevel} onMove={(id, toIndex) => void moveChat(id, toIndex)}>
              {(chat, index) => {
                const workers = workersByChatId.get(chat.id) ?? NO_WORKERS
                const inGroup = (id: string) =>
                  id === chat.id || workers.some((worker) => worker.id === id)
                return (
                  <ChatItem
                    key={chat.id}
                    chat={chat}
                    workers={workers}
                    activeChatId={activeChatId && inGroup(activeChatId) ? activeChatId : null}
                    visibleChatIds={visibleChatIds.some(inGroup) ? visibleChatIds : NO_CHAT_IDS}
                    // Рядом открываются чаты того проекта, где чат в фокусе: раскладка у каждого
                    // проекта своя.
                    canOpenBesideActive={activeChatId !== null}
                    canMoveUp={Boolean(chat.pinned) && index > 0}
                    canMoveDown={Boolean(chat.pinned) && index < pinnedChats - 1}
                    pinEnd={index === pinnedChats - 1 && pinnedChats < topLevel.length}
                  />
                )
              }}
            </SortableList>
          )}
        </div>
      </div>
    </li>
  )
})

/** Что показать у свёрнутого проекта, если у его чатов разные состояния. */
const PROJECT_STATUS_PRIORITY: readonly ChatActivityStatus[] = [
  'waiting',
  'working',
  'background',
  'unread'
]

/** Самое важное состояние среди чатов проекта: ждёт ответа, работает, в фоне, не прочитано. */
function ProjectActivityStatus({ chatIds }: { chatIds: readonly string[] }) {
  const tracker = useChatActivityTracker()
  const subscribe = useCallback((listener: () => void) => tracker.subscribe(listener), [tracker])
  const status = useSyncExternalStore(subscribe, () => {
    const statuses = chatIds.map((id) => tracker.status(id))
    return PROJECT_STATUS_PRIORITY.find((candidate) => statuses.includes(candidate)) ?? 'idle'
  })
  const backgroundTasks = useSyncExternalStore(subscribe, () =>
    chatIds.reduce((sum, id) => sum + tracker.backgroundTaskCount(id), 0)
  )
  if (status === 'idle') {
    return null
  }
  return (
    <span className="project-status">
      <ChatStatus status={status} backgroundTasks={backgroundTasks} />
    </span>
  )
}
