import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { DEFAULT_AGENT_ID, isAgentId, type AgentId } from '../shared/agents'
import type { ChatConfiguration, ModelSelection } from '../shared/conversation'
import {
  archivedChats,
  chatGroup,
  insertTopLevelChat,
  insertWorkerChat,
  moveChatGroup,
  moveProjectInSpace,
  pinChatInList,
  pinProjectInList,
  removeChatFromList,
  workerChats
} from '../shared/chats'
import type { Chat, Project, Space, SpacesState } from '../shared/models'
import type { ProjectColor } from '../shared/projectColors'
import type { ProjectIcon } from '../shared/projectIcons'
import { clampSplitPosition, DEFAULT_SPLIT_POSITION } from '../shared/split'
import { JsonFileWriter, readVersionedJson } from './jsonFile'

const STORE_VERSION = 1

/**
 * Пространства добавлены в файл той же версии: данные прежнего формата просто получают
 * пространство по умолчанию, а смена версии отложила бы их файл как несовместимый.
 */
interface StoreFile {
  version: typeof STORE_VERSION
  spaces?: Space[]
  activeSpaceId?: string
  projects: Project[]
}

/** Пространство, которое создаётся при первом запуске и в которое попадают прежние проекты. */
const DEFAULT_SPACE_NAME = 'Main'

/** Начало названия нового пространства; пользователь сразу может его переименовать. */
const NEW_SPACE_NAME = 'Space'

/** Что добавляется к названию чата, когда его ответвляют. */
const FORK_TITLE_SUFFIX = ' (fork)'

export interface ChatLocation {
  project: Project
  chat: Chat
}

/** Пространства, проекты и их чаты, сохраняемые в JSON-файл. */
export class ProjectStore {
  private constructor(
    private readonly file: JsonFileWriter,
    private spaces: Space[],
    private activeSpaceId: string,
    private projects: Project[]
  ) {}

  static async load(filePath: string): Promise<ProjectStore> {
    const data = await readVersionedJson<StoreFile>(filePath, STORE_VERSION)
    const projects = Array.isArray(data?.projects) ? data.projects : []
    const allChats = projects.flatMap((project) => [...project.chats, ...archivedChats(project)])
    for (const chat of allChats) {
      // Чаты прежних версий были терминалами: в них теперь разговор с агентом по умолчанию.
      if (!isAgentId(chat.agent)) {
        chat.agent = DEFAULT_AGENT_ID
      }
      // Прежние версии хранили разговор на стороне агента в чате; теперь он в файле ленты.
      delete (chat as { sessionId?: string }).sessionId
    }
    const saved = Array.isArray(data?.spaces) ? data.spaces : []
    const spaces = saved.length > 0 ? saved : [createSpace(DEFAULT_SPACE_NAME)]
    // Проект без существующего пространства (в том числе из прежнего формата) — в первом.
    const spaceIds = new Set(spaces.map(({ id }) => id))
    for (const project of projects) {
      if (!spaceIds.has(project.spaceId)) {
        project.spaceId = spaces[0]!.id
      }
    }
    const activeSpaceId =
      data?.activeSpaceId && spaceIds.has(data.activeSpaceId) ? data.activeSpaceId : spaces[0]!.id
    return new ProjectStore(new JsonFileWriter(filePath), spaces, activeSpaceId, projects)
  }

  list(): Project[] {
    return this.projects
  }

  listSpaces(): SpacesState {
    return { spaces: this.spaces, activeSpaceId: this.activeSpaceId }
  }

  /** Создаёт пространство с названием по порядку («Space 2») и сразу открывает его. */
  createSpace(): Space {
    const space = createSpace(`${NEW_SPACE_NAME} ${this.spaces.length + 1}`)
    this.spaces.push(space)
    this.activeSpaceId = space.id
    this.persist()
    return space
  }

  renameSpace(spaceId: string, name: string): void {
    const space = this.getSpace(spaceId)
    const trimmed = name.trim()
    if (trimmed && space.name !== trimmed) {
      space.name = trimmed
      this.persist()
    }
  }

  setSpaceColor(spaceId: string, color: ProjectColor | null): void {
    const space = this.getSpace(spaceId)
    if ((space.color ?? null) === color) {
      return
    }
    if (color) {
      space.color = color
    } else {
      delete space.color
    }
    this.persist()
  }

