import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ArrowUp,
  ChevronRight,
  CircleAlert,
  FoldVertical,
  FileText,
  FileX,
  Image as ImageIcon,
  GripVertical,
  LoaderCircle,
  Pencil,
  RotateCw,
  Trash2,
  WifiOff
} from 'lucide-react'
import type { TimelineItem, TimelineItemKind, UserMessage } from '../../../shared/conversation'
import { findAgent } from '../../../shared/agents'
import {
  compactionText,
  formatDuration,
  formatTokens,
  toolVerb,
  workingLabel
} from '../lib/conversationText'
import { fileName, useImagePreview } from '../lib/attachments'
import { answerIndices } from '../lib/turnAnswer'
import { GeneratedImage } from './GeneratedImage'
import { imageContextMenu } from '../lib/imageActions'
import {
  attachmentTooltip,
  useAttachmentInfo,
  useAttachmentOpener
} from '../lib/attachmentFiles'
import { AgentIcon } from './AgentIcon'
import { ApprovalCard } from './ApprovalCard'
import { QuestionCard } from './QuestionCard'
import { Markdown } from './Markdown'
import { SortableList, useSortableItem } from './SortableList'
import { ContextCard, LimitsCard } from './UsageCards'

type UserItem = UserMessage
type CompactionItem = Extract<TimelineItem, { kind: 'compaction' }>

type Block =
  | { type: 'user'; item: UserItem }
  /** Ответ на сообщение: всё, что агент делал и писал, пока отвечал. */
  | TurnBlock
  /** Запись до первого сообщения в чате. */
  | { type: 'entry'; item: TimelineItem }

type TurnBlock = { type: 'turn'; key: string; user: UserItem; items: TimelineItem[] }

/**
 * Агент сам продолжил уже законченный ответ — например, когда пришёл результат фоновой задачи.
 * Законченная часть остаётся свёрнутой, а продолжение идёт под ней отдельным ответом.
 */
interface Continuation {
  /** С какого элемента ответа начинается продолжение. */
  at: number
  startedAt: number
  /** Когда закончилась предыдущая часть; нет — неизвестно. */
  previousFinish: number | undefined
}

/**
 * Что в законченном ответе сворачивается в «Worked for»: промежуточный текст агента, его
 * действия и разрешения, которые он спрашивал по ходу. Ошибки, картинки, карточки `/usage` и
 * `/context` и сжатие разговора остаются на виду.
 */
const FOLDED_KINDS: ReadonlySet<TimelineItemKind> = new Set([
  'assistant',
  'tool',
  'reasoning',
  'approval',
  'question',
  'reconnect'
])

/**
 * Сворачивается ли элемент в «Worked for». Ход, который так и не удалось продолжить, остаётся
 * на виду, как ошибка: под ним кнопка «Retry».
 */
function isFolded(item: TimelineItem): boolean {
  return FOLDED_KINDS.has(item.kind) && !(item.kind === 'reconnect' && item.status === 'failed')
}

/**
 * Сообщение моложе этого только что отправлено и появляется с анимацией; старые сообщения
 * при открытии чата появляются сразу.
 */
const FRESH_MESSAGE_MS = 2000

/** Как часто обновлять секундомер работающего агента. */
const CLOCK_INTERVAL_MS = 1000

interface TimelineProps {
  chatId: string
  items: readonly TimelineItem[]
  /** Сообщения, которые ждут, пока агент закончит текущий ответ, — под лентой. */
  queued: readonly UserMessage[]
  running: boolean
  /** Сколько токенов агент написал, отвечая на текущее сообщение. */
  turnTokens: number
  /** Чат на экране: секундомер скрытого чата не тикает. */
  visible: boolean
}

