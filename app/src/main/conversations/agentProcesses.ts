import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Процесс агента, запущенный Atox: по командной строке его узнают после перезапуска. */
export interface AgentProcess {
  pid: number
  command: string
}

/**
 * Процессы агентов в разговоре: Claude Code через SDK (`--input-format stream-json`) и
 * `codex app-server`. Остальные дочерние процессы Atox — оболочки терминалов, git — не они.
 */
const AGENT_COMMAND = /--input-format[ =]stream-json|\bcodex\b.*\bapp-server\b/

/** Сколько ждать, пока процесс остановится сам, прежде чем убить его. */
const STOP_TIMEOUT_MS = 3_000

interface ProcessRow {
  pid: number
  ppid: number
  command: string
}

async function listProcesses(): Promise<ProcessRow[]> {
  if (process.platform === 'win32') {
    return []
  }
  const { stdout } = await run('ps', ['-A', '-o', 'pid=,ppid=,command='], {
    maxBuffer: 16 * 1024 * 1024
  })
  return stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }] : []
  })
}

/** Процессы агентов, которые запустил этот Atox и которые сейчас живы. */
export async function runningAgentProcesses(): Promise<AgentProcess[]> {
  return (await listProcesses())
    .filter(({ ppid, command }) => ppid === process.pid && AGENT_COMMAND.test(command))
    .map(({ pid, command }) => ({ pid, command }))
}

/**
 * Останавливает процессы агентов, которые пережили прошлый Atox: если его убили (`kill -9`,
 * сбой), агент без хозяина продолжает ход и делал бы ту же работу параллельно с продолженным
 * ходом. Процесс узнаётся по номеру и той же командной строке — номер мог достаться другой
 * программе — и только если это уже не процесс этого Atox.
 */
export async function stopLeftoverAgents(leftovers: readonly AgentProcess[]): Promise<void> {
  if (leftovers.length === 0) {
    return
  }
  const rows = new Map((await listProcesses()).map((row) => [row.pid, row]))
  const alive = leftovers.filter(({ pid, command }) => {
    const row = rows.get(pid)
    return row && row.command === command && row.ppid !== process.pid
  })
  for (const { pid } of alive) {
    signal(pid, 'SIGTERM')
  }
  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (alive.some(({ pid }) => isAlive(pid)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  for (const { pid } of alive) {
    if (isAlive(pid)) {
      signal(pid, 'SIGKILL')
    }
  }
  if (alive.length > 0) {
    console.log(`Stopped ${alive.length} agent process(es) left over from the previous run`)
  }
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name)
  } catch {
    // процесс уже завершился
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
