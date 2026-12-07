/**
 * Проверка, какие ошибки хода Atox продолжает сам, а какие показывает пользователю, и сколько
 * длятся повторы. Запуск: `npm run check:recovery`.
 */
import assert from 'node:assert/strict'
import {
  RECOVERY_ATTEMPTS,
  RECOVERY_BUDGET_MS,
  backgroundRestartMessage,
  isTransientError,
  withBackgroundRestart,
  recoveryDelay
} from '../src/main/conversations/recovery.ts'
import {
  STUCK_TURN_MS,
  isAgentWork,
  isStaleInFlight,
  isStuckWork,
  type WorkState
} from '../src/main/conversations/turnState.ts'
import type { TimelineItem } from '../src/shared/conversation.ts'

const transient = [
  'API Error: Connection error.',
  'API Error (Request timed out.)',
  'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
  'API Error: 502 Bad Gateway',
  'stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)',
  'fetch failed',
  'read ECONNRESET',
  'connect ECONNREFUSED 127.0.0.1:443',
  'socket hang up',
  'The agent process exited with code 1',
  'Claude Code process terminated by signal SIGKILL',
  // Явный обрыв сети побеждает общие слова «not found» и «invalid».
  'getaddrinfo ENOTFOUND api.anthropic.com (host not found)',
  'Connection error: invalid response from upstream (502 Bad Gateway)',
  'Network error: resource not found while the connection was reset',
  // Идентификатор запроса с цифрами 401 внутри — не код ответа.
  'API Error: Connection error. request_id=req_011CU401abc'
]

const permanent = [
  'Invalid API key · Please run /login',
  'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
  'API Error: 403 Forbidden',
  'Claude AI usage limit reached|1767225600',
  'exceeded retry limit, last status: 429 Too Many Requests',
  'unexpected status 401 Unauthorized: connection refused by policy',
  'Your credit balance is too low to access the Anthropic API',
  'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}',
  'API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-x not found"}}',
  'Request timed out: invalid model name',
  'Something unexpected happened'
]

for (const message of transient) {
  assert.equal(isTransientError(message), true, `should retry: ${message}`)
}
for (const message of permanent) {
  assert.equal(isTransientError(message), false, `should not retry: ${message}`)
}

assert.deepEqual(
  [0, 1, 2, 3, 4, 5, 6, 10].map(recoveryDelay),
  [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]
)
let total = 0
for (let attempt = 0; attempt < RECOVERY_ATTEMPTS; attempt++) {
  total += recoveryDelay(attempt)
}
assert.ok(total >= RECOVERY_BUDGET_MS, 'the attempts cover the whole budget')
assert.ok(total - recoveryDelay(RECOVERY_ATTEMPTS - 1) < RECOVERY_BUDGET_MS, 'no extra attempts')
assert.ok(RECOVERY_ATTEMPTS > 3, 'more than the old three attempts')

// Просьба перезапустить фоновые задачи после перезапуска Atox.
{
  const now = new Date(2026, 11, 3, 15, 0).getTime()
  const startedAt = new Date(2026, 11, 3, 14, 5).getTime()
  const jobs = [
    {
      kind: 'shell',
      description: 'CI watcher',
      command: 'gh run watch 123',
      cwd: '/work/app',
      startedAt
    },
    { kind: 'monitor', description: 'Dev server log', command: 'tail -f dev.log', cwd: '/work/app', startedAt }
  ]
  const message = backgroundRestartMessage(jobs, now)
  assert.ok(message.startsWith('[Atox] Atox restarted and your background jobs were stopped'))
  assert.ok(message.includes('(working directory /work/app)'))
  assert.ok(message.includes('• CI watcher — `gh run watch 123` (started 14:05)'), message)
  assert.ok(message.includes('• Dev server log — `tail -f dev.log` (Monitor, started 14:05)'), message)
  assert.ok(message.includes('with run_in_background, as before'))
  assert.ok(message.includes('If none is still needed, just say so briefly.'))
  // Задача другого дня — с датой; многострочная команда — блоком кода.
  const older = backgroundRestartMessage(
    [{ kind: 'shell', description: 'Loop', command: 'a\nb', cwd: '/w', startedAt: startedAt - 86_400_000 }],
    now
  )
  assert.ok(older.includes('• Loop (started 2 Dec, 14:05):\n```\na\nb\n```'), older)
  // Вместе с продолжением хода — одно сообщение: сначала задачи, затем продолжение.
  const merged = withBackgroundRestart('Continue from where you stopped.', jobs, now)
  assert.equal(merged, `${message}\n\nContinue from where you stopped.`)
}