  setActiveSpace(spaceId: string): void {
    if (this.activeSpaceId !== this.getSpace(spaceId).id) {
      this.activeSpaceId = spaceId
      this.persist()
    }
  }

  /**
   * Удаляет пространство; его проекты переходят в соседнее, ничего не теряется.
   * Последнее пространство удалить нельзя. Возвращает пространство, куда ушли проекты.
   */
  removeSpace(spaceId: string): Space {
    const heir = this.findSpaceHeir(spaceId)
    if (!heir) {
      throw new Error(`Space ${spaceId} cannot be removed`)
    }
    this.spaces = this.spaces.filter(({ id }) => id !== spaceId)
    this.projects
      .filter((project) => project.spaceId === spaceId)
      .forEach((project) => (project.spaceId = heir.id))
    if (this.activeSpaceId === spaceId) {
      this.activeSpaceId = heir.id
    }
    this.persist()
    return heir
  }

  /** Переносит проект в другое пространство — в конец его списка. */
  moveProjectToSpace(projectId: string, spaceId: string): void {
    const project = this.getProject(projectId)
    if (project.spaceId === this.getSpace(spaceId).id) {
      return
    }
    project.spaceId = spaceId
    this.projects = [...this.projects.filter((other) => other !== project), project]
    // Закреплённый проект встаёт в конец закреплённых нового пространства.
    if (project.pinned) {
      delete project.pinned
      this.projects = pinProjectInList(this.projects, projectId, true) ?? this.projects
    }
    this.persist()
  }

  /** Куда перейдут проекты при удалении пространства: в предыдущее, а у первого — в следующее. */
  findSpaceHeir(spaceId: string): Space | undefined {
    const index = this.spaces.findIndex(({ id }) => id === spaceId)
    return index < 0 ? undefined : this.spaces[index === 0 ? 1 : index - 1]
  }

  findSpace(spaceId: string): Space | undefined {
    return this.spaces.find(({ id }) => id === spaceId)
  }

  /** Добавляет папку в пространство; уже добавленная папка остаётся там, где была. */
  addProject(path: string, spaceId: string): Project {
    const existing = this.projects.find((project) => project.path === path)
    if (existing) {
      return existing
    }

    const project: Project = {
      id: randomUUID(),
      name: basename(path),
      path,
      spaceId: this.getSpace(spaceId).id,
      chats: []
    }
    this.projects.push(project)
    this.persist()
    return project
  }

  /** Удаляет проект из списка (папка на диске не трогается) и возвращает его. */
  removeProject(projectId: string): Project | undefined {
    const project = this.findProject(projectId)
    if (project) {
      this.projects = this.projects.filter(({ id }) => id !== projectId)
      this.persist()
    }
    return project
  }

  /** Меняет отображаемое имя проекта; папка на диске не переименовывается. */
  renameProject(projectId: string, name: string): void {
    const project = this.getProject(projectId)
    const trimmed = name.trim()
    if (trimmed && project.name !== trimmed) {
      project.name = trimmed
      this.persist()
    }
  }

  /** Задаёт цвет папки проекта; `null` возвращает обычную. */
  setProjectColor(projectId: string, color: ProjectColor | null): void {
    const project = this.getProject(projectId)
    if ((project.color ?? null) === color) {
      return
    }
    if (color) {
      project.color = color
    } else {
      delete project.color
    }
    this.persist()
  }

  /** Задаёт значок папки проекта; `null` возвращает обычную папку. */
  setProjectIcon(projectId: string, icon: ProjectIcon | null): void {
    const project = this.getProject(projectId)
    if ((project.icon ?? null) === icon) {
      return
    }
    if (icon) {
      project.icon = icon
    } else {
      delete project.icon
    }
    this.persist()
  }

  /**
   * Запоминает два чата проекта, открытые рядом; `null` — рядом ничего не открыто.
   * Положение разделителя сохраняется, когда меняется один из чатов.
   */
  setProjectSplit(projectId: string, chatIds: readonly string[] | null): void {
    const project = this.getProject(projectId)
    if (!chatIds) {
      if (project.split) {
        delete project.split
        this.persist()
      }
      return
    }
    const [left, right] = chatIds
    const belongsToProject = (id: string | undefined) =>
      project.chats.some((chat) => chat.id === id)
    if (
      chatIds.length !== 2 ||
      left === right ||
      !belongsToProject(left) ||
      !belongsToProject(right)
    ) {
      throw new Error(`Invalid chats to open side by side: ${chatIds.join(', ')}`)
    }
    project.split = {
      chatIds: [left!, right!],
      position: project.split?.position ?? DEFAULT_SPLIT_POSITION
    }
    this.persist()
  }

