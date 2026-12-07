import { isAgentId } from '../../shared/agents'
import type { BackgroundTaskKind } from '../../shared/conversation'
import { JsonFileWriter, readVersionedJson } from '../jsonFile'
import { runningAgentProcesses, stopLeftoverAgents, type AgentProcess } from './agentProcesses'
import type { QueuedMessage } from './transcripts'
import { isStaleInFlight } from './turnState'

const IN_FLIGHT_VERSION = 1

/** Через сколько после начала или конца хода переписывать список процессов агентов. */
const PROCESS_SCAN_DELAY_MS = 1_000

/**
 * Работа агента, которую прервало закрытие Atox, если бы оно случилось сейчас: после
 * следующего запуска чат продолжит её сам.
 */
export interface InFlightTurn {
  /** Сообщение, над которым работал агент; нет — агент работал сам, без сообщения. */
  turn?: QueuedMessage
  /** Сообщение ушло агенту: дошло ли — неизвестно, пока он не начал отвечать. */
  delivered: boolean
  /** Агент уже начал отвечать: сообщение у него в разговоре, продолжать — просьбой продолжить. */
  answered: boolean
  /**
   * Когда началась эта работа, мс с начала эпохи: если сообщение в ленте закончилось позже,
   * запись устарела. Нет — запись от прежней сборки.
   */
  since?: number
}

/**
 * Фоновая задача агента, которую остановит закрытие Atox, если бы оно случилось сейчас: после
 * следующего запуска агент получит просьбу запустить нужные из них снова.
 */
export interface SavedBackgroundJob {
  id: string
  kind: BackgroundTaskKind
  description: string
  /** Команда задачи; нет — агент её не сообщил (например, у помощника). */
  command?: string
  /** Папка, в которой работал агент. */
  cwd: string
  /** Когда задача запущена, мс с начала эпохи. */
  startedAt: number
}

interface InFlightFile {
  version: typeof IN_FLIGHT_VERSION
  chats: Record<string, InFlightTurn>
  /** Фоновые задачи агентов по чатам. */
  background?: Record<string, SavedBackgroundJob[]>
  /** Процессы агентов этого запуска Atox: если он упадёт, их остановит следующий. */
  agents?: AgentProcess[]
}

/**
 * Какие чаты сейчас посреди работы и какие фоновые задачи идут у агентов — маленький отдельный
 * файл. Он переписывается, только когда ход начинается, агент начинает отвечать, ход кончается
 * или меняется список фоновых задач, поэтому и при жёстком завершении Atox (сбой, `kill -9`,
 * выключение) на диске остаётся, что продолжать.
 */
export class InFlightStore {
  private readonly chats = new Map<string, InFlightTurn>()
  private readonly background = new Map<string, SavedBackgroundJob[]>()
  private agents: AgentProcess[] = []
  private scanTimer: ReturnType<typeof setTimeout> | null = null
  private readonly writer: JsonFileWriter
  /** Atox закрывается: что было посреди работы, должно остаться в файле до следующего запуска. */
  private frozen = false

  private constructor(filePath: string) {
    this.writer = new JsonFileWriter(filePath)
  }

  static async load(filePath: string): Promise<InFlightStore> {
    const store = new InFlightStore(filePath)
    const data = await readVersionedJson<InFlightFile>(filePath, IN_FLIGHT_VERSION).catch(
      (error) => {
        console.error('Failed to read the interrupted turns', error)
        return undefined
      }
    )
    let dropped = false
    for (const [chatId, entry] of Object.entries(data?.chats ?? {})) {
      // Испорченная или устаревшая запись не продолжает ход и не держит чат занятым.
      if (isInFlightTurn(entry) && !isStaleInFlight(entry, null)) {
        store.chats.set(chatId, entry)
      } else {
        dropped = true
      }
    }
    for (const [chatId, jobs] of Object.entries(data?.background ?? {})) {
      const valid = Array.isArray(jobs) ? jobs.filter(isSavedBackgroundJob) : []
      if (valid.length > 0) {
        store.background.set(chatId, valid)
      }
    }
    store.agents = Array.isArray(data?.agents) ? data.agents.filter(isAgentProcess) : []
    if (dropped) {
      store.save()
    }
    return store
  }

  /**
   * Останавливает процессы агентов, которые пережили прошлый запуск Atox: иначе они
   * продолжали бы ход параллельно с продолженным здесь.
   */
  async stopLeftovers(): Promise<void> {
    const leftovers = this.agents
    this.agents = []
    await stopLeftoverAgents(leftovers).catch((error) =>
      console.error('Failed to stop the agents left over from the previous run', error)
    )
    if (leftovers.length > 0) {
      this.save()
    }
  }

