import { spawn } from 'node:child_process'
import { appendFile, readFile, stat, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { delimiter, dirname, sep } from 'node:path'
import { IS_WINDOWS } from '../shared/platform'

/** Стандартная оболочка системы — на случай, если система не сообщила оболочку пользователя. */
const DEFAULT_SHELL = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'

/** GUI-приложения на macOS запускаются без LANG, а без UTF-8-локали ломается вывод не-ASCII символов. */
const FALLBACK_LANG = 'en_US.UTF-8'

/**
 * Базовое окружение сеанса, с которым запускается оболочка входа, — как в Terminal.app.
 * Всё остальное (PATH из Homebrew и nvm, ключи, переменные инструментов) настраивает профиль
 * пользователя. Так агентам не протекают переменные процесса, из которого запущен сам Atox, —
 * на Linux это, например, LD_LIBRARY_PATH и APPDIR из образа AppImage.
 */
const SESSION_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'TMPDIR',
  'LANG',
  'SSH_AUTH_SOCK',
  '__CF_USER_TEXT_ENCODING',
  // Сеанс Linux: без них агент не откроет окно, браузер или уведомление.
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_DESKTOP',
  'DBUS_SESSION_BUS_ADDRESS',
  'HYPRLAND_INSTANCE_SIGNATURE'
] as const

/**
 * Переменные, которые оболочка выставляет сама себе: агенту, запущенному не из неё,
 * они не нужны и только путают (например, уровень вложенности оболочек).
 */
const SHELL_OWN_KEYS = new Set(['_', 'PWD', 'OLDPWD', 'SHLVL'])

/** Интерактивная оболочка читает .zshrc; если он завис, агенты не должны ждать вечно. */
const READ_TIMEOUT_MS = 10_000

/**
 * Повторное чтение после неудачи — в фоне, никто его не ждёт: можно дать оболочке больше
 * времени. Сразу после входа в систему профиль с nvm бывает медленнее обычного.
 */
const RETRY_TIMEOUT_MS = 30_000

/** Паузы перед повторными чтениями после неудачи; потом окружение перечитывается по фокусу. */
const RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 5 * 60_000] as const

/** Журнал неудачных чтений больше этого начинается заново. */
const MAX_LOG_BYTES = 64 * 1024

/** Сколько ждать конца вывода после выхода оболочки. */
const OUTPUT_GRACE_MS = 500

/** Больше этого `env` не печатает: дальше — мусор из профиля, а не окружение. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

/** Метка вокруг вывода `env`: .zshrc может что-нибудь напечатать до или после. */
const OUTPUT_MARKER = '__ATOX_ENVIRONMENT__'

/**
 * Как часто перечитывать окружение в фоне, когда окно получает фокус. Пользователь мог
 * поправить профиль или поставить программу, но каждое чтение — запуск интерактивной
 * оболочки с его .zshrc, поэтому не чаще раза в несколько минут.
 */
const FOCUS_REFRESH_INTERVAL_MS = 5 * 60 * 1000

type Environment = Record<string, string>

/**
 * Откуда взято окружение: из оболочки входа; из сохранённого PATH прошлого удачного чтения —
 * оболочка не ответила; или только окружение процесса — PATH пользователя неизвестен.
 */
type EnvironmentSource = 'shell' | 'saved' | 'process'

/** Файлы окружения в данных Atox. */
export interface ShellEnvironmentFiles {
  /**
   * PATH последнего удачного чтения: им Atox пользуется, если оболочка не ответила. Хранится
   * только PATH — остальное окружение (ключи и токены из профиля) на диск не пишется.
   */
  savedPath: string
  /** Почему оболочку не удалось прочитать: таймаут, ошибка запуска, непонятный вывод. */
  log: string
}

export function resolveShell(): string {
  if (IS_WINDOWS) {
    return WINDOWS_SHELL
  }
  return process.env['SHELL'] || userInfo().shell || DEFAULT_SHELL
}

/** Оболочка терминала на Windows: PowerShell есть в каждой системе. */
const WINDOWS_SHELL = 'powershell.exe'

/** Аргументы оболочки терминала: на macOS и Linux — оболочка входа, она читает профиль. */
export function shellArguments(): string[] {
  return IS_WINDOWS ? ['-NoLogo'] : ['-l']
}

/**
 * Окружение оболочки входа пользователя. Агенты запускаются с ним, как если бы их запустили
 * из терминала: nvm и установщики агентов дописывают PATH только в .zshrc, а там же
 * пользователи задают ключи и настройки агентов.
 */
export class ShellEnvironment {
  private environment: Promise<Environment> | null = null
  /** Идущее перечитывание: пока оно не закончилось, `get` отдаёт прежнее окружение. */
  private refreshing: Promise<Environment> | null = null
  private readAt = 0
  private source: EnvironmentSource = 'process'
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retries = 0
  private readonly recoveredListeners = new Set<() => void>()