  setProjectSplitPosition(projectId: string, position: number): void {
    const split = this.getProject(projectId).split
    if (split) {
      split.position = clampSplitPosition(position)
      this.persist()
    }
  }

  /** Переносит проект на позицию `toIndex` в списке его пространства, среди закреплённых или остальных. */
  moveProject(projectId: string, toIndex: number): void {
    const projects = moveProjectInSpace(this.projects, projectId, toIndex)
    if (projects) {
      this.projects = projects
      this.persist()
    }
  }

  /** Закрепляет проект наверху пространства или открепляет его. */
  setProjectPinned(projectId: string, pinned: boolean): void {
    const projects = pinProjectInList(this.projects, projectId, pinned)
    if (projects) {
      this.projects = projects
      this.persist()
    }
  }

  /** Новый чат; `selection` — модель и эффорт, с которыми он начнётся. */
  createChat(projectId: string, agent: AgentId, selection: Partial<ModelSelection> = {}): Chat {
    const project = this.getProject(projectId)
    const chat: Chat = { ...newChat(project, agent), ...selection }
    // Новые чаты сверху, как в Codex и Cursor, — но под закреплёнными.
    project.chats = insertTopLevelChat(project.chats, chat)
    this.persist()
    return chat
  }

  /**
   * Чат агента задачи с доски: со своим названием, в worktree задачи и под учётной записью
   * GitHub, через которую видна задача.
   */
  createTaskChat(
    projectId: string,
    agent: AgentId,
    selection: Partial<ModelSelection>,
    task: { title: string; worktree: string; githubAccount: string }
  ): Chat {
    const project = this.getProject(projectId)
    const chat: Chat = {
      ...newChat(project, agent),
      ...selection,
      title: task.title,
      hasCustomTitle: true,
      worktree: task.worktree,
      githubAccount: task.githubAccount
    }
    project.chats = insertTopLevelChat(project.chats, chat)
    this.persist()
    return chat
  }

  /**
   * Создаёт чат помощника, которого запустил агент чата `parentChatId`: в той же папке,
   * сразу под ним и его прежними помощниками. `title` — название, которое дал агент,
   * `selection` — модель и эффорт помощника.
   */
  createWorkerChat(
    parentChatId: string,
    agent: AgentId,
    title?: string,
    selection: Partial<ModelSelection> = {}
  ): ChatLocation {
    const location = this.findChat(parentChatId)
    if (!location) {
      throw new Error(`Chat ${parentChatId} not found`)
    }
    const { project } = location
    const trimmed = title?.trim()
    const parent = location.chat
    const chat: Chat = {
      ...newChat(project, agent),
      ...selection,
      // Помощник того же агента работает под тем же аккаунтом: основной мог упереться в лимит.
      ...(parent.account && parent.agent === agent && { account: parent.account }),
      ...(trimmed && { title: trimmed, hasCustomTitle: true }),
      parentChatId
    }
    project.chats = insertWorkerChat(project.chats, chat)
    this.persist()
    return { project, chat }
  }

  /**
   * Создаёт ответвление чата: тот же агент, модель, папка и учётная запись GitHub. Оно
   * встаёт в конец группы исходного чата, а ответвление ответвления — рядом с ним, под тем
   * же чатом: глубже одного уровня список не растёт. `title` — название, которое дал агент;
   * `workerOf` — ответвление становится помощником этого чата, а не просто ответвлением.
   */
  createForkChat(
    sourceChatId: string,
    { title, workerOf }: { title?: string; workerOf?: string } = {}
  ): ChatLocation {
    const location = this.findChat(sourceChatId)
    if (!location) {
      throw new Error(`Chat ${sourceChatId} not found`)
    }
    const { project, chat: source } = location
    const chat: Chat = {
      ...newChat(project, source.agent),
      title: title?.trim() || `${source.title}${FORK_TITLE_SUFFIX}`,
      hasCustomTitle: true,
      ...(workerOf
        ? { parentChatId: workerOf }
        : { parentChatId: source.parentChatId ?? source.id, fork: true as const }),
      ...(source.model && { model: source.model }),
      ...(source.effort && { effort: source.effort }),
      ...(source.serviceTier && { serviceTier: source.serviceTier }),
      ...(source.account && { account: source.account }),
      ...(source.worktree && { worktree: source.worktree }),
      ...(source.githubAccount && { githubAccount: source.githubAccount })
    }
    project.chats = insertWorkerChat(project.chats, chat)
    this.persist()
    return { project, chat }
  }

