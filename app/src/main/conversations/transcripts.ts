import { mkdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isAgentId, type AgentId } from '../../shared/agents'
import type { ConversationUsage, TimelineItem, UserMessage } from '../../shared/conversation'
import { JsonFileWriter, readVersionedJson } from '../jsonFile'
import { isForkOrigin, type ForkOrigin } from './handoff'

const TRANSCRIPT_VERSION = 1

/** Сообщение, которое ждёт, пока агент закончит отвечать на предыдущие. */
export interface QueuedMessage {
  /** Сообщение, каким его покажут в ленте, когда агент за него возьмётся. */
  item: UserMessage
  /** Текст для агента: с путями приложенных файлов. */
  text: string
  images: readonly string[]
  /** Агент чата в момент отправки: его потом не меняет переключение, пока сообщение в очереди. */
  agent: AgentId
}

/** Что нужно, чтобы показать разговор чата после перезапуска Atox и продолжить его. */
export interface Transcript {
  items: TimelineItem[]
  /** Сообщения, до которых агент не дошёл: после перезапуска они снова ждут в очереди. */
  queue: QueuedMessage[]
  /** Разговор на стороне агента (сессия Claude, тред Codex); `null` — ещё не начат. */
  sessionId: string | null
  /** Агент, с которым идёт разговор на его стороне. */
  sessionAgent: AgentId | null
  /** Агент последнего отправленного сообщения: по нему видно, что следующее уходит другому. */
  lastAgent: AgentId | null
  /**
   * Заполненность контекста, которую агент сообщил последней: после перезапуска кольцо видно
   * сразу, а не только после следующего ответа. Нет — агент её ещё не сообщал.
   */
  usage?: ConversationUsage
  /**
   * Чат ответвлён, и агент ещё не получил об этом пояснения: оно уйдёт с первым сообщением
   * пользователя и после ответа на него пропадёт.
   */
  forkedFrom?: ForkOrigin
}

interface TranscriptFile extends Transcript {
  version: typeof TRANSCRIPT_VERSION
}

/** Лента каждого чата — в своём файле: длинные разговоры не замедляют запись списка проектов. */
export class TranscriptStore {
  private readonly writers = new Map<string, JsonFileWriter>()

  private constructor(private readonly directory: string) {}

  static async open(directory: string): Promise<TranscriptStore> {
    await mkdir(directory, { recursive: true })
    return new TranscriptStore(directory)
  }

  /**
   * Разговор чата; без файла — пустой. Всё, что прервал выход из Atox, закрывается:
   * продолжить работу инструмента или ответить на запрос прежней сессии уже нельзя.
   */
  async load(chatId: string): Promise<Transcript> {
    // Чат могли закрыть и сразу открыть снова: читать файл нужно после его записи.
    await this.writers.get(chatId)?.flush()
    const data = await readVersionedJson<TranscriptFile>(this.path(chatId), TRANSCRIPT_VERSION)
    const items = Array.isArray(data?.items) ? data.items : []
    // Лента сохраняется по ходу работы агента: прерванный ответ кончился не раньше записи файла.
    const savedAt = (await stat(this.path(chatId)).catch(() => null))?.mtimeMs
    return {
      items: items.map((item) => withoutRetry(settleItem(item, savedAt))),
      // Файлы прежних версий очереди не хранили.
      queue: Array.isArray(data?.queue) ? data.queue.filter(isQueuedMessage) : [],
      sessionId: typeof data?.sessionId === 'string' ? data.sessionId : null,
      sessionAgent: isAgentId(data?.sessionAgent) ? data.sessionAgent : null,
      lastAgent: isAgentId(data?.lastAgent) ? data.lastAgent : null,
      ...(isUsage(data?.usage) && { usage: data.usage }),
      ...(isForkOrigin(data?.forkedFrom) && { forkedFrom: data.forkedFrom })
    }
  }

  save(chatId: string, transcript: Transcript): void {
    const data: TranscriptFile = { version: TRANSCRIPT_VERSION, ...transcript }
    this.writer(chatId).write(data)
  }

  /** Дописывает файл чата и забывает о нём; файл остаётся. */
  async close(chatId: string): Promise<void> {
    await this.writers.get(chatId)?.flush()
    this.writers.delete(chatId)
  }

  async remove(chatId: string): Promise<void> {
    await this.close(chatId)
    await rm(this.path(chatId), { force: true })
  }

  async flush(): Promise<void> {
    await Promise.all([...this.writers.values()].map((writer) => writer.flush()))
  }

  private writer(chatId: string): JsonFileWriter {
    let writer = this.writers.get(chatId)
    if (!writer) {
      // Лента с выводом команд весит мегабайты и переписывается, пока агент пишет ответ.
      writer = new JsonFileWriter(this.path(chatId), { compact: true })
      this.writers.set(chatId, writer)
    }
    return writer
  }

  private path(chatId: string): string {
    return join(this.directory, `${chatId}.json`)
  }
}

/**
 * Кнопка «Retry» продолжает ход, который Atox помнит в памяти; после перезапуска его уже нет —
 * продолжить можно, отправив сообщение.
 */
function withoutRetry(item: TimelineItem): TimelineItem {
  if (item.kind !== 'reconnect' || !item.retryable) {
    return item
  }
  const { retryable: _retryable, ...rest } = item
  return rest
}

/** Заполненность контекста из файла: числа, иначе кольцо показало бы мусор. */
function isUsage(value: unknown): value is ConversationUsage {
  const context = (value as Partial<ConversationUsage> | null)?.context
  return (
    typeof context === 'object' &&
    context !== null &&
    Number.isFinite(context.used) &&
    Number.isFinite(context.limit) &&
    context.limit > 0
  )
}

/** Сообщение очереди из файла: повреждённое не должно уйти агенту обрывком. */
function isQueuedMessage(value: unknown): value is QueuedMessage {
  const message = value as Partial<QueuedMessage> | null
  return (
    typeof message === 'object' &&
    message !== null &&
    message.item?.kind === 'user' &&
    typeof message.text === 'string' &&
    Array.isArray(message.images) &&
    message.images.every((path) => typeof path === 'string') &&
    isAgentId(message.agent)
  )
}

/**
 * Элемент ленты в том виде, в каком он остался, когда агент перестал работать: после выхода
 * из Atox или в конце хода, если агент так и не сообщил, чем закончился вызов. `endedAt` —
 * когда, по всему судя, прервался ответ; не известно — берётся время самого сообщения.
 */
export function settleItem(item: TimelineItem, endedAt?: number): TimelineItem {
  switch (item.kind) {
    case 'user':
      return item.finishedAt === undefined
        ? { ...item, finishedAt: Math.max(item.createdAt, Math.round(endedAt ?? item.createdAt)) }
        : item
    case 'tool':
    case 'image':
    case 'compaction':
      return item.status === 'running' ? { ...item, status: 'failed' } : item
    case 'approval':
    case 'question':
      return item.status === 'pending' ? { ...item, status: 'cancelled' } : item
    // Ход, который ждал повтора, кончился вместе с работой агента: если его продолжат (после
    // перезапуска Atox), об этом скажет новая строка.
    case 'reconnect':
      return item.status === 'offline' || item.status === 'retrying'
        ? { ...item, status: 'stopped' }
        : item
    default:
      return item
  }
}