  /** Что было посреди работы при прошлом закрытии Atox. */
  entries(): [string, InFlightTurn][] {
    return [...this.chats.entries()]
  }

  /** Фоновые задачи, которые шли при прошлом закрытии Atox. */
  backgroundEntries(): [string, SavedBackgroundJob[]][] {
    return [...this.background.entries()]
  }

  /** Фоновые задачи чата сейчас; пустой список — ни одной. */
  setBackground(chatId: string, jobs: SavedBackgroundJob[]): void {
    if (this.frozen) {
      return
    }
    const current = this.background.get(chatId) ?? []
    if (
      current.length === jobs.length &&
      current.every((job, index) => sameJob(job, jobs[index]!))
    ) {
      return
    }
    if (jobs.length > 0) {
      this.background.set(chatId, jobs)
    } else {
      this.background.delete(chatId)
    }
    this.save()
  }

  set(chatId: string, entry: InFlightTurn): void {
    if (this.frozen) {
      return
    }
    const current = this.chats.get(chatId)
    if (
      current &&
      current.turn?.item.id === entry.turn?.item.id &&
      current.turn?.text === entry.turn?.text &&
      current.delivered === entry.delivered &&
      current.answered === entry.answered &&
      current.since === entry.since
    ) {
      return
    }
    this.chats.set(chatId, entry)
    this.save()
    this.scheduleScan()
  }

  delete(chatId: string): void {
    if (this.frozen || !this.chats.delete(chatId)) {
      return
    }
    this.save()
    this.scheduleScan()
  }

  /** С этого момента файл не меняется: агенты останавливаются выходом, а не пользователем. */
  freeze(): void {
    this.frozen = true
    if (this.scanTimer) {
      clearTimeout(this.scanTimer)
      this.scanTimer = null
    }
  }

  /**
   * Процессы агентов запускаются и завершаются вместе с ходами: список переписывается вскоре
   * после начала или конца хода, когда процесс уже запущен.
   */
  private scheduleScan(): void {
    if (this.scanTimer) {
      clearTimeout(this.scanTimer)
    }
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null
      void runningAgentProcesses().then(
        (agents) => {
          if (this.frozen || sameProcesses(agents, this.agents)) {
            return
          }
          this.agents = agents
          this.save()
        },
        (error) => console.error('Failed to list the agent processes', error)
      )
    }, PROCESS_SCAN_DELAY_MS)
  }

  flush(): Promise<void> {
    return this.writer.flush()
  }

  private save(): void {
    const data: InFlightFile = {
      version: IN_FLIGHT_VERSION,
      chats: Object.fromEntries(this.chats),
      ...(this.background.size > 0 && { background: Object.fromEntries(this.background) }),
      agents: this.agents
    }
    this.writer.write(data)
  }
}

function sameJob(a: SavedBackgroundJob, b: SavedBackgroundJob): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.description === b.description &&
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.startedAt === b.startedAt
  )
}

function isSavedBackgroundJob(value: unknown): value is SavedBackgroundJob {
  const job = value as Partial<SavedBackgroundJob> | null
  return (
    typeof job === 'object' &&
    job !== null &&
    typeof job.id === 'string' &&
    typeof job.kind === 'string' &&
    typeof job.description === 'string' &&
    (job.command === undefined || typeof job.command === 'string') &&
    typeof job.cwd === 'string' &&
    typeof job.startedAt === 'number'
  )
}

function sameProcesses(a: readonly AgentProcess[], b: readonly AgentProcess[]): boolean {
  return a.length === b.length && a.every((process, index) => process.pid === b[index]?.pid)
}

function isAgentProcess(value: unknown): value is AgentProcess {
  const process = value as Partial<AgentProcess> | null
  return (
    typeof process === 'object' &&
    process !== null &&
    Number.isInteger(process.pid) &&
    typeof process.command === 'string'
  )
}

function isInFlightTurn(value: unknown): value is InFlightTurn {
  const entry = value as Partial<InFlightTurn> | null
  if (typeof entry !== 'object' || entry === null) {
    return false
  }
  if (typeof entry.delivered !== 'boolean' || typeof entry.answered !== 'boolean') {
    return false
  }
  if (entry.since !== undefined && typeof entry.since !== 'number') {
    return false
  }
  const turn = entry.turn
  return (
    turn === undefined ||
    (typeof turn === 'object' &&
      turn !== null &&
      turn.item?.kind === 'user' &&
      typeof turn.text === 'string' &&
      Array.isArray(turn.images) &&
      isAgentId(turn.agent))
  )
}