export const Timeline = memo(function Timeline({
  chatId,
  items,
  queued,
  running,
  turnTokens,
  visible
}: TimelineProps) {
  const blocks = useMemo(() => buildBlocks(items), [items])
  const lastTurn = blocks.findLast((block) => block.type === 'turn')
  const continuations = useContinuations(lastTurn, running)
  return (
    <div className="timeline">
      {blocks.map((block) => {
        switch (block.type) {
          case 'user':
            return <UserMessageView key={block.item.id} item={block.item} />
          case 'entry':
            return <TimelineEntry key={block.item.id} chatId={chatId} item={block.item} />
          case 'turn':
            if (block === lastTurn && continuations.length > 0) {
              return (
                <ContinuedTurn
                  key={block.key}
                  chatId={chatId}
                  block={block}
                  continuations={continuations}
                  running={running}
                  tokens={turnTokens}
                  visible={visible}
                />
              )
            }
            return (
              <Turn
                key={block.key}
                chatId={chatId}
                user={block.user}
                items={block.items}
                live={running && block === lastTurn}
                tokens={turnTokens}
                visible={visible}
              />
            )
        }
      })}
      <QueuedMessages chatId={chatId} items={queued} />
    </div>
  )
})

/**
 * Сообщение пользователя в ленте. Сообщение, которое отправил сам Atox (просьба перезапустить
 * фоновые задачи), не показывается: о нём говорит строка под ним.
 */
function UserMessageView({ item }: { item: UserItem }) {
  // Сообщение без текста и вложений показывать нечем: пустого пузыря быть не должно.
  if (item.automatic || (!item.text.trim() && !item.images?.length && !item.files?.length)) {
    return null
  }
  return (
    <div
      className="user-message"
      data-fresh={Date.now() - item.createdAt < FRESH_MESSAGE_MS || undefined}
    >
      <UserMessageBody item={item} />
    </div>
  )
}

function UserMessageBody({ item }: { item: UserItem }) {
  return (
    <>
      {(item.images || item.files) && (
        <MessageAttachments images={item.images ?? []} files={item.files ?? []} />
      )}
      {item.text && <div className="message message--user">{item.text}</div>}
    </>
  )
}

interface QueuedMessagesProps {
  chatId: string
  items: readonly UserMessage[]
}

/**
 * Сообщения, которые ждут, пока агент закончит текущий ответ. Их можно отправить сразу,
 * поправить, убрать и переставить перетаскиванием.
 */
function QueuedMessages({ chatId, items }: QueuedMessagesProps) {
  // Порядок после перетаскивания, пока очередь из main его не подтвердила: иначе сообщение
  // на миг прыгнуло бы назад.
  const [moved, setMoved] = useState<{ from: readonly UserMessage[]; ids: string[] } | null>(null)
  const ordered =
    moved?.from === items
      ? moved.ids.flatMap((id) => items.find((item) => item.id === id) ?? [])
      : items
  if (ordered.length === 0) {
    return null
  }
  const move = (id: string, toIndex: number) => {
    const ids = ordered.map((item) => item.id).filter((other) => other !== id)
    ids.splice(toIndex, 0, id)
    setMoved({ from: items, ids })
    void window.atox.conversations.reorderQueued(chatId, ids)
  }
  return (
    <div className="queued-messages">
      <SortableList items={ordered} onMove={move}>
        {(item) => <QueuedMessage key={item.id} chatId={chatId} item={item} />}
      </SortableList>
    </div>
  )
}