  /**
   * `pathPrefix` — каталоги, которые встают в начало PATH. Нужны только в разработке: так
   * проверяют обновление агентов на подставной программе, не трогая настоящую.
   * `files` — где хранить PATH прошлого чтения и журнал неудач; без них ничего не пишется.
   */
  constructor(
    private readonly pathPrefix: string | null = null,
    private readonly files: ShellEnvironmentFiles | null = null
  ) {}

  get(): Promise<Environment> {
    this.environment ??= this.read(READ_TIMEOUT_MS).then(async (environment) => {
      if (environment) {
        this.source = 'shell'
        return this.withPathPrefix(environment)
      }
      return this.withPathPrefix(await this.fallback())
    })
    return this.environment
  }

  /**
   * PATH пользователя известен: прочитан из оболочки сейчас или сохранён с прошлого раза.
   * Если нет, агента, которого не нашли, нельзя считать не установленным: его папки в PATH
   * может просто не быть.
   */
  knowsPath(): boolean {
    return this.source !== 'process'
  }

  /** Оболочку прочитали после неудачи: агентов нужно искать заново. */
  onRecovered(listener: () => void): () => void {
    this.recoveredListeners.add(listener)
    return () => this.recoveredListeners.delete(listener)
  }

  private withPathPrefix(environment: Environment): Environment {
    if (!this.pathPrefix) {
      return environment
    }
    return {
      ...environment,
      PATH: [this.pathPrefix, environment['PATH']].filter(Boolean).join(delimiter)
    }
  }

  /**
   * Окружение, прочитанное не раньше, чем `maxAgeMs` назад: более старое перечитывается.
   * Не прочиталось — остаётся прежнее: урезанное окружение процесса хуже вчерашнего профиля.
   */
  async fresh(maxAgeMs: number): Promise<Environment> {
    const current = await this.get()
    if (this.refreshing) {
      return this.refreshing
    }
    if (Date.now() - this.readAt < maxAgeMs) {
      return current
    }
    this.refreshing ??= this.read(READ_TIMEOUT_MS)
      .then((environment) => (environment ? this.adopt(environment) : current))
      .finally(() => {
        this.refreshing = null
      })
    return this.refreshing
  }

  /** Окно снова в фокусе: перечитывает окружение в фоне, но не чаще раза в интервал. */
  refreshOnFocus(): void {
    void this.fresh(FOCUS_REFRESH_INTERVAL_MS)
  }

  /** Окружение, когда оболочка не ответила: процесса, но с PATH прошлого удачного чтения. */
  private async fallback(): Promise<Environment> {
    const environment = sessionEnvironment()
    const saved = await this.savedPath()
    this.source = saved ? 'saved' : 'process'
    this.scheduleRetry()
    return saved ? { ...environment, PATH: saved } : environment
  }

  /** Прочитанное окружение становится текущим; если до этого была замена — об этом узнают. */
  private adopt(environment: Environment): Environment {
    const withPrefix = this.withPathPrefix(environment)
    this.environment = Promise.resolve(withPrefix)
    const recovered = this.source !== 'shell'
    this.source = 'shell'
    this.retries = 0
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (recovered) {
      for (const listener of this.recoveredListeners) {
        listener()
      }
    }
    return withPrefix
  }