  /**
   * Возвращает к основному аккаунту все чаты, которые работали под `accountId`, — в том числе
   * архивные. Возвращает идентификаторы тех, что изменились.
   */
  clearAccount(accountId: string): string[] {
    const cleared: string[] = []
    for (const project of this.projects) {
      for (const chat of [...project.chats, ...archivedChats(project)]) {
        if (chat.account === accountId) {
          delete chat.account
          cleared.push(chat.id)
        }
      }
    }
    if (cleared.length > 0) {
      this.persist()
    }
    return cleared
  }

  removeChat(chatId: string): void {
    const location = this.findChat(chatId)
    if (location) {
      const { project } = location
      project.chats = removeChatFromList(project.chats, chatId)
      // Без удалённого чата открывать рядом больше нечего.
      if (project.split?.chatIds.includes(chatId)) {
        delete project.split
      }
      this.persist()
    }
  }

  /**
   * Убирает чат в архив вместе с его помощниками (помощник уходит один) и возвращает
   * убранные чаты. `findChat` их больше не находит — агентам в них не запуститься.
   */
  archiveChat(chatId: string): Chat[] {
    const project = this.findChat(chatId)?.project
    if (!project) {
      return []
    }
    const archivedAt = Date.now()
    // Чат в архиве не закреплён и, вернувшись, закреплённым не станет.
    const group = chatGroup(project.chats, chatId).map(({ pinned: _pinned, ...chat }) => ({
      ...chat,
      archivedAt
    }))
    const ids = new Set(group.map(({ id }) => id))
    project.chats = project.chats.filter(({ id }) => !ids.has(id))
    project.archivedChats = [...group, ...archivedChats(project)]
    if (project.split?.chatIds.some((id) => ids.has(id))) {
      delete project.split
    }
    this.persist()
    return group
  }

  /**
   * Возвращает чат из архива вместе с помощниками, убранными с ним: наверх, под закреплённые.
   * Помощник, чей агент не в архиве, встаёт в его группу, а без агента становится обычным чатом.
   */
  restoreChat(chatId: string): void {
    const location = this.findArchivedChat(chatId)
    if (!location) {
      return
    }
    const { project, chat } = location
    const archived = archivedChats(project)
    const workers = workerChats(archived, chatId)
    const restoredIds = new Set([chatId, ...workers.map(({ id }) => id)])
    const remaining = archived.filter(({ id }) => !restoredIds.has(id))
    setArchivedChats(project, remaining)
    const { parentChatId, fork, ...restored } = unarchived(chat)
    if (parentChatId && project.chats.some(({ id }) => id === parentChatId)) {
      project.chats = insertWorkerChat(project.chats, {
        ...restored,
        parentChatId,
        ...(fork && { fork })
      })
    } else {
      project.chats = insertTopLevelChat(project.chats, restored, workers.map(unarchived))
    }
    this.persist()
  }

  /** Удаляет чат из архива насовсем; его помощники, как и при обычном удалении, остаются. */
  removeArchivedChat(chatId: string): void {
    const project = this.findArchivedChat(chatId)?.project
    if (project) {
      setArchivedChats(project, removeChatFromList(archivedChats(project), chatId))
      this.persist()
    }
  }

  /**
   * Переносит чат на позицию `toIndex` среди чатов верхнего уровня его проекта (агент чата
   * работает в папке проекта); помощники переезжают вместе с ним.
   */
  moveChat(chatId: string, toIndex: number): void {
    const project = this.findChat(chatId)?.project
    if (!project) {
      return
    }
    const chats = moveChatGroup(project.chats, chatId, toIndex)
    if (chats) {
      project.chats = chats
      this.persist()
    }
  }

  /**
   * Закрепляет чат наверху его списка или открепляет: чат верхнего уровня — наверху проекта,
   * помощника или ответвление — наверху дочерних чатов своего чата.
   */
  setChatPinned(chatId: string, pinned: boolean): void {
    const project = this.findChat(chatId)?.project
    const chats = project && pinChatInList(project.chats, chatId, pinned)
    if (project && chats) {
      project.chats = chats
      this.persist()
    }
  }

