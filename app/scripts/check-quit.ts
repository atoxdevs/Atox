/**
 * Проверка выхода из Atox: агенты останавливаются, только когда выход точно состоится, а
 * сорвавшийся выход оставляет приложение рабочим. Запуск: `npm run check:quit`.
 */
import assert from 'node:assert/strict'
import {
  describeBackgroundJobs,
  handleQuit,
  type QuitEvent,
  type QuitWork
} from '../src/main/quitSequence.ts'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** `app` из Electron: события выхода и счётчик вызовов `quit()`. */
function fakeApp() {
  const listeners = new Map<string, ((event: QuitEvent) => void)[]>()
  const app = {
    quits: 0,
    on(name: string, listener: (event: QuitEvent) => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener])
    },
    quit() {
      app.quits += 1
    },
    /** Шлёт событие; `true` — его отменили. */
    emit(name: 'before-quit' | 'will-quit'): boolean {
      let prevented = false
      for (const listener of listeners.get(name) ?? []) {
        listener({ preventDefault: () => (prevented = true) })
      }
      return prevented
    }
  }
  return app
}

function fakeSteps({
  working = 1,
  backgroundJobs = 0,
  confirmed = true,
  flush = () => Promise.resolve()
}: {
  working?: number
  backgroundJobs?: number
  confirmed?: boolean
  flush?: () => Promise<void>
} = {}) {
  const calls = { confirm: 0, cancelled: 0, tearDown: 0, flush: 0, asked: [] as QuitWork[] }
  return {
    calls,
    steps: {
      working: () => ({ chats: working, backgroundJobs }),
      confirm: async (work: QuitWork) => {
        calls.confirm += 1
        calls.asked.push(work)
        return confirmed
      },
      cancelled: () => {
        calls.cancelled += 1
      },
      tearDown: () => {
        calls.tearDown += 1
      },
      flush: () => {
        calls.flush += 1
        return flush()
      }
    }
  }
}

// Агенты работают, выход подтвердили, но Electron не закрыл окно, и will-quit не пришёл —
// так Atox и сломался: агенты и разговоры уже остановлены, а приложение работает дальше.
{
  const app = fakeApp()
  const { steps, calls } = fakeSteps()
  handleQuit(app, steps)
  assert.equal(app.emit('before-quit'), true, 'the first quit waits for the confirmation')
  assert.equal(calls.confirm, 1)
  await tick()
  await tick()
  assert.equal(app.quits, 1, 'a confirmed quit quits again')
  assert.equal(app.emit('before-quit'), false, 'the confirmed quit is not asked again')
  // Выход сорвался: will-quit нет.
  await wait(20)
  assert.equal(calls.tearDown, 0, 'agents keep working while the quit is not certain')
  assert.equal(calls.flush, 0)
}

// Выход состоялся: агенты останавливаются один раз, данные записываются, потом — выход.
{
  const app = fakeApp()
  const { steps, calls } = fakeSteps()
  handleQuit(app, steps)
  app.emit('before-quit')
  await tick()
  await tick()
  app.emit('before-quit')
  assert.equal(app.emit('will-quit'), true, 'quitting waits for the data to be written')
  assert.equal(calls.tearDown, 1)
  assert.equal(calls.flush, 1)
  assert.equal(app.emit('will-quit'), true, 'a second will-quit while writing still waits')
  assert.equal(calls.tearDown, 1, 'agents are stopped once')
  await tick()
  await tick()
  assert.equal(app.quits, 2, 'Atox quits once the data is written')
  assert.equal(app.emit('before-quit'), false)
  assert.equal(app.emit('will-quit'), false, 'the final will-quit lets Atox quit')
  assert.equal(calls.tearDown, 1)
}

// Пользователь отказался выходить: ничего не останавливается.
{
  const app = fakeApp()
  const { steps, calls } = fakeSteps({ confirmed: false })
  handleQuit(app, steps)
  assert.equal(app.emit('before-quit'), true)
  await tick()
  await tick()
  assert.equal(calls.cancelled, 1)
  assert.equal(app.quits, 0)
  assert.equal(calls.tearDown, 0)
  // Следующий выход снова спрашивает.
  assert.equal(app.emit('before-quit'), true)
  assert.equal(calls.confirm, 2)
}

// Никто не работает: выход без вопросов.
{
  const app = fakeApp()
  const { steps, calls } = fakeSteps({ working: 0 })
  handleQuit(app, steps)
  assert.equal(app.emit('before-quit'), false)
  assert.equal(calls.confirm, 0)
  assert.equal(app.emit('will-quit'), true)
  assert.equal(calls.tearDown, 1)
}

// Агенты свободны, но идут их фоновые задачи: выход их остановит — его подтверждают.
{
  const app = fakeApp()
  const { steps, calls } = fakeSteps({ working: 0, backgroundJobs: 2, confirmed: false })
  handleQuit(app, steps)
  assert.equal(app.emit('before-quit'), true, 'background jobs need a confirmation')
  await tick()
  assert.deepEqual(calls.asked, [{ chats: 0, backgroundJobs: 2 }])
  assert.equal(calls.cancelled, 1)
  assert.equal(app.quits, 0)
}

assert.equal(describeBackgroundJobs(0), '')
assert.equal(
  describeBackgroundJobs(1),
  '1 background job will be stopped and restarted after relaunch.'
)
assert.equal(
  describeBackgroundJobs(2),
  '2 background jobs will be stopped and restarted after relaunch.'
)

// Запись зависла: Atox всё равно выходит, а не висит без окон.
{
  const app = fakeApp()
  const { steps } = fakeSteps({ working: 0, flush: () => new Promise<void>(() => undefined) })
  const errors = console.error
  console.error = () => undefined
  try {
    handleQuit(app, steps, { flushTimeoutMs: 30 })
    app.emit('before-quit')
    app.emit('will-quit')
    await wait(10)
    assert.equal(app.quits, 0, 'waits for the data first')
    await wait(60)
    assert.equal(app.quits, 1, 'quits after the flush deadline')
  } finally {
    console.error = errors
  }
}

// Ctrl+C и сигнал остановки выходят без вопросов.
{
  const app = fakeApp()
  const { steps, calls } = fakeSteps()
  const { confirmQuit } = handleQuit(app, steps)
  confirmQuit()
  assert.equal(app.quits, 1)
  assert.equal(app.emit('before-quit'), false)
  assert.equal(calls.confirm, 0)
}

console.log('Quit checks passed')
