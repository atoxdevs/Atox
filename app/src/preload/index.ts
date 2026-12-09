import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { AgentAccount } from '../shared/accounts'
import type { ChromeStatus } from '../shared/chrome'
import type { VoiceFailure, VoiceSetup, VoiceTranscript } from '../shared/voice'
import type { AgentCliStatus } from '../shared/agentCli'
import type { AgentId } from '../shared/agents'
import type { AppCommand } from '../shared/commands'
import type { BoardState } from '../shared/board'
import type { CanvasState } from '../shared/canvas'
import type { PlanLimitsState } from '../shared/planLimits'
import type { TokenSpendSummary } from '../shared/tokenSpend'
import type { Settings } from '../shared/settings'
import type { ConversationEvent, UserRequestKind } from '../shared/conversation'
import type { UpdateState } from '../shared/update'
import { IpcChannel, type AtoxApi, type GitBranches } from '../shared/api'

type Listener<Payload> = (payload: Payload) => void

/**
 * Один IPC-слушатель событий разговоров, раздающий их подписчикам конкретного чата:
 * иначе каждый открытый чат добавлял бы свой слушатель на общий канал.
 */
function createConversationEventHub() {
  const listeners = new Map<string, Set<Listener<ConversationEvent>>>()
  const runningListeners = new Set<(chatId: string, running: boolean) => void>()
  const waitingListeners = new Set<(chatId: string, waitingFor: UserRequestKind | null) => void>()
  const backgroundListeners = new Set<(chatId: string, count: number) => void>()
  const anyListeners = new Set<() => void>()

  ipcRenderer.on(IpcChannel.ConversationsEvent, (_event, payload: ConversationEvent) => {
    listeners.get(payload.chatId)?.forEach((listener) => listener(payload))
    anyListeners.forEach((listener) => listener())
    if (payload.type === 'running') {
      runningListeners.forEach((listener) => listener(payload.chatId, payload.running))
    }
    if (payload.type === 'waiting') {
      waitingListeners.forEach((listener) => listener(payload.chatId, payload.waitingFor))
    }
    if (payload.type === 'background') {
      backgroundListeners.forEach((listener) => listener(payload.chatId, payload.tasks.length))
    }
  })

  const subscribe =
    <Listener>(set: Set<Listener>) =>
    (listener: Listener) => {
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    }
  const onRunningChange = subscribe(runningListeners)
  const onWaitingChange = subscribe(waitingListeners)
  const onBackgroundTasksChange = subscribe(backgroundListeners)
  const onAnyEvent = subscribe(anyListeners)

  const onEvent = (chatId: string, listener: Listener<ConversationEvent>) => {
    const chatListeners = listeners.get(chatId) ?? new Set()
    chatListeners.add(listener)
    listeners.set(chatId, chatListeners)

    return () => {
      chatListeners.delete(listener)
      if (chatListeners.size === 0) {
        listeners.delete(chatId)
      }
    }
  }

  return { onEvent, onAnyEvent, onRunningChange, onWaitingChange, onBackgroundTasksChange }
}

const conversationEvents = createConversationEventHub()

/** Как и события разговоров: один IPC-слушатель на канал, раздающий события по терминалам. */
function createKeyedHub<Payload>(channel: string) {
  const listeners = new Map<string, Set<Listener<Payload>>>()

  ipcRenderer.on(channel, (_event, key: string, payload: Payload) => {
    listeners.get(key)?.forEach((listener) => listener(payload))
  })

  return (key: string, listener: Listener<Payload>) => {
    const keyListeners = listeners.get(key) ?? new Set()
    keyListeners.add(listener)
    listeners.set(key, keyListeners)
    return () => {
      keyListeners.delete(listener)
      if (keyListeners.size === 0) {
        listeners.delete(key)
      }
    }
  }
}

const onTerminalData = createKeyedHub<string>(IpcChannel.TerminalsData)
const onTerminalExit = createKeyedHub<void>(IpcChannel.TerminalsExit)