/** Сообщение в очереди: приглушено, действия — при наведении. */
function QueuedMessage({ chatId, item }: { chatId: string; item: UserMessage }) {
  const [draft, setDraft] = useState<string | null>(null)
  const editing = draft !== null
  const { itemProps, handleProps } = useSortableItem(item.id, editing)
  const { conversations } = window.atox

  const save = () => {
    if (draft !== null && draft.trim() !== item.text) {
      void conversations.editQueued(chatId, item.id, draft)
    }
    setDraft(null)
  }

  return (
    <li
      {...itemProps}
      className="user-message queued-message"
      data-queued
      data-editing={editing || undefined}
    >
      {editing ? (
        <>
          {(item.images || item.files) && (
            <MessageAttachments images={item.images ?? []} files={item.files ?? []} />
          )}
          <textarea
            className="queued-message__editor"
            value={draft}
            autoFocus
            rows={Math.min(10, Math.max(2, draft.split('\n').length))}
            aria-label="Edit the queued message"
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                setDraft(null)
              } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                save()
              }
            }}
          />
          <div className="queued-message__edit-actions">
            <button type="button" className="queued-message__text-button" onClick={() => setDraft(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="queued-message__text-button queued-message__text-button--primary"
              onClick={save}
            >
              Save
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="queued-message__row">
            <button
              type="button"
              className="queued-message__handle"
              aria-label="Drag to reorder"
              title="Drag to reorder"
              {...handleProps}
            >
              <GripVertical />
            </button>
            <div className="queued-message__body">
              <UserMessageBody item={item} />
            </div>
          </div>
          <div className="queued-message__actions">
            <IconAction
              label="Send now"
              hint="Stop the current reply and send this message now"
              onClick={() => void conversations.sendQueuedNow(chatId, item.id)}
            >
              <ArrowUp />
            </IconAction>
            {item.text && (
              <IconAction label="Edit" hint="Edit" onClick={() => setDraft(item.text)}>
                <Pencil />
              </IconAction>
            )}
            <IconAction
              label="Delete"
              hint="Remove from the queue"
              onClick={() => void conversations.cancelQueued(chatId, item.id)}
            >
              <Trash2 />
            </IconAction>
          </div>
        </>
      )}
    </li>
  )
}

interface IconActionProps {
  label: string
  hint: string
  onClick(): void
  children: ReactNode
}

