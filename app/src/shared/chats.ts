import type { Chat, Project } from './models'
import { clampToGroup, moveItem, moveItemWithinGroup } from './list'

/**
 * Чаты проекта хранятся одним списком: за каждым чатом пользователя сразу идут его дочерние
 * чаты — помощники, которых запустил его агент, и ответвления (forks). Так порядок
 * сохраняется без отдельной структуры.
 */
export function isWorkerChat(chat: Chat): boolean {
  return chat.parentChatId !== undefined
}

/**
 * Агент, который запустил этот чат как помощника; у чата пользователя и у ответвления
 * его нет: ответвление стоит под исходным чатом, но ему никто ничего не поручал.
 */
export function workerParentId(chat: Chat): string | undefined {
  return chat.fork ? undefined : chat.parentChatId
}

export function topLevelChats(chats: readonly Chat[]): Chat[] {
  return chats.filter((chat) => !isWorkerChat(chat))
}

export function workerChats(chats: readonly Chat[], parentChatId: string): Chat[] {
  return chats.filter((chat) => chat.parentChatId === parentChatId)
}

/** Список, где за каждым чатом верхнего уровня идут его помощники, в порядке `topLevel`. */
function withWorkers(chats: readonly Chat[], topLevel: readonly Chat[]): Chat[] {
  return topLevel.flatMap((chat) => [chat, ...workerChats(chats, chat.id)])
}

/** Закреплены оба или оба нет: закреплённые и остальные переставляются только среди своих. */
export function samePinning(a: { pinned?: true }, b: { pinned?: true }): boolean {
  return Boolean(a.pinned) === Boolean(b.pinned)
}

/** Сколько закреплённых в начале списка. */
function pinnedCount(items: readonly { pinned?: true }[]): number {
  return items.filter(({ pinned }) => pinned).length
}

/** Добавляет чат верхнего уровня под закреплёнными — наверх остальных, как новый. */
export function insertTopLevelChat(chats: readonly Chat[], chat: Chat, workers: Chat[] = []): Chat[] {
  const topLevel = topLevelChats(chats)
  const at = pinnedCount(topLevel)
  return withWorkers(
    [...chats, chat, ...workers],
    [...topLevel.slice(0, at), chat, ...topLevel.slice(at)]
  )
}

/**
 * Закрепляет чат верхнего уровня — в конец закреплённых — или открепляет — наверх остальных.
 * Помощники переезжают вместе с ним. `null` — менять нечего.
 */
export function pinChatInList(chats: readonly Chat[], chatId: string, pinned: boolean): Chat[] | null {
  const chat = chats.find(({ id }) => id === chatId)
  if (!chat || isWorkerChat(chat) || Boolean(chat.pinned) === pinned) {
    return null
  }
  const { pinned: _pinned, ...unpinned } = chat
  const changed: Chat = pinned ? { ...chat, pinned: true } : unpinned
  const others = topLevelChats(chats).filter(({ id }) => id !== chatId)
  const at = pinnedCount(others)
  return withWorkers(
    chats.map((other) => (other.id === chatId ? changed : other)),
    [...others.slice(0, at), changed, ...others.slice(at)]
  )
}

/** Добавляет дочерний чат (помощника или ответвление) в конец группы его чата. */
export function insertWorkerChat(chats: readonly Chat[], worker: Chat): Chat[] {
  return withWorkers([...chats, worker], topLevelChats(chats))
}

/**
 * Переносит чат верхнего уровня на позицию `toIndex` среди таких же чатов; помощники
 * переезжают вместе с ним. `null` — переносить нечего.
 */
export function moveChatGroup(
  chats: readonly Chat[],
  chatId: string,
  toIndex: number
): Chat[] | null {
  const topLevel = topLevelChats(chats)
  const fromIndex = topLevel.findIndex(({ id }) => id === chatId)
  const chat = topLevel[fromIndex]
  if (!chat) {
    return null
  }
  const moved = moveItem(topLevel, fromIndex, clampToGroup(topLevel, chat, toIndex, samePinning))
  return moved && withWorkers(chats, moved)
}

/**
 * Чаты без удалённого; его помощники и ответвления становятся обычными чатами. Они остаются
 * на месте, а у закреплённого чата — уходят под закреплённые: сами они не закреплены.
 */
export function removeChatFromList(chats: readonly Chat[], chatId: string): Chat[] {
  const remaining = chats.flatMap((chat) => {
    if (chat.id === chatId) {
      return []
    }
    if (chat.parentChatId === chatId) {
      const { parentChatId: _parent, fork: _fork, ...rest } = chat
      return [rest]
    }
    return [chat]
  })
  const topLevel = topLevelChats(remaining)
  return withWorkers(remaining, [
    ...topLevel.filter(({ pinned }) => pinned),
    ...topLevel.filter(({ pinned }) => !pinned)
  ])
}

/** Чаты в архиве проекта; у проектов прежних версий архива нет. */
export function archivedChats(project: Project): Chat[] {
  return project.archivedChats ?? []
}

/** Чат и его помощники — то, что убирается в архив и возвращается из него вместе. */
export function chatGroup(chats: readonly Chat[], chatId: string): Chat[] {
  return chats.filter((chat) => chat.id === chatId || chat.parentChatId === chatId)
}

/**
 * Чаты архива, которые показываются отдельно: помощник, убранный вместе со своим агентом,
 * входит в его запись и возвращается вместе с ним.
 */
export function archiveEntries(archived: readonly Chat[]): Chat[] {
  const archivedIds = new Set(archived.map(({ id }) => id))
  return archived.filter((chat) => !chat.parentChatId || !archivedIds.has(chat.parentChatId))
}

/**
 * Переносит проект на позицию `toIndex` в списке его пространства; закреплённые остаются
 * наверху, остальные — под ними. `null` — переносить нечего.
 */
export function moveProjectInSpace(
  projects: readonly Project[],
  projectId: string,
  toIndex: number
): Project[] | null {
  const fromIndex = projects.findIndex(({ id }) => id === projectId)
  const project = projects[fromIndex]
  if (!project) {
    return null
  }
  const space = projects.filter(({ spaceId }) => spaceId === project.spaceId)
  return moveItemWithinGroup(
    projects,
    fromIndex,
    clampToGroup(space, project, toIndex, samePinning),
    (a, b) => a.spaceId === b.spaceId
  )
}

/**
 * Закрепляет проект — в конец закреплённых его пространства — или открепляет — наверх
 * остальных. `null` — менять нечего.
 */
export function pinProjectInList(
  projects: readonly Project[],
  projectId: string,
  pinned: boolean
): Project[] | null {
  const project = projects.find(({ id }) => id === projectId)
  if (!project || Boolean(project.pinned) === pinned) {
    return null
  }
  const { pinned: _pinned, ...unpinned } = project
  const changed: Project = pinned ? { ...project, pinned: true } : unpinned
  const next = projects.map((other) => (other.id === projectId ? changed : other))
  const space = next.filter(({ spaceId }) => spaceId === project.spaceId)
  const others = space.filter(({ id }) => id !== projectId)
  return (
    moveItemWithinGroup(
      next,
      next.indexOf(changed),
      pinnedCount(others),
      (a, b) => a.spaceId === b.spaceId
    ) ?? next
  )
}