/** Подписка на событие main-процесса; возвращает отписку. */
function subscribe<Payload>(channel: string, listener: Listener<Payload>): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: Payload) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: AtoxApi = {
  projects: {
    list: () => ipcRenderer.invoke(IpcChannel.ProjectsList),
    add: (spaceId) => ipcRenderer.invoke(IpcChannel.ProjectsAdd, spaceId),
    moveToSpace: (projectId, spaceId) =>
      ipcRenderer.invoke(IpcChannel.ProjectsMoveToSpace, projectId, spaceId),
    remove: (projectId) => ipcRenderer.invoke(IpcChannel.ProjectsRemove, projectId),
    rename: (projectId, name) => ipcRenderer.invoke(IpcChannel.ProjectsRename, projectId, name),
    setColor: (projectId, color) =>
      ipcRenderer.invoke(IpcChannel.ProjectsSetColor, projectId, color),
    setIcon: (projectId, icon) =>
      ipcRenderer.invoke(IpcChannel.ProjectsSetIcon, projectId, icon),
    setSplit: (projectId, chatIds) =>
      ipcRenderer.invoke(IpcChannel.ProjectsSetSplit, projectId, chatIds),
    setSplitPosition: (projectId, position) =>
      ipcRenderer.invoke(IpcChannel.ProjectsSetSplitPosition, projectId, position),
    move: (projectId, toIndex) => ipcRenderer.invoke(IpcChannel.ProjectsMove, projectId, toIndex),
    pin: (projectId, pinned) => ipcRenderer.invoke(IpcChannel.ProjectsPin, projectId, pinned),
    reveal: (projectId) => ipcRenderer.invoke(IpcChannel.ProjectsReveal, projectId)
  },
  spaces: {
    list: () => ipcRenderer.invoke(IpcChannel.SpacesList),
    create: () => ipcRenderer.invoke(IpcChannel.SpacesCreate),
    rename: (spaceId, name) => ipcRenderer.invoke(IpcChannel.SpacesRename, spaceId, name),
    setColor: (spaceId, color) => ipcRenderer.invoke(IpcChannel.SpacesSetColor, spaceId, color),
    setActive: (spaceId) => ipcRenderer.invoke(IpcChannel.SpacesSetActive, spaceId),
    remove: (spaceId) => ipcRenderer.invoke(IpcChannel.SpacesRemove, spaceId)
  },
  agents: {
    available: () => ipcRenderer.invoke(IpcChannel.AgentsAvailable),
    catalog: (agent) => ipcRenderer.invoke(IpcChannel.AgentsCatalog, agent),
    subscribeListsStale: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, agent: AgentId) => listener(agent)
      ipcRenderer.on(IpcChannel.AgentsListsStale, handler)
      return () => ipcRenderer.removeListener(IpcChannel.AgentsListsStale, handler)
    },
    integrations: (agent, kind, projectId) =>
      ipcRenderer.invoke(IpcChannel.AgentsIntegrations, agent, kind, projectId)
  },
  agentCli: {
    list: () => ipcRenderer.invoke(IpcChannel.AgentCliList),
    install: (agent) => ipcRenderer.invoke(IpcChannel.AgentCliInstall, agent),
    update: (agent) => ipcRenderer.invoke(IpcChannel.AgentCliUpdate, agent),
    dismiss: (agent) => ipcRenderer.invoke(IpcChannel.AgentCliDismiss, agent),
    onChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, statuses: AgentCliStatus[]) =>
        listener(statuses)
      ipcRenderer.on(IpcChannel.AgentCliChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.AgentCliChanged, handler)
    }
  },
  chats: {
    create: (projectId, agent) => ipcRenderer.invoke(IpcChannel.ChatsCreate, projectId, agent),
    fork: (chatId) => ipcRenderer.invoke(IpcChannel.ChatsFork, chatId),
    remove: (chatId) => ipcRenderer.invoke(IpcChannel.ChatsRemove, chatId),
    archive: (chatId) => ipcRenderer.invoke(IpcChannel.ChatsArchive, chatId),
    restore: (chatId) => ipcRenderer.invoke(IpcChannel.ChatsRestore, chatId),
    removeArchived: (chatId) => ipcRenderer.invoke(IpcChannel.ChatsRemoveArchived, chatId),
    rename: (chatId, title) => ipcRenderer.invoke(IpcChannel.ChatsRename, chatId, title),
    move: (chatId, toIndex) => ipcRenderer.invoke(IpcChannel.ChatsMove, chatId, toIndex),
    pin: (chatId, pinned) => ipcRenderer.invoke(IpcChannel.ChatsPin, chatId, pinned),
    configure: (chatId, configuration) =>
      ipcRenderer.invoke(IpcChannel.ChatsConfigure, chatId, configuration),
    onChanged: (listener) => subscribe(IpcChannel.ProjectsChanged, listener)
  },
  conversations: {
    snapshot: (chatId) => ipcRenderer.invoke(IpcChannel.ConversationsSnapshot, chatId),
    summaries: () => ipcRenderer.invoke(IpcChannel.ConversationsSummaries),
    send: (chatId, text, attachments = {}) =>
      ipcRenderer.invoke(IpcChannel.ConversationsSend, chatId, text, attachments),
    commands: (chatId) => ipcRenderer.invoke(IpcChannel.ConversationsCommands, chatId),
    runCommand: (chatId, command) =>
      ipcRenderer.invoke(IpcChannel.ConversationsRunCommand, chatId, command),
    context: (chatId) => ipcRenderer.invoke(IpcChannel.ConversationsContext, chatId),
    interrupt: (chatId) => ipcRenderer.invoke(IpcChannel.ConversationsInterrupt, chatId),
    stopTask: (chatId, taskId) =>
      ipcRenderer.invoke(IpcChannel.ConversationsStopTask, chatId, taskId),
    cancelQueued: (chatId, itemId) =>
      ipcRenderer.invoke(IpcChannel.ConversationsCancelQueued, chatId, itemId),
    sendQueuedNow: (chatId, itemId) =>
      ipcRenderer.invoke(IpcChannel.ConversationsSendQueuedNow, chatId, itemId),
    editQueued: (chatId, itemId, text) =>
      ipcRenderer.invoke(IpcChannel.ConversationsEditQueued, chatId, itemId, text),
    reorderQueued: (chatId, itemIds) =>
      ipcRenderer.invoke(IpcChannel.ConversationsReorderQueued, chatId, itemIds),
    answerRequest: (chatId, itemId, answer) =>
      ipcRenderer.invoke(IpcChannel.ConversationsAnswerRequest, chatId, itemId, answer),
    signIn: (chatId) => ipcRenderer.invoke(IpcChannel.ConversationsSignIn, chatId),
    retryTurn: (chatId, itemId) =>
      ipcRenderer.invoke(IpcChannel.ConversationsRetryTurn, chatId, itemId),
    onEvent: conversationEvents.onEvent,
    onAnyEvent: conversationEvents.onAnyEvent,
    onRunningChange: conversationEvents.onRunningChange,
    onWaitingChange: conversationEvents.onWaitingChange,
    onBackgroundTasksChange: conversationEvents.onBackgroundTasksChange
  },
  terminals: {
    attach: (projectId, size) => ipcRenderer.invoke(IpcChannel.TerminalsAttach, projectId, size),
    write: (projectId, data) => ipcRenderer.send(IpcChannel.TerminalsWrite, projectId, data),
    resize: (projectId, size) => ipcRenderer.send(IpcChannel.TerminalsResize, projectId, size),
    onData: onTerminalData,
    onExit: (projectId, listener) => onTerminalExit(projectId, () => listener())
  },
  files: {
    getPath: (file) => webUtils.getPathForFile(file),
    pick: () => ipcRenderer.invoke(IpcChannel.FilesPick),
    savePastedImage: async (image) =>
      ipcRenderer.invoke(IpcChannel.FilesSavePastedImage, await image.arrayBuffer(), image.type),
    open: (path, baseDirectory) => ipcRenderer.invoke(IpcChannel.FilesOpen, path, baseDirectory)
  },
  drafts: {
    list: () => ipcRenderer.invoke(IpcChannel.DraftsList),
    save: (changes) => ipcRenderer.send(IpcChannel.DraftsSave, changes)
  },
  links: {
    preview: (url, chatId) => ipcRenderer.invoke(IpcChannel.LinksPreview, url, chatId)
  },
  attachments: {
    info: (path) => ipcRenderer.invoke(IpcChannel.AttachmentsInfo, path),
    read: (path) => ipcRenderer.invoke(IpcChannel.AttachmentsRead, path),
    reveal: (path) => ipcRenderer.invoke(IpcChannel.AttachmentsReveal, path)
  },
  images: {
    read: (path) => ipcRenderer.invoke(IpcChannel.ImagesRead, path),
    saveAs: (path) => ipcRenderer.invoke(IpcChannel.ImagesSaveAs, path)
  },
  git: {
    branches: () => ipcRenderer.invoke(IpcChannel.GitBranches),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, branches: GitBranches) =>
        listener(branches)
      ipcRenderer.on(IpcChannel.GitBranchesChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.GitBranchesChanged, handler)
    }
  },
  projectFiles: {
    list: (projectId) => ipcRenderer.invoke(IpcChannel.ProjectFilesList, projectId),
    read: (projectId, path) => ipcRenderer.invoke(IpcChannel.ProjectFilesRead, projectId, path)
  },
  changes: {
    list: (projectId) => ipcRenderer.invoke(IpcChannel.ChangesList, projectId),
    diff: (projectId, path) => ipcRenderer.invoke(IpcChannel.ChangesDiff, projectId, path),
    discard: (projectId, path) => ipcRenderer.invoke(IpcChannel.ChangesDiscard, projectId, path)
  },
  repository: {
    github: (projectId, loaded) => ipcRenderer.invoke(IpcChannel.RepositoryGitHub, projectId, loaded),
    moreGitHub: (projectId, kind, state, cursor) =>
      ipcRenderer.invoke(IpcChannel.RepositoryMoreGitHub, projectId, kind, state, cursor),
    chatPullRequest: (chatId, fresh) =>
      ipcRenderer.invoke(IpcChannel.RepositoryChatPullRequest, chatId, fresh)
  },
  updates: {
    state: () => ipcRenderer.invoke(IpcChannel.UpdatesState),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: UpdateState) => listener(state)
      ipcRenderer.on(IpcChannel.UpdatesStateChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.UpdatesStateChanged, handler)
    },
    currentVersion: () => ipcRenderer.invoke(IpcChannel.UpdatesCurrentVersion),
    check: () => ipcRenderer.invoke(IpcChannel.UpdatesCheck),
    install: () => ipcRenderer.send(IpcChannel.UpdatesInstall)
  },
  shortcuts: {
    setRecording: (recording) => ipcRenderer.send(IpcChannel.ShortcutsRecording, recording)
  },
  system: {
    getUserProfile: () => ipcRenderer.invoke(IpcChannel.SystemUserProfile),
    focusWindow: () => ipcRenderer.send(IpcChannel.SystemFocusWindow),
    setBadgeCount: (count) => ipcRenderer.send(IpcChannel.SystemBadgeCount, count)
  },
  planLimits: {
    get: () => ipcRenderer.invoke(IpcChannel.PlanLimitsGet),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: PlanLimitsState) =>
        listener(state)
      ipcRenderer.on(IpcChannel.PlanLimitsChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.PlanLimitsChanged, handler)
    },
    refresh: () => ipcRenderer.invoke(IpcChannel.PlanLimitsRefresh)
  },
  accounts: {
    list: () => ipcRenderer.invoke(IpcChannel.AccountsList),
    refresh: () => ipcRenderer.invoke(IpcChannel.AccountsRefresh),
    add: (agent) => ipcRenderer.invoke(IpcChannel.AccountsAdd, agent),
    rename: (accountId, name) => ipcRenderer.invoke(IpcChannel.AccountsRename, accountId, name),
    remove: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsRemove, accountId),
    signIn: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsSignIn, accountId),
    cancelSignIn: (accountId) => ipcRenderer.invoke(IpcChannel.AccountsCancelSignIn, accountId),
    onChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, accounts: AgentAccount[]) =>
        listener(accounts)
      ipcRenderer.on(IpcChannel.AccountsChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.AccountsChanged, handler)
    }
  },
  chrome: {
    status: () => ipcRenderer.invoke(IpcChannel.ChromeStatus),
    reconnect: () => ipcRenderer.invoke(IpcChannel.ChromeReconnect),
    onChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, status: ChromeStatus) => listener(status)
      ipcRenderer.on(IpcChannel.ChromeChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.ChromeChanged, handler)
    }
  },
  voice: {
    setup: () => ipcRenderer.invoke(IpcChannel.VoiceSetup),
    onSetupChanged: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, setup: VoiceSetup) => listener(setup)
      ipcRenderer.on(IpcChannel.VoiceSetupChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.VoiceSetupChanged, handler)
    },
    download: () => ipcRenderer.invoke(IpcChannel.VoiceDownload),
    cancelDownload: () => ipcRenderer.invoke(IpcChannel.VoiceCancelDownload),
    removeModels: () => ipcRenderer.invoke(IpcChannel.VoiceRemoveModels),
    microphoneAccess: () => ipcRenderer.invoke(IpcChannel.VoiceMicrophoneAccess),
    warm: () => ipcRenderer.invoke(IpcChannel.VoiceWarm),
    start: (sessionId, vocabulary) =>
      ipcRenderer.invoke(IpcChannel.VoiceStart, sessionId, vocabulary),
    audio: (sessionId, pcm) => ipcRenderer.send(IpcChannel.VoiceAudio, sessionId, pcm),
    stop: (sessionId) => ipcRenderer.send(IpcChannel.VoiceStop, sessionId),
    cancel: (sessionId) => ipcRenderer.send(IpcChannel.VoiceCancel, sessionId),
    onTranscript: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, transcript: VoiceTranscript) =>
        listener(transcript)
      ipcRenderer.on(IpcChannel.VoiceTranscript, handler)
      return () => ipcRenderer.removeListener(IpcChannel.VoiceTranscript, handler)
    },
    onFailure: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, failure: VoiceFailure) =>
        listener(failure)
      ipcRenderer.on(IpcChannel.VoiceFailure, handler)
      return () => ipcRenderer.removeListener(IpcChannel.VoiceFailure, handler)
    }
  },
  tokenSpend: {
    get: () => ipcRenderer.invoke(IpcChannel.TokenSpendGet),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, summary: TokenSpendSummary) =>
        listener(summary)
      ipcRenderer.on(IpcChannel.TokenSpendChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.TokenSpendChanged, handler)
    }
  },
  settings: {
    get: () => ipcRenderer.sendSync(IpcChannel.SettingsGet) as Settings,
    update: (patch) => ipcRenderer.invoke(IpcChannel.SettingsUpdate, patch),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, settings: Settings) => listener(settings)
      ipcRenderer.on(IpcChannel.SettingsChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.SettingsChanged, handler)
    }
  },
  commands: {
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, command: AppCommand) => listener(command)
      ipcRenderer.on(IpcChannel.AppCommand, handler)
      return () => ipcRenderer.removeListener(IpcChannel.AppCommand, handler)
    }
  },
  github: {
    accounts: () => ipcRenderer.invoke(IpcChannel.GitHubAccounts),
    activate: (login) => ipcRenderer.invoke(IpcChannel.GitHubActivate, login),
    signOut: (login) => ipcRenderer.invoke(IpcChannel.GitHubSignOut, login),
    signIn: () => ipcRenderer.invoke(IpcChannel.GitHubSignIn),
    waitSignIn: () => ipcRenderer.invoke(IpcChannel.GitHubWaitSignIn),
    cancelSignIn: () => ipcRenderer.invoke(IpcChannel.GitHubCancelSignIn),
    commitIdentity: () => ipcRenderer.invoke(IpcChannel.GitHubCommitIdentity),
    useActiveIdentity: () => ipcRenderer.invoke(IpcChannel.GitHubUseActiveIdentity)
  },
  board: {
    get: () => ipcRenderer.invoke(IpcChannel.BoardGet),
    refresh: () => ipcRenderer.invoke(IpcChannel.BoardRefresh),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: BoardState) => listener(state)
      ipcRenderer.on(IpcChannel.BoardChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.BoardChanged, handler)
    },
    availableRepositories: () => ipcRenderer.invoke(IpcChannel.BoardAvailableRepositories),
    setRepositories: (repositories) =>
      ipcRenderer.invoke(IpcChannel.BoardSetRepositories, repositories),
    move: (issueId, column, start) =>
      ipcRenderer.invoke(IpcChannel.BoardMove, issueId, column, start),
    defaultProject: (repository: string) =>
      ipcRenderer.invoke(IpcChannel.BoardDefaultProject, repository)
  },
  canvas: {
    get: () => ipcRenderer.invoke(IpcChannel.CanvasGet),
    subscribe: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: CanvasState) => listener(state)
      ipcRenderer.on(IpcChannel.CanvasChanged, handler)
      return () => ipcRenderer.removeListener(IpcChannel.CanvasChanged, handler)
    },
    create: (chatId) => ipcRenderer.invoke(IpcChannel.CanvasCreate, chatId),
    addPage: (chatId) => ipcRenderer.invoke(IpcChannel.CanvasAddPage, chatId),
    createStandalone: (projectId, name, look) =>
      ipcRenderer.invoke(IpcChannel.CanvasCreateStandalone, projectId, name, look),
    addBlankScreen: (canvasId, look) =>
      ipcRenderer.invoke(IpcChannel.CanvasAddBlankScreen, canvasId, look),
    linkChat: (canvasId, chatId) => ipcRenderer.invoke(IpcChannel.CanvasLinkChat, canvasId, chatId),
    reorderPages: (chatId, pageIds) =>
      ipcRenderer.invoke(IpcChannel.CanvasReorderPages, chatId, pageIds),
    rename: (canvasId, name) => ipcRenderer.invoke(IpcChannel.CanvasRename, canvasId, name),
    renameScreen: (canvasId, screenId, name) =>
      ipcRenderer.invoke(IpcChannel.CanvasRenameScreen, canvasId, screenId, name),
    setScreenGrid: (canvasId, screenId, grid) =>
      ipcRenderer.invoke(IpcChannel.CanvasSetScreenGrid, canvasId, screenId, grid),
    resizeScreen: (canvasId, screenId, look) =>
      ipcRenderer.invoke(IpcChannel.CanvasResizeScreen, canvasId, screenId, look),
    moveScreen: (canvasId, screenId, x, y) =>
      ipcRenderer.invoke(IpcChannel.CanvasMoveScreen, canvasId, screenId, x, y),
    renameGroup: (canvasId, groupId, name) =>
      ipcRenderer.invoke(IpcChannel.CanvasRenameGroup, canvasId, groupId, name),
    moveGroup: (canvasId, groupId, dx, dy) =>
      ipcRenderer.invoke(IpcChannel.CanvasMoveGroup, canvasId, groupId, dx, dy),
    share: (canvasId) => ipcRenderer.invoke(IpcChannel.CanvasShare, canvasId),
    stopSharing: (canvasId) => ipcRenderer.invoke(IpcChannel.CanvasStopSharing, canvasId),
    ungroup: (canvasId, groupId) => ipcRenderer.invoke(IpcChannel.CanvasUngroup, canvasId, groupId),
    setView: (canvasId, view) => ipcRenderer.invoke(IpcChannel.CanvasSetView, canvasId, view),
    archive: (canvasId, archived) => ipcRenderer.invoke(IpcChannel.CanvasArchive, canvasId, archived),
    remove: (canvasId) => ipcRenderer.invoke(IpcChannel.CanvasRemove, canvasId),
    removeCanvas: (chatId) => ipcRenderer.invoke(IpcChannel.CanvasRemoveCanvas, chatId),
    removeScreen: (canvasId, screenId) =>
      ipcRenderer.invoke(IpcChannel.CanvasRemoveScreen, canvasId, screenId),
    request: (canvasId, text, screenId) =>
      ipcRenderer.invoke(IpcChannel.CanvasRequest, canvasId, text, screenId),
    history: (canvasId, screenId) => ipcRenderer.invoke(IpcChannel.CanvasHistory, canvasId, screenId),
    restore: (canvasId, screenId, versionId) =>
      ipcRenderer.invoke(IpcChannel.CanvasRestore, canvasId, screenId, versionId),
    export: (canvasId, format) => ipcRenderer.invoke(IpcChannel.CanvasExport, canvasId, format)
  }
}

contextBridge.exposeInMainWorld('atox', api)