function IconAction({ label, hint, onClick, children }: IconActionProps) {
  return (
    <button
      type="button"
      className="queued-message__action"
      aria-label={label}
      title={hint}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

interface MessageAttachmentsProps {
  images: readonly string[]
  files: readonly string[]
}

/**
 * Вложения сообщения одним рядом над его текстом: картинки, затем файлы. Клик по картинке
 * открывает её на весь экран, по файлу — во встроенном просмотре или программой по умолчанию.
 */
function MessageAttachments({ images, files }: MessageAttachmentsProps) {
  const opener = useAttachmentOpener()
  return (
    <ul className="message__attachments">
      {images.map((path) => (
        <MessageImage key={path} path={path} opener={opener} />
      ))}
      {files.map((path) => (
        <MessageFile key={path} path={path} opener={opener} />
      ))}
      {opener.viewer}
    </ul>
  )
}

type Opener = ReturnType<typeof useAttachmentOpener>

/** Картинка из сообщения: превью, пока файл читается или пропал, — значок. */
function MessageImage({ path, opener }: { path: string; opener: Opener }) {
  const preview = useImagePreview(path)
  const info = useAttachmentInfo(path)
  const missing = preview === null && info === null
  return (
    <li className="message__image" data-missing={missing || undefined}>
      <button
        type="button"
        className="message__image-button"
        aria-label={missing ? `${fileName(path)} — file not found` : 'Open image'}
        title={attachmentTooltip(path, info)}
        onClick={() => opener.open(path)}
        onContextMenu={
          preview ? imageContextMenu({ src: preview, path }) : opener.contextMenu(path)
        }
      >
        {preview ? <img src={preview} alt="" /> : <ImageIcon className="icon" />}
      </button>
    </li>
  )
}

/** Файл из сообщения: значок и имя; пропавший файл помечен «File not found». */
function MessageFile({ path, opener }: { path: string; opener: Opener }) {
  const info = useAttachmentInfo(path)
  const missing = info === null
  return (
    <li className="message__file-item">
      <button
        type="button"
        className="message__file"
        data-missing={missing || undefined}
        aria-label={missing ? `${fileName(path)} — file not found` : `Open ${fileName(path)}`}
        title={attachmentTooltip(path, info)}
        onClick={() => opener.open(path)}
        onContextMenu={opener.contextMenu(path)}
      >
        {missing ? (
          <FileX className="icon" aria-hidden />
        ) : (
          <FileText className="icon" aria-hidden />
        )}
        <span className="message__file-name">{fileName(path)}</span>
        {missing && <span className="message__file-missing">File not found</span>}
      </button>
    </li>
  )
}

/** Разбивает ленту на сообщения пользователя и ответы на них. */
function buildBlocks(items: readonly TimelineItem[]): Block[] {
  const blocks: Block[] = []
  let turn: Extract<Block, { type: 'turn' }> | null = null
  for (const item of items) {
    if (item.kind === 'user') {
      blocks.push({ type: 'user', item })
      turn = { type: 'turn', key: `${item.id}:turn`, user: item, items: [] }
      blocks.push(turn)
    } else if (turn) {
      turn.items.push(item)
    } else {
      blocks.push({ type: 'entry', item })
    }
  }
  return blocks
}

/**
 * Что из работы агента видно в ленте: его текст, мысли и карточки. Мысли — это пересказ того,
 * что агент сделал и что делает дальше: по ним видно, что он работает, даже когда сам он
 * ничего не пишет. Сами вызовы инструментов не показываются — что агент делает сейчас, видно
 * в строке работы.
 */
function visibleWork(items: readonly TimelineItem[]): TimelineItem[] {
  return items.filter(
    (item) =>
      item.kind !== 'tool' &&
      !((item.kind === 'assistant' || item.kind === 'reasoning') && item.text.trim() === '')
  )
}

interface TurnProps {
  chatId: string
  user: UserItem
  items: readonly TimelineItem[]
  /** Агент ещё отвечает на это сообщение. */
  live: boolean
  tokens: number
  visible: boolean
}

/**
 * Ответ на сообщение. Пока агент работает, видно всё по порядку: что он пишет и что делает.
 * Законченный ответ — то, что агент написал после последнего действия (`answerIndices`), а
 * работа до него свёрнута в «Worked for». Остановленный ответ не сворачивается: всё, что агент успел, остаётся.
 */
function Turn({ chatId, user, items, live, tokens, visible }: TurnProps) {
  if (live || user.stopped) {
    return (
      <>
        <WorkLog chatId={chatId} items={items} />
        {live ? (
          <WorkingStatus user={user} items={items} tokens={tokens} visible={visible} />
        ) : (
          user.stopped && <StoppedNote user={user} />
        )}
      </>
    )
  }
  const finishedAt = knownFinish(user)
  const answer = answerIndices(items)
  const work = items.filter((item, index) => !answer.has(index) && isFolded(item))
  return (
    <>
      <WorkSummary
        chatId={chatId}
        duration={finishedAt === undefined ? undefined : finishedAt - user.createdAt}
        items={work}
      />
      {items.map((item, index) =>
        answer.has(index) && item.kind === 'assistant' ? (
          <Markdown key={item.id} text={item.text} preserveLineBreaks={item.commandOutput} />
        ) : answer.has(index) && item.kind === 'reasoning' ? (
          <Markdown key={item.id} text={item.text} />
        ) : isFolded(item) ? null : (
          <TimelineEntry key={item.id} chatId={chatId} item={item} />
        )
      )}
    </>
  )
}

/**
 * «Stopped after 40s» под оборванным ответом: агента остановили, дальше он не писал. В
 * ответвлении — «Stopped at fork»: ход оборван копированием, а продолжается в исходном чате.
 */
function StoppedNote({ user }: { user: UserItem }) {
  if (user.stoppedAtFork) {
    return <div className="turn-stopped">Stopped at fork</div>
  }
  const finishedAt = knownFinish(user)
  return (
    <div className="turn-stopped">
      {finishedAt === undefined
        ? 'Stopped'
        : `Stopped after ${formatDuration(finishedAt - user.createdAt)}`}
    </div>
  )
}

interface ContinuedTurnProps {
  chatId: string
  block: TurnBlock
  continuations: readonly Continuation[]
  running: boolean
  tokens: number
  visible: boolean
}

/**
 * Ответ, который агент сам продолжил после того, как закончил: каждая часть — свой ответ со
 * своим «Worked for», а работает только последняя.
 */
function ContinuedTurn({
  chatId,
  block,
  continuations,
  running,
  tokens,
  visible
}: ContinuedTurnProps) {
  const { user, items } = block
  const bounds = [0, ...continuations.map(({ at }) => at), items.length]
  const last = continuations.length
  return Array.from({ length: last + 1 }, (_, index) => index).map((index) => {
    const part = items.slice(bounds[index], bounds[index + 1])
    const live = running && index === last
    if (part.length === 0 && !live) {
      return null
    }
    const finishedAt = index === last ? user.finishedAt : continuations[index].previousFinish
    const partUser: UserItem = {
      ...user,
      createdAt: index === 0 ? user.createdAt : continuations[index - 1].startedAt,
      finishedAt,
      stopped: index === last ? user.stopped : undefined
    }
    return (
      <Turn
        key={`${block.key}:${index}`}
        chatId={chatId}
        user={partUser}
        items={part}
        live={live}
        tokens={tokens}
        visible={visible}
      />
    )
  })
}

/**
 * Продолжения последнего ответа: агент снова заработал, хотя нового сообщения не было. Ответ
 * сворачивается сразу, как агент закончил, и после этого уже не разворачивается обратно.
 * Состояние меняется прямо при отрисовке, а не в эффекте: иначе на кадр ответ развернулся бы.
 * Чат, открытый заново, показывает ответ целиком свёрнутым.
 */
function useContinuations(turn: TurnBlock | undefined, running: boolean): readonly Continuation[] {
  const key = turn?.key ?? null
  // Когда закончилась последняя часть: при продолжении main может уже стереть это время.
  const finish = turn && !running ? knownFinish(turn.user) : undefined
  const [state, setState] = useState<{
    key: string | null
    running: boolean
    finish: number | undefined
    continuations: Continuation[]
  }>({ key, running, finish, continuations: [] })
  if (state.key !== key) {
    setState({ key, running, finish, continuations: [] })
  } else if (state.running !== running) {
    const from = state.continuations.at(-1)?.at ?? 0
    const resumed = running && turn !== undefined && turn.items.length > from
    setState({
      key,
      running,
      finish: running ? state.finish : finish,
      continuations: resumed
        ? [
            ...state.continuations,
            { at: turn.items.length, startedAt: Date.now(), previousFinish: state.finish }
          ]
        : state.continuations
    })
  } else if (!running && finish !== undefined && finish !== state.finish) {
    setState({ ...state, finish })
  }
  return state.key === key ? state.continuations : []
}

/**
 * Когда агент закончил ответ. У прерванного ответа (агента остановили или закрыли Atox) это
 * неизвестно: main ставит время самого сообщения — такой ответ считается без времени.
 */
function knownFinish(user: UserItem): number | undefined {
  return user.finishedAt !== undefined && user.finishedAt > user.createdAt
    ? user.finishedAt
    : undefined
}

/** Работа агента по порядку: его текст и карточки. */
function WorkLog({ chatId, items }: { chatId: string; items: readonly TimelineItem[] }) {
  return visibleWork(items).map((item) => (
    <TimelineEntry key={item.id} chatId={chatId} item={item} />
  ))
}

interface WorkSummaryProps {
  chatId: string
  /** Сколько агент работал над ответом; нет — неизвестно. */
  duration: number | undefined
  items: readonly TimelineItem[]
}

/** «Worked for 1m 50s ›» над ответом: клик раскрывает, что агент делал до него. */
function WorkSummary({ chatId, duration, items }: WorkSummaryProps) {
  const [open, setOpen] = useState(false)
  const label = duration === undefined ? 'Worked' : `Worked for ${formatDuration(duration)}`
  // Агент мог только выполнять команды, ничего не написав: тогда раскрывать нечего.
  const expandable = visibleWork(items).length > 0
  return (
    <div className="work-summary" data-open={open}>
      <button
        type="button"
        className="work-summary__toggle"
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
        // Клик мышью не оставляет на кнопке фокус и рамку вокруг неё; с клавиатуры — как обычно.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((value) => !value)}
      >
        {label}
        {expandable && <ChevronRight className="icon work-summary__chevron" aria-hidden />}
      </button>
      {open && (
        <div className="work-summary__log">
          <WorkLog chatId={chatId} items={items} />
        </div>
      )}
    </div>
  )
}

/** Запись ленты, которую видно как есть: текст агента, ошибка или карточка. */
function TimelineEntry({ chatId, item }: { chatId: string; item: TimelineItem }) {
  switch (item.kind) {
    case 'assistant':
      return <Markdown text={item.text} preserveLineBreaks={item.commandOutput} />
    case 'reasoning':
      return <Markdown text={item.text} />
    case 'error':
      return <ErrorMessage chatId={chatId} item={item} />
    case 'approval':
      return <ApprovalCard chatId={chatId} item={item} />
    case 'question':
      return <QuestionCard chatId={chatId} item={item} />
    case 'limits':
      return <LimitsCard limits={item.limits} />
    case 'context':
      return <ContextCard context={item.context} />
    case 'compaction':
      return <CompactionNotice item={item} />
    case 'reconnect':
      return <ReconnectNotice chatId={chatId} item={item} />
    case 'image':
      return <GeneratedImage item={item} />
    case 'agent-switch':
      return (
        <div className="agent-switch">
          <AgentIcon agent={item.agent} className="agent-switch__icon" />
          Switched to {findAgent(item.agent)?.name ?? item.agent}
        </div>
      )
    case 'background-restart':
      return (
        <div className="background-restart" role="status">
          <RotateCw className="icon" aria-hidden />
          <span>
            Restarting background jobs after Atox restart
            {item.tasks.length > 0 && (
              <>: {item.tasks.join(', ')}</>
            )}
          </span>
        </div>
      )
    case 'background-ended':
      return (
        <div className="background-ended" role="status">
          {item.reason === 'session-ended'
            ? `Background task “${item.description}” ended with the agent session`
            : `Background task “${item.description}” is no longer running`}
        </div>
      )
    case 'user':
    case 'tool':
      return null
  }
}

/**
 * Ошибка хода. Если вход в аккаунт истёк, под ней кнопка входа — то же, что `/login`; после
 * входа сообщение можно отправить снова.
 */
function ErrorMessage({
  chatId,
  item
}: {
  chatId: string
  item: Extract<TimelineItem, { kind: 'error' }>
}) {
  const [opening, setOpening] = useState(false)
  const signIn = () => {
    setOpening(true)
    void window.atox.conversations.signIn(chatId).finally(() => setOpening(false))
  }
  return (
    <div className="message message--error" role="alert">
      <CircleAlert className="icon" />
      <div className="message__body">
        <span>{item.message}</span>
        {item.action === 'sign-in' && (
          <div className="message__actions">
            <button
              type="button"
              className="approval__button approval__button--allow"
              disabled={opening}
              onClick={signIn}
            >
              {opening ? 'Opening sign-in…' : 'Sign in to Claude'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Ход оборвался — пропала сеть, упал агент или перезапустился Atox, — и Atox продолжает его
 * сам: тихая строка вместо сырой ошибки. Не вышло — кнопка «Retry» пробует снова.
 */
function ReconnectNotice({
  chatId,
  item
}: {
  chatId: string
  item: Extract<TimelineItem, { kind: 'reconnect' }>
}) {
  const [retrying, setRetrying] = useState(false)
  const waiting = item.status === 'offline' || item.status === 'retrying'
  const Icon = waiting ? LoaderCircle : item.status === 'recovered' ? RotateCw : WifiOff
  const text = (item.cause === 'restart' ? RESTART_TEXT : CONNECTION_TEXT)[item.status](item)
  const retry = () => {
    setRetrying(true)
    void window.atox.conversations.retryTurn(chatId, item.id).finally(() => setRetrying(false))
  }
  return (
    <div className="reconnect" data-status={item.status} role="status">
      <Icon className={waiting ? 'icon activity__spinner' : 'icon'} aria-hidden />
      <span>{text}</span>
      {item.status === 'failed' && item.retryable && (
        <button type="button" className="reconnect__retry" disabled={retrying} onClick={retry}>
          Retry
        </button>
      )}
    </div>
  )
}

type ReconnectItem = Extract<TimelineItem, { kind: 'reconnect' }>
type ReconnectTexts = Record<ReconnectItem['status'], (item: ReconnectItem) => string>

const CONNECTION_TEXT: ReconnectTexts = {
  offline: () => 'Connection lost. Waiting for the network…',
  retrying: ({ attempt }) =>
    attempt > 1 ? `Connection lost. Reconnecting (attempt ${attempt})…` : 'Connection lost. Reconnecting…',
  recovered: () => 'Connection lost. Reconnected and resumed',
  failed: () => 'Connection lost. Couldn’t resume',
  stopped: () => 'Connection lost'
}

const RESTART_TEXT: ReconnectTexts = {
  offline: () => 'Atox restarted. Waiting for the network to resume…',
  retrying: ({ attempt }) =>
    attempt > 1 ? `Atox restarted. Resuming (attempt ${attempt})…` : 'Atox restarted. Resuming…',
  recovered: () => 'Resumed after Atox restarted',
  failed: () => 'Atox restarted. Couldn’t resume',
  stopped: () => 'Atox restarted'
}

/** Разделитель в ленте: агент сжимает разговор, всё выше осталось только в сводке. */
function CompactionNotice({ item }: { item: CompactionItem }) {
  return (
    <div className="compaction" data-status={item.status} role="status">
      <span className="compaction__line" />
      <span className="compaction__label">
        {item.status === 'running' ? (
          <LoaderCircle className="icon activity__spinner" />
        ) : item.status === 'failed' ? (
          <CircleAlert className="icon" />
        ) : (
          <FoldVertical className="icon" />
        )}
        <span>{compactionText(item)}</span>
      </span>
      <span className="compaction__line" />
    </div>
  )
}

interface WorkingStatusProps {
  user: UserItem
  /** Что агент уже сделал, отвечая на сообщение: по последнему видно, чем он занят. */
  items: readonly TimelineItem[]
  tokens: number
  visible: boolean
}

/** Строка работающего агента: что он делает сейчас, сколько работает и сколько написал. */
function WorkingStatus({ user, items, tokens, visible }: WorkingStatusProps) {
  const now = useClock(visible)
  const current = items.findLast((item) => item.kind === 'tool' && item.status === 'running')
  const label =
    current?.kind === 'tool'
      ? `${toolVerb(current.tool, true)} ${current.title}`
      : `${workingLabel(items, user.id)}…`
  return (
    <div className="turn-status" data-working role="status">
      <AgentIcon agent={user.agent} className="turn-status__glyph" />
      <span className="turn-status__verb">{label}</span>
      <span className="turn-status__meta">
        ({formatDuration(now - user.createdAt)}
        {tokens > 0 && ` · ↓ ${formatTokens(tokens)} tokens`})
      </span>
    </div>
  )
}

/** Текущее время, которое обновляется каждую секунду, пока `active`. */
function useClock(active: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) {
      return
    }
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), CLOCK_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [active])
  return now
}