// Чат не должен оставаться занятым после того, как агент закончил ход.
{
  // Вывод команды Atox — «Signed in to Claude.» после кнопки входа — не работа агента: из-за
  // него чат «писал» вечно.
  assert.equal(isAgentWork({ kind: 'assistant', id: 'a', text: 'Signed in to Claude.', commandOutput: true }), false)
  assert.equal(isAgentWork({ kind: 'assistant', id: 'b', text: 'Ответ' }), true)
  assert.equal(isAgentWork({ kind: 'reasoning', id: 'c', text: '…' }), true)
  assert.equal(isAgentWork({ kind: 'error', id: 'd', message: 'Failed to authenticate' }), false)

  const user = (id: string, extra: object = {}): TimelineItem =>
    ({ kind: 'user', id, text: id, agent: 'claude', createdAt: 1_000, ...extra }) as TimelineItem
  const turn = (id: string) => ({
    item: { kind: 'user' as const, id, text: id, agent: 'claude' as const, createdAt: 1_000 },
    text: id,
    images: [],
    agent: 'claude' as const
  })
  // Запись как у пользователя: без сообщения и без времени начала — выбрасывается и при
  // чтении файла, и с лентой.
  const legacy = { delivered: true, answered: true }
  assert.equal(isStaleInFlight(legacy, null), true)
  assert.equal(isStaleInFlight(legacy, [user('u1', { finishedAt: 5_000 })]), true)
  // Работа агента без сообщения, начатая после конца последнего хода, продолжается.
  const unprompted = { delivered: true, answered: true, since: 6_000 }
  assert.equal(isStaleInFlight(unprompted, null), false)
  assert.equal(isStaleInFlight(unprompted, [user('u1', { finishedAt: 5_000 })]), false)
  // …а законченная уже после её начала — нет.
  assert.equal(isStaleInFlight(unprompted, [user('u1', { finishedAt: 7_000 })]), true)
  // Ход, который прервал выход из Atox (он заканчивает ход остановкой), продолжается.
  const running = { turn: turn('u2'), delivered: true, answered: true, since: 6_000 }
  assert.equal(isStaleInFlight(running, [user('u2', { finishedAt: 9_000, stopped: true })]), false)
  assert.equal(isStaleInFlight(running, [user('u2')]), false)
  // Сообщение ещё не записано в ленту — продолжается.
  assert.equal(isStaleInFlight(running, []), false)
  // Ход уже отвечен и закончен — запись устарела.
  assert.equal(isStaleInFlight(running, [user('u2', { finishedAt: 9_000 })]), true)
  // Ход, открытый заново после прежнего конца (повтор), продолжается.
  assert.equal(isStaleInFlight(running, [user('u2', { finishedAt: 2_000 })]), false)
  // Запись прежней сборки с сообщением, которое уже закончено, — устарела.
  const { since: _since, ...oldTurn } = running
  assert.equal(isStaleInFlight(oldTurn, [user('u2', { finishedAt: 9_000 })]), true)
  assert.equal(isStaleInFlight(oldTurn, [user('u2')]), false)

  const idle: WorkState = {
    turn: false,
    delivered: false,
    unprompted: true,
    waiting: false,
    hasSession: true,
    agentIdleSince: 10_000,
    since: 20_000
  }
  const at = (ms: number) => 20_000 + ms
  // Агент закончил ход, а чат всё ещё «пишет»: закрывается через STUCK_TURN_MS, не раньше.
  assert.equal(isStuckWork(idle, at(STUCK_TURN_MS - 1)), false)
  assert.equal(isStuckWork(idle, at(STUCK_TURN_MS)), true)
  // Агент работает (последний ход не закончен) — ход не трогается сколько угодно.
  assert.equal(isStuckWork({ ...idle, agentIdleSince: null }, at(10 * STUCK_TURN_MS)), false)
  // Сессии нет — работа «сама по себе» не кончится никогда: закрывается сразу.
  assert.equal(isStuckWork({ ...idle, hasSession: false, agentIdleSince: null }, at(0)), true)
  // Ход по сообщению: пока сообщение не ушло агенту или ход ждёт повтора — не трогается.
  const answered = { ...idle, unprompted: false, turn: true, delivered: true }
  assert.equal(isStuckWork(answered, at(STUCK_TURN_MS)), true)
  assert.equal(isStuckWork({ ...answered, delivered: false }, at(10 * STUCK_TURN_MS)), false)
  assert.equal(isStuckWork({ ...answered, waiting: true }, at(10 * STUCK_TURN_MS)), false)
  assert.equal(isStuckWork({ ...answered, hasSession: false }, at(10 * STUCK_TURN_MS)), false)
  // Свободный чат не трогается.
  assert.equal(isStuckWork({ ...idle, unprompted: false }, at(10 * STUCK_TURN_MS)), false)
}

console.log(
  `recovery checks passed: ${transient.length} transient, ${permanent.length} permanent, ` +
    `${RECOVERY_ATTEMPTS} attempts over ${Math.round(total / 1000)} s`
)
