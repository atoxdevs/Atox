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

console.log(
  `recovery checks passed: ${transient.length} transient, ${permanent.length} permanent, ` +
    `${RECOVERY_ATTEMPTS} attempts over ${Math.round(total / 1000)} s`
)
