import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import {
  GITHUB_HOST,
  type CommitIdentity,
  type GitHubAccount,
  type GitHubSignIn
} from '../shared/github'
import { runCommand } from './processes'
import type { ShellEnvironment } from './shellEnvironment'

/** Учётная запись в ответе `gh auth status --json hosts`. */
interface StatusEntry {
  login: string
  active: boolean
  state: string
}

/** Профиль учётной записи из `gh api user`. */
interface GitHubProfile {
  id: number
  login: string
  name: string | null
  email: string | null
}

/** Адрес вида `123+login@users.noreply.github.com`, который GitHub выдаёт каждой учётной записи. */
const NOREPLY_EMAIL = /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i

/** Строки, которые `gh auth login --web` печатает без терминала. */
const SIGN_IN_CODE = /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/
const SIGN_IN_URL = /(https:\/\/\S+\/login\/device)/

/** Сколько ждать код входа от `gh`. */
const SIGN_IN_CODE_TIMEOUT_MS = 15_000

/** Учётные записи github.com, в которые выполнен вход в `gh`, и их токены. */
export class GitHubAccounts {
  /** Профили учётных записей: имя и id не меняются за время работы. */
  private readonly profiles = new Map<string, Promise<GitHubProfile | null>>()
  /** Идущий вход через браузер. */
  private signIn: { child: ChildProcess; done: Promise<void>; cancelled: boolean } | null = null

  constructor(private readonly shell: ShellEnvironment) {}

  /** Учётные записи с действующим входом; пусто, если `gh` нет или он их не сообщил. */
  async list(): Promise<GitHubAccount[]> {
    try {
      const output = await this.gh(['auth', 'status', '--hostname', GITHUB_HOST, '--json', 'hosts'])
      const { hosts } = JSON.parse(output) as { hosts?: Record<string, StatusEntry[]> }
      return (hosts?.[GITHUB_HOST] ?? [])
        .filter(({ state }) => state === 'success')
        .map(({ login, active }) => ({ login, active }))
        // `gh` ставит активную первой; постоянный порядок не даёт строкам прыгать при переключении.
        .sort((left, right) => left.login.localeCompare(right.login, undefined, { sensitivity: 'base' }))
    } catch {
      return []
    }
  }

  /** Токен учётной записи; `null` — `gh` его не выдал. */
  async token(login: string): Promise<string | null> {
    try {
      const token = await this.gh(['auth', 'token', '--hostname', GITHUB_HOST, '--user', login])
      return token.trim() || null
    } catch {
      return null
    }
  }

  /** Делает учётную запись активной: под ней `gh` и git работают по умолчанию везде. */
  async activate(login: string): Promise<void> {
    if (!(await this.list()).some((account) => account.login === login)) {
      throw new Error(`${login} is not signed in to gh`)
    }
    await this.gh(['auth', 'switch', '--hostname', GITHUB_HOST, '--user', login])
  }

  /** Выходит из учётной записи в `gh`. */
  async signOut(login: string): Promise<void> {
    await this.gh(['auth', 'logout', '--hostname', GITHUB_HOST, '--user', login])
    this.profiles.delete(login)
  }