  renameChat(chatId: string, title: string): void {
    const chat = this.findChat(chatId)?.chat
    const trimmed = title.trim()
    if (chat && trimmed) {
      chat.title = trimmed
      chat.hasCustomTitle = true
      this.persist()
    }
  }

  /**
   * Название из первого сообщения применяется, только пока пользователь не задал своё.
   * `true` — название изменилось.
   */
  applyAutomaticTitle(chatId: string, title: string): boolean {
    const chat = this.findChat(chatId)?.chat
    if (!chat || chat.hasCustomTitle || !title || chat.title === title) {
      return false
    }
    chat.title = title
    this.persist()
    return true
  }

  /**
   * Меняет агента, модель или эффорт чата; `null` возвращает значение по умолчанию.
   * Агента можно сменить, только пока разговор с ним не начат (`started`).
   * `true` — что-то изменилось.
   */
  configureChat(
    chatId: string,
    { agent, model, effort, serviceTier, account }: ChatConfiguration
  ): boolean {
    const chat = this.findChat(chatId)?.chat
    if (!chat) {
      return false
    }
    const snapshot = () =>
      JSON.stringify([chat.agent, chat.model, chat.effort, chat.serviceTier, chat.account])
    const before = snapshot()
    if (agent && agent !== chat.agent) {
      // Модели и аккаунты у агентов свои: выбор прежнего агента новому не подходит.
      chat.agent = agent
      delete chat.model
      delete chat.effort
      delete chat.serviceTier
      delete chat.account
    }
    if (account !== undefined) {
      setOptional(chat, 'account', account)
    }
    if (model !== undefined) {
      setOptional(chat, 'model', model)
    }
    if (effort !== undefined) {
      setOptional(chat, 'effort', effort)
    }
    if (serviceTier !== undefined) {
      setOptional(chat, 'serviceTier', serviceTier)
    }
    const changed = snapshot() !== before
    if (changed) {
      this.persist()
    }
    return changed
  }

  findProject(projectId: string): Project | undefined {
    return this.projects.find(({ id }) => id === projectId)
  }

  getProject(projectId: string): Project {
    const project = this.findProject(projectId)
    if (!project) {
      throw new Error(`Project ${projectId} not found`)
    }
    return project
  }

  private getSpace(spaceId: string): Space {
    const space = this.findSpace(spaceId)
    if (!space) {
      throw new Error(`Space ${spaceId} not found`)
    }
    return space
  }

  findChat(chatId: string): ChatLocation | undefined {
    for (const project of this.projects) {
      const chat = project.chats.find(({ id }) => id === chatId)
      if (chat) {
        return { project, chat }
      }
    }
    return undefined
  }

  findArchivedChat(chatId: string): ChatLocation | undefined {
    for (const project of this.projects) {
      const chat = archivedChats(project).find(({ id }) => id === chatId)
      if (chat) {
        return { project, chat }
      }
    }
    return undefined
  }

  /** Дожидается окончания всех начатых записей — вызывается перед выходом из приложения. */
  flush(): Promise<void> {
    return this.file.flush()
  }

  /**
   * Сохраняет состояние сразу, без задержки: изменение, сделанное за мгновение до выхода,
   * тоже должно попасть на диск.
   */
  private persist(): void {
    const data: StoreFile = {
      version: STORE_VERSION,
      spaces: this.spaces,
      activeSpaceId: this.activeSpaceId,
      projects: this.projects
    }
    this.file.write(data)
  }
}

function newChat(project: Project, agent: AgentId): Chat {
  return {
    id: randomUUID(),
    title: `Chat ${project.chats.length + 1}`,
    agent,
    createdAt: Date.now()
  }
}

/** Пустой архив не хранится в файле. */
function setArchivedChats(project: Project, chats: Chat[]): void {
  if (chats.length > 0) {
    project.archivedChats = chats
  } else {
    delete project.archivedChats
  }
}

function unarchived({ archivedAt: _archivedAt, ...chat }: Chat): Chat {
  return chat
}

function setOptional(
  chat: Chat,
  key: 'model' | 'effort' | 'serviceTier' | 'account',
  value: string | null
): void {
  if (value) {
    chat[key] = value
  } else {
    delete chat[key]
  }
}

function createSpace(name: string): Space {
  return { id: randomUUID(), name }
}
