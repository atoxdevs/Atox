import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent
} from 'react'
import { ArrowUp, CircleAlert, FileText, FileX, LoaderCircle, Plus, Square, X } from 'lucide-react'
import {
  isChatCommand,
  type AgentCommand,
  type BackgroundTask,
  type ConversationUsage
} from '../../../shared/conversation'
import type { Chat } from '../../../shared/models'
import { LOCAL_COMMAND_ALIASES, type PromptTemplate } from '../../../shared/slashCommands'
import { useProjectsContext } from '../hooks/ProjectsContext'
import { BackgroundTasksPill } from './BackgroundTasks'
import { AgentCliNotice } from './AgentCliNotice'
import { useAgentCatalog } from '../hooks/useAgentCatalog'
import { useSettings } from '../hooks/SettingsContext'
import { useAgentCommands } from '../hooks/useAgentCommands'
import {
  attachFiles,
  attachPicked,
  fileName,
  type AttachFailure,
  type Attachment
} from '../lib/attachments'
import {
  draftSelection,
  draftText,
  newPendingId,
  setDraftSelection,
  updateDraft,
  useComposerDraft,
  type ComposerDraft
} from '../lib/composerDrafts'
import { ipcErrorMessage } from '../lib/ipcError'
import { slashTokenAt } from '../lib/slashToken'
import { currentModel, matchEffort, matchModel, modelConfiguration } from '../lib/modelSelection'
import { CommandMenu, filterCommands } from './CommandMenu'
import { ImageViewer } from './ImageViewer'
import {
  attachmentTooltip,
  useAttachmentInfo,
  useAttachmentOpener
} from '../lib/attachmentFiles'
import { imageContextMenu, type ShownImage } from '../lib/imageActions'
import { findAgent } from '../../../shared/agents'
import { AccountPicker } from './AccountPicker'
import { ModelPicker } from './ModelPicker'
import { UsageIndicator } from './UsageIndicator'
import { useVoiceHoldKey, VoiceButton } from './VoiceButton'
import { dictatingInto, stopDictation, useDictation } from '../lib/dictation'

const { atox } = window

/** Набирается имя команды: «/» в начале и ещё ни одного пробела. */
const COMMAND_NAME = /^\/(\S*)$/

/** Команда с аргументом целиком: «/effort high». */
const COMMAND_LINE = /^\/(\S+)(?:\s+([\s\S]*))?$/

function attachFailureMessage(failures: readonly AttachFailure[]): string {
  return failures
    .map(({ name, message }) => `Could not attach ${name || 'the file'}: ${message}`)
    .join('\n')
}

interface ComposerProps {
  chat: Chat
  /** Агент работает: кнопка отправки становится кнопкой остановки. */
  running: boolean
  /** Чат выбран: поле ввода получает фокус. */
  focused: boolean
  usage: ConversationUsage | undefined
  /** Фоновые задачи агента: пока они идут, у поля ввода видна таблетка. */
  backgroundTasks?: readonly BackgroundTask[]
  onShowTasks(): void
  /** Пользователь отправил сообщение или команду из этого поля. */
  onSend(): void
}

/**
 * Пока агент пишет, лента перерисовывается каждый кадр, а поле ввода с выбором модели — нет:
 * его свойства в это время не меняются, а `onSend` у ленты постоянный.
 */