  /** Перечитывает оболочку в фоне, пока она не ответит или не кончатся попытки. */
  private scheduleRetry(): void {
    if (this.retryTimer || this.source === 'shell' || this.retries >= RETRY_DELAYS_MS.length) {
      return
    }
    const delay = RETRY_DELAYS_MS[this.retries]
    this.retries += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.read(RETRY_TIMEOUT_MS).then((environment) => {
        if (environment) {
          this.adopt(environment)
        } else {
          this.scheduleRetry()
        }
      })
    }, delay)
    // Повтор не должен держать процесс: при выходе из приложения он не нужен.
    this.retryTimer.unref?.()
  }

  /** Окружение оболочки входа; `null` — прочитать его не получилось. */
  private async read(timeoutMs: number): Promise<Environment | null> {
    this.readAt = Date.now()
    // На Windows оболочки входа нет: окружение пользователя приложение получает от системы.
    if (IS_WINDOWS) {
      return sessionEnvironment()
    }
    try {
      const stdout = await runLoginShell(
        `printf '%s' ${OUTPUT_MARKER}; env -0; printf '%s' ${OUTPUT_MARKER}`,
        sessionEnvironment(),
        timeoutMs
      )
      const parsed = parseEnvironment(stdout)
      if (parsed) {
        void this.savePath(parsed['PATH'])
        return { ...parsed, LANG: parsed['LANG'] ?? FALLBACK_LANG }
      }
      await this.logFailure('Could not parse the login shell environment')
    } catch (error) {
      await this.logFailure(
        `Failed to read the login shell environment: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    return null
  }

  private async savedPath(): Promise<string | null> {
    if (!this.files) {
      return null
    }
    try {
      const { path } = JSON.parse(await readFile(this.files.savedPath, 'utf8')) as {
        path?: unknown
      }
      return typeof path === 'string' && path ? path : null
    } catch {
      return null
    }
  }

  private async savePath(path: string | undefined): Promise<void> {
    if (!this.files || !path) {
      return
    }
    try {
      await writeFile(this.files.savedPath, JSON.stringify({ path, savedAt: Date.now() }))
    } catch (error) {
      console.error('Failed to save the login shell PATH', error)
    }
  }

  private async logFailure(message: string): Promise<void> {
    console.error(message)
    if (!this.files) {
      return
    }
    const line = `${new Date().toISOString()} ${message}\n`
    try {
      const size = await stat(this.files.log).then(
        ({ size }) => size,
        () => 0
      )
      await (size > MAX_LOG_BYTES ? writeFile : appendFile)(this.files.log, line)
    } catch (error) {
      console.error('Failed to write the login shell log', error)
    }
  }
}

/**
 * Выполняет команду в интерактивной оболочке входа и возвращает её вывод.
 *
 * Интерактивные zsh и bash игнорируют SIGTERM, а фоновые процессы из профиля (ssh-agent,
 * gpg-agent) держат вывод открытым после выхода оболочки. Поэтому по таймауту вся группа
 * процессов получает SIGKILL, а после выхода оболочки ответ не ждёт закрытия вывода дольше
 * короткой паузы. Код выхода не важен: окружение проверяется по меткам вокруг вывода.
 */
function runLoginShell(
  command: string,
  env: Record<string, string>,
  timeoutMs: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveShell(), ['-l', '-i', '-c', command], {
      env,
      // Без stdin профиль, который что-то спрашивает, не зависнет в ожидании ответа.
      stdio: ['ignore', 'pipe', 'ignore'],
      // Своя группа процессов: её можно остановить целиком вместе с потомками.
      detached: true
    })
    let output = ''
    let settled = false
    const finish = (error: Error | null) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      child.stdout.removeAllListeners('data')
      if (error) {
        killGroup(child.pid)
        reject(error)
      } else {
        resolve(output)
      }
    }
    const timer = setTimeout(
      () => finish(new Error(`The login shell did not finish in ${timeoutMs} ms`)),
      timeoutMs
    )
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      if (output.length > MAX_OUTPUT_BYTES) {
        finish(new Error('The login shell printed too much output'))
      }
    })
    child.on('error', finish)
    // Обычно вывод закрывается сразу за выходом оболочки. Если его держит фоновый процесс
    // из профиля, весь вывод оболочки к этому времени уже прочитан.
    child.stdout.on('close', () => finish(null))
    child.on('exit', () => setTimeout(() => finish(null), OUTPUT_GRACE_MS))
  })
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) {
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Группа уже завершилась.
  }
}

/** Базовое окружение сеанса без профиля пользователя: с ним стартует оболочка входа. */
export function sessionEnvironment(): Record<string, string> {
  if (IS_WINDOWS) {
    return windowsEnvironment()
  }
  const env: Record<string, string> = {}
  for (const key of SESSION_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) {
      env[key] = value
    }
  }
  env['PATH'] = inheritedPath()
  env['LANG'] ??= FALLBACK_LANG
  return env
}

/**
 * Окружение процесса целиком: на Windows его собирает система из реестра, профиля нет. Имена
 * переменных там без учёта регистра, а в обычном объекте PATH записан как `Path` — приводится
 * к `PATH`, как его ищет остальной код.
 */
function windowsEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key.toUpperCase() === 'PATH' ? 'PATH' : key] = value
    }
  }
  return env
}

/**
 * PATH процесса без каталогов образа AppImage: их дописывает его AppRun, и по имени `atox`
 * агент нашёл бы сам бинарник приложения вместо команды для агентов.
 */
function inheritedPath(): string {
  const entries = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  if (!process.env['APPIMAGE']) {
    return entries.join(delimiter)
  }
  const appDir = dirname(process.execPath)
  return entries
    .filter((entry) => entry !== appDir && !entry.startsWith(appDir + sep))
    .join(delimiter)
}

function parseEnvironment(output: string): Record<string, string> | null {
  const start = output.indexOf(OUTPUT_MARKER)
  const end = output.lastIndexOf(OUTPUT_MARKER)
  if (start < 0 || end <= start) {
    return null
  }
  const env: Record<string, string> = {}
  for (const entry of output.slice(start + OUTPUT_MARKER.length, end).split('\0')) {
    const separator = entry.indexOf('=')
    if (separator > 0) {
      const key = entry.slice(0, separator)
      if (!SHELL_OWN_KEYS.has(key)) {
        env[key] = entry.slice(separator + 1)
      }
    }
  }
  return env
}