  /**
   * Начинает вход в `gh` через браузер и отдаёт код, который вводят на GitHub. Вход
   * завершается в `waitSignIn`; новый вход останавливает прежний.
   */
  async startSignIn(): Promise<GitHubSignIn> {
    this.cancelSignIn()
    const child = spawn(
      'gh',
      ['auth', 'login', '--hostname', GITHUB_HOST, '--web', '--git-protocol', 'https', '--skip-ssh-key'],
      { cwd: homedir(), env: await this.shell.get(), stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const done = new Promise<void>((resolve, reject) => {
      child.on('error', reject)
      // Вход, который отменил сам пользователь, — не ошибка.
      child.on('exit', (code) =>
        code === 0 || signIn.cancelled
          ? resolve()
          : reject(new Error('GitHub sign-in did not finish'))
      )
    })
    // Отказ до того, как его ждут, не должен ронять процесс.
    done.catch(() => undefined)
    const signIn = { child, done, cancelled: false }
    this.signIn = signIn

    return new Promise<GitHubSignIn>((resolve, reject) => {
      let output = ''
      const timer = setTimeout(() => {
        this.cancelSignIn()
        reject(new Error('gh did not show a sign-in code'))
      }, SIGN_IN_CODE_TIMEOUT_MS)
      const read = (chunk: Buffer) => {
        output += chunk.toString()
        const code = SIGN_IN_CODE.exec(output)?.[1]
        const url = SIGN_IN_URL.exec(output)?.[1]
        if (code && url) {
          clearTimeout(timer)
          resolve({ code, url })
        }
      }
      child.stdout?.on('data', read)
      child.stderr?.on('data', read)
      done.then(
        () => undefined,
        (error: unknown) => {
          clearTimeout(timer)
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      )
    })
  }

  /** Ждёт, пока пользователь подтвердит вход на GitHub. */
  async waitSignIn(): Promise<void> {
    const signIn = this.signIn
    if (!signIn) {
      throw new Error('No GitHub sign-in is in progress')
    }
    try {
      await signIn.done
    } finally {
      if (this.signIn === signIn) {
        this.signIn = null
      }
    }
  }

  cancelSignIn(): void {
    if (this.signIn) {
      this.signIn.cancelled = true
      this.signIn.child.kill()
    }
    this.signIn = null
  }

  /** Автор коммитов из глобального `git config` и чья это учётная запись. */
  async commitIdentity(): Promise<CommitIdentity> {
    const [name, email] = await Promise.all([this.gitConfig('user.name'), this.gitConfig('user.email')])
    return { name, email, owner: email ? await this.emailOwner(email) : null }
  }

  /** Пишет в глобальный `git config` имя и адрес noreply активной учётной записи. */
  async useActiveIdentity(): Promise<CommitIdentity> {
    const active = (await this.list()).find((account) => account.active)
    const profile = active ? await this.profile(active.login) : null
    if (!profile) {
      throw new Error('Couldn’t read the active GitHub account')
    }
    const env = await this.shell.get()
    const email = `${profile.id}+${profile.login}@users.noreply.github.com`
    await runCommand('git', ['config', '--global', 'user.name', profile.name || profile.login], {
      cwd: homedir(),
      env
    })
    await runCommand('git', ['config', '--global', 'user.email', email], { cwd: homedir(), env })
    return this.commitIdentity()
  }

  /** Учётная запись gh, которой принадлежит адрес: по адресу noreply или по открытому адресу. */
  private async emailOwner(email: string): Promise<string | null> {
    const noreply = NOREPLY_EMAIL.exec(email)?.[1]
    if (noreply) {
      return noreply
    }
    for (const { login } of await this.list()) {
      const profile = await this.profile(login)
      if (profile?.email && profile.email.toLowerCase() === email.toLowerCase()) {
        return profile.login
      }
    }
    return null
  }

  private profile(login: string): Promise<GitHubProfile | null> {
    let profile = this.profiles.get(login)
    if (!profile) {
      profile = (async () => {
        const token = await this.token(login)
        if (!token) {
          return null
        }
        const output = await runCommand('gh', ['api', 'user'], {
          cwd: homedir(),
          env: { ...(await this.shell.get()), GH_TOKEN: token }
        })
        return JSON.parse(output) as GitHubProfile
      })().catch(() => null)
      // Неудачу не запоминаем: сеть или вход могли вернуться.
      void profile.then((value) => value ?? this.profiles.delete(login))
      this.profiles.set(login, profile)
    }
    return profile
  }

  private async gitConfig(key: string): Promise<string | null> {
    const value = await runCommand('git', ['config', '--global', '--get', key], {
      cwd: homedir(),
      env: await this.shell.get(),
      successCodes: [0, 1]
    }).catch(() => '')
    return value.trim() || null
  }

  private async gh(args: string[]): Promise<string> {
    return runCommand('gh', args, { cwd: homedir(), env: await this.shell.get() })
  }
}