export const Composer = memo(function Composer({
  chat,
  running,
  focused,
  usage,
  backgroundTasks,
  onShowTasks,
  onSend
}: ComposerProps) {
  const { configureChat, removeChat, forkChat, projects } = useProjectsContext()
  const catalog = useAgentCatalog(chat.agent)
  // Черновик хранится вне компонента: выгруженный чат не теряет набранное.
  const { text, attachments, pending, error, restored } = useComposerDraft(chat.id)
  const chatId = chat.id
  const loadContext = useCallback(() => atox.conversations.context(chatId), [chatId])
  const update = (change: (draft: ComposerDraft) => Partial<ComposerDraft>) =>
    updateDraft(chatId, change)
  const setText = (value: string) => update(() => ({ text: value }))
  const setError = (value: string | null) => update(() => ({ error: value }))
  const [viewedImage, setViewedImage] = useState<ShownImage | null>(null)
  const attachmentOpener = useAttachmentOpener()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const { voiceHoldKey } = useSettings()
  const dictation = useDictation()
  const dictating = dictation.chatId === chatId && dictation.phase !== 'idle'
  // Имя проекта Whisper без подсказки пишет как услышал — его стоит узнавать.
  const projectName = projects.find(({ chats }) => chats.some(({ id }) => id === chatId))?.name
  const vocabulary = useMemo(() => (projectName ? [projectName] : []), [projectName])
  useVoiceHoldKey(chatId, vocabulary, focused, voiceHoldKey)
  const hasContent = text.trim().length > 0 || attachments.length > 0
  // Пока вложение готовится, сообщение ушло бы без него.
  const canSend = hasContent && pending.length === 0

  // Курсор в поле: «/скилл» подсказывается и посреди сообщения, там, где его набирают.
  const [caret, setCaret] = useState<number | null>(null)
  const syncCaret = () => {
    const input = inputRef.current
    setCaret(input && input.selectionStart === input.selectionEnd ? input.selectionStart : null)
  }
  // Подсказки команд: видны, пока набирается имя команды и их не закрыли Escape. Всё поле —
  // «/имя»: команду можно выполнить. «/имя» посреди текста — только дописать в сообщение.
  const startQuery = COMMAND_NAME.exec(text)?.[1]
  const inlineToken =
    startQuery === undefined && caret !== null
      ? slashTokenAt(text, Math.min(caret, text.length))
      : undefined
  const commandQuery = startQuery ?? inlineToken?.query
  const { commands, loading: commandsLoading } = useAgentCommands(
    chat.id,
    chat.agent,
    commandQuery !== undefined
  )
  const { promptTemplates } = useSettings()
  const findTemplate = (name: string): PromptTemplate | undefined =>
    promptTemplates.find((template) => template.name === name)
  // Escape закрывает подсказки для этой «/»: посреди текста они не возвращаются, пока
  // дописывается то же имя.
  const menuKey = inlineToken
    ? `inline:${text.slice(0, inlineToken.start + 1)}\u0000${text.slice(inlineToken.end)}`
    : `start:${text}`
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const menuOpen = commandQuery !== undefined && dismissedKey !== menuKey
  const suggestions = menuOpen ? filterCommands(commands, commandQuery) : []
  // Скиллы агента ещё не пришли: «/скилл» мог бы быть среди них, и Enter не отправляет вслепую.
  const waitingForCommands = menuOpen && commandsLoading
  const [activeIndex, setActiveIndex] = useState(0)
  const [pickerRequest, setPickerRequest] = useState(0)

  useEffect(() => setActiveIndex(0), [commandQuery])

  // Курсор встаёт туда, где был: при возврате в выгруженный чат и после перезапуска Atox.
  useLayoutEffect(() => {
    const input = inputRef.current
    const selection = draftSelection(chatId)
    if (!input || !selection) {
      return
    }
    const length = input.value.length
    input.setSelectionRange(Math.min(selection[0], length), Math.min(selection[1], length))
  }, [chatId, restored])

  const rememberSelection = () => {
    const input = inputRef.current
    if (input) {
      setDraftSelection(chatId, input.selectionStart, input.selectionEnd)
    }
  }

  useEffect(() => {
    const input = inputRef.current
    if (!focused || !input) {
      return
    }
    // Чат выбрали кликом внутри него — например, в поле ответа на вопрос агента в соседней
    // панели: фокус остаётся там, куда кликнули.
    const focusedElement = document.activeElement
    const focusInsideChat =
      focusedElement !== null &&
      focusedElement !== document.body &&
      Boolean(input.closest('.chat-view')?.contains(focusedElement))
    if (!focusInsideChat) {
      input.focus()
    }
  }, [focused])

  // Escape останавливает агента, как в терминале. Escape, который уже что-то закрыл
  // (подсказки, переименование), агента не трогает.
  useEffect(() => {
    if (!focused || !running) {
      return
    }
    const stopOnEscape = (event: globalThis.KeyboardEvent) => {
      const target = event.target
      const editingElsewhere =
        target instanceof HTMLElement &&
        target !== inputRef.current &&
        (target.isContentEditable || target.matches('input, textarea, select'))
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !editingElsewhere &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        event.preventDefault()
        void atox.conversations.interrupt(chat.id)
      }
    }
    window.addEventListener('keydown', stopOnEscape)
    return () => window.removeEventListener('keydown', stopOnEscape)
  }, [focused, running, chat.id])

  /** `true` — Atox выполнил команду сам и писать агенту ничего не нужно. */
  const runLocalCommand = (message: string): boolean => {
    const [, typed, argument = ''] = COMMAND_LINE.exec(message) ?? []
    const name = typed && (LOCAL_COMMAND_ALIASES[typed] ?? typed)
    if (name === 'exit') {
      void removeChat(chat.id)
      return true
    }
    if (isChatCommand(name)) {
      void atox.conversations.runCommand(chat.id, name)
      return true
    }
    if (name !== 'model' && name !== 'effort') {
      return false
    }
    const model = catalog && currentModel(chat, catalog)
    if (catalog && argument && name === 'model') {
      const match = matchModel(catalog, argument)
      if (match) {
        void configureChat(chat.id, modelConfiguration(chat, catalog, match.id))
        return true
      }
    }
    if (model && argument && name === 'effort') {
      const effort = matchEffort(model, argument, chat.agent)
      if (effort !== undefined) {
        void configureChat(chat.id, { effort })
        return true
      }
    }
    // Без аргумента или с незнакомым — меню, где видно, из чего выбирать.
    setPickerRequest((request) => request + 1)
    return true
  }

  /**
   * Набранная целиком «/шаблон» — например, когда подсказки закрыли Escape, — уходит агенту
   * текстом шаблона; написанное после имени дописывается следом.
   */
  const expandTemplate = (message: string): string => {
    const [, name, argument = ''] = COMMAND_LINE.exec(message) ?? []
    const template = name ? findTemplate(name) : undefined
    if (!template) {
      return message
    }
    const prompt = template.prompt.trim()
    return argument.trim() ? `${prompt}\n\n${argument.trim()}` : prompt
  }

  /**
   * Сообщение не ушло: возвращаем его в поле чата `targetId`, чтобы не набирать заново. Если
   * пользователь уже начал писать следующее, неотправленное встаёт перед ним.
   */
  const restoreUnsent = (
    targetId: string,
    value: string,
    sent: readonly Attachment[],
    error: string
  ) =>
    updateDraft(targetId, (draft) => ({
      text: draft.text ? `${value}\n${draft.text}` : value,
      attachments: [
        ...sent,
        ...draft.attachments.filter(
          ({ path }) => !sent.some((attachment) => attachment.path === path)
        )
      ],
      error
    }))

  const sendTo = (targetId: string, message: string, sent: readonly Attachment[]) => {
    const pathsOf = (kind: Attachment['kind']) =>
      sent.filter((attachment) => attachment.kind === kind).map(({ path }) => path)
    return atox.conversations.send(targetId, message, {
      images: pathsOf('image'),
      files: pathsOf('file')
    })
  }

  /**
   * «/fork» — как «Fork chat» в меню чата: ответвление открывается сразу, и написанное после
   * команды вместе с вложениями уходит ему первым сообщением. Исходный чат продолжает своё.
   */
  const fork = (value: string, message: string, sent: readonly Attachment[]) => {
    update(() => ({ text: '', attachments: [] }))
    forkChat(chat.id).then(
      (forkId) => {
        if (!message && sent.length === 0) {
          return
        }
        sendTo(forkId, message, sent).catch((sendError: unknown) =>
          restoreUnsent(
            forkId,
            message,
            sent,
            `Could not send the message: ${ipcErrorMessage(sendError)}`
          )
        )
      },
      (forkError: unknown) =>
        restoreUnsent(
          chat.id,
          value,
          sent,
          `Could not fork the chat: ${ipcErrorMessage(forkError)}`
        )
    )
  }

  const submit = (value: string) => {
    const message = expandTemplate(value.trim())
    if ((!message && attachments.length === 0) || pending.length > 0) {
      return
    }
    setError(null)
    onSend()
    const [, typed, argument = ''] = COMMAND_LINE.exec(message) ?? []
    if (typed === 'fork') {
      fork(value, argument.trim(), attachments)
    } else if (attachments.length > 0 || !runLocalCommand(message)) {
      const sent = attachments
      sendTo(chat.id, message, sent).catch((sendError: unknown) =>
        restoreUnsent(
          chat.id,
          value,
          sent,
          `Could not send the message: ${ipcErrorMessage(sendError)}`
        )
      )
      update(() => ({ text: '', attachments: [] }))
    } else {
      setText('')
    }
    // Кнопка, которой отправили, сменяется кнопкой остановки или гаснет — фокус не должен
    // уйти вместе с ней.
    inputRef.current?.focus()
  }

  const stop = () => {
    void atox.conversations.interrupt(chat.id)
    // После остановки кнопка «Стоп» пропадает: фокус остаётся в поле, а не уходит в body.
    inputRef.current?.focus()
  }

  // Отправка посреди диктовки: сначала запись заканчивается и приходит точный текст.
  const send = () => {
    if (dictatingInto(chatId)) {
      void stopDictation().then(() => submit(draftText(chatId)))
      return
    }
    submit(text)
  }

  /**
   * Выбор подсказки: шаблон подставляет в поле свой текст, чтобы его можно было дописать;
   * команда с аргументами дописывается в поле, без них — сразу выполняется.
   */
  const chooseCommand = (command: AgentCommand, run: boolean) => {
    const template = findTemplate(command.name)
    if (inlineToken) {
      completeInline(command, template)
    } else if (template) {
      setText(template.prompt)
      setCaret(template.prompt.length)
      // Курсор встаёт в конец подставленного текста, а не туда, где кончалось имя команды.
      requestAnimationFrame(() => {
        const input = inputRef.current
        input?.setSelectionRange(input.value.length, input.value.length)
      })
    } else if (run && !command.argumentHint) {
      submit(`/${command.name}`)
    } else {
      setText(`/${command.name} `)
      setCaret(command.name.length + 2)
    }
    inputRef.current?.focus()
  }

  /**
   * «/имя» посреди сообщения заменяется выбранным, остальной текст не трогается. Шаблон
   * подставляет свой текст: «/шаблон» внутри сообщения агенту ничего не скажет.
   */
  const completeInline = (command: AgentCommand, template: PromptTemplate | undefined) => {
    if (!inlineToken) {
      return
    }
    const before = text.slice(0, inlineToken.start)
    const after = text.slice(inlineToken.end)
    const inserted = template ? template.prompt : `/${command.name}`
    const completed = after.startsWith(' ') ? inserted : `${inserted} `
    const position = before.length + inserted.length + 1
    setText(before + completed + after)
    setCaret(position)
    requestAnimationFrame(() => {
      inputRef.current?.setSelectionRange(position, position)
      rememberSelection()
    })
  }

  /**
   * Enter или клик по подсказке. Имя набрано целиком — команда выполняется, как в терминале.
   * Набрано не целиком — команда только дописывается в поле: скилл без подсказки аргументов
   * иначе ушёл бы агенту голым «/скилл», а к нему обычно ещё пишут, что сделать.
   */
  const pickCommand = (command: AgentCommand) =>
    chooseCommand(command, startQuery?.toLowerCase() === command.name.toLowerCase())

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) {
      return
    }
    const active = suggestions[activeIndex]
    if (active) {
      const handled = () => {
        event.preventDefault()
        return true
      }
      if (event.key === 'ArrowDown' && handled()) {
        setActiveIndex((index) => (index + 1) % suggestions.length)
        return
      }
      if (event.key === 'ArrowUp' && handled()) {
        setActiveIndex((index) => (index - 1 + suggestions.length) % suggestions.length)
        return
      }
      if (event.key === 'Tab' && handled()) {
        chooseCommand(active, false)
        return
      }
      if (event.key === 'Enter' && !event.shiftKey && handled()) {
        pickCommand(active)
        return
      }
      if (event.key === 'Escape' && handled()) {
        setDismissedKey(menuKey)
        return
      }
    }
    if (waitingForCommands && (event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      // Подсказка появится, когда придут команды агента: тогда Enter её и выберет.
      event.preventDefault()
      return
    }
    if (waitingForCommands && event.key === 'Escape') {
      event.preventDefault()
      setDismissedKey(menuKey)
      return
    }
    // Enter с Shift — новая строка, а не отправка.
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      send()
    }
  }

  /** Добавляет вложения в конец; файл, который уже приложен, второй раз не добавляется. */
  const addAttachments = (added: readonly Attachment[]) =>
    update(({ attachments: current }) => ({
      attachments: [
        ...current,
        ...added.filter(({ path }) => !current.some((attachment) => attachment.path === path))
      ]
    }))

  /** Прикладывает вставленные или перетащенные файлы. `true` — среди них было что приложить. */
  const addFiles = (files: readonly File[]): boolean => {
    if (files.length === 0) {
      return false
    }
    const added = files.map((file) => ({ id: newPendingId(), name: file.name }))
    update((draft) => ({ pending: [...draft.pending, ...added] }))
    void attachFiles(files).then(({ attachments: attached, failures }) => {
      update((draft) => ({
        pending: draft.pending.filter((entry) => !added.includes(entry)),
        ...(failures.length > 0 && { error: attachFailureMessage(failures) })
      }))
      addAttachments(attached)
    })
    inputRef.current?.focus()
    return true
  }

  const pickFiles = async () => {
    addAttachments((await atox.files.pick()).map(attachPicked))
    inputRef.current?.focus()
  }

  /** Вставляет текст в поле на место курсора — как обычная вставка, но из любого места чата. */
  const insertIntoInput = (inserted: string) => {
    const input = inputRef.current
    if (!input) {
      return
    }
    input.focus()
    input.setRangeText(inserted, input.selectionStart, input.selectionEnd, 'end')
    setText(input.value)
    syncCaret()
  }

  const addFilesRef = useRef(addFiles)
  addFilesRef.current = addFiles

  // Картинку можно вставить и бросить в любое место чата, а не только в поле ввода.
  useEffect(() => {
    const view = inputRef.current?.closest<HTMLElement>('.chat-view')
    if (!focused || !view) {
      return
    }
    const acceptPaste = (event: ClipboardEvent) => {
      const target = event.target
      const editingElsewhere =
        target instanceof HTMLElement &&
        target !== inputRef.current &&
        (target.isContentEditable || target.matches('input, textarea, select'))
      const clipboard = event.clipboardData
      const files = [...(clipboard?.files ?? [])]
      if (editingElsewhere || !clipboard || files.length === 0) {
        return
      }
      // Таблицы и текстовые редакторы кладут в буфер вместе с текстом его картинку. Файлы,
      // скопированные в Finder, тоже приходят с текстом — их именами, — но лежат на диске.
      const text = clipboard.getData('text/plain')
      const copiedFromDisk = files.some((file) => atox.files.getPath(file))
      if (text && !copiedFromDisk) {
        if (target !== inputRef.current) {
          event.preventDefault()
          insertIntoInput(text)
        }
        return
      }
      if (addFilesRef.current(files)) {
        event.preventDefault()
      }
    }
    const allowDrop = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) {
        event.preventDefault()
      }
    }
    const acceptDrop = (event: DragEvent) => {
      const files = [...(event.dataTransfer?.files ?? [])]
      if (files.length > 0) {
        event.preventDefault()
        addFilesRef.current(files)
      }
    }
    window.addEventListener('paste', acceptPaste)
    view.addEventListener('dragover', allowDrop)
    view.addEventListener('drop', acceptDrop)
    return () => {
      window.removeEventListener('paste', acceptPaste)
      view.removeEventListener('dragover', allowDrop)
      view.removeEventListener('drop', acceptDrop)
    }
  }, [focused])

  const removeAttachment = (path: string) =>
    update((draft) => ({
      attachments: draft.attachments.filter((attachment) => attachment.path !== path)
    }))

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault()
        send()
      }}
    >
      {(suggestions.length > 0 || waitingForCommands) && (
        <CommandMenu
          commands={suggestions}
          loading={waitingForCommands}
          activeIndex={activeIndex}
          onHover={setActiveIndex}
          onChoose={pickCommand}
        />
      )}
      <AgentCliNotice agent={chat.agent} />
      {error && (
        <div className="composer__error" role="alert">
          <CircleAlert className="icon" aria-hidden />
          <span className="composer__error-text">{error}</span>
          <button
            type="button"
            className="composer__error-close"
            aria-label="Dismiss"
            title="Dismiss"
            onClick={() => setError(null)}
          >
            <X className="icon" />
          </button>
        </div>
      )}
      {/* Одна таблетка: вложения и текст сверху, под ними «+» и контекст слева, модель и отправка справа. */}
      <div className="composer__box">
        {(attachments.length > 0 || pending.length > 0) && (
          <ul className="composer__attachments">
            {attachments.map((attachment) => (
              <li
                key={attachment.path}
                className="composer__attachment"
                data-kind={attachment.kind}
                title={attachment.kind === 'image' ? attachment.path : undefined}
              >
                {attachment.kind === 'image' ? (
                  <button
                    type="button"
                    className="composer__attachment-preview"
                    aria-label="Open image"
                    onClick={() =>
                      setViewedImage({
                        src: attachment.preview,
                        path: attachment.path
                      })
                    }
                    onContextMenu={imageContextMenu({
                      src: attachment.preview,
                      path: attachment.path
                    })}
                  >
                    <img src={attachment.preview} alt="" />
                  </button>
                ) : (
                  <ComposerFile path={attachment.path} opener={attachmentOpener} />
                )}
                <button
                  type="button"
                  className="composer__attachment-remove"
                  aria-label={`Remove ${fileName(attachment.path)}`}
                  title="Remove"
                  onClick={() => removeAttachment(attachment.path)}
                >
                  <X className="icon" />
                </button>
              </li>
            ))}
            {pending.map(({ id, name }) => (
              <li
                key={`pending:${id}`}
                className="composer__attachment"
                data-kind="pending"
                title={name}
                role="status"
                aria-label={`Attaching ${name}`}
              >
                <LoaderCircle className="icon activity__spinner" aria-hidden />
              </li>
            ))}
          </ul>
        )}
        <textarea
          ref={inputRef}
          className="composer__input"
          rows={1}
          value={text}
          placeholder={
            dictating ? 'Listening…' : running ? 'Send a follow-up' : 'Ask me anything'
          }
          // Пока идёт диктовка, текст пишет она: набранное руками перемешалось бы с ней.
          readOnly={dictating}
          data-dictating={dictating || undefined}
          spellCheck={false}
          onChange={(event) => {
            setText(event.target.value)
            rememberSelection()
            syncCaret()
          }}
          onSelect={() => {
            rememberSelection()
            syncCaret()
          }}
          onKeyUp={syncCaret}
          onClick={syncCaret}
          onKeyDown={handleKeyDown}
        />
        <div className="composer__bar">
          <div className="composer__bar-start">
            <button
              type="button"
              className="composer__attach"
              aria-label="Attach files"
              title="Attach files"
              onClick={() => void pickFiles()}
            >
              <Plus className="icon" />
            </button>
            {usage && (
              <UsageIndicator
                usage={usage}
                {...(findAgent(chat.agent)?.reportsContext && {
                  loadContext
                })}
              />
            )}
          </div>
          <div className="composer__bar-end">
            <div className="composer__meta">
              {backgroundTasks && backgroundTasks.length > 0 && (
                <BackgroundTasksPill tasks={backgroundTasks} onClick={onShowTasks} />
              )}
              <AccountPicker chat={chat} />
              <ModelPicker chat={chat} openRequest={pickerRequest} />
            </div>
            <VoiceButton chatId={chatId} vocabulary={vocabulary} />
            {running && !hasContent ? (
              <button
                type="button"
                className="composer__button"
                aria-label="Stop"
                title="Stop (Esc)"
                onClick={stop}
              >
                <Square className="icon composer__stop-icon" />
              </button>
            ) : (
              <button
                type="submit"
                className="composer__button"
                aria-label="Send"
                title="Send"
                disabled={!canSend}
              >
                <ArrowUp className="icon" />
              </button>
            )}
          </div>
        </div>
      </div>
      {viewedImage && <ImageViewer image={viewedImage} onClose={() => setViewedImage(null)} />}
      {attachmentOpener.viewer}
    </form>
  )
})

/** Приложенный файл в поле ввода: клик открывает его, пропавший помечен «File not found». */
function ComposerFile({
  path,
  opener
}: {
  path: string
  opener: ReturnType<typeof useAttachmentOpener>
}) {
  const info = useAttachmentInfo(path)
  const missing = info === null
  return (
    <button
      type="button"
      className="composer__attachment-file"
      data-missing={missing || undefined}
      aria-label={missing ? `${fileName(path)} — file not found` : `Open ${fileName(path)}`}
      title={attachmentTooltip(path, info)}
      onClick={() => opener.open(path)}
      onContextMenu={opener.contextMenu(path)}
    >
      {missing ? (
        <FileX className="icon composer__attachment-icon" aria-hidden />
      ) : (
        <FileText className="icon composer__attachment-icon" aria-hidden />
      )}
      <span className="composer__attachment-name">{fileName(path)}</span>
    </button>
  )
}
